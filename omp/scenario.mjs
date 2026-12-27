/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// Сборка заменяет только этот null проверенными version и именами SDK 19.5.0.
const RELEASE = /* OMP_SCENARIO_RELEASE */ null;
const OPERATIONS = [
  'get_server_version',
  'list_pages',
  'new_page',
  'take_snapshot',
  'fill',
  'click',
  'wait_for',
  'list_network_requests',
  'list_console_messages',
  'take_screenshot',
];
const UI_ROLES = new Set([
  'RootWebArea',
  'alert',
  'status',
  'dialog',
  'alertdialog',
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'heading',
  'navigation',
  'main',
  'form',
  'menuitem',
  'option',
  'spinbutton',
]);
const SENSITIVE_CONTROLS = {
  textbox: true,
  searchbox: true,
  combobox: true,
  spinbutton: true,
  button: true,
  link: true,
  checkbox: true,
  radio: true,
  switch: true,
  menuitem: true,
  option: true,
  tab: true,
};
const METHODS = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'CONNECT',
  'TRACE',
]);
const CONSOLE_TYPES = new Set(['error', 'warn', 'warning', 'assert', 'issue']);
const EXCEPTION_CLASSES = {
  Error: true,
  EvalError: true,
  RangeError: true,
  ReferenceError: true,
  SyntaxError: true,
  TypeError: true,
  URIError: true,
  AggregateError: true,
  DOMException: true,
};
const object = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const keys = (value, allowed) =>
  object(value) && Object.keys(value).every(key => allowed.includes(key));
const pageRef = value =>
  object(value) &&
  Number.isSafeInteger(value.id) &&
  value.id >= 0 &&
  text(value.targetId) &&
  !/[\s\x00-\x1f\x7f]/.test(value.targetId);

function address(value) {
  try {
    if (!text(value)) {
      return;
    }
    const url = new URL(value);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password
    ) {
      return;
    }
    return url;
  } catch {
    return;
  }
}

function validate(plan) {
  if (
    !keys(plan, ['url', 'targetId', 'steps']) ||
    Object.hasOwn(plan, 'url') === Object.hasOwn(plan, 'targetId')
  ) {
    return;
  }
  if (Object.hasOwn(plan, 'url') ? !address(plan.url) : !text(plan.targetId)) {
    return;
  }
  if (
    !Array.isArray(plan.steps) ||
    plan.steps.length < 1 ||
    plan.steps.length > 20
  ) {
    return;
  }
  const steps = [];
  for (const step of plan.steps) {
    if (!object(step)) {
      return;
    }
    if (Object.hasOwn(step, 'wait')) {
      if (!keys(step, ['wait', 'timeout']) || !text(step.wait)) {
        return;
      }
      const timeout = step.timeout === undefined ? 5000 : step.timeout;
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30000) {
        return;
      }
      steps.push({action: 'wait', text: step.wait, timeout});
      continue;
    }
    const action = Object.hasOwn(step, 'click') ? 'click' : 'fill';
    if (!keys(step, [action]) || !Object.hasOwn(step, action)) {
      return;
    }
    const target = step[action];
    if (
      !keys(
        target,
        action === 'fill' ? ['role', 'name', 'value'] : ['role', 'name'],
      ) ||
      !text(target.role) ||
      !text(target.name)
    ) {
      return;
    }
    if (action === 'fill' && typeof target.value !== 'string') {
      return;
    }
    steps.push({
      action,
      role: target.role,
      name: target.name,
      ...(action === 'fill' ? {value: target.value} : {}),
    });
  }
  if (steps.at(-1).action !== 'wait') {
    return;
  }
  // Копия только разрешённых примитивов не даёт изменить хвост во время await.
  return {url: plan.url, targetId: plan.targetId, steps};
}

class Stop extends Error {
  constructor(status, reason, ordinary = false, diagnostic) {
    super(reason);
    this.status = status;
    this.reason = reason;
    this.ordinary = ordinary;
    this.diagnostic = diagnostic;
  }
}
const blocked = reason => {
  throw new Stop('blocked', reason);
};

function cleanDiagnostic(message) {
  return message
    .replace(
      /(?:\x1b\]|\x9d)[^\x07\x1b\x9c\r\n]*(?:\x07|\x1b\\|\x9c|(?=\r?\n|$))/g,
      '',
    )
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '');
}

function dataField(value, key, fallback) {
  const seen = new Set();
  try {
    while (
      value !== null &&
      (typeof value === 'object' || typeof value === 'function') &&
      !seen.has(value)
    ) {
      seen.add(value);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor) {
        // Встроенный DOMException хранит имя и сообщение в закрытых слотах.
        if (
          value === DOMException.prototype &&
          (key === 'name' || key === 'message')
        ) {
          return descriptor.get?.call(seen.values().next().value);
        }
        return 'value' in descriptor ? descriptor.value : fallback;
      }
      value = Object.getPrototypeOf(value);
    }
  } catch {}
  return fallback;
}

export function formatThrownError(error) {
  const seen = new Set();
  const parts = [];
  while (true) {
    if (
      error !== null &&
      (typeof error === 'object' || typeof error === 'function')
    ) {
      if (seen.has(error)) {
        parts.push('[cause cycle]');
        break;
      }
      seen.add(error);
      const name = dataField(error, 'name');
      const message = dataField(error, 'message', '[message unavailable]');
      let label = typeof name === 'string' && name ? name : 'Object';
      if (label === 'Error' || label === 'Object') {
        const constructor = dataField(error, 'constructor');
        if (typeof constructor === 'function') {
          const className = dataField(constructor, 'name');
          if (typeof className === 'string' && className) {
            label = className;
          }
        }
      }
      const primitive =
        message === null ||
        (typeof message !== 'object' && typeof message !== 'function');
      parts.push(
        `${label}: ${primitive ? String(message) : '[message unavailable]'}`,
      );
      const cause = dataField(error, 'cause');
      if (cause === undefined) {
        break;
      }
      error = cause;
    } else {
      parts.push(String(error));
      break;
    }
  }
  return cleanDiagnostic(parts.join('\nCause: '));
}

export function selectDiagnostic(data, content, defaultStage) {
  let stage = defaultStage;
  const source = dataField(data, 'diagnostic');
  const sourceStage = dataField(source, 'stage');
  const sourceMessage = dataField(source, 'message');
  let message;
  if (typeof sourceMessage === 'string' && sourceMessage.trim()) {
    message = sourceMessage;
    if (
      typeof sourceStage === 'string' &&
      /^[a-z][a-z0-9_-]{0,63}$/.test(sourceStage)
    ) {
      stage = sourceStage;
    }
  }
  const errorMessage = dataField(data, 'errorMessage');
  if (!message && typeof errorMessage === 'string' && errorMessage.trim()) {
    message = errorMessage;
  }
  if (!message) {
    if (typeof content === 'string' && content.trim()) {
      message = content;
    } else if (Array.isArray(content)) {
      const parts = [];
      for (let index = 0; index < content.length; index++) {
        const part = dataField(content, index);
        if (dataField(part, 'type') !== 'text') {
          continue;
        }
        const value = dataField(part, 'text');
        if (typeof value === 'string' && value.trim()) {
          parts.push(value);
        }
      }
      message = parts.join('\n');
    }
  }
  return {
    stage,
    message: cleanDiagnostic(
      message ||
        'Failure reason unavailable; the call returned no error diagnostic.',
    ),
  };
}

// Независимая проверка wire-контракта; модуль остаётся standalone в Eval
const navigationChoice =
  (...allowed) =>
  value =>
    allowed.includes(value) ? value : undefined;
const navigationInteger =
  (maximum, minimum = 0) =>
  value =>
    Number.isInteger(value) && value >= minimum && value <= maximum
      ? value
      : undefined;
const navigationBoolean = value =>
  typeof value === 'boolean' ? value : undefined;
const navigationTrue = navigationChoice(true);
const navigationTime = navigationInteger(86400000);
const navigationCount = navigationInteger(65535);
const navigationStatus = navigationInteger(599, 100);
const navigationNetErrors = {
  dns: [
    'NAME_NOT_RESOLVED',
    'NAME_RESOLUTION_FAILED',
    'DNS_TIMED_OUT',
    'DNS_SERVER_FAILED',
    'DNS_MALFORMED_RESPONSE',
    'DNS_SECURE_RESOLVER_HOSTNAME_RESOLUTION_FAILED',
  ],
  proxy: [
    'PROXY_CONNECTION_FAILED',
    'TUNNEL_CONNECTION_FAILED',
    'NO_SUPPORTED_PROXIES',
    'PROXY_AUTH_REQUESTED',
    'PROXY_AUTH_UNSUPPORTED',
    'SOCKS_CONNECTION_FAILED',
    'SOCKS_CONNECTION_HOST_UNREACHABLE',
  ],
  tls: [
    'SSL_PROTOCOL_ERROR',
    'SSL_VERSION_OR_CIPHER_MISMATCH',
    'SSL_CLIENT_AUTH_CERT_NEEDED',
    'SSL_PINNED_KEY_NOT_IN_CERT_CHAIN',
    'CERT_COMMON_NAME_INVALID',
    'CERT_DATE_INVALID',
    'CERT_AUTHORITY_INVALID',
    'CERT_CONTAINS_ERRORS',
    'CERT_NO_REVOCATION_MECHANISM',
    'CERT_UNABLE_TO_CHECK_REVOCATION',
    'CERT_REVOKED',
    'CERT_INVALID',
    'CERT_WEAK_SIGNATURE_ALGORITHM',
    'CERT_NON_UNIQUE_NAME',
    'CERT_WEAK_KEY',
    'CERT_NAME_CONSTRAINT_VIOLATION',
    'CERT_VALIDITY_TOO_LONG',
    'CERTIFICATE_TRANSPARENCY_REQUIRED',
  ],
  connection: [
    'CONNECTION_CLOSED',
    'CONNECTION_RESET',
    'CONNECTION_REFUSED',
    'CONNECTION_ABORTED',
    'CONNECTION_FAILED',
    'INTERNET_DISCONNECTED',
    'ADDRESS_UNREACHABLE',
    'NETWORK_CHANGED',
    'NETWORK_ACCESS_DENIED',
  ],
  'network-timeout': ['CONNECTION_TIMED_OUT', 'TIMED_OUT'],
  blocked: [
    'BLOCKED_BY_CLIENT',
    'BLOCKED_BY_ADMINISTRATOR',
    'BLOCKED_BY_RESPONSE',
  ],
  aborted: ['ABORTED'],
};
const navigationNetReasons = new Map(
  Object.entries(navigationNetErrors).flatMap(([reason, codes]) =>
    codes.map(code => [`net::ERR_${code}`, reason]),
  ),
);

export function ownData(value, key) {
  try {
    const descriptor = value && Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value')
      ? descriptor.value
      : undefined;
  } catch {
    return undefined;
  }
}

function navigationRecord(required, optional = {}) {
  return value => {
    try {
      if (!object(value) || Object.getPrototypeOf(value) !== Object.prototype) {
        return;
      }
      const result = {};
      for (const key of Reflect.ownKeys(value)) {
        if (
          typeof key !== 'string' ||
          (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key))
        ) {
          return;
        }
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
          return;
        }
        const selected = (required[key] ?? optional[key])(descriptor.value);
        if (selected === undefined) {
          return;
        }
        result[key] = selected;
      }
      if (Object.keys(required).some(key => !Object.hasOwn(result, key))) {
        return;
      }
      return result;
    } catch {
      return undefined;
    }
  };
}

function navigationArray(maximum, select) {
  return value => {
    if (
      !Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Array.prototype
    ) {
      return;
    }
    const length = ownData(value, 'length');
    if (!Number.isInteger(length) || length > maximum) {
      return;
    }
    if (
      Reflect.ownKeys(value).some(
        key =>
          key !== 'length' &&
          (typeof key !== 'string' ||
            !/^(0|[1-9][0-9]*)$/.test(key) ||
            Number(key) >= length),
      )
    ) {
      return;
    }
    const result = [];
    for (let index = 0; index < length; index++) {
      const item = select(ownData(value, String(index)));
      if (item === undefined) {
        return;
      }
      result.push(item);
    }
    return result;
  };
}
const navigationTiming = navigationRecord(
  {},
  Object.fromEntries(
    [
      'proxyMs',
      'dnsMs',
      'connectMs',
      'tlsMs',
      'sendMs',
      'waitMs',
      'ttfbMs',
      'downloadMs',
    ].map(key => [key, navigationTime]),
  ),
);
const navigationCounts = navigationRecord(
  {},
  Object.fromEntries(
    [
      'document',
      'stylesheet',
      'image',
      'media',
      'font',
      'script',
      'xhr',
      'fetch',
      'other',
    ].map(key => [key, navigationCount]),
  ),
);
const navigationFacts = {
  httpStatus: navigationStatus,
  netError: navigationChoice(...navigationNetReasons.keys()),
  canceled: navigationBoolean,
  blockedReason: navigationChoice(
    'other',
    'csp',
    'mixed-content',
    'origin',
    'inspector',
    'subresource-filter',
    'content-type',
    'coep-frame-resource-needs-coep-header',
    'coop-sandboxed-iframe-cannot-navigate-to-coop-page',
    'corp-not-same-origin',
    'corp-not-same-origin-after-defaulted-to-same-origin-by-coep',
    'corp-not-same-origin-after-defaulted-to-same-origin-by-dip',
    'corp-not-same-origin-after-defaulted-to-same-origin-by-coep-and-dip',
    'corp-not-same-site',
    'sri-message-signature-mismatch',
  ),
  committed: navigationTrue,
  domContentLoaded: navigationTrue,
  loaded: navigationTrue,
  sameDocument: navigationTrue,
  documentState: navigationChoice(
    'blank',
    'browser-error',
    'requested',
    'same-origin',
    'other-origin',
    'unknown',
  ),
  fromCache: navigationBoolean,
  fromServiceWorker: navigationBoolean,
  connectionReused: navigationBoolean,
  timing: navigationTiming,
  resources: navigationRecord({
    pending: navigationCounts,
    failed: navigationCounts,
    incomplete: navigationBoolean,
  }),
};
const navigationSequences = {
  events: navigationArray(
    32,
    navigationRecord({
      stage: navigationChoice(
        'dispatch',
        'request',
        'response',
        'commit',
        'domcontentloaded',
        'load',
      ),
      elapsedMs: navigationTime,
    }),
  ),
  redirects: navigationArray(
    8,
    navigationRecord({
      httpStatus: navigationStatus,
      origin: navigationChoice('same-origin', 'other-origin', 'unknown'),
      elapsedMs: navigationTime,
    }),
  ),
};
const navigationLate = navigationRecord(
  {state: navigationChoice('pending', 'updated', 'complete')},
  {
    failed: navigationTrue,
    ...navigationFacts,
    ...navigationSequences,
    elapsedMs: navigationTime,
    requests: navigationCount,
    truncated: navigationTrue,
  },
);
const navigationReport = navigationRecord(
  {
    operation: navigationChoice('new_page', 'navigate_page'),
    mode: navigationChoice('url', 'back', 'forward', 'reload', 'unknown'),
    outcome: navigationChoice(
      'refused',
      'failed',
      'uncertain',
      'http-error',
      'cleanup-warning',
    ),
    stage: navigationChoice(
      'setup',
      'availability',
      'queue',
      'validation',
      'admission',
      'connection',
      'page-initialization',
      'creation',
      'init-script',
      'dispatch',
      'response',
      'commit',
      'domcontentloaded',
      'load',
      'post-action',
      'cleanup',
      'delivery',
      'unknown',
    ),
    reason: navigationChoice(
      'unavailable',
      'invalid-input',
      'creation-failed',
      'script-failed',
      'dns',
      'proxy',
      'tls',
      'connection',
      'network-timeout',
      'blocked',
      'aborted',
      'http',
      'load-timeout',
      'closed',
      'disconnected',
      'superseded',
      'post-action-failed',
      'cleanup-failed',
      'unknown',
    ),
  },
  {
    ...navigationFacts,
    ...navigationSequences,
    attempted: navigationBoolean,
    observation: navigationChoice('available', 'incomplete', 'unavailable'),
    requests: navigationCount,
    elapsedMs: navigationTime,
    responseMs: navigationTime,
    timeoutMs: navigationTime,
    beforeUnload: navigationChoice('accepted', 'dismissed'),
    cleanupFailed: navigationTrue,
    selectionRestoreFailed: navigationTrue,
    truncated: navigationTrue,
    late: navigationLate,
  },
);

const navigationRefusalReasons = {
  setup: 'unavailable',
  availability: 'unavailable',
  queue: 'unavailable',
  validation: 'invalid-input',
  admission: 'unavailable',
  connection: 'unavailable',
  'page-initialization': 'unavailable',
  creation: 'creation-failed',
  'init-script': 'script-failed',
};

export function selectNavigationDiagnostic(
  value,
  operation,
  allowLate = false,
) {
  const report = navigationReport(value);
  if (
    !report ||
    report.operation !== operation ||
    (operation === 'new_page' && !['url', 'unknown'].includes(report.mode)) ||
    (report.late && !allowLate)
  ) {
    return;
  }
  if (
    report.outcome === 'http-error' &&
    (report.reason !== 'http' ||
      !(report.httpStatus >= 400) ||
      report.stage !== 'post-action')
  ) {
    return;
  }
  if (
    report.outcome === 'cleanup-warning' &&
    (report.reason !== 'cleanup-failed' ||
      report.cleanupFailed !== true ||
      report.stage !== 'cleanup' ||
      report.httpStatus >= 400)
  ) {
    return;
  }
  if (
    report.attempted === false &&
    (report.requests > 0 ||
      report.httpStatus !== undefined ||
      report.netError !== undefined ||
      report.committed ||
      report.loaded ||
      report.domContentLoaded)
  ) {
    return;
  }
  if (report.outcome === 'refused') {
    if (
      !Object.hasOwn(navigationRefusalReasons, report.stage) ||
      report.reason !== navigationRefusalReasons[report.stage] ||
      report.attempted === true ||
      report.requests > 0 ||
      Object.keys(navigationFacts).some(
        key => key !== 'documentState' && Object.hasOwn(report, key),
      ) ||
      Object.hasOwn(report, 'events') ||
      Object.hasOwn(report, 'redirects') ||
      Object.hasOwn(report, 'beforeUnload')
    ) {
      return;
    }
  }
  if (
    (report.loaded &&
      ['response', 'commit', 'domcontentloaded', 'load'].includes(
        report.stage,
      )) ||
    (report.domContentLoaded &&
      ['response', 'commit', 'domcontentloaded'].includes(report.stage)) ||
    (report.committed && ['response', 'commit'].includes(report.stage))
  ) {
    return;
  }
  if (
    report.netError &&
    report.reason !== navigationNetReasons.get(report.netError) &&
    report.reason !== 'unknown'
  ) {
    return;
  }
  if (
    report.elapsedMs !== undefined &&
    report.responseMs !== undefined &&
    report.responseMs < report.elapsedMs
  ) {
    return;
  }
  for (const facts of [report, report.late]) {
    if (!facts) {
      continue;
    }
    if (
      facts.connectionReused &&
      facts.timing &&
      ['dnsMs', 'connectMs', 'tlsMs'].some(key =>
        Object.hasOwn(facts.timing, key),
      )
    ) {
      return;
    }
    for (const key of ['events', 'redirects']) {
      let previous = -1;
      for (const item of facts[key] ?? []) {
        if (
          item.elapsedMs < previous ||
          (facts.elapsedMs !== undefined && item.elapsedMs > facts.elapsedMs)
        ) {
          return;
        }
        previous = item.elapsedMs;
      }
    }
  }
  if (report.late) {
    const late = report.late;
    if (!['failed', 'uncertain'].includes(report.outcome)) {
      return;
    }
    if (
      late.state === 'pending' &&
      Object.keys(late).some(key => !['state', 'truncated'].includes(key))
    ) {
      return;
    }
    if (
      late.failed &&
      (late.state !== 'complete' ||
        report.attempted !== true ||
        !(report.requests > 0) ||
        late.elapsedMs === undefined ||
        report.loaded ||
        late.loaded)
    ) {
      return;
    }
    if (
      late.state === 'complete' &&
      !late.failed &&
      !late.netError &&
      !late.loaded &&
      late.canceled === undefined
    ) {
      return;
    }
    if (
      late.elapsedMs !== undefined &&
      report.elapsedMs !== undefined &&
      late.elapsedMs < report.elapsedMs
    ) {
      return;
    }
    for (const [key, limit] of [
      ['events', 32],
      ['redirects', 8],
    ]) {
      if ((report[key]?.length ?? 0) + (late[key]?.length ?? 0) > limit) {
        return;
      }
      if (
        late[key]?.some(
          item =>
            report.elapsedMs !== undefined && item.elapsedMs < report.elapsedMs,
        )
      ) {
        return;
      }
    }
  }
  return report;
}

function failureDiagnostic(operation, data, stage = 'tool', response) {
  const diagnostic = selectDiagnostic(
    data,
    response?.error ? response.content : undefined,
    stage,
  );
  const code = dataField(data, 'errorCode');
  return {
    operation,
    ...diagnostic,
    ...(typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code)
      ? {code}
      : {}),
  };
}

function bind(bridge) {
  if (
    !object(RELEASE) ||
    !object(RELEASE.version) ||
    !object(RELEASE.tools) ||
    !object(RELEASE.namespace?.methods)
  ) {
    blocked('BUILD_IDENTITY_REQUIRED');
  }
  for (const name of OPERATIONS) {
    if (!text(RELEASE.tools[name]) || !text(RELEASE.namespace.methods[name])) {
      blocked('BUILD_IDENTITY_REQUIRED');
    }
  }
  if (!bridge) {
    blocked('BRIDGE_UNAVAILABLE');
  }
  const native = typeof bridge[RELEASE.tools.get_server_version] === 'function';
  const map = native ? RELEASE.tools : RELEASE.namespace.methods;
  if (typeof bridge[map.get_server_version] !== 'function') {
    blocked('BRIDGE_UNAVAILABLE');
  }
  return {
    has: name => typeof bridge[map[name]] === 'function',
    async invoke(name, args) {
      const value = await bridge[map[name]](args);
      return {
        data: native
          ? value?.details?.structuredContent
          : (value?.structured ?? value),
        content: value?.details?.rawContent ?? value?.content ?? value?.text,
        error:
          value?.hasError === true ||
          value?.details?.isError === true ||
          value?.isError === true,
      };
    },
  };
}

function topNodes(root, origin) {
  if (
    !object(root) ||
    root.role !== 'RootWebArea' ||
    address(root.url)?.origin !== origin
  ) {
    blocked('SNAPSHOT_ORIGIN_UNVERIFIED');
  }
  const nodes = [];
  const visit = (node, disabled = false) => {
    if (
      !object(node) ||
      typeof node.role !== 'string' ||
      (node.children !== undefined && !Array.isArray(node.children))
    ) {
      blocked('SNAPSHOT_UNSUPPORTED');
    }
    if (
      node !== root &&
      ['RootWebArea', 'Iframe', 'iframe'].includes(node.role)
    ) {
      return;
    }
    // Метки — дополнительный запрет; пароль под невинным именем ловит серверный сигнал.
    if (
      node.protected === true ||
      node.password === true ||
      ['password', 'file'].includes(node.inputType) ||
      /(?:password|passcode|one.time.code|парол|секрет|токен|sign[ -]?in|log[ -]?in|войти|вход)/iu.test(
        node.name ?? '',
      ) ||
      (Object.hasOwn(SENSITIVE_CONTROLS, node.role) &&
        /(?:token|secret|api[ _-]*key)/iu.test(node.name ?? ''))
    ) {
      blocked('SENSITIVE_UI');
    }
    const unavailable =
      disabled ||
      node.disabled === true ||
      node.hidden === true ||
      node.invisible === true;
    nodes.push({node, unavailable});
    for (const child of node.children ?? []) {
      visit(child, unavailable);
    }
  };
  visit(root);
  return nodes;
}

function screenshotPath(value) {
  return (
    typeof value === 'string' &&
    /^(?:\/|[A-Za-z]:[\\/])/.test(value) &&
    !/[\x00-\x1f\x7f?#]/.test(value) &&
    !value.split(/[\\/]/).some(part => part === '.' || part === '..') &&
    /[\\/]screenshot\.(?:png|jpeg|webp)$/.test(value)
  );
}

/**
 * Исполняет один план через выданный OMP tool или chrome_devtools namespace.
 * Никаких повторов, переключения bridge, исполнения ответов или очистки вкладки.
 */
export async function runScenario(tools, input) {
  const report = {
    status: 'blocked',
    step: 0,
    action: 'prepare',
    lastVerifiedStep: 0,
    network: [],
    console: [],
    loading: {network: [], console: []},
    ui: {roles: [], expectedTextMatched: false},
    screenshot: {reason: 'not_needed'},
    missing: [],
    truncated: {network: false, console: false},
  };
  const missing = name => {
    if (!report.missing.includes(name)) {
      report.missing.push(name);
    }
  };
  let generation;
  let grants;
  let bridge;
  let origin;
  let location;
  let navigated = false;
  let documentId;
  let page;
  let plan;
  let required;
  let lastCall;
  const baselines = {network: undefined, console: undefined};
  const sources = {
    network: {
      operation: 'list_network_requests',
      field: 'networkRequests',
      id: 'requestId',
      preserve: 'includePreservedRequests',
    },
    console: {
      operation: 'list_console_messages',
      field: 'consoleMessages',
      id: 'id',
      preserve: 'includePreservedMessages',
    },
  };

  const available = name =>
    bridge.has(name) && grants?.includes(RELEASE.tools[name]);
  const call = async (name, args = {}) => {
    lastCall = name;
    if (grants && !available(name)) {
      throw new Stop('blocked', 'TOOL_UNAVAILABLE', false, {
        operation: name,
        stage: 'admission',
        message: 'Required tool grant is unavailable.',
      });
    }
    let value;
    try {
      value = await bridge.invoke(name, {
        ...args,
        ...(generation ? {browserGeneration: generation} : {}),
      });
    } catch (error) {
      // Namespace 19.5 теряет details при throw: текст не восстанавливает права/тип.
      const diagnostic = {
        operation: name,
        stage: 'bridge',
        message: formatThrownError(error),
      };
      if (dataField(error, 'name') === 'AbortError') {
        throw new Stop('blocked', 'CANCELLED', false, diagnostic);
      }
      throw new Stop(
        ['click', 'fill', 'new_page'].includes(name) ? 'uncertain' : 'blocked',
        'CALL_OUTCOME_UNKNOWN',
        false,
        diagnostic,
      );
    }
    const data = value.data;
    const stop = (status, reason, ordinary = false) => {
      throw new Stop(
        status,
        reason,
        ordinary,
        failureDiagnostic(name, data, 'tool', value),
      );
    };
    const meta = data?.agentBrowser;
    if (!object(data) || !object(meta) || !text(meta.generation)) {
      stop(
        ['click', 'fill', 'new_page'].includes(name) ? 'uncertain' : 'blocked',
        'STRUCTURED_RESULT_REQUIRED',
      );
    }
    if (value.error && data.errorCode === 'BROWSER_CALL_UNCERTAIN') {
      stop('uncertain', 'CALL_OUTCOME_UNKNOWN');
    }
    if (generation && generation !== meta.generation) {
      stop('blocked', 'BROWSER_GENERATION_MISMATCH');
    }
    generation = meta.generation;
    if (meta.structured !== true) {
      stop('blocked', 'STRUCTURED_FORMAT_REQUIRED');
    }
    if (
      !Array.isArray(meta.tools) ||
      !meta.tools.every(name => typeof name === 'string')
    ) {
      stop('blocked', 'GRANTS_UNAVAILABLE');
    }
    grants = meta.tools;
    if (required && [...required].some(name => !available(name))) {
      stop('blocked', 'TOOL_UNAVAILABLE');
    }
    if (data.reconnected === true) {
      stop('blocked', 'BROWSER_GENERATION_MISMATCH');
    }
    if (name === 'new_page') {
      const navigationDiagnostic = selectNavigationDiagnostic(
        ownData(data, 'navigationDiagnostic'),
        name,
      );
      if (
        navigationDiagnostic &&
        (value.error ||
          data.errorCode !== undefined ||
          ['http-error', 'cleanup-warning'].includes(
            navigationDiagnostic.outcome,
          ))
      ) {
        report.navigationDiagnostic = navigationDiagnostic;
      }
    }
    if (value.error || data.errorCode !== undefined) {
      if (data.errorCode === 'BROWSER_CALL_UNCERTAIN') {
        stop('uncertain', 'CALL_OUTCOME_UNKNOWN');
      }
      if (name === 'new_page' && pageRef(data.createdPage)) {
        report.page = {
          id: data.createdPage.id,
          targetId: data.createdPage.targetId,
        };
      }
      if (name === 'wait_for' && data.errorCode === 'WAIT_TIMEOUT') {
        stop('failed', 'WAIT_TIMEOUT', true);
      }
      if (
        ['click', 'fill'].includes(name) &&
        data.errorCode === 'INTERACTION_TIMEOUT'
      ) {
        stop('failed', 'INTERACTION_TIMEOUT', true);
      }
      if (
        ['click', 'fill'].includes(name) &&
        (data.errorCode === 'INTERACTION_STALE_UID' ||
          data.errorCode === 'INTERACTION_UNAVAILABLE' ||
          (name === 'click' && data.errorCode === 'INTERACTION_OBSCURED'))
      ) {
        stop('blocked', data.errorCode);
      }
      stop('blocked', 'TOOL_REJECTED');
    }
    return data;
  };

  const mine = async () => {
    const data = await call('list_pages', {ownership: 'mine'});
    if (data.pages !== undefined && !Array.isArray(data.pages)) {
      blocked('PAGES_UNSUPPORTED');
    }
    return data.pages ?? [];
  };
  const verify = pages => {
    const matches = pages.filter(
      candidate => candidate.targetId === page.targetId,
    );
    if (
      matches.length !== 1 ||
      !pageRef(matches[0]) ||
      matches[0].id !== page.id ||
      matches[0].ownership?.state !== 'self'
    ) {
      blocked('TARGET_UNVERIFIED');
    }
    const current = address(matches[0].url);
    if (!current || current.origin !== origin) {
      blocked('ORIGIN_CHANGED');
    }
    if (location && current.href !== location) {
      navigated = true;
    }
    location = current.href;
  };
  const guard = async () => verify(await mine());
  const snapshot = async () => {
    await guard();
    const data = await call('take_snapshot', {
      pageId: page.id,
      checkSensitiveFields: true,
    });
    if (data.hasSensitiveFields !== false) {
      blocked(
        data.hasSensitiveFields === true
          ? 'SENSITIVE_UI'
          : 'SENSITIVITY_UNVERIFIED',
      );
    }
    const nodes = topNodes(data.snapshot, origin);
    const currentDocument = data.snapshot.id;
    if (
      !text(currentDocument) ||
      (documentId !== undefined && documentId !== currentDocument)
    ) {
      navigated = true;
    }
    documentId = currentDocument;
    await guard();
    report.ui.roles = [
      ...new Set(
        nodes.map(({node}) => node.role).filter(role => UI_ROLES.has(role)),
      ),
    ];
    return nodes;
  };

  const observe = async (source, phase, baseline = false) => {
    const spec = sources[source];
    if (!available(spec.operation)) {
      missing(source);
      return;
    }
    await guard();
    const data = await call(spec.operation, {
      pageId: page.id,
      [spec.preserve]: true,
    });
    await guard();
    const rows = data[spec.field] ?? [];
    if (!Array.isArray(rows)) {
      throw new Stop('blocked', 'OBSERVATION_UNSUPPORTED', false, {
        operation: spec.operation,
        stage: 'observation',
        message:
          'Observation rows are unsupported; failure reason unavailable.',
      });
    }
    const records = new Map();
    let incomplete = navigated;
    const pagination = data.pagination;
    if (
      rows.length &&
      (!object(pagination) ||
        pagination.hasNextPage !== false ||
        pagination.hasPreviousPage !== false ||
        pagination.invalidPage !== false)
    ) {
      incomplete = true;
    }
    for (const row of rows) {
      if (
        !object(row) ||
        !Number.isSafeInteger(row[spec.id]) ||
        row[spec.id] < 0
      ) {
        incomplete = true;
        continue;
      }
      const id = row[spec.id];
      if (source === 'network') {
        const status =
          typeof row.status === 'string' && /^[1-5]\d{2}$/.test(row.status)
            ? Number(row.status)
            : Number.isInteger(row.status) &&
                row.status >= 100 &&
                row.status <= 599
              ? row.status
              : [
                    'pending',
                    'failed',
                    'canceled',
                    'cancelled',
                    'finished',
                  ].includes(row.status)
                ? row.status
                : 'unknown';
        records.set(id, {
          id,
          status,
          ...(METHODS.has(row.method) ? {method: row.method} : {}),
        });
      } else {
        const type = CONSOLE_TYPES.has(row.type) ? row.type : 'other';
        records.set(id, {
          id,
          type,
          count:
            Number.isSafeInteger(row.count) && row.count > 0 ? row.count : 1,
          ...(type === 'error' &&
          typeof row.exceptionClass === 'string' &&
          Object.hasOwn(EXCEPTION_CLASSES, row.exceptionClass)
            ? {exceptionClass: row.exceptionClass}
            : {}),
        });
      }
    }
    if (incomplete) {
      missing(source + '.window');
    }
    if (baseline) {
      baselines[source] = {records, incomplete};
      if (phase !== 'load') {
        return;
      }
    }
    const before = phase === 'load' ? new Map() : baselines[source]?.records;
    if (!before) {
      missing(source + '.window');
    }
    const window =
      incomplete || baselines[source]?.incomplete || !before
        ? 'incomplete'
        : 'exact';
    const output = phase === 'load' ? report.loading[source] : report[source];
    for (const [id, row] of records) {
      const old = before?.get(id);
      const changed =
        !old ||
        (source === 'network'
          ? old.status !== row.status
          : old.count !== row.count);
      if (!changed || (source === 'console' && row.type === 'other')) {
        continue;
      }
      if (output.length === 5) {
        report.truncated[source] = true;
        continue;
      }
      output.push({...row, phase, window});
    }
    if (phase !== 'load' && report.loading[source].length + output.length > 5) {
      report.loading[source].length = 5 - output.length;
      report.truncated[source] = true;
    }
  };

  const evidence = async failed => {
    await snapshot();
    await observe('network', 'steps');
    await observe('console', 'steps');
    if (!failed) {
      return;
    }
    if (!available('take_screenshot')) {
      missing('screenshot');
      report.screenshot = {reason: 'tool_unavailable'};
      return;
    }
    // Свежая проверка защищает и от появившейся после ошибки формы входа.
    await snapshot();
    // eslint-disable-next-line no-console -- Eval перехватывает console.log в вывод ячейки, не в stdout MCP.
    console.log(
      'Сценарий · снимок может содержать личные данные · без публикации',
    );
    const data = await call('take_screenshot', {
      pageId: page.id,
      temporary: true,
    });
    if (!screenshotPath(data.screenshotFilePath)) {
      missing('screenshot');
      report.diagnosticError = {
        operation: 'take_screenshot',
        stage: 'artifact',
        message:
          'Screenshot artifact is unavailable or unverified; failure reason unavailable.',
      };
      report.screenshot = {reason: 'artifact_unverified'};
      return;
    }
    report.screenshot = {
      path: data.screenshotFilePath,
      privacy: 'may_contain_personal_data',
    };
  };

  try {
    plan = validate(input);
    if (!plan) {
      blocked('INVALID_PLAN');
    }
    bridge = bind(tools);
    const version = await call('get_server_version');
    if (
      !['upstreamVersion', 'pluginVersion', 'sourceCommit', 'buildKind'].every(
        key => version[key] === RELEASE.version[key],
      )
    ) {
      blocked('RELEASE_MISMATCH');
    }
    required = new Set([
      'list_pages',
      'take_snapshot',
      'wait_for',
      ...(plan.url ? ['new_page'] : []),
      ...plan.steps
        .filter(step => step.action !== 'wait')
        .map(step => step.action),
    ]);
    if ([...required].some(name => !available(name))) {
      blocked('TOOL_UNAVAILABLE');
    }
    if (plan.url && version.agentBrowser.background !== true) {
      blocked('BACKGROUND_REQUIRED');
    }
    const pages = await mine();
    if (plan.url) {
      origin = address(plan.url).origin;
      const data = await call('new_page', {url: plan.url, timeout: 30000});
      if (!pageRef(data.createdPage)) {
        blocked('CREATED_TARGET_UNVERIFIED');
      }
      page = {id: data.createdPage.id, targetId: data.createdPage.targetId};
      report.page = page;
      await guard();
    } else {
      const matches = pages.filter(
        candidate => candidate.targetId === plan.targetId,
      );
      if (
        matches.length !== 1 ||
        !pageRef(matches[0]) ||
        matches[0].ownership?.state !== 'self'
      ) {
        blocked('TARGET_UNVERIFIED');
      }
      page = {id: matches[0].id, targetId: matches[0].targetId};
      origin = address(matches[0].url)?.origin;
      if (!origin) {
        blocked('ORIGIN_UNVERIFIED');
      }
      report.page = page;
      verify(pages);
    }
    await snapshot();
    await observe('network', plan.url ? 'load' : 'baseline', true);
    await observe('console', plan.url ? 'load' : 'baseline', true);
    for (const [index, step] of plan.steps.entries()) {
      report.step = index + 1;
      report.action = step.action;
      report.ui.expectedTextMatched = false;
      const nodes = await snapshot();
      let args;
      let operation;
      if (step.action === 'wait') {
        operation = 'wait_for';
        args = {
          pageId: page.id,
          text: [step.text],
          visible: true,
          timeout: step.timeout,
        };
      } else {
        const matches = nodes.filter(
          ({node}) => node.role === step.role && node.name === step.name,
        );
        if (
          matches.length !== 1 ||
          matches[0].unavailable ||
          !text(matches[0].node.id)
        ) {
          blocked('AX_TARGET_UNVERIFIED');
        }
        operation = step.action;
        args = {
          pageId: page.id,
          uid: matches[0].node.id,
          ...(step.action === 'fill' ? {value: step.value} : {}),
        };
      }
      // eslint-disable-next-line no-console -- Только безопасный прогресс в родном выводе Eval.
      console.log(
        `Сценарий · шаг ${report.step}/${plan.steps.length} · ${step.action}`,
      );
      const result = await call(operation, args);
      await guard();
      if (step.action === 'wait') {
        if (result.snapshot !== undefined) {
          topNodes(result.snapshot, origin);
        }
        report.lastVerifiedStep = report.step;
        report.ui.expectedTextMatched = true;
      }
    }
    report.status = 'passed';
    await evidence(false);
  } catch (error) {
    report.status = error instanceof Stop ? error.status : 'blocked';
    report.reason = error instanceof Stop ? error.reason : 'UNSUPPORTED_RESULT';
    report.error =
      error instanceof Stop && error.diagnostic
        ? error.diagnostic
        : {
            operation: lastCall ?? 'prepare',
            stage: 'scenario',
            message:
              error instanceof Stop ? report.reason : formatThrownError(error),
          };
    report.screenshot = {reason: 'stopped'};
    if (error instanceof Stop && error.ordinary && page) {
      try {
        await evidence(true);
      } catch (diagnostic) {
        report.diagnosticError =
          diagnostic instanceof Stop && diagnostic.diagnostic
            ? diagnostic.diagnostic
            : {
                operation: lastCall ?? 'evidence',
                stage: 'evidence',
                message:
                  diagnostic instanceof Stop
                    ? diagnostic.reason
                    : formatThrownError(diagnostic),
              };
        // Первичная ошибка остаётся причиной, неполнота диагностики — отдельным фактом.
        missing(lastCall === 'take_screenshot' ? 'screenshot' : 'diagnostics');
        report.screenshot = {reason: 'diagnostics_stopped'};
        if (diagnostic instanceof Stop && diagnostic.status !== 'failed') {
          report.status = diagnostic.status;
        }
      }
    }
  }
  if (page && report.status !== 'passed' && !report.screenshot.path) {
    missing('screenshot');
  }
  return report;
}
