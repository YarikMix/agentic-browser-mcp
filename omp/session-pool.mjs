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
import {
  launchEnvironment,
  parseLaunchOptions,
  readManagedLauncher,
  validateLaunchOptions,
} from './launch-options.mjs';
import {
  formatThrownError,
  ownData,
  selectDiagnostic,
  selectClickDiagnostic,
  selectNavigationDiagnostic,
} from './scenario.mjs';

export {validateLaunchOptions} from './launch-options.mjs';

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
    const message = bootstrap
      ? undefined
      : selectDiagnostic(result.structuredContent, result.content, 'setup')
          .message;
    fail(setupCodes.has(code) ? code : 'BROWSER_BOOTSTRAP_FAILED', message);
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
  const stateDir = path.join(home, '.local/share/agentic-browser-omp');
  return {
    stateDir,
    launcher: path.join(stateDir, 'run.sh'),
    profile: path.join(stateDir, 'omp-browser.json'),
  };
}

/** Общий разбор ограничений без изменения сохранённого профиля. */
export function actorOptions(profile) {
  const {effective} = parseLaunchOptions(
    profile.args.slice(1),
    profile.env,
    profile.timeout,
  );
  const explicit = effective.has('experimentalStructuredContent');
  return {
    config: explicit
      ? profile
      : {
          ...profile,
          args: [
            profile.args[0],
            '--experimentalStructuredContent=true',
            ...profile.args.slice(1),
          ],
        },
    structured: effective.get('experimentalStructuredContent') ?? true,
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
    if (!(await readManagedLauncher(files.launcher))) {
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

const tabPairStages = [
  'create',
  'bind',
  'verify',
  'navigate-first',
  'check-first',
  'navigate-second',
  'check-second',
  'finish',
];

// Независимый wire-фильтр: только собственные data-поля, без прав и решений пары.
function tabData(value, key) {
  if (!object(value) && !Array.isArray(value)) {
    return undefined;
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value')
      ? descriptor.value
      : undefined;
  } catch {
    return undefined;
  }
}

const tabChoice =
  (...values) =>
  value =>
    values.includes(value) ? value : undefined;
const tabInteger =
  (maximum, minimum = 0) =>
  value =>
    Number.isInteger(value) && value >= minimum && value <= maximum
      ? value
      : undefined;
const tabBoolean = value => (typeof value === 'boolean' ? value : undefined);
const tabFact = tabChoice(true, false, 'unknown');
const tabTime = tabInteger(2147483647);
const tabCount = tabInteger(255);
const tabOrder = tabInteger(255, 1);
const tabStage = tabChoice(
  'setup',
  'availability',
  'validation',
  'queue',
  'connection',
  'admission',
  'execution',
  'eligibility',
  'ownership',
  'revision',
  'bridge',
  'create',
  'bind',
  'source',
  'liveness',
  'origin',
  'document',
  'navigate-first',
  'check-first',
  'navigate-second',
  'check-second',
  'observe',
  'arm',
  'dispatch',
  'visibility',
  'verify',
  'cleanup',
  'release',
  'response',
);
const tabReason = tabChoice(
  'unknown',
  'invalid-arguments',
  'unavailable',
  'connection-failed',
  'admission-denied',
  'ownership-denied',
  'revision-changed',
  'pair-unavailable',
  'target-unavailable',
  'dialog',
  'origin-changed',
  'document-changed',
  'context-lost',
  'initial-visibility',
  'untrusted-event',
  'early-event',
  'unexpected-transition',
  'visibility-timeout',
  'cancelled',
  'deadline',
  'bridge-incompatible',
  'bridge-identity',
  'bridge-unavailable',
  'invalid-response',
  'api-failed',
  'window-changed',
  'window-focused',
  'window-minimized',
  'membership-changed',
  'active-mismatch',
  'external-activation',
  'external-created',
  'external-removed',
  'external-attached',
  'external-detached',
  'external-moved',
  'external-replaced',
  'external-loading',
  'external-discarded',
  'external-focus',
  'external-window-removed',
  'external-minimized',
  'activation-unconfirmed',
  'marker-changed',
  'wrong-source',
  'cleanup-failed',
);
const tabBridgeStage = tabChoice(
  'preflight',
  'open-browser-session',
  'create-hidden-control',
  'inspect-hidden-control',
  'attach-hidden-control',
  'wait-hidden-control',
  'evaluate-hidden-control',
  'validate-hidden-control',
  'create',
  'activate',
  'verify',
  'discard',
  'finish',
  'bind-marker',
  'inspect-pair',
);
const tabActive = tabChoice('first', 'second', 'other', 'unknown');
const tabState = tabChoice('visible', 'hidden', 'unknown');
const tabSample = tabChoice('prepare', 'initial', 'arm', 'confirm', 'dispose');

function tabRecord(required, optional = {}) {
  const requiredFields = Object.entries(required);
  const optionalFields = Object.entries(optional);
  return value => {
    if (!object(value)) {
      return undefined;
    }
    const result = {};
    for (const [key, select] of requiredFields) {
      const field = select(tabData(value, key));
      if (field === undefined) {
        return undefined;
      }
      result[key] = field;
    }
    for (const [key, select] of optionalFields) {
      const field = select(tabData(value, key));
      if (field !== undefined) {
        result[key] = field;
      }
    }
    return result;
  };
}

function tabArray(limit, select) {
  return value => {
    const length = tabData(value, 'length');
    if (
      !Array.isArray(value) ||
      !Number.isInteger(length) ||
      length < 0 ||
      length > limit
    ) {
      return undefined;
    }
    const result = [];
    for (let index = 0; index < length; index++) {
      const item = select(tabData(value, String(index)));
      if (item === undefined) {
        return undefined;
      }
      result.push(item);
    }
    return result;
  };
}

const tabSnapshotFields = {
  tabCount,
  firstPresent: tabBoolean,
  secondPresent: tabBoolean,
  focused: tabBoolean,
  minimized: tabBoolean,
};
const tabCheck = tabRecord({value: tabBoolean, stage: tabStage, atMs: tabTime});
const tabSideChecks = tabRecord(
  {},
  {live: tabCheck, origin: tabCheck, document: tabCheck},
);
const tabNavigation = tabRecord({
  state: tabChoice('started', 'dom-ready'),
  atMs: tabTime,
  limitMs: tabTime,
});
const tabVisibilityRecord = tabRecord(
  {
    initial: tabState,
    expected: tabState,
    current: tabState,
    armed: tabBoolean,
    confirmed: tabBoolean,
    count: tabCount,
    events: tabArray(
      16,
      tabRecord({
        order: tabOrder,
        state: tabState,
        trusted: tabBoolean,
        armed: tabBoolean,
      }),
    ),
    truncated: tabBoolean,
  },
  {
    reason: tabReason,
    lostAt: tabSample,
    sampledAt: tabSample,
    receiptOrder: tabOrder,
  },
);
function tabVisibility(value) {
  const result = tabVisibilityRecord(value);
  if (!result) {
    return undefined;
  }
  let previous = 0;
  for (const event of result.events) {
    if (event.order <= previous || event.order > result.count) {
      return undefined;
    }
    previous = event.order;
  }
  return result;
}
const tabBridgeRecord = tabRecord(
  {stage: tabBridgeStage},
  {
    method: tabChoice('create', 'activate', 'verify', 'discard', 'finish'),
    chromeCall: tabFact,
    effect: tabFact,
    reason: tabReason,
    snapshot: tabRecord({active: tabActive}, tabSnapshotFields),
    events: tabArray(
      16,
      tabRecord({
        scope: tabChoice('markers', 'pair'),
        type: tabChoice(
          'activated',
          'created',
          'removed',
          'attached',
          'detached',
          'moved',
          'replaced',
          'loading',
          'discarded',
          'focus',
          'window-removed',
          'minimized',
        ),
        side: tabActive,
        order: tabOrder,
        afterDispatch: tabBoolean,
      }),
    ),
    eventsTruncated: tabBoolean,
  },
);
function tabBridge(value) {
  const result = tabBridgeRecord(value);
  if (
    !result ||
    (result.effect === true && result.chromeCall === false) ||
    (['verify', 'finish'].includes(result.method) &&
      (result.chromeCall === true || result.effect === true))
  ) {
    return undefined;
  }
  const orders = {markers: 0, pair: 0};
  for (const event of result.events ?? []) {
    if (event.order <= orders[event.scope]) {
      return undefined;
    }
    orders[event.scope] = event.order;
  }
  return result;
}
const tabReport = tabRecord(
  {
    operation: tabChoice('open', 'switch'),
    status: tabChoice('refused', 'uncertain'),
    stage: tabStage,
    reason: tabReason,
  },
  {
    lastPassed: tabStage,
    pair: tabChoice('preserved', 'invalidated', 'not-created', 'unknown'),
    dispatch: tabFact,
    chromeCall: tabFact,
    effect: tabFact,
    expected: tabRecord({active: tabActive, first: tabState, second: tabState}),
    observed: tabRecord(
      {active: tabActive, stage: tabStage, atMs: tabTime},
      tabSnapshotFields,
    ),
    checks: tabRecord(
      {},
      {
        first: tabSideChecks,
        second: tabSideChecks,
        ownership: tabCheck,
        revision: tabCheck,
      },
    ),
    navigation: tabRecord({}, {first: tabNavigation, second: tabNavigation}),
    visibility: tabRecord({}, {first: tabVisibility, second: tabVisibility}),
    bridge: tabBridge,
    elapsedMs: tabTime,
    limitMs: tabTime,
    phases: tabArray(
      32,
      tabRecord(
        {stage: tabStage, atMs: tabTime, durationMs: tabTime},
        {bridgeStage: tabBridgeStage},
      ),
    ),
    cleanup: tabRecord({
      count: tabCount,
      errors: tabArray(
        30,
        tabRecord({
          kind: tabChoice(
            'observer',
            'marker',
            'bridge',
            'release',
            'snapshot',
          ),
          type: tabChoice(
            'error',
            'type',
            'range',
            'syntax',
            'aggregate',
            'unknown',
          ),
          count: tabInteger(255, 1),
        }),
      ),
    }),
    remaining: tabRecord({pages: tabInteger(2), markers: tabInteger(2)}),
    truncated: tabBoolean,
  },
);

function selectTabDiagnostic(tool, result, code, reconnected, current) {
  const operation = {open_tab_pair: 'open', switch_tab: 'switch'}[tool];
  if (!operation) {
    return undefined;
  }
  if (
    poolFailures.has(result) ||
    code === 'BROWSER_CALL_UNCERTAIN' ||
    reconnected ||
    !current
  ) {
    let stage = 'admission';
    let reason = 'admission-denied';
    let status = 'refused';
    if (reconnected || !current) {
      stage = 'connection';
      reason = 'connection-failed';
      status = 'uncertain';
    } else if (code === 'BROWSER_CALL_UNCERTAIN') {
      stage = 'execution';
      reason = 'unknown';
      status = 'uncertain';
    } else if (code === 'INVALID_BROWSER_ARGUMENTS') {
      stage = 'validation';
      reason = 'invalid-arguments';
    } else if (setupCodes.has(code)) {
      stage = 'setup';
      reason = 'unavailable';
    } else if (code === 'BROWSER_POOL_CLOSED') {
      stage = 'availability';
      reason = 'unavailable';
    }
    return {operation, status, stage, reason};
  }
  const report = tabReport(
    tabData(
      tabData(tabData(result, 'details'), 'structuredContent'),
      'tabDiagnostic',
    ),
  );
  return report?.operation === operation ? report : undefined;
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
  const diagnostic = selectDiagnostic(
    data,
    result.details?.rawContent ?? result.content,
    'tool',
  );
  let message = `${tool} (${diagnostic.stage}): ${diagnostic.message}`;
  if (hint) {
    message += `\nHint: ${hint}`;
  }
  return {code: confirmedCode, text: message, diagnostic};
}

function navigationDataCopy(value) {
  const copy = {};
  if (!object(value)) {
    return copy;
  }
  for (const key of Object.keys(value)) {
    if (key === 'navigationDiagnostic' || key === 'clickDiagnostic') {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor && Object.hasOwn(descriptor, 'value')) {
      Object.defineProperty(copy, key, {
        value: descriptor.value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  return copy;
}

// Убираем только точную служебную секцию из проверенного structured источника
function navigationContent(content, sections) {
  if (!Array.isArray(content) || !sections.length) {
    return content;
  }
  return content.map(part => {
    let text = ownData(part, 'text');
    if (ownData(part, 'type') !== 'text' || typeof text !== 'string') {
      return part;
    }
    for (const section of sections) {
      if (section.primary) {
        const suffix =
          typeof section.errorMessage === 'string' && section.errorMessage
            ? '\n' + section.errorMessage
            : '';
        const ending = section.text + suffix;
        if (text === ending) {
          text = suffix.slice(1);
        } else if (text.endsWith('\n' + ending)) {
          text = text.slice(0, -ending.length - 1) + suffix;
        }
      } else if (text === section.text) {
        text = '';
      } else if (text.startsWith(section.text + '\n')) {
        text = text.slice(section.text.length + 1);
      } else if (text.endsWith('\n' + section.text)) {
        text = text.slice(0, -section.text.length - 1);
      } else {
        text = text.replace('\n' + section.text + '\n', '\n');
      }
    }
    if (text === ownData(part, 'text')) {
      return part;
    }
    return {...part, text};
  });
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
    const env = {
      ...launchEnvironment(this.#options.config.env),
      CHROME_DEVTOOLS_MCP_NATIVE_TRANSPORT: 'omp-stdio',
    };
    this.#config = {
      ...this.#options.config,
      env,
      envPolicy: 'literal',
      envLiteralKeys: Object.keys(env),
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

  #result(result, entry, callContext, toolName, tabCurrent = true) {
    const localFailure = poolFailures.has(result);
    const original = ownData(ownData(result, 'details'), 'structuredContent');
    const reconnected = ownData(original, 'reconnected') === true;
    const current =
      tabCurrent &&
      !reconnected &&
      ownData(original, 'errorCode') !== 'BROWSER_CALL_UNCERTAIN' &&
      !poolFailures.has(result);
    const navigationSource = ['new_page', 'navigate_page'].includes(toolName)
      ? selectNavigationDiagnostic(
          ownData(original, 'navigationDiagnostic'),
          toolName,
        )
      : undefined;
    const navigationSections = [];
    const clickSource = callContext.ordinaryClick
      ? selectClickDiagnostic(ownData(original, 'clickDiagnostic'))
      : undefined;
    if (clickSource) {
      navigationSections.push({
        text: JSON.stringify({clickDiagnostic: clickSource}),
      });
    }
    let clickDiagnostic = current ? clickSource : undefined;
    if (callContext.ordinaryClick && (localFailure || !current)) {
      let stage = 'admission';
      let dispatch = 'not-sent';
      const code = ownData(original, 'errorCode');
      if (!tabCurrent || reconnected) {
        stage = 'unknown';
        dispatch = 'unknown';
      } else if (code === 'BROWSER_CALL_UNCERTAIN') {
        stage = 'response';
        dispatch = 'unknown';
      } else if (code === 'INVALID_BROWSER_ARGUMENTS') {
        stage = 'validation';
      } else if (setupCodes.has(code)) {
        stage = 'setup';
      } else if (code === 'BROWSER_POOL_CLOSED') {
        stage = 'availability';
      }
      clickDiagnostic = {stage, dispatch, delivery: 'unknown'};
    }
    if (navigationSource) {
      navigationSections.push({
        primary: true,
        text: JSON.stringify({navigationDiagnostic: navigationSource}),
        errorMessage: ownData(original, 'errorMessage'),
      });
    }
    let navigationDiagnostic;
    if (['new_page', 'navigate_page'].includes(toolName) && current) {
      navigationDiagnostic = navigationSource;
      if (
        navigationDiagnostic &&
        !(result.isError === true || result.details?.isError === true) &&
        !['http-error', 'cleanup-warning'].includes(
          navigationDiagnostic.outcome,
        )
      ) {
        navigationDiagnostic = undefined;
      }
    }
    if (
      ['new_page', 'navigate_page'].includes(toolName) &&
      (localFailure || !current)
    ) {
      let stage = 'admission';
      let outcome = 'refused';
      let reason = 'unavailable';
      const code = ownData(original, 'errorCode');
      if (!tabCurrent || reconnected) {
        stage = 'connection';
        outcome = 'uncertain';
      } else if (code === 'BROWSER_CALL_UNCERTAIN') {
        stage = 'delivery';
        outcome = 'uncertain';
        reason = 'unknown';
      } else if (code === 'INVALID_BROWSER_ARGUMENTS') {
        stage = 'validation';
        reason = 'invalid-input';
      } else if (setupCodes.has(code)) {
        stage = 'setup';
      } else if (code === 'BROWSER_POOL_CLOSED') {
        stage = 'availability';
      }
      navigationDiagnostic = {
        operation: toolName,
        mode: 'unknown',
        outcome,
        stage,
        reason,
      };
    }
    const structuredCopy = navigationDataCopy(original);
    const collections = ['pages', 'extensionPages'];
    const idCounts = new Map();
    const targetCounts = new Map();
    for (const collection of collections) {
      const rows = ownData(original, collection);
      if (!Array.isArray(rows)) {
        continue;
      }
      for (let index = 0; index < rows.length; index++) {
        const row = ownData(rows, String(index));
        const id = ownData(row, 'id');
        const target = ownData(row, 'targetId');
        idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
        targetCounts.set(target, (targetCounts.get(target) ?? 0) + 1);
      }
    }
    const lateLines = [];
    for (const collection of collections) {
      const pages = ownData(original, collection);
      if (!Array.isArray(pages)) {
        continue;
      }
      structuredCopy[collection] = [];
      for (let index = 0; index < pages.length; index++) {
        const row = ownData(pages, String(index));
        const copy = navigationDataCopy(row);
        const id = ownData(row, 'id');
        const targetId = ownData(row, 'targetId');
        const owner = ownData(row, 'ownership');
        if (object(owner)) {
          copy.ownership = navigationDataCopy(owner);
        }
        const minimal =
          !this.#options.structured &&
          object(row) &&
          Object.getPrototypeOf(row) === Object.prototype &&
          Reflect.ownKeys(row).every(key =>
            [
              'id',
              'targetId',
              'navigationDiagnostic',
              'clickDiagnostic',
            ].includes(key),
          );
        const mine =
          object(owner) &&
          Object.getPrototypeOf(owner) === Object.prototype &&
          ownData(owner, 'state') === 'self' &&
          (!Object.hasOwn(owner, 'ownerSessionId') ||
            (typeof ownData(owner, 'ownerSessionId') === 'string' &&
              ownData(owner, 'ownerSessionId') === entry?.sessionId));
        const click =
          toolName === 'list_pages'
            ? selectClickDiagnostic(ownData(row, 'clickDiagnostic'), {
                allowLate: true,
              })
            : undefined;
        const validIdentity =
          Number.isSafeInteger(id) &&
          id >= 0 &&
          typeof targetId === 'string' &&
          targetId.length > 0 &&
          !/[\s\x00-\x1f\x7f]/.test(targetId);
        if (click?.late && validIdentity) {
          navigationSections.push({
            text:
              `Click diagnostic for pageId=${id} targetId=${targetId}\n` +
              JSON.stringify({clickDiagnostic: click}),
          });
          if (
            current &&
            callContext.explicitMine &&
            result.isError !== true &&
            result.details?.isError !== true &&
            (minimal ||
              (object(row) &&
                Object.getPrototypeOf(row) === Object.prototype &&
                mine)) &&
            idCounts.get(id) === 1 &&
            targetCounts.get(targetId) === 1
          ) {
            copy.clickDiagnostic = click;
            lateLines.push(
              `Click diagnostic for pageId=${id} targetId=${targetId}`,
              JSON.stringify({clickDiagnostic: click}),
            );
          }
        }
        const candidate = ownData(row, 'navigationDiagnostic');
        const report =
          toolName === 'list_pages'
            ? selectNavigationDiagnostic(
                candidate,
                ownData(candidate, 'operation'),
                true,
              )
            : undefined;
        if (
          report?.late &&
          Number.isSafeInteger(id) &&
          id >= 0 &&
          typeof targetId === 'string' &&
          targetId.length > 0 &&
          !/[\s\x00-\x1f\x7f]/.test(targetId)
        ) {
          navigationSections.push({
            text:
              `Navigation diagnostic for pageId=${id} targetId=${targetId}\n` +
              JSON.stringify({navigationDiagnostic: report}),
          });
        }
        if (
          current &&
          toolName === 'list_pages' &&
          callContext.explicitMine &&
          result.isError !== true &&
          result.details?.isError !== true &&
          (minimal ||
            (object(row) &&
              Object.getPrototypeOf(row) === Object.prototype &&
              mine)) &&
          Number.isSafeInteger(id) &&
          id >= 0 &&
          typeof targetId === 'string' &&
          targetId.length > 0 &&
          !/[\s\x00-\x1f\x7f]/.test(targetId)
        ) {
          if (report?.late) {
            copy.navigationDiagnostic = report;
            lateLines.push(
              `Navigation diagnostic for pageId=${id} targetId=${targetId}`,
              JSON.stringify({navigationDiagnostic: report}),
            );
          }
        }
        structuredCopy[collection].push(copy);
      }
    }
    const rawContent = ownData(result.details, 'rawContent');
    let incomingContent = result.content;
    // SDK добавляет ровно один JSON-слот после своих raw-блоков, не читаем getters
    if (object(original) && Array.isArray(rawContent)) {
      let blocks = 0;
      let hasText = false;
      let firstImage = false;
      for (const part of rawContent) {
        const type = ownData(part, 'type');
        const resource = ownData(part, 'resource');
        const image =
          type === 'image' ||
          (type === 'resource' &&
            ownData(resource, 'blob') !== undefined &&
            !ownData(resource, 'text') &&
            ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(
              ownData(resource, 'mimeType'),
            ));
        if (image) {
          if (!blocks && !hasText) {
            firstImage = true;
          }
          blocks += 1 + (hasText ? 1 : 0);
          hasText = false;
        } else if (type === 'text') {
          hasText ||= Boolean(ownData(part, 'text')?.length);
        } else if (['audio', 'resource', 'resource_link'].includes(type)) {
          hasText = true;
        }
      }
      blocks = Math.max(1, blocks + (hasText ? 1 : 0));
      if (result.isError && firstImage) {
        blocks++;
      }
      const last = incomingContent?.at(-1);
      const tail = ownData(last, 'text');
      if (
        incomingContent?.length === blocks + 1 &&
        ownData(last, 'type') === 'text' &&
        typeof tail === 'string' &&
        tail.startsWith('```json\n{') &&
        tail.endsWith('\n```')
      ) {
        incomingContent = incomingContent.slice(0, -1);
      }
    }
    result = {
      ...result,
      content: navigationContent(incomingContent, navigationSections),
      details: {
        ...result.details,
        ...(rawContent
          ? {rawContent: navigationContent(rawContent, navigationSections)}
          : {}),
        structuredContent: structuredCopy,
      },
    };
    if (localFailure) {
      poolFailures.add(result);
    }
    if (
      (callContext.generationBound ||
        toolName === 'new_page' ||
        toolName === 'navigate_page' ||
        toolName === 'open_tab_pair' ||
        toolName === 'switch_tab') &&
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
      const tabDiagnostic = selectTabDiagnostic(
        toolName,
        result,
        failure.code,
        reconnected,
        tabCurrent,
      );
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
          ...(toolName === 'open_tab_pair' &&
          tabPairStages.includes(operation.stage)
            ? {stage: operation.stage}
            : {}),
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
              (tabDiagnostic ? '\n' + JSON.stringify({tabDiagnostic}) : '') +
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
            ...(tabDiagnostic ? {tabDiagnostic} : {}),
          },
        },
      };
    }
    let structured = result.details?.structuredContent;
    const omitTabDiagnostic =
      (toolName === 'open_tab_pair' || toolName === 'switch_tab') &&
      result.isError !== true &&
      result.details?.isError !== true &&
      object(structured) &&
      Object.hasOwn(structured, 'tabDiagnostic');
    let content = result.content;
    if (omitTabDiagnostic) {
      const descriptors = Object.getOwnPropertyDescriptors(structured);
      delete descriptors.tabDiagnostic;
      structured = Object.defineProperties({}, descriptors);
    }
    const navigationLines = [
      ...(navigationDiagnostic ? [JSON.stringify({navigationDiagnostic})] : []),
      ...(clickDiagnostic ? [JSON.stringify({clickDiagnostic})] : []),
      ...lateLines,
    ];
    if (navigationLines.length) {
      content = [
        ...(content ?? []),
        {type: 'text', text: navigationLines.join('\n')},
      ];
    }
    if (navigationDiagnostic) {
      structured.navigationDiagnostic = navigationDiagnostic;
    }
    if (clickDiagnostic) {
      structured.clickDiagnostic = clickDiagnostic;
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
      entry.sessionId = result.sessionId;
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
      explicitMine:
        toolName === 'list_pages' && ownData(params, 'ownership') === 'mine',
      ordinaryClick:
        toolName === 'click' &&
        !Object.hasOwn(params ?? {}, 'backgroundPopupUrl'),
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
    const resultFor = (result, tabCurrent = true) =>
      this.#result(result, entry, callContext, toolName, tabCurrent);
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
      callContext.explicitMine =
        toolName === 'list_pages' && ownData(params, 'ownership') === 'mine';
      callStarted = true;
      const result = await definition.execute(
        callContext.toolCallId,
        params,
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
      return resultFor(
        result,
        sentGeneration === entry.generation &&
          entry.alive &&
          entry.connection.transport.connected,
      );
    } catch (error) {
      callContext.signal?.throwIfAborted();
      if (callStarted) {
        // Отправленная мутация неоднозначна и при ещё открытом транспорте.
        if (!entry.alive || !entry.connection.transport.connected) {
          this.#invalidate(entry);
        }
        return resultFor(
          failure('BROWSER_CALL_UNCERTAIN', 'bridge', formatThrownError(error)),
          entry.alive && entry.connection.transport.connected,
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
