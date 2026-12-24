/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {randomUUID} from 'node:crypto';

import type {McpPage} from '../McpPage.js';
import {
  CDPSessionEvent,
  type CDPSession,
  type CDPSessionEvents,
  type HTTPRequest,
  type Page,
  type Protocol,
} from '../third_party/browser.js';

import {
  buildFulfillResponse,
  matchesNetworkOverride,
  NetworkOverrideCleanupError,
  normalizeNetworkOverride,
  type NetworkOverrideInput,
  type NormalizedNetworkOverride,
  type OverrideAddResult,
  type OverrideClearResult,
  type OverrideInterceptionState,
  type OverrideListing,
  type OverrideRemoveResult,
  type OverrideRuleSummary,
} from './NetworkOverrideRule.js';

export interface OverrideSession extends Pick<CDPSession, 'send' | 'detach'> {
  on<K extends keyof CDPSessionEvents>(
    event: K,
    handler: (event: CDPSessionEvents[K]) => void,
  ): void;
  off<K extends keyof CDPSessionEvents>(
    event: K,
    handler?: (event: CDPSessionEvents[K]) => void,
  ): void;
}

interface Rule {
  input: NormalizedNetworkOverride;
  summary: OverrideRuleSummary;
}

interface SessionHandle {
  session: OverrideSession;
  pptrPage: Page;
  closed: boolean;
  stopping: boolean;
  paused: (event: Protocol.Fetch.RequestPausedEvent) => void;
  failed: (request: HTTPRequest) => void;
  disconnected: () => void;
}

interface PendingRequest {
  event: Protocol.Fetch.RequestPausedEvent;
  handle: SessionHandle;
  rule?: Rule;
  timer?: ReturnType<typeof setTimeout>;
  terminal?: Promise<void>;
  effect?: Promise<void>;
  confirmed: boolean;
  uncertain: boolean;
  browserCancelled: boolean;
  stopWaiting: AbortController;
}

async function within<T>(
  promise: Promise<T>,
  deadline: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw new Error('CDP wait stopped');
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('CDP operation timed out')),
          Math.max(0, deadline - Date.now()),
        );
        onAbort = () => reject(new Error('CDP wait stopped'));
        signal?.addEventListener('abort', onAbort, {once: true});
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PageNetworkOverrides {
  #rules = new Map<string, Rule>();
  #pending = new Map<string, PendingRequest>();
  #handle?: SessionHandle;
  #creating?: Promise<OverrideSession>;
  #initializing?: Promise<void>;
  #cleanupPromise?: Promise<void>;
  #state: OverrideInterceptionState = 'inactive';
  #lastError?: OverrideListing['lastError'];
  #disposed = false;
  #generation = 0;
  #uncertainRequestCount = 0;
  #targetGone = new AbortController();

  constructor(
    private readonly page: McpPage,
    private readonly options: {
      assertCanOverride: () => void;
      withOwnedPage: (action: () => Promise<void>) => Promise<void>;
      createSession?: () => Promise<OverrideSession>;
      onScopeLost?: () => void;
    },
  ) {}

  async add(input: NetworkOverrideInput): Promise<OverrideAddResult> {
    this.#assertAdd();
    const normalized = normalizeNetworkOverride(input);
    if (this.#rules.size >= 100) {
      throw new Error('Maximum 100 rules per page');
    }
    const generation = this.#generation;
    const ruleId = randomUUID();
    let action: OverrideRuleSummary['action'];
    if (normalized.action.type === 'fulfill') {
      const {body, ...metadata} = normalized.action;
      action = {
        ...metadata,
        bodyByteLength: Buffer.byteLength(body, metadata.bodyEncoding),
      };
    } else {
      action = normalized.action;
    }
    const summary: OverrideRuleSummary = {
      ruleId,
      match: normalized.match,
      action,
      priority: normalized.priority,
      delayMs: normalized.delayMs,
      matchedCount: 0,
      completedCount: 0,
      cancelledCount: 0,
      pendingCount: 0,
    };
    this.#rules.set(ruleId, {input: normalized, summary});
    try {
      await this.#ensureSession();
      if (generation !== this.#generation) {
        throw new Error('Interception stopped during add');
      }
      this.#assertAdd();
    } catch (error) {
      this.#rules.delete(ruleId);
      if (generation === this.#generation) {
        await this.#cleanup(Date.now() + 2000);
      }
      throw error;
    }
    return {
      pageId: this.page.id,
      ruleId,
      rule: structuredClone(summary),
      interceptionState: this.#state,
    };
  }

  #assertAdd(): void {
    this.options.assertCanOverride();
    if (this.#disposed) {
      throw new Error('Controller disposed');
    }
    if (this.#state === 'stopping' || this.#state === 'cleanup_failed') {
      throw new Error(`Cannot add while interception is ${this.#state}`);
    }
  }

  #ensureSession(): Promise<void> {
    if (this.#initializing) {
      return this.#initializing;
    }
    if (this.#handle) {
      return Promise.resolve();
    }
    const generation = this.#generation;
    this.#uncertainRequestCount = 0;
    this.#creating =
      this.options.createSession?.() ?? this.page.pptrPage.createCDPSession();
    const creation = this.#creating;
    const initialization = (async () => {
      try {
        const session = await creation;
        if (this.#creating === creation) {
          this.#creating = undefined;
        }
        if (this.#targetGone.signal.aborted) {
          throw new Error('Target destroyed during session creation');
        }
        const handle: SessionHandle = {
          session,
          pptrPage: this.page.pptrPage,
          closed: false,
          stopping: false,
          paused: event => this.#onPaused(handle, event),
          failed: request => this.#onRequestFailed(handle, request),
          disconnected: () => this.#onDisconnected(handle),
        };
        this.#handle = handle;
        session.on('Fetch.requestPaused', handle.paused);
        session.on(CDPSessionEvent.Disconnected, handle.disconnected);
        handle.pptrPage.on('requestfailed', handle.failed);
        if (generation !== this.#generation || this.#disposed) {
          if (!this.#cleanupPromise) {
            await this.#cleanup(Date.now() + 2000);
          }
          throw new Error('Interception stopped during session creation');
        }
        await session.send('Fetch.enable', {
          patterns: [
            {
              urlPattern: 'http://*',
              resourceType: 'XHR',
              requestStage: 'Request',
            },
            {
              urlPattern: 'http://*',
              resourceType: 'Fetch',
              requestStage: 'Request',
            },
            {
              urlPattern: 'https://*',
              resourceType: 'XHR',
              requestStage: 'Request',
            },
            {
              urlPattern: 'https://*',
              resourceType: 'Fetch',
              requestStage: 'Request',
            },
          ],
        });
        if (
          generation !== this.#generation ||
          this.#disposed ||
          handle.closed
        ) {
          throw new Error('Interception stopped during enable');
        }
        this.#state = 'active';
      } catch (error) {
        if (this.#creating === creation) {
          this.#creating = undefined;
        }
        if (generation === this.#generation) {
          this.#lastError = {message: message(error), uncertainRequestCount: 0};
          await this.#cleanup(Date.now() + 2000);
        }
        throw error;
      }
    })().finally(() => {
      if (this.#initializing === initialization) {
        this.#initializing = undefined;
      }
    });
    this.#initializing = initialization;
    return this.#initializing;
  }

  hasRules(): boolean {
    if (
      this.#disposed ||
      this.#initializing ||
      this.#state === 'stopping' ||
      this.#state === 'cleanup_failed' ||
      this.#uncertainRequestCount > 0
    ) {
      throw new Error('Network override measurement state is unknown');
    }
    return this.#rules.size > 0;
  }

  list(): OverrideListing {
    this.options.assertCanOverride();
    return {
      pageId: this.page.id,
      interceptionState: this.#state,
      rules: structuredClone(
        [...this.#rules.values()]
          .reverse()
          .sort((first, second) => second.input.priority - first.input.priority)
          .map(rule => rule.summary),
      ),
      pendingCount: this.#matchedPendingCount(),
      ...(this.#lastError ? {lastError: {...this.#lastError}} : {}),
    };
  }

  #matchedPendingCount(): number {
    let count = 0;
    for (const request of this.#pending.values()) {
      if (request.rule) {
        count++;
      }
    }
    return count;
  }

  #onPaused(
    handle: SessionHandle,
    event: Protocol.Fetch.RequestPausedEvent,
  ): void {
    if (
      handle !== this.#handle ||
      handle.closed ||
      this.#pending.has(event.requestId)
    ) {
      return;
    }
    let rule: Rule | undefined;
    for (const candidate of this.#rules.values()) {
      if (
        matchesNetworkOverride(candidate.input, event) &&
        (!rule || candidate.input.priority >= rule.input.priority)
      ) {
        rule = candidate;
      }
    }
    const overQuota = this.#matchedPendingCount() >= 1000;
    const request: PendingRequest = {
      event,
      handle,
      rule,
      confirmed: false,
      uncertain: false,
      browserCancelled: false,
      stopWaiting: new AbortController(),
    };
    this.#pending.set(event.requestId, request);
    if (rule) {
      rule.summary.matchedCount++;
      rule.summary.pendingCount++;
    }
    if (
      handle.stopping ||
      this.#state === 'stopping' ||
      this.#state === 'cleanup_failed'
    ) {
      void this.#finish(request, 'Aborted');
    } else if (rule && overQuota) {
      this.#lastError = {
        message: 'Exceeded limit of 1000 pending matched requests per page',
        uncertainRequestCount: this.#uncertainRequestCount,
      };
      void this.#finish(request, 'Failed');
    } else if (rule?.input.delayMs) {
      request.timer = setTimeout(
        () => this.#execute(request),
        rule.input.delayMs,
      );
    } else {
      this.#execute(request);
    }
  }

  #execute(request: PendingRequest): void {
    if (request.handle !== this.#handle || request.handle.closed) {
      return;
    }
    try {
      this.options.assertCanOverride();
    } catch {
      void this.#finish(request, 'Aborted');
      void this.#cleanup(Date.now() + 2000).catch(() => {});
      return;
    }
    const execute = async (): Promise<void> => {
      await this.#finish(
        request,
        request.handle.stopping ? 'Aborted' : undefined,
      );
      // A deadline only stops waiting. Keep the ownership scope until the
      // actual CDP command settles, including rejection caused by teardown.
      await request.effect?.catch(() => {});
    };
    void this.options.withOwnedPage(execute).catch(() => {
      void this.#finish(request, 'Aborted');
      void this.#cleanup(Date.now() + 2000).catch(() => {});
    });
  }

  #finish(
    request: PendingRequest,
    errorReason?: Protocol.Network.ErrorReason,
  ): Promise<void> {
    if (request.terminal) {
      return request.terminal;
    }
    clearTimeout(request.timer);
    if (this.#browserCancelled(request)) {
      this.#forgetRequest(request);
      request.terminal = Promise.resolve();
      return request.terminal;
    }
    const {session} = request.handle;
    const terminal = Promise.withResolvers<void>();
    request.terminal = terminal.promise;
    const {requestId} = request.event;
    const rule = request.rule;
    // Commit before sending: an event or cleanup may run while CDP is in flight.
    const send = async (): Promise<void> => {
      if (errorReason) {
        await session.send('Fetch.failRequest', {requestId, errorReason});
      } else if (rule?.input.action.type === 'fulfill') {
        await session.send('Fetch.fulfillRequest', {
          requestId,
          ...buildFulfillResponse(rule.input, request.event.request.method),
        });
      } else if (rule?.input.action.type === 'fail') {
        await session.send('Fetch.failRequest', {
          requestId,
          errorReason: rule.input.action.errorReason,
        });
      } else {
        await session.send('Fetch.continueRequest', {requestId});
      }
    };
    request.effect = send();
    void within(
      request.effect,
      Date.now() + 2000,
      request.stopWaiting.signal,
    ).then(
      () => {
        request.confirmed = true;
        if (rule) {
          if (errorReason === 'Aborted') {
            rule.summary.cancelledCount++;
          } else {
            rule.summary.completedCount++;
          }
        }
        this.#forgetRequest(request);
        terminal.resolve();
      },
      error => {
        if (this.#browserCancelled(request)) {
          this.#forgetRequest(request);
        } else if (
          !request.handle.closed &&
          !request.stopWaiting.signal.aborted
        ) {
          this.#markUncertain(request, error);
          if (!request.handle.stopping) {
            void this.#cleanup(Date.now() + 2000).catch(() => {});
          }
        }
        terminal.resolve();
      },
    );
    return terminal.promise;
  }

  #forgetRequest(request: PendingRequest): void {
    clearTimeout(request.timer);
    request.stopWaiting.abort();
    if (this.#pending.get(request.event.requestId) === request) {
      this.#pending.delete(request.event.requestId);
      if (request.rule) {
        request.rule.summary.pendingCount--;
      }
    }
  }

  #markUncertain(request: PendingRequest, error: unknown): void {
    if (request.uncertain || request.confirmed) {
      return;
    }
    request.uncertain = true;
    this.#uncertainRequestCount++;
    this.#lastError = {
      message: `${message(error)} (Fetch requestId: ${request.event.requestId}, Network requestId: ${request.event.networkId ?? 'unavailable'})`,
      uncertainRequestCount: this.#uncertainRequestCount,
    };
  }

  #onRequestFailed(handle: SessionHandle, failed: HTTPRequest): void {
    if (
      handle !== this.#handle ||
      handle.closed ||
      !('id' in failed) ||
      typeof failed.id !== 'string'
    ) {
      return;
    }
    for (const request of this.#pending.values()) {
      if (request.handle === handle && request.event.networkId === failed.id) {
        // Событие подтверждает сбой независимо от истории навигации.
        request.browserCancelled = true;
      }
    }
  }

  #browserCancelled(request: PendingRequest): boolean {
    if (request.browserCancelled) {
      return true;
    }
    if (!request.event.networkId) {
      return false;
    }
    try {
      const id = this.page.resolveCdpRequestId(request.event.networkId);
      return (
        id !== undefined &&
        this.page.getNetworkRequestById(id).failure() !== null
      );
    } catch {
      return false;
    }
  }

  async remove(ruleId: string): Promise<OverrideRemoveResult> {
    const rule = this.#rules.get(ruleId);
    const removed = this.#rules.delete(ruleId);
    const before = rule?.summary.cancelledCount ?? 0;
    const deadline = Date.now() + 2000;
    if (!this.#rules.size) {
      await this.#cleanup(deadline);
    } else if (rule) {
      await this.#abortRequests(
        [...this.#pending.values()].filter(request => request.rule === rule),
        Date.now() + 650,
      );
      if (this.#uncertainRequestCount) {
        await this.#cleanup(deadline);
      }
    }
    return {
      pageId: this.page.id,
      removed,
      cancelledRequestCount: (rule?.summary.cancelledCount ?? 0) - before,
      interceptionState: this.#state,
    };
  }

  async clear(): Promise<OverrideClearResult> {
    const rules = [...this.#rules.values()];
    const removedRuleCount = this.#rules.size;
    const before = rules.reduce(
      (count, rule) => count + rule.summary.cancelledCount,
      0,
    );
    await this.#cleanup(Date.now() + 2000);
    return {
      pageId: this.page.id,
      removedRuleCount,
      cancelledRequestCount:
        rules.reduce((count, rule) => count + rule.summary.cancelledCount, 0) -
        before,
      interceptionState: this.#state,
    };
  }

  async #abortRequests(
    requests: PendingRequest[],
    deadline: number,
  ): Promise<void> {
    await Promise.all(
      requests.map(async request => {
        try {
          await within(
            this.#finish(request, 'Aborted'),
            deadline,
            this.#targetGone.signal,
          );
        } catch (error) {
          if (
            !this.#targetGone.signal.aborted &&
            (!request.handle.closed || request.handle.stopping)
          ) {
            this.#markUncertain(request, error);
          }
        }
      }),
    );
  }

  #cleanup(deadline: number): Promise<void> {
    if (this.#cleanupPromise) {
      return this.#cleanupPromise;
    }
    this.#state = 'stopping';
    this.#generation++;
    this.#rules.clear();
    if (this.#handle) {
      this.#handle.stopping = true;
    }
    for (const request of this.#pending.values()) {
      clearTimeout(request.timer);
    }
    const operation = Promise.resolve().then(async () => {
      let cleanupError: unknown;
      if (this.#creating) {
        try {
          await within(
            this.#creating,
            Date.now() + (deadline - Date.now()) / 3,
            this.#targetGone.signal,
          );
        } catch (error) {
          cleanupError = error;
        }
      }
      const handle = this.#handle;
      if (handle) {
        handle.stopping = true;
        await this.#abortRequests(
          [...this.#pending.values()],
          Date.now() + (deadline - Date.now()) / 3,
        );
        if (!handle.closed) {
          try {
            await within(
              handle.session.send('Fetch.disable'),
              Date.now() + (deadline - Date.now()) / 2,
              this.#targetGone.signal,
            );
          } catch (error) {
            cleanupError = error;
          }
          if (!handle.closed) {
            try {
              await within(
                handle.session.detach(),
                deadline,
                this.#targetGone.signal,
              );
              handle.closed = true;
            } catch (error) {
              cleanupError = error;
            }
          }
        }
        // Paused events can still arrive while disable/detach is in flight.
        await this.#abortRequests(
          [...this.#pending.values()].filter(request => !request.uncertain),
          deadline,
        );
        for (const request of this.#pending.values()) {
          if (!request.confirmed && !request.uncertain) {
            this.#markUncertain(
              request,
              new Error('Terminal action unconfirmed during teardown'),
            );
          }
          this.#forgetRequest(request);
        }
        if (handle.closed) {
          this.#initializing = undefined;
          this.#removeListeners(handle);
          if (this.#handle === handle) {
            this.#handle = undefined;
          }
        }
      }
      this.#state =
        this.#handle || this.#creating ? 'cleanup_failed' : 'inactive';
      const uncertain = this.#uncertainRequestCount;
      if (this.#state === 'cleanup_failed' || uncertain) {
        this.#lastError = {
          message: uncertain
            ? (this.#lastError?.message ?? 'Uncertain requests')
            : message(cleanupError ?? 'Interception cleanup unconfirmed'),
          uncertainRequestCount: uncertain,
        };
        throw new NetworkOverrideCleanupError(
          this.#lastError.message,
          this.#state,
          uncertain,
        );
      }
    });
    this.#cleanupPromise = operation.finally(() => {
      this.#cleanupPromise = undefined;
    });
    return this.#cleanupPromise;
  }

  #removeListeners(handle: SessionHandle): void {
    handle.session.off('Fetch.requestPaused', handle.paused);
    handle.session.off(CDPSessionEvent.Disconnected, handle.disconnected);
    handle.pptrPage.off('requestfailed', handle.failed);
  }

  #onDisconnected(handle: SessionHandle): void {
    if (handle.closed) {
      return;
    }
    handle.closed = true;
    this.#removeListeners(handle);
    if (handle !== this.#handle) {
      return;
    }
    if (!handle.stopping) {
      for (const request of this.#pending.values()) {
        this.#forgetRequest(request);
      }
    }
    this.#handle = undefined;
    this.#rules.clear();
    this.#state = handle.stopping ? 'stopping' : 'inactive';
    this.#generation++;
    if (!handle.stopping) {
      this.#disposed = true;
      this.options.onScopeLost?.();
    }
  }

  async dispose(deadline: number = Date.now() + 2000): Promise<void> {
    this.#disposed = true;
    await this.#cleanup(deadline);
  }

  targetDestroyed(): void {
    this.#disposed = true;
    this.#generation++;
    this.#targetGone.abort();
    const handle = this.#handle;
    if (handle) {
      handle.closed = true;
      this.#removeListeners(handle);
    }
    for (const request of this.#pending.values()) {
      this.#forgetRequest(request);
    }
    this.#handle = undefined;
    this.#creating = undefined;
    this.#initializing = undefined;
    this.#rules.clear();
    this.#state = 'inactive';
  }
}
