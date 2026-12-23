/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {isJsonSchemaValueValid} from '@oh-my-pi/pi-ai/utils/schema';
import {customToolToDefinition} from '@oh-my-pi/pi-coding-agent';
import {
  callTool,
  connectToServer,
  disconnectServer,
  listTools,
  MCPTool,
} from '@oh-my-pi/pi-coding-agent/mcp';
import {untilAborted} from '@oh-my-pi/pi-utils';
import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';

import {publicTools} from './catalog.mjs';
import {formatThrownError} from './scenario.mjs';

const native = {
  callTool,
  connectToServer,
  disconnectServer,
  listTools,
  MCPTool,
  customToolToDefinition,
};
const setupCodes = new Set([
  'SESSION_IN_USE',
  'SESSION_RESUME_INVALID',
  'SESSION_ALREADY_USED',
  'SESSION_CLIENT_MISMATCH',
  'OWNERSHIP_BUSY',
  'OWNERSHIP_STORE_UNAVAILABLE',
  'STATE_UNSAFE',
  'STATE_CORRUPT',
  'STATE_IO',
  'STATE_CONFLICT',
  'IDENTITY_INVALID',
  'BROWSER_VERSION_MISMATCH',
  'BROWSER_CATALOG_MISMATCH',
  'BROWSER_PROFILE_UNSUPPORTED',
  'BROWSER_BOOTSTRAP_FAILED',
]);
const poolFailures = new WeakSet();
const setupFailures = new WeakSet();
const setupDiagnostics = new WeakMap();
const failure = (code, stage = 'pool', message = code) => {
  if (code === 'TAB_LIST_REQUIRED') {
    message =
      'TAB_LIST_REQUIRED: Call list_pages for a fresh page list before using page references.';
  }
  const result = {
    isError: true,
    details: {
      structuredContent: {
        ...(code ? {errorCode: code} : {}),
        diagnostic: {stage, message},
      },
    },
    content: [
      {
        type: 'text',
        text: message,
      },
    ],
  };
  poolFailures.add(result);
  return result;
};
const fail = (code, diagnostic) => {
  const error = Object.assign(new Error(code), {code});
  setupFailures.add(error);
  if (diagnostic) {
    setupDiagnostics.set(error, diagnostic);
  }
  throw error;
};
const object = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// Не вызываем getters/toJSON и не оставляем общих ссылок с аргументами Eval.
function cookieSnapshot(value) {
  if (value === null || ['string', 'boolean'].includes(typeof value)) {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (!object(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    fail('INVALID_BROWSER_ARGUMENTS');
  }
  const copy = {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== 'string' ||
      !descriptor.enumerable ||
      !Object.hasOwn(descriptor, 'value')
    ) {
      fail('INVALID_BROWSER_ARGUMENTS');
    }
    Object.defineProperty(copy, key, {
      value: cookieSnapshot(descriptor.value),
      enumerable: true,
    });
  }
  return Object.freeze(copy);
}

function validCookieDeletion(params) {
  const {pageId, domain, selection} = params;
  if (
    Object.keys(params).sort().join(',') !== 'domain,pageId,selection' ||
    !Number.isSafeInteger(pageId) ||
    pageId <= 0 ||
    typeof domain !== 'string' ||
    !domain ||
    domain.length > 254 ||
    /[^\x21-\x7e]/.test(domain) ||
    !object(selection)
  ) {
    return false;
  }
  const host = domain.startsWith('.') ? domain.slice(1) : domain;
  try {
    if (
      new URL(`http://${host}`).hostname !== host ||
      (!host.startsWith('[') &&
        !host
          .split('.')
          .every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
    ) {
      return false;
    }
  } catch {
    return false;
  }
  if (selection.kind === 'all') {
    return (
      Object.keys(selection).sort().join(',') === 'confirmDomain,kind' &&
      selection.confirmDomain === domain
    );
  }
  if (
    selection.kind !== 'one' ||
    typeof selection.name !== 'string' ||
    Object.keys(selection).some(
      key => !['kind', 'name', 'path', 'partitionKey'].includes(key),
    ) ||
    (Object.hasOwn(selection, 'path') &&
      (typeof selection.path !== 'string' ||
        !selection.path.startsWith('/') ||
        /[\x00-\x1f\x7f]/.test(selection.path)))
  ) {
    return false;
  }
  if (
    Object.hasOwn(selection, 'partitionKey') &&
    selection.partitionKey !== null
  ) {
    const key = selection.partitionKey;
    if (
      !object(key) ||
      Object.keys(key).sort().join(',') !==
        'hasCrossSiteAncestor,sourceOrigin' ||
      typeof key.sourceOrigin !== 'string' ||
      typeof key.hasCrossSiteAncestor !== 'boolean'
    ) {
      return false;
    }
    try {
      const origin = new URL(key.sourceOrigin);
      if (
        !['http:', 'https:'].includes(origin.protocol) ||
        origin.origin !== key.sourceOrigin
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function confirmCookieDeletion(params, callContext, signal) {
  if (
    !callContext.canConfirmCookieDeletion?.() ||
    typeof callContext.ctx?.ui?.select !== 'function'
  ) {
    return 'COOKIE_CONFIRMATION_REQUIRED';
  }
  const controller = new AbortController();
  const dialogSignal = AbortSignal.any([signal, controller.signal]);
  const timer = setTimeout(() => controller.abort(), 60_000);
  try {
    const answer = await untilAborted(
      dialogSignal,
      callContext.ctx.ui.select(
        'Удалить все cookie домена?\n' +
          `Домен: ${params.domain}\n` +
          `pageId: ${params.pageId}\n` +
          'Все пути и разделы CHIPS в этом контексте. Это затронет другие вкладки ' +
          'и может привести к выходу из аккаунтов.',
        ['Отмена', 'Удалить все cookie домена'],
        {signal: dialogSignal, timeout: 60_000},
      ),
    );
    return answer === 'Удалить все cookie домена'
      ? undefined
      : 'COOKIE_DELETION_CANCELLED';
  } catch {
    signal.throwIfAborted();
    return 'COOKIE_DELETION_CANCELLED';
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

function setupValue(result, bootstrap = false) {
  if (result.isError) {
    const code = result.structuredContent?.errorCode;
    let message;
    if (!bootstrap) {
      message = sourceDiagnostic(result.structuredContent?.diagnostic)?.message;
      if (
        !message &&
        typeof result.structuredContent?.errorMessage === 'string'
      ) {
        message = result.structuredContent.errorMessage;
      }
      if (!message) {
        message = result.content
          ?.filter(
            part => part.type === 'text' && typeof part.text === 'string',
          )
          .map(part => part.text)
          .join('\n');
      }
    }
    fail(
      setupCodes.has(code) ? code : 'BROWSER_BOOTSTRAP_FAILED',
      message && formatThrownError(message),
    );
  }
  if (object(result.structuredContent)) {
    const value = result.structuredContent;
    if (!('message' in value)) {
      return value;
    }
    if (Object.keys(value).length !== 1 || typeof value.message !== 'string') {
      fail('BROWSER_BOOTSTRAP_FAILED');
    }
    try {
      const payload = JSON.parse(value.message);
      if (object(payload)) {
        return payload;
      }
    } catch {}
    fail('BROWSER_BOOTSTRAP_FAILED');
  }
  for (const part of result.content ?? []) {
    if (part.type !== 'text') {
      continue;
    }
    try {
      const value = JSON.parse(part.text);
      if (object(value)) {
        return value;
      }
    } catch {}
  }
  fail('BROWSER_BOOTSTRAP_FAILED');
}

export function managedPaths(home = os.homedir()) {
  const stateDir = path.join(home, '.local/share/chrome-devtools-mcp');
  return {
    stateDir,
    launcher: path.join(stateDir, 'run.sh'),
    profile: path.join(stateDir, 'omp-browser.json'),
  };
}

const booleans = new Set([
  'pageIdRouting',
  'devtoolsComments',
  'bringPagesToFront',
  'usageStatistics',
  'categoryExtensions',
  'categoryExperimentalThirdParty',
  'categoryExperimentalWebmcp',
  'javascriptEvaluation',
  'fileNavigations',
  'allowUnrestrictedPaths',
  'performanceCrux',
  'sourceMaps',
  'experimentalVision',
  'experimentalStructuredContent',
  'experimentalToonFormat',
]);
const strings = new Set([
  'browserUrl',
  'filesystemRoot',
  'workspace',
  'blockedUrlPattern',
  'allowedUrlPattern',
]);

/** Validate without rewriting argv or the existing launcher's literal env semantics. */
export function validateLaunchOptions(args, env = {}, timeout) {
  if (
    !Array.isArray(args) ||
    args.some(
      value => typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value),
    ) ||
    !object(env) ||
    (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout < 0))
  ) {
    fail('BROWSER_PROFILE_UNSUPPORTED');
  }
  for (const [key, value] of Object.entries(env)) {
    if (
      !['CDM_FILESYSTEM_ROOT', 'CDM_EXTRA_ARGS'].includes(key) ||
      typeof value !== 'string' ||
      /[\x00-\x1f\x7f]/.test(value)
    ) {
      fail('BROWSER_PROFILE_UNSUPPORTED');
    }
  }
  if (env.CDM_FILESYSTEM_ROOT && !path.isAbsolute(env.CDM_FILESYSTEM_ROOT)) {
    fail('BROWSER_PROFILE_UNSUPPORTED');
  }
  const effective = new Map();
  const extra = env.CDM_EXTRA_ARGS?.trim();
  const argv = extra ? [...args, ...extra.split(/\s+/)] : args;
  for (let index = 0; index < argv.length; index++) {
    const match = /^--([a-zA-Z][a-zA-Z0-9]*)(?:=(.*))?$/.exec(argv[index]);
    if (!match) {
      fail('BROWSER_PROFILE_UNSUPPORTED');
    }
    const name = match[1];
    let value = match[2];
    if (booleans.has(name)) {
      if (value === undefined && ['true', 'false'].includes(argv[index + 1])) {
        value = argv[++index];
      }
      if (value !== undefined && value !== 'true' && value !== 'false') {
        fail('BROWSER_PROFILE_UNSUPPORTED');
      }
      effective.set(name, value !== 'false');
    } else if (name === 'idleTimeout') {
      value ??= argv[++index];
      // Повторяем контракт duration.ts без зависимости OMP от сборки сервера.
      const duration =
        typeof value === 'string' && /^(\d+)([smh])$/.exec(value);
      const ms = duration
        ? Number(duration[1]) * {s: 1000, m: 60000, h: 3600000}[duration[2]]
        : 0;
      if (!ms || ms > 2_147_483_647) {
        fail('BROWSER_PROFILE_UNSUPPORTED');
      }
      effective.set(name, value);
    } else if (strings.has(name)) {
      value ??= argv[++index];
      if (!value || value.startsWith('--')) {
        fail('BROWSER_PROFILE_UNSUPPORTED');
      }
      if (name === 'filesystemRoot' || name === 'workspace') {
        if (!path.isAbsolute(value)) {
          fail('BROWSER_PROFILE_UNSUPPORTED');
        }
      }
      if (name === 'browserUrl') {
        let endpoint;
        try {
          endpoint = new URL(value);
        } catch {
          fail('BROWSER_PROFILE_UNSUPPORTED');
        }
        if (
          endpoint.protocol !== 'http:' ||
          !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
          !endpoint.port ||
          endpoint.username ||
          endpoint.password ||
          endpoint.search ||
          endpoint.hash ||
          endpoint.pathname !== '/'
        ) {
          fail('BROWSER_PROFILE_UNSUPPORTED');
        }
      }
      effective.set(name, value);
    } else {
      fail('BROWSER_PROFILE_UNSUPPORTED');
    }
  }
  if (
    !effective.has('browserUrl') ||
    effective.get('pageIdRouting') !== true ||
    (effective.has('blockedUrlPattern') && effective.has('allowedUrlPattern'))
  ) {
    fail('BROWSER_PROFILE_UNSUPPORTED');
  }
  return {
    args: [...args],
    env: {...env},
    ...(timeout === undefined ? {} : {timeout}),
  };
}

/** Общий выбор формата и фонового режима без изменения сохранённого профиля. */
export function actorOptions(profile) {
  const extra = profile.env?.CDM_EXTRA_ARGS?.trim();
  const argv = extra ? [...profile.args, ...extra.split(/\s+/)] : profile.args;
  const effective = new Map();
  for (let index = 0; index < argv.length; index++) {
    const match =
      /^--(experimentalStructuredContent|experimentalToonFormat|bringPagesToFront)(?:=(true|false))?$/.exec(
        argv[index],
      );
    if (match) {
      const value =
        match[2] ??
        (['true', 'false'].includes(argv[index + 1]) ? argv[++index] : 'true');
      effective.set(match[1], value === 'true');
    }
  }
  const explicit =
    effective.has('experimentalStructuredContent') ||
    effective.has('experimentalToonFormat');
  return {
    config: explicit
      ? profile
      : {
          ...profile,
          args: [...profile.args, '--experimentalStructuredContent=true'],
        },
    structured: effective.get('experimentalStructuredContent') ?? !explicit,
    background: effective.get('bringPagesToFront') === false,
  };
}

export async function readManagedProfile(home) {
  const files = managedPaths(home);
  try {
    const directory = await fs.lstat(files.stateDir);
    if (
      !directory.isDirectory() ||
      directory.isSymbolicLink() ||
      directory.mode & 0o077 ||
      (process.getuid && directory.uid !== process.getuid())
    ) {
      fail('BROWSER_PROFILE_UNSUPPORTED');
    }
    const before = await fs.lstat(files.profile);
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1 ||
      before.mode & 0o077 ||
      (process.getuid && before.uid !== process.getuid())
    ) {
      fail('BROWSER_PROFILE_UNSUPPORTED');
    }
    const handle = await fs.open(
      files.profile,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    let profile;
    try {
      const opened = await handle.stat();
      if (opened.dev !== before.dev || opened.ino !== before.ino) {
        fail('BROWSER_PROFILE_UNSUPPORTED');
      }
      profile = JSON.parse(await handle.readFile('utf8'));
    } finally {
      await handle.close();
    }
    if (
      !object(profile) ||
      !['args,env,format,version', 'args,env,format,timeout,version'].includes(
        Object.keys(profile).sort().join(','),
      ) ||
      profile.format !== 'omp-agent-browser-profile' ||
      profile.version !== 1
    ) {
      fail('BROWSER_PROFILE_UNSUPPORTED');
    }
    const options = validateLaunchOptions(
      profile.args,
      profile.env,
      profile.timeout,
    );
    const launcher = await fs.lstat(files.launcher);
    if (
      !launcher.isFile() ||
      launcher.isSymbolicLink() ||
      launcher.mode & 0o077 ||
      (process.getuid && launcher.uid !== process.getuid())
    ) {
      fail('BROWSER_PROFILE_UNSUPPORTED');
    }
    return {
      command: 'sh',
      args: [files.launcher, ...options.args],
      env: options.env,
      ...(options.timeout === undefined ? {} : {timeout: options.timeout}),
      envPolicy: 'literal',
      envLiteralKeys: Object.keys(options.env),
    };
  } catch {
    fail('BROWSER_PROFILE_UNSUPPORTED');
  }
}

const uidInputTools = [
  'click',
  'hover',
  'fill',
  'fill_form',
  'drag',
  'upload_file',
];
const pointerInputTools = ['click', 'hover', 'drag', 'upload_file'];
const rawInputTools = ['click_at', 'type_text', 'press_key'];
const interactionHints = {
  INTERACTION_TIMEOUT:
    'The input operation timed out. Its outcome may be partial or unknown.',
  INTERACTION_STALE_UID:
    'The snapshot UID is unavailable or the element was observed detached. Capture a fresh snapshot before deciding what to do next.',
  INTERACTION_UNAVAILABLE:
    'The element handle is unavailable, or the element was observed disabled or invisible after failure. The operation may have partially completed.',
  INTERACTION_OBSCURED:
    'After the pointer failure, another element was observed at the target point. This does not establish the cause or outcome of the operation.',
};

function sourceDiagnostic(value) {
  if (!object(value)) {
    return;
  }
  const stage = Object.getOwnPropertyDescriptor(value, 'stage')?.value;
  const message = Object.getOwnPropertyDescriptor(value, 'message')?.value;
  if (typeof message !== 'string' || !message.trim()) {
    return;
  }
  return {
    stage:
      typeof stage === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(stage)
        ? stage
        : 'tool',
    message: formatThrownError(message),
  };
}

function safeFailure(tool, code, trusted, result) {
  let allowed = false;
  if (code === 'INTERACTION_TIMEOUT') {
    allowed = uidInputTools.includes(tool) || rawInputTools.includes(tool);
  } else if (
    code === 'INTERACTION_STALE_UID' ||
    code === 'INTERACTION_UNAVAILABLE'
  ) {
    allowed = uidInputTools.includes(tool);
  } else if (code === 'INTERACTION_OBSCURED') {
    allowed = pointerInputTools.includes(tool);
  }
  let hint;
  if (allowed) {
    hint = `${code}: ${interactionHints[code]}`;
  } else if (
    tool === 'evaluate_script' &&
    code === 'EVALUATE_SCRIPT_SYNTAX_ERROR'
  ) {
    allowed = true;
    hint =
      'EVALUATE_SCRIPT_SYNTAX_ERROR: Check JavaScript syntax and escaping. In JS Eval, use String.raw for regex backslashes.';
  }
  const confirmedCode =
    typeof code === 'string' &&
    /^[A-Z][A-Z0-9_]{0,79}$/.test(code) &&
    (allowed ||
      trusted ||
      code === 'BROWSER_CALL_UNCERTAIN' ||
      (!uidInputTools.includes(tool) && !rawInputTools.includes(tool)))
      ? code
      : undefined;
  const data = result.details?.structuredContent;
  let diagnostic = sourceDiagnostic(data?.diagnostic);
  if (!diagnostic) {
    let message = data?.errorMessage;
    if (typeof message !== 'string' || !message.trim()) {
      const blocks = result.details?.rawContent ?? result.content;
      message = Array.isArray(blocks)
        ? blocks
            .filter(
              part => part?.type === 'text' && typeof part.text === 'string',
            )
            .map(part => part.text)
            .join('\n')
        : undefined;
    }
    diagnostic = {
      stage: 'tool',
      message: formatThrownError(
        message ||
          'Failure reason unavailable; the call returned no error diagnostic.',
      ),
    };
  }
  let message = `${tool} (${diagnostic.stage}): ${diagnostic.message}`;
  if (hint) {
    message += `\nHint: ${hint}`;
  }
  return {code: confirmedCode, text: message, diagnostic};
}

export class BrowserSessionPool {
  #config;
  #version;
  #sdk;
  #catalog;
  #options;
  #tools;
  #pageReferences = new Set();
  #entries = new Map();
  #retired = new Set();
  #retiring = new Map();
  #operations = new Set();
  #closed = false;
  #closing;

  constructor({serverConfig, expectedVersion, tools, sdk = native}) {
    this.#options = actorOptions(serverConfig);
    this.#config = {
      ...this.#options.config,
      env: {
        ...this.#options.config.env,
        CHROME_DEVTOOLS_MCP_NATIVE_TRANSPORT: 'omp-stdio',
      },
      envLiteralKeys: [
        ...(this.#options.config.envLiteralKeys ?? []),
        'CHROME_DEVTOOLS_MCP_NATIVE_TRANSPORT',
      ],
    };
    this.#version = expectedVersion;
    this.#sdk = sdk;
    this.#catalog = tools;
    this.#tools = new Map(tools.map(tool => [tool.name, tool]));
    for (const tool of tools) {
      const properties = tool.inputSchema.properties;
      if ('pageId' in properties || 'serviceWorkerId' in properties) {
        this.#pageReferences.add(tool.name);
      }
    }
  }

  async #verify(connection, signal) {
    const runtime = setupValue(
      await this.#sdk.callTool(connection, 'get_server_version', {}, {signal}),
    );
    if (
      runtime.buildKind !== 'release' ||
      ['upstreamVersion', 'pluginVersion', 'sourceCommit'].some(
        key => runtime[key] !== this.#version[key],
      )
    ) {
      fail('BROWSER_VERSION_MISMATCH');
    }
  }

  #result(result, entry, callContext, toolName) {
    if (
      callContext.generationBound &&
      (result.isError === true || result.details?.isError === true)
    ) {
      // Диагностика выделена сервером; остальные поля и SDK-блоки недоверенны.
      const failure = safeFailure(
        toolName,
        result.details?.structuredContent?.errorCode,
        poolFailures.has(result),
        result,
      );
      const created = result.details?.structuredContent?.createdPage;
      const reconnected =
        result.details?.structuredContent?.reconnected === true;
      const operation = result.details?.structuredContent?.tabOperation;
      let tabOperation;
      if (
        (toolName === 'open_tab_pair' || toolName === 'switch_tab') &&
        !poolFailures.has(result) &&
        failure.code !== 'BROWSER_CALL_UNCERTAIN' &&
        !reconnected &&
        object(operation) &&
        operation.status === 'uncertain' &&
        Array.isArray(operation.survivingPageIds) &&
        operation.survivingPageIds.length <= 2 &&
        operation.survivingPageIds.every(
          id => Number.isSafeInteger(id) && id > 0,
        ) &&
        Number.isSafeInteger(operation.unresolvedMarkers) &&
        operation.unresolvedMarkers >= 0 &&
        operation.unresolvedMarkers <= 2
      ) {
        tabOperation = {
          status: 'uncertain',
          survivingPageIds: operation.survivingPageIds,
          unresolvedMarkers: operation.unresolvedMarkers,
        };
      }
      let createdPage;
      if (
        toolName === 'new_page' &&
        !poolFailures.has(result) &&
        failure.code !== 'BROWSER_CALL_UNCERTAIN' &&
        !reconnected &&
        object(created) &&
        Number.isSafeInteger(created.id) &&
        created.id >= 0 &&
        typeof created.targetId === 'string' &&
        created.targetId.length > 0 &&
        !/[\s\x00-\x1f\x7f]/.test(created.targetId)
      ) {
        createdPage = {id: created.id, targetId: created.targetId};
      }
      result = {
        isError: true,
        content: [
          {
            type: 'text',
            text:
              failure.text +
              (tabOperation ? '\n' + JSON.stringify({tabOperation}) : '') +
              (createdPage
                ? `\nCreated page: pageId=${createdPage.id} targetId=${createdPage.targetId}`
                : ''),
          },
        ],
        details: {
          isError: true,
          structuredContent: {
            ...(failure.code ? {errorCode: failure.code} : {}),
            errorMessage: failure.text,
            diagnostic: failure.diagnostic,
            ...(reconnected ? {reconnected: true} : {}),
            ...(createdPage ? {createdPage} : {}),
            ...(tabOperation ? {tabOperation} : {}),
          },
        },
      };
    }
    const structured = result.details?.structuredContent;
    let content = result.content;
    const raw = result.details?.rawContent;
    if (object(structured) && Array.isArray(raw)) {
      // Хвост SDK отличаем по происхождению блоков, а не по тексту страницы.
      let blocks = 0;
      let text = false;
      let firstImage = false;
      for (const part of raw) {
        const image =
          part.type === 'image' ||
          (part.type === 'resource' &&
            part.resource.blob !== undefined &&
            !part.resource.text &&
            ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(
              part.resource.mimeType,
            ));
        if (image) {
          if (!blocks && !text) {
            firstImage = true;
          }
          blocks += 1 + (text ? 1 : 0);
          text = false;
        } else if (part.type === 'text') {
          text ||= part.text.length > 0;
        } else if (['audio', 'resource', 'resource_link'].includes(part.type)) {
          text = true;
        }
      }
      blocks = Math.max(1, blocks + (text ? 1 : 0));
      if (result.isError && firstImage) {
        blocks++;
      }
      const last = content.at(-1);
      if (
        content.length === blocks + 1 &&
        last?.type === 'text' &&
        last.text ===
          '```json\n' + JSON.stringify(structured, null, 2) + '\n```'
      ) {
        content = content.slice(0, -1);
      }
    }
    return {
      ...result,
      content,
      details: {
        ...result.details,
        structuredContent: {
          ...structured,
          agentBrowser: {
            ...(entry ? {generation: entry.generation} : {}),
            structured: this.#options.structured,
            background: this.#options.background,
            ...(callContext.tools ? {tools: callContext.tools} : {}),
          },
        },
      },
    };
  }

  #invalidate(entry, reason = new Error('BROWSER_BOOTSTRAP_FAILED')) {
    if (entry.alive) {
      entry.alive = false;
      entry.listed = false;
      entry.generation = randomUUID();
      entry.retirement = Promise.withResolvers();
      this.#retiring.set(entry.id, entry.retirement.promise);
      void entry.retirement.promise.catch(() => {});
      if (this.#entries.get(entry.id) === entry) {
        this.#entries.delete(entry.id);
      }
      this.#retired.add(entry);
      // Отменяем запросы поколения, а не общий bootstrap по отмене одного ожидающего.
      entry.controller.abort(reason);
    }
    this.#closeRetired(entry);
  }

  #closeRetired(entry) {
    if (
      entry.refs ||
      !entry.setupSettled ||
      !entry.bootstrapSettled ||
      entry.closingStarted
    ) {
      return;
    }
    entry.closingStarted = true;
    entry.closing = (async () => {
      try {
        if (entry.connection) {
          await this.#sdk.disconnectServer(entry.connection);
        }
      } catch {
        entry.retirement.reject(
          Object.assign(new Error('BROWSER_BOOTSTRAP_FAILED'), {
            code: 'BROWSER_BOOTSTRAP_FAILED',
          }),
        );
        return;
      } finally {
        this.#retired.delete(entry);
      }
      if (this.#retiring.get(entry.id) === entry.retirement.promise) {
        this.#retiring.delete(entry.id);
      }
      entry.retirement.resolve();
    })();
    // Transport teardown cannot replay or replace an already-settled caller result.
    void entry.closing.catch(() => {});
  }

  async #initialize(entry) {
    try {
      const connection = await this.#sdk.connectToServer(
        'chrome-devtools',
        this.#config,
        {
          live: true,
          idleMs: 0,
          signal: entry.controller.signal,
          // Потеря upstream или вложения обнуляет допуск; неоднозначный вызов не повторяем.
          onStatus: status => {
            if (
              status.state === 'failed' ||
              (entry.ready && status.state === 'idle')
            ) {
              this.#invalidate(entry);
            }
          },
          onReattach: () => this.#invalidate(entry),
        },
      );
      entry.connection = connection;
      const onClose = connection.transport.onClose;
      connection.transport.onClose = () => {
        try {
          onClose?.();
        } finally {
          this.#invalidate(entry);
        }
      };
      entry.controller.signal.throwIfAborted();
      const tools = await this.#sdk.listTools(connection, {
        signal: entry.controller.signal,
      });
      entry.controller.signal.throwIfAborted();
      try {
        if (!isDeepStrictEqual(publicTools(tools), this.#catalog)) {
          fail('BROWSER_CATALOG_MISMATCH');
        }
      } catch {
        fail('BROWSER_CATALOG_MISMATCH');
      }
      entry.tools = new Map(tools.map(tool => [tool.name, tool]));
      await this.#verify(connection, entry.controller.signal);
      if (!entry.alive || !connection.transport.connected) {
        fail('BROWSER_BOOTSTRAP_FAILED');
      }
      entry.ready = true;
    } catch (error) {
      this.#invalidate(entry, error);
      throw error;
    } finally {
      entry.setupSettled = true;
      if (!entry.alive) {
        this.#closeRetired(entry);
      }
    }
  }

  async #bootstrap(entry) {
    entry.bootstrapSettled = false;
    try {
      const result = setupValue(
        await this.#sdk.callTool(
          entry.connection,
          'tab_session',
          {
            action: 'bootstrap',
            client: 'omp',
            conversationId: entry.id,
          },
          {signal: entry.controller.signal},
        ),
        true,
      );
      if (
        Object.keys(result).sort().join(',') !== 'sessionId,status' ||
        !['created', 'existing', 'resumed'].includes(result.status) ||
        typeof result.sessionId !== 'string' ||
        !result.sessionId ||
        !entry.alive ||
        !entry.connection.transport.connected
      ) {
        fail('BROWSER_BOOTSTRAP_FAILED');
      }
    } catch (error) {
      const reason = setupFailures.has(error)
        ? error
        : Object.assign(new Error('BROWSER_BOOTSTRAP_FAILED'), {
            code: 'BROWSER_BOOTSTRAP_FAILED',
          });
      setupFailures.add(reason);
      this.#invalidate(entry, reason);
      throw reason;
    } finally {
      entry.bootstrapSettled = true;
      if (!entry.alive) {
        this.#closeRetired(entry);
      }
    }
  }

  async #acquire(id, signal) {
    for (;;) {
      signal?.throwIfAborted();
      const retirement = this.#retiring.get(id);
      if (retirement) {
        await untilAborted(signal, retirement);
        continue;
      }
      let entry = this.#entries.get(id);
      if (
        entry &&
        (!entry.alive ||
          (entry.connection && !entry.connection.transport.connected))
      ) {
        this.#invalidate(entry);
        continue;
      }
      if (!entry) {
        entry = {
          id,
          controller: new AbortController(),
          generation: randomUUID(),
          alive: true,
          ready: false,
          listed: false,
          refs: 0,
          setupSettled: false,
          bootstrapSettled: true,
        };
        this.#entries.set(id, entry);
        entry.pending = this.#initialize(entry);
      }
      entry.refs++;
      return entry;
    }
  }

  execute(conversationId, toolName, params, callContext) {
    callContext = {
      ...callContext,
      generationBound:
        object(params) && Object.hasOwn(params, 'browserGeneration'),
    };
    if (callContext.signal?.aborted) {
      return Promise.reject(callContext.signal.reason);
    }
    const previous = this.#entries.get(conversationId);
    const rejected = code =>
      Promise.resolve(
        this.#result(failure(code), previous, callContext, toolName),
      );
    if (this.#closed) {
      return rejected('BROWSER_POOL_CLOSED');
    }
    if (typeof conversationId !== 'string' || !conversationId.trim()) {
      return rejected('BROWSER_CALLER_ID_UNAVAILABLE');
    }
    if (
      toolName === 'tab_session' &&
      (!object(params) ||
        Object.keys(params).length !== 1 ||
        params.action !== 'info')
    ) {
      return rejected('INVALID_TAB_SESSION_ACTION');
    }
    const tool = this.#tools.get(toolName);
    if (!tool) {
      return rejected('INVALID_BROWSER_TOOL');
    }
    if (!object(params)) {
      return rejected('INVALID_BROWSER_ARGUMENTS');
    }
    let generation;
    if (toolName === 'delete_cookies') {
      try {
        params = cookieSnapshot(params);
      } catch {
        return rejected('INVALID_BROWSER_ARGUMENTS');
      }
    }
    if (Object.hasOwn(params, 'browserGeneration')) {
      const {browserGeneration, ...outbound} = params;
      if (typeof browserGeneration !== 'string' || !browserGeneration) {
        return rejected('INVALID_BROWSER_ARGUMENTS');
      }
      generation = browserGeneration;
      params =
        toolName === 'delete_cookies' ? Object.freeze(outbound) : outbound;
      if (
        !previous?.alive ||
        !previous.connection?.transport.connected ||
        generation !== previous.generation
      ) {
        return rejected('BROWSER_GENERATION_MISMATCH');
      }
    }
    if (
      (toolName === 'delete_cookies' && !validCookieDeletion(params)) ||
      !isJsonSchemaValueValid(tool.inputSchema, params)
    ) {
      return rejected('INVALID_BROWSER_ARGUMENTS');
    }
    const admission =
      previous?.ready &&
      previous.alive &&
      previous.listed &&
      previous.connection?.transport.connected
        ? {entry: previous, generation: previous.generation}
        : undefined;
    const operation = this.#execute(
      conversationId,
      toolName,
      params,
      callContext,
      admission,
      generation,
    );
    this.#operations.add(operation);
    void operation
      .finally(() => this.#operations.delete(operation))
      .catch(() => {});
    return operation;
  }

  async #execute(id, toolName, params, callContext, admission, generation) {
    let entry;
    let callStarted = false;
    const resultFor = result =>
      this.#result(result, entry, callContext, toolName);
    try {
      callContext.signal?.throwIfAborted();
      entry = await this.#acquire(id, callContext.signal);
      const signal = callContext.signal
        ? AbortSignal.any([callContext.signal, entry.controller.signal])
        : entry.controller.signal;
      await untilAborted(signal, entry.pending);
      signal.throwIfAborted();
      if (toolName !== 'get_server_version') {
        entry.bootstrap ??= this.#bootstrap(entry);
        await untilAborted(signal, entry.bootstrap);
      }
      signal.throwIfAborted();
      if (generation !== undefined && generation !== entry.generation) {
        return resultFor(failure('BROWSER_GENERATION_MISMATCH'));
      }
      if (
        this.#pageReferences.has(toolName) &&
        (admission?.entry !== entry ||
          admission.generation !== entry.generation ||
          !entry.listed)
      ) {
        return resultFor(failure('TAB_LIST_REQUIRED'));
      }
      if (toolName === 'delete_cookies' && params.selection.kind === 'all') {
        if (callContext.ctx?.sessionManager.getSessionId() !== id) {
          return resultFor(failure('BROWSER_CALLER_ID_UNAVAILABLE'));
        }
        const denied = await confirmCookieDeletion(params, callContext, signal);
        signal.throwIfAborted();
        if (denied) {
          return resultFor(failure(denied));
        }
        if (callContext.ctx.sessionManager.getSessionId() !== id) {
          return resultFor(failure('BROWSER_CALLER_ID_UNAVAILABLE'));
        }
        if (!callContext.canConfirmCookieDeletion?.()) {
          return resultFor(failure('INVALID_BROWSER_TOOL'));
        }
        if (
          !entry.alive ||
          !entry.connection.transport.connected ||
          admission?.entry !== entry ||
          admission.generation !== entry.generation ||
          !entry.listed
        ) {
          return resultFor(failure('TAB_LIST_REQUIRED'));
        }
      }
      // Без reconnect callback неопределённая мутация не отправляется повторно.
      const bridge = new this.#sdk.MCPTool(
        entry.connection,
        entry.tools.get(toolName),
      );
      const definition = this.#sdk.customToolToDefinition(bridge);
      const sentGeneration = entry.generation;
      callStarted = true;
      const result = await definition.execute(
        callContext.toolCallId,
        toolName === 'tab_session'
          ? {action: 'info', includeResumeToken: false}
          : params,
        signal,
        callContext.onUpdate,
        callContext.ctx,
      );
      if (
        !entry.alive ||
        !entry.connection.transport.connected ||
        (result.isError && !result.details?.rawContent)
      ) {
        this.#invalidate(entry);
        result.details = {
          ...result.details,
          structuredContent: {
            ...result.details?.structuredContent,
            errorCode: 'BROWSER_CALL_UNCERTAIN',
          },
        };
      }
      if (
        result.isError &&
        result.details?.structuredContent?.errorCode === 'TAB_LIST_REQUIRED'
      ) {
        entry.listed = false;
        entry.generation = randomUUID();
      }
      if (
        toolName === 'list_pages' &&
        !result.isError &&
        sentGeneration === entry.generation &&
        entry.alive &&
        entry.connection.transport.connected
      ) {
        entry.listed = true;
      }
      return resultFor(result);
    } catch (error) {
      callContext.signal?.throwIfAborted();
      if (callStarted) {
        // Отправленная мутация неоднозначна и при ещё открытом транспорте.
        if (!entry.alive || !entry.connection.transport.connected) {
          this.#invalidate(entry);
        }
        return resultFor(
          failure('BROWSER_CALL_UNCERTAIN', 'bridge', formatThrownError(error)),
        );
      }
      const reason = entry?.controller.signal.aborted
        ? entry.controller.signal.reason
        : error;
      return resultFor(
        failure(
          setupFailures.has(reason) && setupCodes.has(reason.code)
            ? reason.code
            : 'BROWSER_BOOTSTRAP_FAILED',
          'setup',
          setupFailures.has(reason)
            ? setupDiagnostics.get(reason)
            : formatThrownError(reason),
        ),
      );
    } finally {
      if (entry) {
        entry.refs--;
        if (!entry.alive) {
          this.#closeRetired(entry);
        }
      }
    }
  }

  close() {
    if (this.#closing) {
      return this.#closing;
    }
    this.#closed = true;
    this.#closing = (async () => {
      await Promise.allSettled([...this.#operations]);
      const entries = new Set([...this.#entries.values(), ...this.#retired]);
      for (const entry of entries) {
        this.#invalidate(entry);
      }
      await Promise.allSettled(
        [...entries].flatMap(entry => [entry.pending, entry.bootstrap]),
      );
      await Promise.allSettled([...entries].map(entry => entry.closing));
    })();
    return this.#closing;
  }
}
