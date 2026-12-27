// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {classifyNavigationNetError} from './NavigationDiagnostic.js';
import {
  CDPSessionEvent,
  type BrowserCDPSession,
  type Page,
  type Protocol,
} from './third_party/browser.js';

type Coverage = 'available' | 'partial' | 'unavailable';
type Origin = 'same-origin' | 'other-origin' | 'unknown';
type Method =
  | 'GET'
  | 'HEAD'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'OPTIONS'
  | 'CONNECT'
  | 'TRACE'
  | 'other';
type NetworkError =
  | 'dns'
  | 'proxy'
  | 'tls'
  | 'connection'
  | 'network-timeout'
  | 'blocked'
  | 'aborted';
interface Redirect {
  readonly elapsedMs: number;
  readonly origin: Origin;
  readonly httpStatus?: number;
}
export interface ClickRequest {
  readonly order: number;
  readonly type: 'document' | 'fetch' | 'xhr' | 'beacon';
  readonly method: Method;
  readonly state: 'pending' | 'finished' | 'failed';
  readonly elapsedMs: number;
  readonly httpStatus?: number;
  readonly responseMs?: number;
  readonly completedMs?: number;
  readonly fromCache?: boolean;
  readonly fromServiceWorker?: boolean;
  readonly errorClass?: NetworkError;
  readonly canceled?: boolean;
  readonly blocked?: true;
  readonly redirects?: readonly Redirect[];
}
export interface ClickNetworkFacts {
  readonly observation: Coverage;
  readonly requests: readonly ClickRequest[];
  readonly observed?: number;
  readonly dropped?: number;
  readonly incomplete?: true;
  readonly truncated?: true;
}
export type ClickEffect =
  | {
      readonly type: 'navigation-start' | 'document-changed' | 'same-document';
      readonly elapsedMs: number;
      readonly mainFrame: boolean;
      readonly origin: Origin;
    }
  | {
      readonly type: 'dialog';
      readonly elapsedMs: number;
      readonly dialog: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
    }
  | {
      readonly type: 'popup';
      readonly elapsedMs: number;
      readonly userGesture: boolean;
    };
export interface ClickEffects {
  readonly observation: Coverage;
  readonly events: readonly ClickEffect[];
  readonly dropped?: number;
  readonly incomplete?: true;
  readonly truncated?: true;
}
export interface ClickLateFacts {
  readonly state: 'pending' | 'updated' | 'complete';
  readonly elapsedMs: number;
  readonly network?: ClickNetworkFacts;
  readonly effects?: ClickEffects;
}
interface Snapshot {
  readonly network: ClickNetworkFacts;
  readonly effects: ClickEffects;
}
interface Source {
  page: Pick<Page, 'on' | 'off'>;
  session: Pick<BrowserCDPSession, 'on' | 'off'>;
  frameId: string;
  loaderId: string;
  origin: string;
  mainFrame: boolean;
  current(): boolean;
  singleFrame(): boolean;
}
interface TrackedRequest {
  id: string;
  loaderId: string;
  startedAt: number;
  active: boolean;
  changed: boolean;
  facts: ClickRequest;
}
const MAX_MS = 86400000;
const NEW_REQUEST_MS = 5000;
const RETENTION_MS = 60000;

function requestType(
  type?: Protocol.Network.ResourceType,
): ClickRequest['type'] | undefined {
  switch (type) {
    case 'Document':
      return 'document';
    case 'Fetch':
      return 'fetch';
    case 'XHR':
      return 'xhr';
    case 'Ping':
      return 'beacon';
    default:
      return undefined;
  }
}
function requestMethod(value: string): Method {
  switch (value) {
    case 'GET':
    case 'HEAD':
    case 'POST':
    case 'PUT':
    case 'PATCH':
    case 'DELETE':
    case 'OPTIONS':
    case 'CONNECT':
    case 'TRACE':
      return value;
    default:
      return 'other';
  }
}
function httpStatus(status: number): {httpStatus?: number} {
  return Number.isInteger(status) && status >= 100 && status <= 599
    ? {httpStatus: status}
    : {};
}

// Только существующие события исходного CDP, без включения доменов и перехвата
export class ClickNetwork {
  readonly #source?: Source;
  readonly #requests: TrackedRequest[] = [];
  readonly #effects: ClickEffect[] = [];
  #startedAt?: number;
  #resultAt?: number;
  #initial?: Snapshot;
  #invalid = false;
  #detached = false;
  #factsDetached = false;
  #documentLost = false;
  #accepting = true;
  #navigationLoader?: string;
  #navigationRequest?: string;
  #observed = 0;
  #dropped = 0;
  #effectDropped = 0;
  #transitions = 0;
  #partial = false;
  #effectPartial = false;
  #truncated = false;
  #effectTruncated = false;
  #changed = false;
  #primaryEffects = 0;
  #newRequestsTimer?: ReturnType<typeof setTimeout>;
  #expiry?: ReturnType<typeof setTimeout>;

  constructor(source?: Source) {
    this.#source = source;
    if (!source) {
      return;
    }
    const {session, page} = source;
    this.#effectPartial = !source.mainFrame || !source.singleFrame();
    try {
      session.on('Network.requestWillBeSent', this.#request);
      session.on('Network.responseReceived', this.#response);
      session.on('Network.loadingFinished', this.#finished);
      session.on('Network.loadingFailed', this.#failed);
      session.on('Network.requestServedFromCache', this.#cache);
      session.on('Page.frameStartedNavigating', this.#navigation);
      session.on('Page.frameNavigated', this.#committed);
      session.on('Page.navigatedWithinDocument', this.#sameDocument);
      session.on('Page.javascriptDialogOpening', this.#dialog);
      session.on('Page.windowOpen', this.#popup);
      session.on(CDPSessionEvent.Disconnected, this.#lost);
      page.on('close', this.#lost);
    } catch {
      this.#partial = true;
      this.#effectPartial = true;
      this.dispose();
    }
  }

  dispatch(): void {
    if (this.#startedAt !== undefined || this.#invalid) {
      return;
    }
    this.#startedAt = performance.now();
    if (!this.#source) {
      return;
    }
    this.#expiry = setTimeout(() => this.dispose(), RETENTION_MS);
    this.#expiry.unref();
    this.#newRequestsTimer = setTimeout(() => {
      if (this.#resultAt !== undefined) {
        this.#stopNewRequests();
      }
    }, NEW_REQUEST_MS);
    this.#newRequestsTimer.unref();
  }

  #bound(value: number): number {
    if (!Number.isFinite(value) || value > MAX_MS) {
      this.#partial = true;
      this.#truncated = true;
      return MAX_MS;
    }
    return Math.min(MAX_MS, Math.max(0, Math.floor(value)));
  }
  #elapsed(): number {
    return this.#bound(
      performance.now() - (this.#startedAt ?? performance.now()),
    );
  }
  #increment(value: number): number {
    if (value === 65535) {
      this.#truncated = true;
      this.#partial = true;
      return value;
    }
    return value + 1;
  }
  #origin(url: string): Origin {
    try {
      const origin = new URL(url).origin;
      if (
        origin === 'null' ||
        !this.#source?.origin ||
        this.#source.origin === 'null'
      ) {
        return 'unknown';
      }
      return origin === this.#source.origin ? 'same-origin' : 'other-origin';
    } catch {
      return 'unknown';
    }
  }
  #inWindow(): boolean {
    return (
      this.#startedAt !== undefined &&
      !this.#invalid &&
      !this.#documentLost &&
      this.#accepting &&
      (this.#resultAt === undefined ||
        performance.now() - this.#startedAt < NEW_REQUEST_MS)
    );
  }
  #effect(effect: ClickEffect): void {
    this.#changed = true;
    if (this.#transitions === 8) {
      this.#effectDropped = Math.min(65535, this.#effectDropped + 1);
      this.#effectTruncated = true;
      this.#effectPartial = true;
      return;
    }
    this.#transitions++;
    this.#effects.push(Object.freeze(effect));
  }
  #pending(): boolean {
    return this.#requests.some(
      request => request.active && request.facts.state === 'pending',
    );
  }
  #stopNewRequests(): void {
    this.#accepting = false;
    clearTimeout(this.#newRequestsTimer);
    if (!this.#pending()) {
      this.#detachFacts();
    }
  }
  #stopAtBoundary(): void {
    this.#partial = true;
    this.#changed = true;
    this.#stopNewRequests();
  }

  #ensureCurrentDocument(): boolean {
    if (this.#source?.current()) {
      return true;
    }
    this.#documentLost = true;
    this.#effectPartial = true;
    this.#stopAtBoundary();
    this.#detach();
    return false;
  }

  readonly #request = (
    event: Protocol.Network.RequestWillBeSentEvent,
  ): void => {
    if (
      this.#startedAt === undefined ||
      this.#invalid ||
      this.#documentLost ||
      !this.#ensureCurrentDocument()
    ) {
      return;
    }
    const source = this.#source;
    if (!source) {
      return;
    }
    const existing = this.#requests.find(
      request => request.id === event.requestId,
    );
    if (existing) {
      if (
        !existing.active ||
        event.frameId !== source.frameId ||
        event.loaderId !== existing.loaderId
      ) {
        return;
      }
      if (!event.redirectResponse) {
        this.#partial = true;
        this.#changed = true;
        return;
      }
      const origin = this.#origin(event.request.url);
      const redirects = existing.facts.redirects ?? [];
      const next: Redirect = {
        elapsedMs: this.#elapsed(),
        origin,
        ...httpStatus(event.redirectResponse.status),
      };
      if (this.#transitions < 8) {
        this.#transitions++;
        existing.facts = {
          ...existing.facts,
          redirects: [...redirects, Object.freeze(next)],
        };
      } else {
        this.#partial = true;
        this.#truncated = true;
        this.#dropped = this.#increment(this.#dropped);
      }
      existing.changed = true;
      this.#changed = true;
      if (existing.facts.type === 'document' && origin !== 'same-origin') {
        existing.active = false;
        this.#stopAtBoundary();
      }
      return;
    }
    if (event.redirectResponse) {
      return;
    }
    const type = requestType(event.type);
    if (!type || !this.#inWindow()) {
      return;
    }
    if (!event.frameId || !event.loaderId) {
      this.#partial = true;
      this.#dropped = this.#increment(this.#dropped);
      this.#changed = true;
      return;
    }
    if (event.frameId !== source.frameId) {
      return;
    }
    if (type === 'document') {
      if (!this.#navigationLoader) {
        this.#partial = true;
        this.#changed = true;
        this.#dropped = this.#increment(this.#dropped);
        return;
      }
      if (
        event.loaderId !== this.#navigationLoader ||
        this.#navigationRequest
      ) {
        return;
      }
    } else if (event.loaderId !== source.loaderId) {
      return;
    }
    this.#observed = this.#increment(this.#observed);
    this.#changed = true;
    if (this.#requests.length === 16) {
      this.#dropped = this.#increment(this.#dropped);
      this.#truncated = true;
      this.#partial = true;
      return;
    }
    const request: TrackedRequest = {
      id: event.requestId,
      loaderId: event.loaderId,
      startedAt: performance.now(),
      active: true,
      changed: true,
      facts: {
        order: this.#requests.length + 1,
        type,
        method: requestMethod(event.request.method),
        state: 'pending',
        elapsedMs: this.#elapsed(),
      },
    };
    this.#requests.push(request);
    if (type === 'document') {
      this.#navigationRequest = event.requestId;
      if (this.#origin(event.request.url) !== 'same-origin') {
        this.#stopAtBoundary();
      }
    }
  };

  readonly #response = (
    event: Protocol.Network.ResponseReceivedEvent,
  ): void => {
    const request = this.#requests.find(
      item =>
        item.id === event.requestId &&
        item.active &&
        item.loaderId === event.loaderId,
    );
    if (
      !request ||
      this.#invalid ||
      this.#documentLost ||
      (event.frameId && event.frameId !== this.#source?.frameId) ||
      !this.#ensureCurrentDocument()
    ) {
      return;
    }
    const response = event.response;
    request.facts = {
      ...request.facts,
      ...httpStatus(response.status),
      responseMs: this.#bound(performance.now() - request.startedAt),
      ...(response.fromDiskCache !== undefined ||
      response.fromPrefetchCache !== undefined
        ? {
            fromCache:
              request.facts.fromCache === true ||
              response.fromDiskCache === true ||
              response.fromPrefetchCache === true,
          }
        : {}),
      ...(response.fromServiceWorker !== undefined
        ? {fromServiceWorker: response.fromServiceWorker}
        : {}),
    };
    request.changed = true;
    this.#changed = true;
  };
  readonly #cache = (
    event: Protocol.Network.RequestServedFromCacheEvent,
  ): void => {
    const request = this.#requests.find(
      item => item.id === event.requestId && item.active,
    );
    if (
      !request ||
      this.#invalid ||
      this.#documentLost ||
      !this.#ensureCurrentDocument()
    ) {
      return;
    }
    request.facts = {...request.facts, fromCache: true};
    request.changed = true;
    this.#changed = true;
  };
  #terminal(id: string, failure?: Protocol.Network.LoadingFailedEvent): void {
    const request = this.#requests.find(item => item.id === id && item.active);
    if (
      !request ||
      this.#invalid ||
      this.#documentLost ||
      !this.#ensureCurrentDocument()
    ) {
      return;
    }
    request.active = false;
    request.facts = {
      ...request.facts,
      state: failure ? 'failed' : 'finished',
      completedMs: this.#bound(performance.now() - request.startedAt),
    };
    if (failure) {
      const errorClass = classifyNavigationNetError(failure.errorText);
      switch (errorClass) {
        case 'dns':
        case 'proxy':
        case 'tls':
        case 'connection':
        case 'network-timeout':
        case 'blocked':
        case 'aborted':
          request.facts = {...request.facts, errorClass};
      }
      if (failure.canceled !== undefined) {
        request.facts = {...request.facts, canceled: failure.canceled};
      }
      if (failure.blockedReason) {
        request.facts = {...request.facts, blocked: true};
      }
    }
    request.changed = true;
    this.#changed = true;
    if (!this.#accepting && !this.#pending()) {
      this.#detachFacts();
    }
  }
  readonly #finished = (event: Protocol.Network.LoadingFinishedEvent): void =>
    this.#terminal(event.requestId);
  readonly #failed = (event: Protocol.Network.LoadingFailedEvent): void =>
    this.#terminal(event.requestId, event);

  readonly #navigation = (
    event: Protocol.Page.FrameStartedNavigatingEvent,
  ): void => {
    const source = this.#source;
    if (
      !source ||
      event.frameId !== source.frameId ||
      !this.#inWindow() ||
      !this.#ensureCurrentDocument()
    ) {
      return;
    }
    if (
      event.navigationType === 'sameDocument' ||
      event.navigationType === 'historySameDocument'
    ) {
      return;
    }
    if (!event.loaderId || event.loaderId === source.loaderId) {
      this.#effectPartial = true;
      this.#changed = true;
      return;
    }
    if (this.#navigationLoader && this.#navigationLoader !== event.loaderId) {
      this.#documentLost = true;
      this.#stopAtBoundary();
      this.#detach();
      return;
    }
    if (this.#navigationLoader) {
      return;
    }
    this.#navigationLoader = event.loaderId;
    this.#effect({
      type: 'navigation-start',
      elapsedMs: this.#elapsed(),
      mainFrame: source.mainFrame,
      origin: this.#origin(event.url),
    });
  };
  readonly #committed = (event: Protocol.Page.FrameNavigatedEvent): void => {
    const source = this.#source;
    if (
      !source ||
      this.#startedAt === undefined ||
      this.#invalid ||
      this.#documentLost ||
      event.frame.id !== source.frameId ||
      event.frame.loaderId === source.loaderId
    ) {
      return;
    }
    if (event.frame.loaderId === this.#navigationLoader) {
      this.#effect({
        type: 'document-changed',
        elapsedMs: this.#elapsed(),
        mainFrame: source.mainFrame,
        origin: this.#origin(event.frame.url),
      });
    } else {
      this.#effectPartial = true;
    }
    this.#documentLost = true;
    this.#stopAtBoundary();
    this.#detach();
  };
  readonly #sameDocument = (
    event: Protocol.Page.NavigatedWithinDocumentEvent,
  ): void => {
    const source = this.#source;
    if (
      !source ||
      event.frameId !== source.frameId ||
      !this.#inWindow() ||
      !this.#ensureCurrentDocument()
    ) {
      return;
    }
    this.#effect({
      type: 'same-document',
      elapsedMs: this.#elapsed(),
      mainFrame: source.mainFrame,
      origin: this.#origin(event.url),
    });
  };
  #pageEffectAvailable(): boolean {
    if (
      !this.#source ||
      !this.#inWindow() ||
      this.#resultAt !== undefined ||
      !this.#ensureCurrentDocument()
    ) {
      return false;
    }
    if (!this.#source.mainFrame || !this.#source.singleFrame()) {
      this.#effectPartial = true;
      this.#changed = true;
      return false;
    }
    return true;
  }
  readonly #dialog = (
    event: Protocol.Page.JavascriptDialogOpeningEvent,
  ): void => {
    if (!this.#pageEffectAvailable()) {
      return;
    }
    switch (event.type) {
      case 'alert':
      case 'confirm':
      case 'prompt':
      case 'beforeunload':
        this.#effect({
          type: 'dialog',
          elapsedMs: this.#elapsed(),
          dialog: event.type,
        });
    }
  };
  readonly #popup = (event: Protocol.Page.WindowOpenEvent): void => {
    if (!this.#pageEffectAvailable()) {
      return;
    }
    this.#effect({
      type: 'popup',
      elapsedMs: this.#elapsed(),
      userGesture: event.userGesture,
    });
  };
  readonly #lost = (): void => {
    this.#partial = true;
    this.#effectPartial = true;
    this.#changed = true;
    this.dispose();
  };

  #snapshot(late = false): Snapshot {
    const requests: ClickRequest[] = [];
    for (const request of this.#requests) {
      if (late && !request.changed) {
        continue;
      }
      requests.push(
        Object.freeze({
          ...request.facts,
          ...(request.facts.redirects
            ? {redirects: Object.freeze([...request.facts.redirects])}
            : {}),
        }),
      );
    }
    const coverage: Coverage = this.#source ? 'available' : 'unavailable';
    return Object.freeze({
      network: Object.freeze({
        observation: this.#partial ? 'partial' : coverage,
        requests: Object.freeze(requests),
        ...(this.#source
          ? {observed: this.#observed, dropped: this.#dropped}
          : {}),
        ...(this.#partial ? {incomplete: true} : {}),
        ...(this.#truncated ? {truncated: true} : {}),
      }),
      effects: Object.freeze({
        observation: this.#effectPartial ? 'partial' : coverage,
        events: Object.freeze(
          this.#effects.slice(late ? this.#primaryEffects : 0),
        ),
        ...(this.#source ? {dropped: this.#effectDropped} : {}),
        ...(this.#effectPartial ? {incomplete: true} : {}),
        ...(this.#effectTruncated ? {truncated: true} : {}),
      }),
    });
  }
  finish(retain: boolean): Snapshot {
    if (this.#initial) {
      return this.#initial;
    }
    this.#resultAt = performance.now();
    clearTimeout(this.#expiry);
    if (this.#source && !this.#source.current()) {
      this.#documentLost = true;
      this.#partial = true;
      this.#effectPartial = true;
      this.#detach();
    }
    this.#initial = this.#snapshot();
    this.#primaryEffects = this.#effects.length;
    this.#changed = false;
    for (const request of this.#requests) {
      request.changed = false;
    }
    if (
      !retain ||
      this.#startedAt === undefined ||
      this.#invalid ||
      !this.#source ||
      this.#documentLost
    ) {
      this.dispose();
    } else {
      this.#expiry = setTimeout(() => this.dispose(), RETENTION_MS);
      this.#expiry.unref();
      if (performance.now() - this.#startedAt >= NEW_REQUEST_MS) {
        this.#stopNewRequests();
      }
    }
    return this.#initial;
  }
  readLate(): ClickLateFacts | undefined {
    const initial = this.#initial;
    if (
      this.#invalid ||
      !initial ||
      this.#resultAt === undefined ||
      !this.#source?.current() ||
      this.#documentLost ||
      performance.now() - this.#resultAt >= RETENTION_MS
    ) {
      this.dispose();
      return undefined;
    }
    if (
      this.#startedAt !== undefined &&
      performance.now() - this.#startedAt >= NEW_REQUEST_MS
    ) {
      this.#stopNewRequests();
    }
    const elapsedMs = this.#elapsed();
    const snapshot = this.#snapshot(true);
    let state: ClickLateFacts['state'] = this.#changed ? 'updated' : 'pending';
    if (
      !this.#accepting &&
      !this.#pending() &&
      !this.#partial &&
      !this.#effectPartial
    ) {
      state = 'complete';
    }
    const networkChanged =
      snapshot.network.requests.length > 0 ||
      initial.network.observation !== snapshot.network.observation ||
      initial.network.dropped !== snapshot.network.dropped ||
      initial.network.truncated !== snapshot.network.truncated;
    const effectsChanged =
      snapshot.effects.events.length > 0 ||
      initial.effects.observation !== snapshot.effects.observation ||
      initial.effects.dropped !== snapshot.effects.dropped;
    return Object.freeze({
      state,
      elapsedMs,
      ...(networkChanged ? {network: snapshot.network} : {}),
      ...(effectsChanged ? {effects: snapshot.effects} : {}),
    });
  }
  #detachFacts(): void {
    if (this.#factsDetached) {
      return;
    }
    this.#factsDetached = true;
    clearTimeout(this.#newRequestsTimer);
    const source = this.#source;
    if (!source) {
      return;
    }
    const {session} = source;
    session.off('Network.requestWillBeSent', this.#request);
    session.off('Network.responseReceived', this.#response);
    session.off('Network.loadingFinished', this.#finished);
    session.off('Network.loadingFailed', this.#failed);
    session.off('Network.requestServedFromCache', this.#cache);
    session.off('Page.frameStartedNavigating', this.#navigation);
    session.off('Page.navigatedWithinDocument', this.#sameDocument);
    session.off('Page.javascriptDialogOpening', this.#dialog);
    session.off('Page.windowOpen', this.#popup);
  }
  #detach(): void {
    if (this.#detached) {
      return;
    }
    this.#detached = true;
    this.#detachFacts();
    this.#source?.session.off('Page.frameNavigated', this.#committed);
    this.#source?.session.off(CDPSessionEvent.Disconnected, this.#lost);
    this.#source?.page.off('close', this.#lost);
  }
  dispose(): void {
    if (!this.#initial && this.#startedAt !== undefined) {
      this.#partial = true;
      this.#effectPartial = true;
    }
    this.#invalid = true;
    clearTimeout(this.#expiry);
    this.#detach();
  }
}
