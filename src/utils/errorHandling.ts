// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import os from 'node:os';
import process from 'node:process';

import type {zod} from '../third_party/index.js';

import {logger} from './logger.js';
import {TAB_SWITCH_EXTENSION_ID} from './tabSwitchOrigin.js';

export interface ToolDiagnostic {
  stage: string;
  message: string;
}

interface RemoteException {
  type: string;
  subtype?: string;
  value?: unknown;
  description?: string;
  className?: string;
}

export function getRemoteExceptionCause(
  exception: RemoteException | undefined,
  errorText: string | undefined,
): unknown {
  const value = exception?.value;
  if (
    value === null ||
    (value !== undefined &&
      typeof value !== 'object' &&
      typeof value !== 'function')
  ) {
    return value;
  }
  if (exception?.type === 'undefined') {
    return undefined;
  }
  if (
    exception?.type === 'object' &&
    exception.subtype === 'error' &&
    exception.description !== undefined
  ) {
    const error = new Error(
      exception.description.replace(/\n\s+at [\s\S]*$/, ''),
    );
    error.name = exception.className ?? 'Error';
    const prefix = error.name + ': ';
    if (error.message.startsWith(prefix)) {
      error.message = error.message.slice(prefix.length);
    }
    return error;
  }
  return value ?? new Error(errorText ?? 'Execution failed.');
}

// Только подтверждённые сервером коды влияют на машинные решения.
const confirmedCodes = new WeakMap<object, string>();
const bridgeErrors = new WeakSet<object>();

export function markBridgeDiagnostic(error: Error): void {
  bridgeErrors.add(error);
}
const nativeDOMException = globalThis.DOMException;
const domExceptionName =
  nativeDOMException &&
  Object.getOwnPropertyDescriptor(nativeDOMException.prototype, 'name')?.get;
const domExceptionMessage =
  nativeDOMException &&
  Object.getOwnPropertyDescriptor(nativeDOMException.prototype, 'message')?.get;

function cleanDiagnostic(message: string): string {
  return message
    .replace(
      /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\r\n]*(?:\x07|\x1b\\|\x9c|(?=\r?\n|$))/g,
      '',
    )
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}

export function markToolError<T extends Error>(error: T, code: string): T {
  confirmedCodes.set(error, code);
  return error;
}

export function getToolErrorCode(error: unknown): string | undefined {
  return error !== null &&
    (typeof error === 'object' || typeof error === 'function')
    ? confirmedCodes.get(error)
    : undefined;
}

function dataProperty(
  object: object,
  key: string,
): PropertyDescriptor | undefined {
  const seen = new Set<object>();
  let current: object | null = object;
  while (current && !seen.has(current)) {
    seen.add(current);
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) {
      return descriptor;
    }
    current = Object.getPrototypeOf(current);
  }
  return undefined;
}

function hasPrototype(object: object, prototype: object): boolean {
  const seen = new Set<object>();
  let current: object | null = Object.getPrototypeOf(object);
  while (current && !seen.has(current)) {
    if (current === prototype) {
      return true;
    }
    seen.add(current);
    current = Object.getPrototypeOf(current);
  }
  return false;
}

function primitiveText(value: unknown): string | undefined {
  if (
    value === null ||
    (typeof value !== 'object' && typeof value !== 'function')
  ) {
    return String(value);
  }
  return undefined;
}

function errorClass(error: object): string {
  const name = dataProperty(error, 'name');
  if (
    name &&
    'value' in name &&
    typeof name.value === 'string' &&
    name.value !== 'Error'
  ) {
    return name.value;
  }
  const prototype = Object.getPrototypeOf(error);
  const constructor = prototype && dataProperty(prototype, 'constructor');
  if (
    constructor &&
    'value' in constructor &&
    typeof constructor.value === 'function'
  ) {
    const className = Object.getOwnPropertyDescriptor(
      constructor.value,
      'name',
    );
    if (
      className &&
      'value' in className &&
      typeof className.value === 'string'
    ) {
      return className.value || 'Object';
    }
  }
  return 'Object';
}

export function formatToolDiagnostic(
  error: unknown,
  stage: string,
): ToolDiagnostic {
  const messages: string[] = [];
  const seen = new Set<object>();
  let bridgeDiagnostic = false;
  let current = error;
  while (true) {
    if (
      current === null ||
      (typeof current !== 'object' && typeof current !== 'function')
    ) {
      messages.push(
        `${current === null ? 'null' : typeof current}: ${String(current)}`,
      );
      break;
    }
    const object = current;
    if (seen.has(object)) {
      messages.push('[cause cycle]');
      break;
    }
    seen.add(object);
    let type = 'Object';
    try {
      bridgeDiagnostic ||= bridgeErrors.has(object);
      if (
        nativeDOMException &&
        domExceptionName &&
        domExceptionMessage &&
        hasPrototype(object, nativeDOMException.prototype)
      ) {
        messages.push(
          `${domExceptionName.call(object)}: ${domExceptionMessage.call(object)}`,
        );
      } else {
        type = errorClass(object);
        const message = dataProperty(object, 'message');
        const text =
          message && 'value' in message
            ? primitiveText(message.value)
            : undefined;
        messages.push(`${type}: ${text ?? '[message unavailable]'}`);
      }
    } catch {
      messages.push(`${type}: [message unavailable]`);
    }
    try {
      const cause = dataProperty(object, 'cause');
      if (!cause) {
        break;
      }
      if (!('value' in cause)) {
        messages.push('[cause unavailable]');
        break;
      }
      current = cause.value;
    } catch {
      messages.push('[cause unavailable]');
      break;
    }
  }
  let message = cleanDiagnostic(messages.join('\nCause: '));
  if (bridgeDiagnostic) {
    // Внутренний cause сохраняется; наружу не выходят native ID и служебные документы.
    message = message
      .replace(
        new RegExp(
          `chrome-extension://${TAB_SWITCH_EXTENSION_ID}[^\\s"'<>]*`,
          'gi',
        ),
        '[bridge document]',
      )
      .replaceAll(TAB_SWITCH_EXTENSION_ID, '[bridge extension]')
      .replace(
        /\b((?:window|tab)(?: with)? id\s*:?\s*)-?\d+\b/gi,
        '$1[private]',
      )
      .replace(
        /\b((?:marker|operationId)\s*[:=#]?\s*)[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\b/gi,
        '$1[private]',
      );
  }
  return {stage, message};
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
  return new Error(`${prefix}: ${hint}`, {cause: error});
}

export function formatValidationIssue(
  issue: zod.ZodError['issues'][number],
): string {
  const path = issue.path.length
    ? '/' +
      issue.path
        .map(part => primitiveText(part) ?? '[path unavailable]')
        .join('/')
    : '/';
  let detail = `${path}: ${issue.code}: ${issue.message}`;
  if (issue.code === 'custom' && issue.params?.diagnostic !== undefined) {
    const diagnostic = formatToolDiagnostic(
      issue.params.diagnostic,
      'validation',
    );
    if (issue.message !== diagnostic.message) {
      detail += '\nCause: ' + diagnostic.message;
    }
  }
  return cleanDiagnostic(detail);
}

export function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export function setupUnhandledRejectionHandler(onCrash: () => void): void {
  process.on('unhandledRejection', () => {
    logger?.('Unhandled promise rejection');
    console.error('Unhandled promise rejection');

    if (process.env['CHROME_DEVTOOLS_MCP_CRASH_ON_UNCAUGHT'] === 'true') {
      onCrash();
    }
  });
}
