// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import os from 'node:os';
import process from 'node:process';

import type {zod} from '../third_party/index.js';

import {logger} from './logger.js';

export interface ToolDiagnostic {
  stage: string;
  message: string;
}

// Доверие хранится вне исключения: поля страницы не могут выдать себя за шаблон сервера.
const safeMessages = new WeakMap<object, string>();
const safeCodes = new WeakMap<object, string>();
const safeParts = new WeakMap<object, string>();
const graphemes = new Intl.Segmenter(undefined, {granularity: 'grapheme'});
const errorTypes = [
  TypeError,
  SyntaxError,
  RangeError,
  ReferenceError,
  URIError,
  EvalError,
  Error,
];

function limitDiagnostic(message: string): string {
  const clean = message
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
  let count = 0;
  for (const part of graphemes.segment(clean)) {
    if (++count === 1024) {
      return clean.slice(0, part.index) + '…';
    }
  }
  return clean;
}

/** Только структурные идентификаторы, никогда значения аргументов или страницы. */
export function diagnosticIdentifier(value: unknown): object {
  const part = Object.freeze({});
  let text = '[identifier withheld]';
  if (
    typeof value === 'string' &&
    /^(?:[a-z_$][a-zA-Z0-9_$.-]{0,79}|\d+_\d+)$/.test(value)
  ) {
    text = value;
  } else if (typeof value === 'number' && Number.isSafeInteger(value)) {
    text = String(value);
  }
  safeParts.set(part, text);
  return part;
}

/** Путь схемы передаёт структуру без значений, URL и произвольных ключей. */
export function diagnosticPath(value: unknown): object {
  const part = Object.freeze({});
  const path = typeof value === 'string' ? value : '';
  const valid = /^(?:#)?(?:\/(?:[a-z_$][a-zA-Z0-9_$.-]{0,79}|\d+))*$/.test(
    path,
  );
  safeParts.set(part, valid ? path || '/' : '[path withheld]');
  return part;
}

/** Вставки недоверенны по умолчанию; доверенные фрагменты создаёт только сервер. */
export function safeDiagnostic(
  strings: TemplateStringsArray,
  ...values: unknown[]
): string {
  let result = strings[0];
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    const part =
      value !== null && typeof value === 'object'
        ? safeParts.get(value)
        : undefined;
    result += (part ?? '[value withheld]') + strings[i + 1];
  }
  return limitDiagnostic(result);
}

/** message — литерал сервера или результат safeDiagnostic, не текст исключения. */
export function markToolError<T extends Error>(
  error: T,
  message: string,
  code?: string,
): T {
  safeMessages.set(error, limitDiagnostic(message));
  if (code) {
    safeCodes.set(error, code);
  }
  return error;
}

export function getToolErrorCode(error: unknown): string | undefined {
  return error !== null &&
    (typeof error === 'object' || typeof error === 'function')
    ? safeCodes.get(error)
    : undefined;
}

export function safeToolError(message: string, options?: ErrorOptions): Error {
  return markToolError(new Error(message, options), message);
}

/** Сохраняет прямое сообщение, но доверяет только статическим частям шаблона. */
export function toolError(
  strings: TemplateStringsArray,
  ...values: unknown[]
): Error {
  let message = strings[0];
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    let original = '[value withheld]';
    if (
      value === null ||
      ['string', 'number', 'boolean', 'undefined', 'bigint'].includes(
        typeof value,
      )
    ) {
      original = String(value);
    } else if (typeof value === 'object') {
      original = safeParts.get(value) ?? original;
    }
    message += original + strings[i + 1];
  }
  return markToolError(new Error(message), safeDiagnostic(strings, ...values));
}

function errorClass(error: object): string {
  try {
    let prototype = Object.getPrototypeOf(error);
    for (let i = 0; prototype && i < 8; i++) {
      for (const type of errorTypes) {
        if (prototype === type.prototype) {
          return type.name;
        }
      }
      prototype = Object.getPrototypeOf(prototype);
    }
  } catch {
    // Даже Proxy не должен сломать обработку исходного отказа.
  }
  return 'Object';
}

export function formatToolDiagnostic(
  error: unknown,
  stage: string,
): ToolDiagnostic {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth <= 4; depth++) {
    if (seen.has(current)) {
      messages.push('[cause cycle hidden]');
      break;
    }
    seen.add(current);
    if (
      current === null ||
      (typeof current !== 'object' && typeof current !== 'function')
    ) {
      messages.push(
        `${current === undefined || current === null ? 'Unknown' : typeof current}: reason unavailable; untrusted message withheld`,
      );
      break;
    }
    const safe = safeMessages.get(current);
    messages.push(
      safe ||
        `${errorClass(current)}: reason unavailable; untrusted message withheld`,
    );
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, 'cause');
    } catch {
      messages.push('[cause unavailable]');
      break;
    }
    if (!descriptor) {
      break;
    }
    if (!Object.hasOwn(descriptor, 'value')) {
      messages.push('[cause accessor hidden]');
      break;
    }
    if (depth === 4) {
      messages.push('[cause depth limit; remaining causes hidden]');
      break;
    }
    current = descriptor.value;
  }
  return {stage, message: limitDiagnostic(messages.join('\nCause: '))};
}

type PermissionErrorCode = 'EPERM' | 'EACCES';

function isErrnoPermissionError(
  error: unknown,
): error is {code: PermissionErrorCode} {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'EPERM' || error.code === 'EACCES')
  );
}

function isPuppeteerActivePortPermissionError(
  error: unknown,
): error is Error & {cause: {code: PermissionErrorCode}} {
  return (
    error instanceof Error &&
    error.message.startsWith('Could not read DevToolsActivePort for ') &&
    isErrnoPermissionError(error.cause)
  );
}

export function devToolsActivePortPermissionError(
  error: unknown,
  userDataDir?: string,
): Error | undefined {
  let code: PermissionErrorCode | undefined;
  if (userDataDir !== undefined) {
    if (error instanceof Error && isErrnoPermissionError(error)) {
      code = error.code;
    }
  } else if (isPuppeteerActivePortPermissionError(error)) {
    code = error.cause.code;
  }
  if (!code) {
    return undefined;
  }
  const prefix =
    userDataDir !== undefined
      ? `Could not connect to Chrome in ${userDataDir}`
      : 'Could not connect to Chrome';
  const hint =
    os.platform() === 'darwin' && code === 'EPERM'
      ? 'macOS blocked reading DevToolsActivePort. Grant the host ' +
        'application (such as your terminal or IDE) access to Google Chrome ' +
        'in System Settings > Privacy & Security > Files & Folders, then ' +
        'try again.'
      : 'reading DevToolsActivePort was denied by file permissions. Check ' +
        'that the current user can read the Chrome profile directory, then ' +
        'try again.';
  return markToolError(
    new Error(`${prefix}: ${hint}`, {
      cause: error,
    }),
    `Could not connect to Chrome: ${hint}`,
  );
}

/** Текст валидатора может содержать ввод: используем структуру правила и явную метку источника. */
export function formatValidationIssue(
  issue: zod.ZodError['issues'][number],
): string {
  const path = issue.path.length
    ? '/' +
      issue.path
        .map(part =>
          typeof part === 'string' || typeof part === 'number'
            ? part
            : '[hidden]',
        )
        .join('/')
    : '';
  let detail = safeDiagnostic`${diagnosticPath(path)}: ${diagnosticIdentifier(issue.code)}`;
  if (issue.code === 'unrecognized_keys') {
    const keys = issue.keys
      .slice(0, 10)
      .map(key => safeDiagnostic`${diagnosticIdentifier(key)}`);
    detail += `: ${keys.join(', ')}`;
  } else if (issue.code === 'invalid_type') {
    detail += safeDiagnostic`: expected ${diagnosticIdentifier(issue.expected)}`;
  } else if (issue.code === 'too_small') {
    detail += safeDiagnostic`: minimum ${diagnosticIdentifier(issue.minimum)}`;
  } else if (issue.code === 'too_big') {
    detail += safeDiagnostic`: maximum ${diagnosticIdentifier(issue.maximum)}`;
  } else if (issue.code === 'invalid_format') {
    detail += safeDiagnostic`: expected ${diagnosticIdentifier(issue.format)} format`;
  } else if (issue.code === 'custom' && issue.params?.diagnostic) {
    detail +=
      ': ' +
      formatToolDiagnostic(issue.params.diagnostic, 'validation').message;
  } else {
    detail += ' rule failed; untrusted validator text withheld';
  }
  return limitDiagnostic(detail);
}

export function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export function setupUnhandledRejectionHandler(onCrash: () => void): void {
  process.on('unhandledRejection', (reason, promise) => {
    logger?.('Unhandled promise rejection:', promise, reason);
    console.error('Unhandled promise rejection:', reason);

    if (process.env['CHROME_DEVTOOLS_MCP_CRASH_ON_UNCAUGHT'] === 'true') {
      onCrash();
    }
  });
}
