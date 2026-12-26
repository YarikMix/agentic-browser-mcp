// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import type {
  BrowserCDPSession,
  CDPSessionEvent,
  HTTPResponse,
  Page,
  Protocol,
} from './third_party/browser.js';

export type NavigationOperation = 'new_page' | 'navigate_page';
export type NavigationMode = 'url' | 'back' | 'forward' | 'reload' | 'unknown';
export type NavigationStage =
  | 'setup'
  | 'availability'
  | 'queue'
  | 'validation'
  | 'admission'
  | 'connection'
  | 'page-initialization'
  | 'creation'
  | 'init-script'
  | 'dispatch'
  | 'response'
  | 'commit'
  | 'domcontentloaded'
  | 'load'
  | 'post-action'
  | 'cleanup'
  | 'delivery'
  | 'unknown';
export type NavigationReason =
  | 'unavailable'
  | 'invalid-input'
  | 'creation-failed'
  | 'script-failed'
  | 'dns'
  | 'proxy'
  | 'tls'
  | 'connection'
  | 'network-timeout'
  | 'blocked'
  | 'aborted'
  | 'http'
  | 'load-timeout'
  | 'closed'
  | 'disconnected'
  | 'superseded'
  | 'post-action-failed'
  | 'cleanup-failed'
  | 'unknown';

export type NavigationNetError =
  | 'net::ERR_NAME_NOT_RESOLVED'
  | 'net::ERR_NAME_RESOLUTION_FAILED'
  | 'net::ERR_DNS_TIMED_OUT'
  | 'net::ERR_DNS_SERVER_FAILED'
  | 'net::ERR_DNS_MALFORMED_RESPONSE'
  | 'net::ERR_DNS_SECURE_RESOLVER_HOSTNAME_RESOLUTION_FAILED'
  | 'net::ERR_PROXY_CONNECTION_FAILED'
  | 'net::ERR_TUNNEL_CONNECTION_FAILED'
  | 'net::ERR_NO_SUPPORTED_PROXIES'
  | 'net::ERR_PROXY_AUTH_REQUESTED'
  | 'net::ERR_PROXY_AUTH_UNSUPPORTED'
  | 'net::ERR_SOCKS_CONNECTION_FAILED'
  | 'net::ERR_SOCKS_CONNECTION_HOST_UNREACHABLE'
  | 'net::ERR_SSL_PROTOCOL_ERROR'
  | 'net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH'
  | 'net::ERR_SSL_CLIENT_AUTH_CERT_NEEDED'
  | 'net::ERR_SSL_PINNED_KEY_NOT_IN_CERT_CHAIN'
  | 'net::ERR_CERT_COMMON_NAME_INVALID'
  | 'net::ERR_CERT_DATE_INVALID'
  | 'net::ERR_CERT_AUTHORITY_INVALID'
  | 'net::ERR_CERT_CONTAINS_ERRORS'
  | 'net::ERR_CERT_NO_REVOCATION_MECHANISM'
  | 'net::ERR_CERT_UNABLE_TO_CHECK_REVOCATION'
  | 'net::ERR_CERT_REVOKED'
  | 'net::ERR_CERT_INVALID'
  | 'net::ERR_CERT_WEAK_SIGNATURE_ALGORITHM'
  | 'net::ERR_CERT_NON_UNIQUE_NAME'
  | 'net::ERR_CERT_WEAK_KEY'
  | 'net::ERR_CERT_NAME_CONSTRAINT_VIOLATION'
  | 'net::ERR_CERT_VALIDITY_TOO_LONG'
  | 'net::ERR_CERTIFICATE_TRANSPARENCY_REQUIRED'
  | 'net::ERR_CONNECTION_CLOSED'
  | 'net::ERR_CONNECTION_RESET'
  | 'net::ERR_CONNECTION_REFUSED'
  | 'net::ERR_CONNECTION_ABORTED'
  | 'net::ERR_CONNECTION_FAILED'
  | 'net::ERR_CONNECTION_TIMED_OUT'
  | 'net::ERR_INTERNET_DISCONNECTED'
  | 'net::ERR_ADDRESS_UNREACHABLE'
  | 'net::ERR_NETWORK_CHANGED'
  | 'net::ERR_NETWORK_ACCESS_DENIED'
  | 'net::ERR_TIMED_OUT'
  | 'net::ERR_BLOCKED_BY_CLIENT'
  | 'net::ERR_BLOCKED_BY_ADMINISTRATOR'
  | 'net::ERR_BLOCKED_BY_RESPONSE'
  | 'net::ERR_ABORTED';

const netErrors: Record<NavigationNetError, NavigationReason> = {
  'net::ERR_NAME_NOT_RESOLVED': 'dns',
  'net::ERR_NAME_RESOLUTION_FAILED': 'dns',
  'net::ERR_DNS_TIMED_OUT': 'dns',
  'net::ERR_DNS_SERVER_FAILED': 'dns',
  'net::ERR_DNS_MALFORMED_RESPONSE': 'dns',
  'net::ERR_DNS_SECURE_RESOLVER_HOSTNAME_RESOLUTION_FAILED': 'dns',
  'net::ERR_PROXY_CONNECTION_FAILED': 'proxy',
  'net::ERR_TUNNEL_CONNECTION_FAILED': 'proxy',
  'net::ERR_NO_SUPPORTED_PROXIES': 'proxy',
  'net::ERR_PROXY_AUTH_REQUESTED': 'proxy',
  'net::ERR_PROXY_AUTH_UNSUPPORTED': 'proxy',
  'net::ERR_SOCKS_CONNECTION_FAILED': 'proxy',
  'net::ERR_SOCKS_CONNECTION_HOST_UNREACHABLE': 'proxy',
  'net::ERR_SSL_PROTOCOL_ERROR': 'tls',
  'net::ERR_SSL_VERSION_OR_CIPHER_MISMATCH': 'tls',
  'net::ERR_SSL_CLIENT_AUTH_CERT_NEEDED': 'tls',
  'net::ERR_SSL_PINNED_KEY_NOT_IN_CERT_CHAIN': 'tls',
  'net::ERR_CERT_COMMON_NAME_INVALID': 'tls',
  'net::ERR_CERT_DATE_INVALID': 'tls',
  'net::ERR_CERT_AUTHORITY_INVALID': 'tls',
  'net::ERR_CERT_CONTAINS_ERRORS': 'tls',
  'net::ERR_CERT_NO_REVOCATION_MECHANISM': 'tls',
  'net::ERR_CERT_UNABLE_TO_CHECK_REVOCATION': 'tls',
  'net::ERR_CERT_REVOKED': 'tls',
  'net::ERR_CERT_INVALID': 'tls',
  'net::ERR_CERT_WEAK_SIGNATURE_ALGORITHM': 'tls',
  'net::ERR_CERT_NON_UNIQUE_NAME': 'tls',
  'net::ERR_CERT_WEAK_KEY': 'tls',
  'net::ERR_CERT_NAME_CONSTRAINT_VIOLATION': 'tls',
  'net::ERR_CERT_VALIDITY_TOO_LONG': 'tls',
  'net::ERR_CERTIFICATE_TRANSPARENCY_REQUIRED': 'tls',
  'net::ERR_CONNECTION_CLOSED': 'connection',
  'net::ERR_CONNECTION_RESET': 'connection',
  'net::ERR_CONNECTION_REFUSED': 'connection',
  'net::ERR_CONNECTION_ABORTED': 'connection',
  'net::ERR_CONNECTION_FAILED': 'connection',
  'net::ERR_CONNECTION_TIMED_OUT': 'network-timeout',
  'net::ERR_INTERNET_DISCONNECTED': 'connection',
  'net::ERR_ADDRESS_UNREACHABLE': 'connection',
  'net::ERR_NETWORK_CHANGED': 'connection',
  'net::ERR_NETWORK_ACCESS_DENIED': 'connection',
  'net::ERR_TIMED_OUT': 'network-timeout',
  'net::ERR_BLOCKED_BY_CLIENT': 'blocked',
  'net::ERR_BLOCKED_BY_ADMINISTRATOR': 'blocked',
  'net::ERR_BLOCKED_BY_RESPONSE': 'blocked',
  'net::ERR_ABORTED': 'aborted',
};

function isNetError(value: string): value is NavigationNetError {
  return Object.hasOwn(netErrors, value);
}

export function classifyNavigationNetError(value: string): NavigationReason {
  return isNetError(value) ? netErrors[value] : 'unknown';
}

type BlockedReason =
  | 'other'
  | 'csp'
  | 'mixed-content'
  | 'origin'
  | 'inspector'
  | 'subresource-filter'
  | 'content-type'
  | 'coep-frame-resource-needs-coep-header'
  | 'coop-sandboxed-iframe-cannot-navigate-to-coop-page'
  | 'corp-not-same-origin'
  | 'corp-not-same-origin-after-defaulted-to-same-origin-by-coep'
  | 'corp-not-same-origin-after-defaulted-to-same-origin-by-dip'
  | 'corp-not-same-origin-after-defaulted-to-same-origin-by-coep-and-dip'
  | 'corp-not-same-site'
  | 'sri-message-signature-mismatch';
const blockedReasons: Record<BlockedReason, true> = {
  other: true,
  csp: true,
  'mixed-content': true,
  origin: true,
  inspector: true,
  'subresource-filter': true,
  'content-type': true,
  'coep-frame-resource-needs-coep-header': true,
  'coop-sandboxed-iframe-cannot-navigate-to-coop-page': true,
  'corp-not-same-origin': true,
  'corp-not-same-origin-after-defaulted-to-same-origin-by-coep': true,
  'corp-not-same-origin-after-defaulted-to-same-origin-by-dip': true,
  'corp-not-same-origin-after-defaulted-to-same-origin-by-coep-and-dip': true,
  'corp-not-same-site': true,
  'sri-message-signature-mismatch': true,
};
function isBlockedReason(value: string): value is BlockedReason {
  return Object.hasOwn(blockedReasons, value);
}

type ResourceKind =
  | 'document'
  | 'stylesheet'
  | 'image'
  | 'media'
  | 'font'
  | 'script'
  | 'xhr'
  | 'fetch'
  | 'other';
type Counts = Partial<Record<ResourceKind, number>>;
type DocumentState =
  | 'blank'
  | 'browser-error'
  | 'requested'
  | 'same-origin'
  | 'other-origin'
  | 'unknown';
type Timing = Partial<
  Record<
    | 'proxyMs'
    | 'dnsMs'
    | 'connectMs'
    | 'tlsMs'
    | 'sendMs'
    | 'waitMs'
    | 'ttfbMs'
    | 'downloadMs',
    number
  >
>;
interface Event {
  stage: NavigationStage | 'request';
  elapsedMs: number;
}
interface Redirect {
  httpStatus: number;
  origin: 'same-origin' | 'other-origin' | 'unknown';
  elapsedMs: number;
}
interface Facts {
  httpStatus?: number;
  netError?: NavigationNetError;
  canceled?: boolean;
  blockedReason?: BlockedReason;
  committed?: boolean;
  domContentLoaded?: boolean;
  loaded?: boolean;
  sameDocument?: boolean;
  documentState?: DocumentState;
  fromCache?: boolean;
  fromServiceWorker?: boolean;
  connectionReused?: boolean;
  timing?: Timing;
  resources?: {pending: Counts; failed: Counts; incomplete: boolean};
}
export interface NavigationDiagnostic extends Facts {
  operation: NavigationOperation;
  mode: NavigationMode;
  outcome:
    'refused' | 'failed' | 'uncertain' | 'http-error' | 'cleanup-warning';
  stage: NavigationStage;
  reason: NavigationReason;
  attempted?: boolean;
  observation?: 'available' | 'incomplete' | 'unavailable';
  requests?: number;
  elapsedMs?: number;
  responseMs?: number;
  timeoutMs?: number;
  events?: Event[];
  redirects?: Redirect[];
  beforeUnload?: 'accepted' | 'dismissed';
  cleanupFailed?: boolean;
  selectionRestoreFailed?: boolean;
  truncated?: boolean;
  late?: Facts & {
    state: 'pending' | 'updated' | 'complete';
    failed?: true;
    elapsedMs?: number;
    events?: Event[];
    requests?: number;
    redirects?: Redirect[];
    truncated?: boolean;
  };
}
export interface NavigationOptions {
  operation: NavigationOperation;
  mode: NavigationMode;
  url?: string;
  timeoutMs?: number;
  ownershipRevision?: string;
}
interface Source {
  page: Pick<Page, 'on' | 'off' | 'url'>;
  session: Pick<BrowserCDPSession, 'on' | 'off'>;
  disconnectedEvent: typeof CDPSessionEvent.Disconnected;
  frameId: string;
  loaderId: string;
}
interface Completion {
  error?: {cause: unknown};
  cleanupFailed?: boolean;
  selectionRestoreFailed?: boolean;
}
const MAX_DURATION_MS = 86400000;
const MAX_COUNTER = 65535;
const RETENTION_MS = 60000;
const observationStarts = new WeakMap<NavigationDiagnostic, number>();

export function navigationDiagnosticAtDelivery(
  diagnostic: NavigationDiagnostic,
): NavigationDiagnostic {
  const start = observationStarts.get(diagnostic);
  if (start === undefined) {
    return diagnostic;
  }
  const elapsedMs = performance.now() - start;
  const result: NavigationDiagnostic = {
    ...diagnostic,
    responseMs: Math.min(MAX_DURATION_MS, Math.max(0, Math.floor(elapsedMs))),
    ...(elapsedMs > MAX_DURATION_MS ? {truncated: true} : {}),
  };
  freezeDiagnostic(result);
  observationStarts.set(result, start);
  return result;
}

function timeoutError(value: unknown): boolean {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) {
    return false;
  }
  try {
    let depth = 0;
    for (
      let object: object | null = value;
      object && depth++ < 32;
      object = Object.getPrototypeOf(object)
    ) {
      const name = Object.getOwnPropertyDescriptor(object, 'name');
      if (name && 'value' in name && name.value === 'TimeoutError') {
        return true;
      }
      const constructor = Object.getOwnPropertyDescriptor(
        object,
        'constructor',
      );
      if (
        constructor &&
        'value' in constructor &&
        typeof constructor.value === 'function' &&
        Object.getOwnPropertyDescriptor(constructor.value, 'name')?.value ===
          'TimeoutError'
      ) {
        return true;
      }
    }
  } catch {
    // Непрозрачное исключение не является сетевым свидетельством
  }
  return false;
}

export function earlyNavigationDiagnostic(
  tool: string,
  stage: string,
): NavigationDiagnostic | undefined {
  if (tool !== 'new_page' && tool !== 'navigate_page') {
    return undefined;
  }
  let phase: NavigationStage = 'unknown';
  switch (stage) {
    case 'setup':
    case 'availability':
    case 'queue':
    case 'validation':
    case 'admission':
    case 'connection':
    case 'page-initialization':
      phase = stage;
  }
  if (stage === 'response') {
    phase = 'delivery';
  }
  return {
    operation: tool,
    mode: 'unknown',
    outcome:
      phase === 'delivery' || phase === 'unknown' ? 'uncertain' : 'refused',
    stage: phase,
    reason: phase === 'validation' ? 'invalid-input' : 'unavailable',
  };
}

function freezeDiagnostic(diagnostic: NavigationDiagnostic): void {
  for (const facts of [diagnostic, diagnostic.late]) {
    if (!facts) {
      continue;
    }
    if (facts.timing) {
      Object.freeze(facts.timing);
    }
    if (facts.resources) {
      Object.freeze(facts.resources.pending);
      Object.freeze(facts.resources.failed);
      Object.freeze(facts.resources);
    }
    if (facts.events) {
      for (const event of facts.events) {
        Object.freeze(event);
      }
      Object.freeze(facts.events);
    }
    if (facts.redirects) {
      for (const redirect of facts.redirects) {
        Object.freeze(redirect);
      }
      Object.freeze(facts.redirects);
    }
    Object.freeze(facts);
  }
}

export class NavigationObservation {
  readonly #options: NavigationOptions;
  readonly #source?: Source;
  readonly #startedMs = performance.now();
  #stage: NavigationStage = 'validation';
  #attempted = false;
  #invalid = false;
  #terminal = false;
  #incomplete = false;
  #truncated = false;
  #loaderId?: string;
  #requestId?: string;
  #requests = 0;
  #requestedUrl?: URL;
  #facts: Facts = {};
  #events: Event[] = [];
  #redirects: Redirect[] = [];
  #resources = new Map<string, ResourceKind>();
  #pending: Counts = {};
  #failed: Counts = {};
  #resourceIncomplete = false;
  #timing?: Protocol.Network.ResourceTiming;
  #networkReason?: NavigationReason;
  #beforeUnload?: 'accepted' | 'dismissed';
  #initial?: NavigationDiagnostic;
  #settled = false;
  #initialEventCount = 0;
  #failedAtMs?: number;
  #expiry?: ReturnType<typeof setTimeout>;
  #factCleanup: Array<() => void> = [];
  #identityCleanup: Array<() => void> = [];

  constructor(options: NavigationOptions, source?: Source) {
    this.#options = {...options, url: undefined};
    this.#source = source;
    if (options.url) {
      try {
        this.#requestedUrl = new URL(options.url);
      } catch {
        /* URL проверяет handler */
      }
    }
    if (!source) {
      return;
    }
    const {session, page} = source;
    try {
      this.#identityCleanup.push(
        () => session.off('Page.frameStartedNavigating', this.#started),
        () => session.off('Page.frameNavigated', this.#committed),
        () => session.off('Page.navigatedWithinDocument', this.#sameDocument),
        () => session.off(source.disconnectedEvent, this.#disconnected),
        () => page.off('close', this.#closed),
      );
      this.#factCleanup.push(
        () => session.off('Network.requestWillBeSent', this.#request),
        () => session.off('Network.responseReceived', this.#response),
        () => session.off('Network.loadingFailed', this.#failure),
        () => session.off('Network.loadingFinished', this.#finished),
        () => session.off('Page.lifecycleEvent', this.#lifecycle),
      );
      session.on('Page.frameStartedNavigating', this.#started);
      session.on('Page.frameNavigated', this.#committed);
      session.on('Page.navigatedWithinDocument', this.#sameDocument);
      session.on('Network.requestWillBeSent', this.#request);
      session.on('Network.responseReceived', this.#response);
      session.on('Network.loadingFailed', this.#failure);
      session.on('Network.loadingFinished', this.#finished);
      session.on('Page.lifecycleEvent', this.#lifecycle);
      session.on(source.disconnectedEvent, this.#disconnected);
      page.on('close', this.#closed);
    } catch {
      this.#incomplete = true;
      this.dispose();
    }
  }

  phase(stage: NavigationStage): void {
    this.#stage = stage;
  }
  markFailure(error: {cause: unknown}): void {
    if (this.#failedAtMs !== undefined) {
      return;
    }
    this.#failedAtMs = performance.now();
    this.#initial = this.#createDiagnostic({error});
    this.#initialEventCount = this.#events.length;
    if (
      !this.#attempted ||
      !this.#requestId ||
      this.#terminal ||
      this.#invalid ||
      !this.#options.ownershipRevision
    ) {
      this.dispose();
      return;
    }
    try {
      this.#expiry = setTimeout(() => this.dispose(), RETENTION_MS);
      this.#expiry.unref?.();
    } catch {
      this.dispose();
    }
  }

  dispatch(): void {
    this.#attempted = true;
    this.#stage = 'dispatch';
    this.#event('dispatch');
  }
  dialog(action: 'accept' | 'dismiss'): void {
    this.#beforeUnload = action === 'accept' ? 'accepted' : 'dismissed';
  }
  response(response: HTTPResponse | null): void {
    if (response) {
      this.#status(response.status());
    }
  }
  get navigationFailed(): boolean {
    return Boolean(this.#networkReason && (this.#terminal || this.#invalid));
  }

  get confirmedTransition(): boolean {
    return Boolean(this.#facts.sameDocument || this.#facts.committed);
  }

  #bound(value: number, max = MAX_DURATION_MS): number {
    if (value > max) {
      this.#truncated = true;
    }
    return Math.min(max, Math.max(0, Math.floor(value)));
  }
  #elapsed(): number {
    return this.#bound(performance.now() - this.#startedMs);
  }
  #event(stage: Event['stage']): void {
    if (this.#events.length === 32) {
      this.#truncated = true;
      return;
    }
    this.#events.push({stage, elapsedMs: this.#elapsed()});
  }
  #status(status: number): void {
    if (Number.isInteger(status) && status >= 100 && status <= 599) {
      this.#facts.httpStatus = status;
    }
  }
  #state(url: string): DocumentState {
    if (url === 'about:blank' || url === 'about:srcdoc') {
      return 'blank';
    }
    if (url.startsWith('chrome-error://')) {
      return 'browser-error';
    }
    try {
      const current = new URL(url);
      if (!this.#requestedUrl) {
        return 'unknown';
      }
      if (current.href === this.#requestedUrl.href) {
        return 'requested';
      }
      if (current.origin === 'null' || this.#requestedUrl.origin === 'null') {
        return 'unknown';
      }
      return current.origin === this.#requestedUrl.origin
        ? 'same-origin'
        : 'other-origin';
    } catch {
      return 'unknown';
    }
  }
  #superseded(): void {
    this.#networkReason = 'superseded';
    this.#terminal = false;
    this.#incomplete = true;
    this.#facts = {};
    this.#requestId = undefined;
    this.#loaderId = undefined;
    this.#requests = 0;
    this.#pending = {};
    this.#failed = {};
    this.#redirects = [];
    this.#events = this.#events.filter(event => event.stage === 'dispatch');
    this.dispose();
  }

  #started = (event: Protocol.Page.FrameStartedNavigatingEvent): void => {
    const source = this.#source;
    if (
      !source ||
      !this.#attempted ||
      this.#invalid ||
      event.frameId !== source.frameId
    ) {
      return;
    }
    if (this.#initial && this.#terminal) {
      this.dispose();
      return;
    }
    if (
      event.navigationType === 'sameDocument' ||
      event.navigationType === 'historySameDocument'
    ) {
      return;
    }
    if (this.#loaderId && this.#loaderId !== event.loaderId) {
      this.#superseded();
      return;
    }
    if (event.loaderId && event.loaderId !== source.loaderId) {
      this.#loaderId = event.loaderId;
    }
  };
  #request = (event: Protocol.Network.RequestWillBeSentEvent): void => {
    if (
      this.#invalid ||
      !this.#attempted ||
      !this.#loaderId ||
      event.frameId !== this.#source?.frameId ||
      event.loaderId !== this.#loaderId
    ) {
      return;
    }
    if (event.type !== 'Document') {
      if (this.#requestId) {
        this.#resource(event.requestId, event.type);
      }
      return;
    }
    if (
      this.#requestId &&
      (event.requestId !== this.#requestId || !event.redirectResponse)
    ) {
      this.#superseded();
      return;
    }
    if (event.redirectResponse) {
      if (!this.#requestId || event.requestId !== this.#requestId) {
        return;
      }
      if (this.#redirects.length < 8) {
        let origin: Redirect['origin'] = 'unknown';
        try {
          const previous = new URL(event.redirectResponse.url).origin;
          const next = new URL(event.request.url).origin;
          if (previous !== 'null' && next !== 'null') {
            origin = previous === next ? 'same-origin' : 'other-origin';
          }
        } catch {
          /* Отношение origin неизвестно */
        }
        const status = event.redirectResponse.status;
        if (Number.isInteger(status) && status >= 100 && status <= 599) {
          this.#redirects.push({
            httpStatus: status,
            origin,
            elapsedMs: this.#elapsed(),
          });
        }
      } else {
        this.#truncated = true;
      }
      delete this.#facts.httpStatus;
      this.#timing = undefined;
      delete this.#facts.timing;
    }
    this.#requestId = event.requestId;
    this.#requests = this.#bound(this.#requests + 1, MAX_COUNTER);
    this.#event('request');
  };
  #response = (event: Protocol.Network.ResponseReceivedEvent): void => {
    if (
      this.#invalid ||
      event.requestId !== this.#requestId ||
      event.loaderId !== this.#loaderId ||
      event.type !== 'Document'
    ) {
      return;
    }
    const response = event.response;
    this.#status(response.status);
    if (
      response.fromDiskCache !== undefined ||
      response.fromPrefetchCache !== undefined
    ) {
      this.#facts.fromCache =
        response.fromDiskCache === true || response.fromPrefetchCache === true;
    }
    if (response.fromServiceWorker !== undefined) {
      this.#facts.fromServiceWorker = response.fromServiceWorker;
    }
    this.#facts.connectionReused = response.connectionReused;
    this.#timing = response.timing;
    if (response.timing) {
      this.#facts.timing = this.#durations(response.timing);
    }
    this.#event('response');
  };
  #durations(timing: Protocol.Network.ResourceTiming): Timing {
    const result: Timing = {};
    const duration = (name: keyof Timing, start: number, end: number): void => {
      if (
        Number.isFinite(start) &&
        Number.isFinite(end) &&
        start >= 0 &&
        end >= start
      ) {
        result[name] = this.#bound(end - start);
      }
    };
    duration('proxyMs', timing.proxyStart, timing.proxyEnd);
    if (!this.#facts.connectionReused) {
      duration('dnsMs', timing.dnsStart, timing.dnsEnd);
      duration('connectMs', timing.connectStart, timing.connectEnd);
      duration('tlsMs', timing.sslStart, timing.sslEnd);
    }
    duration('sendMs', timing.sendStart, timing.sendEnd);
    duration('waitMs', timing.sendEnd, timing.receiveHeadersStart);
    duration('ttfbMs', 0, timing.receiveHeadersStart);
    return result;
  }
  #failure = (event: Protocol.Network.LoadingFailedEvent): void => {
    if (this.#invalid) {
      return;
    }
    if (event.requestId !== this.#requestId) {
      this.#resourceDone(event.requestId, true);
      return;
    }
    if (isNetError(event.errorText)) {
      this.#facts.netError = event.errorText;
    }
    this.#networkReason = classifyNavigationNetError(event.errorText);
    if (event.canceled !== undefined) {
      this.#facts.canceled = event.canceled;
    }
    if (event.blockedReason && isBlockedReason(event.blockedReason)) {
      this.#facts.blockedReason = event.blockedReason;
      if (!this.#facts.netError) {
        this.#networkReason = 'blocked';
      }
    }
    if (event.canceled && !this.#facts.netError && !event.blockedReason) {
      this.#networkReason = 'aborted';
    }
    this.#terminal = true;
    if (this.#initial) {
      this.#stopFacts();
    }
  };
  #finished = (event: Protocol.Network.LoadingFinishedEvent): void => {
    if (event.requestId !== this.#requestId) {
      this.#resourceDone(event.requestId, false);
      return;
    }
    if (this.#timing && this.#facts.timing) {
      const endMs = (event.timestamp - this.#timing.requestTime) * 1000;
      if (
        Number.isFinite(endMs) &&
        endMs >= this.#timing.receiveHeadersEnd &&
        this.#timing.receiveHeadersEnd >= 0
      ) {
        this.#facts.timing.downloadMs = this.#bound(
          endMs - this.#timing.receiveHeadersEnd,
        );
      }
    }
  };
  #committed = (event: Protocol.Page.FrameNavigatedEvent): void => {
    if (
      !this.#attempted ||
      event.frame.id !== this.#source?.frameId ||
      this.#invalid
    ) {
      return;
    }
    if (
      !this.#loaderId &&
      !this.#initial &&
      event.type === 'BackForwardCacheRestore'
    ) {
      this.#loaderId = event.frame.loaderId;
      this.#terminal = true;
    }
    if (!this.#loaderId || event.frame.loaderId !== this.#loaderId) {
      this.#incomplete = true;
      this.dispose();
      return;
    }
    this.#facts.committed = true;
    this.#facts.documentState = this.#state(event.frame.url);
    this.#event('commit');
  };
  #sameDocument = (event: Protocol.Page.NavigatedWithinDocumentEvent): void => {
    if (
      !this.#attempted ||
      event.frameId !== this.#source?.frameId ||
      this.#invalid
    ) {
      return;
    }
    if (this.#initial) {
      this.dispose();
      return;
    }
    this.#facts.sameDocument = true;
    this.#facts.documentState = this.#state(event.url);
    this.#event('commit');
  };
  #lifecycle = (event: Protocol.Page.LifecycleEventEvent): void => {
    if (
      this.#invalid ||
      event.frameId !== this.#source?.frameId ||
      !this.#loaderId ||
      event.loaderId !== this.#loaderId
    ) {
      return;
    }
    if (event.name === 'DOMContentLoaded') {
      this.#facts.domContentLoaded = true;
      this.#event('domcontentloaded');
    } else if (event.name === 'load') {
      this.#facts.loaded = true;
      this.#terminal = true;
      this.#event('load');
      if (this.#initial) {
        this.#stopFacts();
      }
    }
  };
  #closed = (): void => {
    this.#networkReason = 'closed';
    this.#incomplete = true;
    this.dispose();
  };
  #disconnected = (): void => {
    this.#networkReason = 'disconnected';
    this.#incomplete = true;
    this.dispose();
  };
  #resource(id: string, type?: string): void {
    if (this.#resources.has(id)) {
      return;
    }
    if (this.#resources.size >= 1000) {
      this.#resourceIncomplete = true;
      this.#truncated = true;
      return;
    }
    let kind: ResourceKind = 'other';
    switch (type) {
      case 'Document':
        kind = 'document';
        break;
      case 'Stylesheet':
        kind = 'stylesheet';
        break;
      case 'Image':
        kind = 'image';
        break;
      case 'Media':
        kind = 'media';
        break;
      case 'Font':
        kind = 'font';
        break;
      case 'Script':
        kind = 'script';
        break;
      case 'XHR':
        kind = 'xhr';
        break;
      case 'Fetch':
        kind = 'fetch';
        break;
    }
    this.#resources.set(id, kind);
    this.#pending[kind] = this.#bound(
      (this.#pending[kind] ?? 0) + 1,
      MAX_COUNTER,
    );
  }
  #resourceDone(id: string, failed: boolean): void {
    const kind = this.#resources.get(id);
    if (!kind) {
      return;
    }
    this.#resources.delete(id);
    this.#pending[kind] = Math.max(0, (this.#pending[kind] ?? 0) - 1);
    if (failed) {
      this.#failed[kind] = this.#bound(
        (this.#failed[kind] ?? 0) + 1,
        MAX_COUNTER,
      );
    }
  }
  #snapshot(): Facts {
    const facts: Facts = {...this.#facts};
    if (this.#facts.timing) {
      facts.timing = {...this.#facts.timing};
    }
    if (this.#requestId) {
      facts.resources = {
        pending: {...this.#pending},
        failed: {...this.#failed},
        incomplete: this.#resourceIncomplete,
      };
    }
    return facts;
  }
  #failureStage(): NavigationStage {
    if (this.#stage !== 'dispatch') {
      return this.#stage;
    }
    if (this.#facts.loaded) {
      return 'post-action';
    }
    if (this.#facts.domContentLoaded) {
      return 'load';
    }
    if (this.#facts.committed) {
      return 'domcontentloaded';
    }
    if (this.#facts.httpStatus !== undefined) {
      return 'commit';
    }
    return this.#requestId ? 'response' : 'dispatch';
  }
  finish(completion: Completion): NavigationDiagnostic | undefined {
    if (this.#settled) {
      return this.#initial;
    }
    if (completion.error) {
      this.markFailure(completion.error);
    }
    const initial = this.#initial ?? this.#createDiagnostic(completion);
    this.#settled = true;
    if (!initial) {
      this.dispose();
      return undefined;
    }
    let diagnostic = initial;
    if (
      (completion.cleanupFailed && !initial.cleanupFailed) ||
      (completion.selectionRestoreFailed && !initial.selectionRestoreFailed) ||
      (this.#beforeUnload && this.#beforeUnload !== initial.beforeUnload)
    ) {
      diagnostic = {
        ...initial,
        ...(completion.cleanupFailed ? {cleanupFailed: true} : {}),
        ...(completion.selectionRestoreFailed
          ? {selectionRestoreFailed: true}
          : {}),
        ...(this.#beforeUnload ? {beforeUnload: this.#beforeUnload} : {}),
      };
      freezeDiagnostic(diagnostic);
      observationStarts.set(diagnostic, this.#startedMs);
    }
    this.#initial = diagnostic;
    if (this.#invalid || this.#expiry === undefined) {
      this.dispose();
    }
    return diagnostic;
  }
  #createDiagnostic(completion: Completion): NavigationDiagnostic | undefined {
    const {error, cleanupFailed, selectionRestoreFailed} = completion;
    const httpError = (this.#facts.httpStatus ?? 0) >= 400;
    if (!error && !this.navigationFailed && !httpError && !cleanupFailed) {
      return undefined;
    }
    let outcome: NavigationDiagnostic['outcome'] = 'uncertain';
    let reason: NavigationReason = 'unknown';
    let stage = this.#failureStage();
    if (error) {
      if (!this.#attempted) {
        outcome = 'refused';
        if (stage === 'validation') {
          reason = 'invalid-input';
        } else if (stage === 'creation') {
          reason = 'creation-failed';
        } else if (stage === 'init-script') {
          reason = 'script-failed';
        } else {
          reason = 'unavailable';
        }
      } else if (this.#networkReason) {
        reason = this.#networkReason;
        outcome =
          this.#terminal || reason === 'closed' || reason === 'disconnected'
            ? 'failed'
            : 'uncertain';
      } else if (timeoutError(error.cause)) {
        reason = 'load-timeout';
      } else if (stage === 'post-action') {
        reason = 'post-action-failed';
      }
    } else if (this.navigationFailed) {
      outcome = this.#networkReason === 'superseded' ? 'uncertain' : 'failed';
      reason = this.#networkReason ?? 'unknown';
    } else if (httpError) {
      outcome = 'http-error';
      reason = 'http';
      stage = 'post-action';
    } else {
      outcome = 'cleanup-warning';
      reason = 'cleanup-failed';
      stage = 'cleanup';
    }
    const facts = this.#snapshot();
    if (!facts.documentState && this.#source) {
      facts.documentState = this.#state(this.#source.page.url());
    }
    const diagnostic: NavigationDiagnostic = {
      operation: this.#options.operation,
      mode: this.#options.mode,
      outcome,
      stage,
      reason,
      attempted: this.#attempted,
      observation: this.#observationState(),
      ...facts,
      ...(this.#source && !this.#incomplete ? {requests: this.#requests} : {}),
      elapsedMs: this.#elapsed(),
      ...(this.#options.timeoutMs !== undefined &&
      Number.isFinite(this.#options.timeoutMs) &&
      this.#options.timeoutMs >= 0
        ? {timeoutMs: this.#bound(this.#options.timeoutMs)}
        : {}),
      ...(this.#events.length
        ? {events: this.#events.map(event => ({...event}))}
        : {}),
      ...(this.#redirects.length
        ? {redirects: this.#redirects.map(redirect => ({...redirect}))}
        : {}),
      ...(this.#beforeUnload ? {beforeUnload: this.#beforeUnload} : {}),
      ...(cleanupFailed ? {cleanupFailed: true} : {}),
      ...(selectionRestoreFailed ? {selectionRestoreFailed: true} : {}),
      ...(this.#truncated ? {truncated: true} : {}),
    };
    freezeDiagnostic(diagnostic);
    observationStarts.set(diagnostic, this.#startedMs);
    return diagnostic;
  }
  #observationState(): 'available' | 'incomplete' | 'unavailable' {
    if (!this.#source) {
      return 'unavailable';
    }
    return this.#incomplete ? 'incomplete' : 'available';
  }
  readLate(revision: string): NavigationDiagnostic | undefined {
    if (!this.#settled) {
      return undefined;
    }
    if (
      this.#invalid ||
      !this.#initial ||
      this.#failedAtMs === undefined ||
      revision !== this.#options.ownershipRevision ||
      performance.now() - this.#failedAtMs >= RETENTION_MS
    ) {
      this.dispose();
      return undefined;
    }
    const facts = this.#snapshot();
    const late: NonNullable<NavigationDiagnostic['late']> = {state: 'pending'};
    for (const key of [
      'httpStatus',
      'netError',
      'canceled',
      'blockedReason',
      'committed',
      'domContentLoaded',
      'loaded',
      'sameDocument',
      'documentState',
      'fromCache',
      'fromServiceWorker',
      'connectionReused',
      'timing',
      'resources',
    ] as const) {
      if (
        facts[key] !== undefined &&
        JSON.stringify(facts[key]) !== JSON.stringify(this.#initial[key])
      ) {
        Object.assign(late, {[key]: facts[key]});
        late.state = 'updated';
      }
    }
    if (this.#requests !== this.#initial.requests) {
      late.requests = this.#requests;
      late.state = 'updated';
    }
    const initialRedirects = this.#initial.redirects?.length ?? 0;
    if (this.#redirects.length > initialRedirects) {
      late.redirects = this.#redirects
        .slice(initialRedirects)
        .map(redirect => ({...redirect}));
      late.state = 'updated';
    }
    if (this.#events.length > this.#initialEventCount) {
      late.events = this.#events
        .slice(this.#initialEventCount)
        .map(event => ({...event}));
      late.state = 'updated';
    }
    if (this.#terminal) {
      late.state = 'complete';
      if (this.#networkReason) {
        late.failed = true;
      }
    }
    if (late.state !== 'pending') {
      late.elapsedMs = this.#elapsed();
    }
    if (this.#truncated) {
      late.truncated = true;
    }
    const diagnostic = {...this.#initial, late};
    freezeDiagnostic(diagnostic);
    observationStarts.set(diagnostic, this.#startedMs);
    return diagnostic;
  }
  #stopFacts(): void {
    for (const cleanup of this.#factCleanup.splice(0)) {
      cleanup();
    }
    this.#resources.clear();
  }
  dispose(): void {
    this.#invalid = true;
    this.#stopFacts();
    for (const cleanup of this.#identityCleanup.splice(0)) {
      cleanup();
    }
    clearTimeout(this.#expiry);
    this.#expiry = undefined;
    this.#requestedUrl = undefined;
    if (this.#settled) {
      this.#initial = undefined;
      this.#facts = {};
      this.#events = [];
      this.#redirects = [];
      this.#pending = {};
      this.#failed = {};
      this.#timing = undefined;
      this.#requestId = undefined;
    }
  }
}
