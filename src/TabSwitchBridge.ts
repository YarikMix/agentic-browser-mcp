// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {randomUUID} from 'node:crypto';

import {
  markTabFailure,
  readBridgeEvidence,
  tabData,
  tabFailureReason,
  type TabDiagnostics,
  type TabDiagnosticReason,
  type TabBridgeStage as BridgeStage,
} from './TabDiagnostics.js';

import type {
  CdpBrowser,
  BrowserCDPSession,
  Protocol,
} from './third_party/browser.js';
import {markBridgeDiagnostic} from './utils/errorHandling.js';
import {
  TAB_SWITCH_CONTROL_URL,
  TAB_SWITCH_EXTENSION_ID,
  TAB_SWITCH_MARKER_URL,
  TAB_SWITCH_ORIGIN,
  TAB_SWITCH_PROTOCOL,
  TAB_SWITCH_VERSION,
} from './utils/tabSwitchOrigin.js';

export interface NativePair {
  readonly windowId: number;
  readonly first: {readonly tabId: number; readonly targetId: string};
  readonly second: {readonly tabId: number; readonly targetId: string};
}

export class TabSwitchBridgeError extends Error {
  readonly stage: BridgeStage;
  readonly refusalReason?: string;
  readonly effectPossible: boolean;
  readonly unresolvedMarkers: number;
  readonly cleanupErrors: readonly unknown[];

  constructor(
    reason: string,
    options: {
      cause?: unknown;
      stage?: BridgeStage;
      refusalReason?: string;
      effectPossible?: boolean;
      unresolvedMarkers?: number;
      cleanupErrors?: readonly unknown[];
      diagnosticReason?: TabDiagnosticReason;
    } = {},
  ) {
    super(`Tab switch bridge [${options.stage ?? 'preflight'}]: ${reason}`, {
      cause: options.cause,
    });
    markBridgeDiagnostic(this);
    markTabFailure(
      this,
      options.diagnosticReason ??
        tabFailureReason(options.cause) ??
        'bridge-unavailable',
    );
    this.stage = options.stage ?? 'preflight';
    this.refusalReason = options.refusalReason;
    this.effectPossible = options.effectPossible ?? false;
    this.unresolvedMarkers = options.unresolvedMarkers ?? 0;
    this.cleanupErrors = options.cleanupErrors ?? [];
  }
}

interface Operation {
  diagnostic?: TabDiagnostics;
  root: BrowserCDPSession;
  control: BrowserCDPSession;
  controlContextUniqueId: string;
  operationId: string;
  deadline: number;
  signal: AbortSignal;
  effectPossible: boolean;
  stage: BridgeStage;
  cleanupErrors: unknown[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function nativeIds(value: unknown): value is {
  windowId: number;
  first: {tabId: number};
  second: {tabId: number};
} {
  return (
    record(value) &&
    positiveId(value.windowId) &&
    record(value.first) &&
    positiveId(value.first.tabId) &&
    record(value.second) &&
    positiveId(value.second.tabId) &&
    value.first.tabId !== value.second.tabId
  );
}

const refusalReasons: Record<string, TabDiagnosticReason> = {
  INVALID_OPERATION: 'unavailable',
  INVALID_MARKER: 'marker-changed',
  INCOMPATIBLE_CONTROL: 'bridge-incompatible',
  CANCELLED: 'cancelled',
  DEADLINE: 'deadline',
  INVALID_PAIR: 'membership-changed',
  WINDOW_CHANGED: 'window-changed',
  WINDOW_FOCUSED: 'window-focused',
  WINDOW_MINIMIZED: 'window-minimized',
  PAIR_CHANGED: 'pair-unavailable',
  EXTERNAL_CHANGE: 'pair-unavailable',
  ACTIVATION_UNCONFIRMED: 'activation-unconfirmed',
  MARKER_CHANGED: 'marker-changed',
  API_FAILED: 'api-failed',
};

function remoteException(details: Protocol.Runtime.ExceptionDetails): Error {
  return new Error(details.exception?.description ?? details.text, {
    cause: details,
  });
}

const markerIdentity = `async () => {
  const tab = await chrome.tabs.getCurrent();
  return {href: location.href, id: chrome.runtime.id,
    version: chrome.runtime.getManifest().version,
    tabId: tab?.id, windowId: tab?.windowId};
}`;

export class TabSwitchBridge {
  readonly #connection: CdpBrowser['_connection'] | undefined;
  readonly #pairs = new WeakSet<NativePair>();
  #busy = false;
  #observationOperation?: Operation;

  constructor(connection: CdpBrowser['_connection'] | undefined) {
    this.#connection = connection;
  }

  async withObservation<T>(
    signal: AbortSignal,
    action: () => Promise<T>,
    diagnostic?: TabDiagnostics,
  ): Promise<T> {
    return await this.#withControl(
      signal,
      async operation => {
        this.#observationOperation = operation;
        try {
          const value = await action();
          await this.#invoke(operation, 'finish', {});
          return value;
        } finally {
          this.#observationOperation = undefined;
        }
      },
      true,
      diagnostic,
    );
  }

  async createPair(signal: AbortSignal): Promise<NativePair> {
    return await this.#withControl(signal, async operation => {
      const markers = [randomUUID(), randomUUID()];
      let created: unknown;
      try {
        created = await this.#invoke(operation, 'create', {markers});
        if (!nativeIds(created)) {
          throw markTabFailure(
            new Error('Invalid native pair response'),
            'invalid-response',
          );
        }
        const first = await this.#bindMarker(
          operation,
          markers[0],
          created.first.tabId,
          created.windowId,
        );
        const second = await this.#bindMarker(
          operation,
          markers[1],
          created.second.tabId,
          created.windowId,
        );
        if (first === second) {
          throw new Error('Marker target identities are not unique');
        }
        const pair = Object.freeze({
          windowId: created.windowId,
          first: Object.freeze({tabId: created.first.tabId, targetId: first}),
          second: Object.freeze({
            tabId: created.second.tabId,
            targetId: second,
          }),
        });
        await this.#checkTargets(operation, pair);
        await this.#invoke(operation, 'verify', {
          pair,
          activeTabId: pair.first.tabId,
        });
        this.#pairs.add(pair);
        return pair;
      } catch (cause) {
        const failedStage = operation.stage;
        const primaryBridge: TabDiagnostics['data']['bridge'] = operation
          .diagnostic?.data.bridge
          ? {
              ...operation.diagnostic.data.bridge,
              stage: failedStage,
              reason: tabFailureReason(cause) ?? 'bridge-unavailable',
            }
          : undefined;
        const cleanupErrors: unknown[] = [];
        let unresolvedMarkers =
          cause instanceof TabSwitchBridgeError && cause.stage === 'create'
            ? cause.unresolvedMarkers
            : operation.effectPossible
              ? 2
              : 0;
        if (
          nativeIds(created) &&
          !signal.aborted &&
          Date.now() < operation.deadline
        ) {
          try {
            await this.#invoke(operation, 'discard', {
              windowId: created.windowId,
              tabs: [
                {tabId: created.first.tabId, marker: markers[0]},
                {tabId: created.second.tabId, marker: markers[1]},
              ],
            });
            unresolvedMarkers = 0;
          } catch (error) {
            operation.diagnostic?.cleanup(error, 'bridge');
            cleanupErrors.push(error);
          }
        }
        if (operation.diagnostic && primaryBridge) {
          const cleanupBridge = operation.diagnostic.data.bridge;
          operation.diagnostic.data.bridge = {
            ...primaryBridge,
            events: cleanupBridge?.events,
            eventsTruncated: cleanupBridge?.eventsTruncated,
          };
        }
        throw new TabSwitchBridgeError('pair creation failed', {
          cause,
          stage: failedStage,
          effectPossible: operation.effectPossible,
          unresolvedMarkers,
          cleanupErrors,
          diagnosticReason: tabFailureReason(cause),
        });
      }
    });
  }

  async activate(
    pair: NativePair,
    fromTabId: number,
    toTabId: number,
    signal: AbortSignal,
  ): Promise<void> {
    this.#requirePair(pair);
    if (
      fromTabId === toTabId ||
      ![pair.first.tabId, pair.second.tabId].includes(fromTabId) ||
      ![pair.first.tabId, pair.second.tabId].includes(toTabId)
    ) {
      throw new TabSwitchBridgeError('invalid pair direction');
    }
    let activationAttempted = false;
    try {
      await this.#withControl(signal, async operation => {
        await this.#checkTargets(operation, pair);
        activationAttempted = true;
        await this.#invoke(operation, 'activate', {pair, fromTabId, toTabId});
        await this.#checkTargets(operation, pair);
      });
    } catch (error) {
      if (activationAttempted) {
        this.#pairs.delete(pair);
      }
      throw error;
    }
  }

  async verify(
    pair: NativePair,
    activeTabId: number,
    signal: AbortSignal,
  ): Promise<void> {
    this.#requirePair(pair);
    await this.#withControl(signal, async operation => {
      await this.#checkTargets(operation, pair);
      await this.#invoke(operation, 'verify', {pair, activeTabId});
      await this.#checkTargets(operation, pair);
    });
  }

  #requirePair(pair: NativePair): void {
    if (!this.#pairs.has(pair)) {
      throw new TabSwitchBridgeError('pair is not bound to this browser', {
        diagnosticReason: 'pair-unavailable',
      });
    }
  }

  #check(operation: Pick<Operation, 'signal' | 'deadline'>): void {
    operation.signal.throwIfAborted();
    if (Date.now() >= operation.deadline) {
      throw markTabFailure(
        new Error('Bridge operation deadline expired'),
        'deadline',
      );
    }
  }

  async #invoke(
    operation: Operation,
    method: 'create' | 'activate' | 'verify' | 'discard' | 'finish',
    input: Record<string, unknown>,
  ): Promise<unknown> {
    operation.stage = method;
    operation.diagnostic?.bridgeStage(method);
    this.#check(operation);
    operation.deadline = Date.now() + 5000;
    const mutates =
      method === 'create' || method === 'activate' || method === 'discard';
    const priorEffectPossible = operation.effectPossible;
    if (mutates) {
      operation.effectPossible = true;
    }
    if (method === 'create' || method === 'activate') {
      operation.diagnostic?.dispatched();
    }
    const {result, exceptionDetails} = await operation.control.send(
      'Runtime.evaluate',
      {
        expression: `globalThis.tabSwitchControl.${method}(${JSON.stringify({
          ...input,
          operationId: operation.operationId,
          deadline: operation.deadline,
        })})`,
        awaitPromise: true,
        returnByValue: true,
        uniqueContextId: operation.controlContextUniqueId,
      },
      {timeout: Math.max(1, operation.deadline - Date.now())},
    );
    const response: unknown = result.value;
    if (exceptionDetails) {
      throw remoteException(exceptionDetails);
    }
    const ok = tabData(response, 'ok');
    if (typeof ok !== 'boolean') {
      throw markTabFailure(
        new Error('Invalid control response'),
        'invalid-response',
      );
    }
    const evidenceValue = tabData(response, 'evidence');
    const evidence = readBridgeEvidence(evidenceValue, method);
    operation.diagnostic?.receiveBridge(evidence, operation.stage);
    if (!ok) {
      const effectPossible = tabData(response, 'effectPossible');
      if (mutates && effectPossible === false) {
        operation.effectPossible = priorEffectPossible;
      }
      const responseReason = tabData(response, 'reason');
      const reason =
        typeof responseReason === 'string' && /^[A-Z_]+$/.test(responseReason)
          ? responseReason
          : 'CONTROL_REFUSED';
      let cause: Error | undefined;
      const remoteCause = tabData(response, 'cause');
      const message = tabData(remoteCause, 'message');
      if (typeof message === 'string') {
        cause = new Error(message, {cause: remoteCause});
      }
      let unresolvedMarkers =
        method === 'create' && operation.effectPossible ? 2 : 0;
      const partial = tabData(response, 'partial');
      const tabIds = tabData(partial, 'tabIds');
      if (
        unresolvedMarkers &&
        positiveId(tabData(partial, 'windowId')) &&
        Array.isArray(tabIds) &&
        tabIds.every(positiveId)
      ) {
        unresolvedMarkers = Math.min(2, new Set(tabIds).size);
      }
      let diagnosticReason = evidence?.reason ?? 'unknown';
      if (
        diagnosticReason === 'unknown' &&
        Object.hasOwn(refusalReasons, reason)
      ) {
        diagnosticReason = refusalReasons[reason] ?? 'unknown';
      }
      if (operation.diagnostic?.data.bridge) {
        operation.diagnostic.data.bridge.reason = diagnosticReason;
      }
      throw new TabSwitchBridgeError(reason, {
        cause,
        stage: operation.stage,
        refusalReason: effectPossible === false ? reason : undefined,
        effectPossible: operation.effectPossible,
        unresolvedMarkers,
        diagnosticReason,
      });
    }
    this.#check(operation);
    return tabData(response, 'value');
  }

  async #attach(
    root: BrowserCDPSession,
    targetId: string,
    deadline: number,
    cleanupErrors: unknown[],
  ): Promise<BrowserCDPSession> {
    const {sessionId} = await root.send(
      'Target.attachToTarget',
      {
        targetId,
        flatten: true,
      },
      {timeout: Math.max(1, deadline - Date.now())},
    );
    const session = root.connection()?.session(sessionId);
    if (!session) {
      try {
        await root.send(
          'Target.detachFromTarget',
          {sessionId},
          {timeout: 1000},
        );
      } catch (error) {
        cleanupErrors.push(error);
      }
      throw new Error('Attached CDP session unavailable');
    }
    return session;
  }

  async #bindMarker(
    operation: Operation,
    marker: string,
    tabId: number,
    windowId: number,
  ): Promise<string> {
    operation.stage = 'bind-marker';
    operation.diagnostic?.bridgeStage('bind-marker');
    this.#check(operation);
    const url = `${TAB_SWITCH_MARKER_URL}#${marker}`;
    const {targetInfos} = await operation.root.send(
      'Target.getTargets',
      undefined,
      {
        timeout: Math.max(1, operation.deadline - Date.now()),
      },
    );
    const matches = targetInfos.filter(
      info => info.type === 'page' && info.url === url,
    );
    const [target] = matches;
    if (matches.length !== 1 || !target) {
      throw markTabFailure(
        new Error('Marker target is not unique'),
        'marker-changed',
      );
    }
    const session = await this.#attach(
      operation.root,
      target.targetId,
      operation.deadline,
      operation.cleanupErrors,
    );
    let bindingFailed = false;
    try {
      const {result, exceptionDetails} = await session.send(
        'Runtime.evaluate',
        {
          expression: `(${markerIdentity})()`,
          awaitPromise: true,
          returnByValue: true,
        },
        {timeout: Math.max(1, operation.deadline - Date.now())},
      );
      const identity: unknown = result.value;
      if (exceptionDetails) {
        throw remoteException(exceptionDetails);
      }
      if (
        !record(identity) ||
        identity.href !== url ||
        identity.id !== TAB_SWITCH_EXTENSION_ID ||
        identity.version !== TAB_SWITCH_VERSION ||
        identity.tabId !== tabId ||
        identity.windowId !== windowId
      ) {
        throw markTabFailure(
          new Error('Marker native identity does not match'),
          'marker-changed',
        );
      }
      const {targetInfo} = await operation.root.send(
        'Target.getTargetInfo',
        {
          targetId: target.targetId,
        },
        {timeout: Math.max(1, operation.deadline - Date.now())},
      );
      if (targetInfo.type !== 'page' || targetInfo.url !== url) {
        throw markTabFailure(
          new Error('Marker document changed during binding'),
          'marker-changed',
        );
      }
      this.#check(operation);
      return target.targetId;
    } catch (error) {
      bindingFailed = true;
      throw error;
    } finally {
      try {
        await operation.root.send(
          'Target.detachFromTarget',
          {
            sessionId: session.id(),
          },
          {timeout: 1000},
        );
      } catch (error) {
        operation.cleanupErrors.push(error);
        if (!bindingFailed) {
          throw new TabSwitchBridgeError('marker session cleanup failed', {
            stage: 'bind-marker',
            effectPossible: operation.effectPossible,
            diagnosticReason: 'cleanup-failed',
          });
        }
      }
    }
  }

  async #checkTargets(operation: Operation, pair: NativePair): Promise<void> {
    operation.stage = 'inspect-pair';
    operation.diagnostic?.bridgeStage('inspect-pair');
    this.#check(operation);
    const {targetInfos} = await operation.root.send(
      'Target.getTargets',
      undefined,
      {
        timeout: Math.max(1, operation.deadline - Date.now()),
      },
    );
    for (const member of [pair.first, pair.second]) {
      const matches = targetInfos.filter(
        info => info.targetId === member.targetId && info.type === 'page',
      );
      if (matches.length !== 1) {
        throw markTabFailure(
          new Error('Bound pair target no longer exists'),
          'target-unavailable',
        );
      }
    }
    this.#check(operation);
  }

  async #waitForControlDocument(
    control: BrowserCDPSession,
    signal: AbortSignal,
    deadline: number,
  ): Promise<string> {
    const committed = Promise.withResolvers<Protocol.Page.Frame | Error>();
    const execution = Promise.withResolvers<
      Protocol.Runtime.ExecutionContextDescription | Error
    >();
    let frame: Protocol.Page.Frame | undefined;
    let invalid: Error | undefined;
    const fail = (error: Error): void => {
      invalid ??= error;
      committed.resolve(error);
      execution.resolve(error);
    };
    const check = (): void => {
      signal.throwIfAborted();
      if (invalid) {
        throw invalid;
      }
      if (Date.now() >= deadline) {
        throw markTabFailure(
          new Error('Hidden control document deadline expired'),
          'deadline',
        );
      }
    };
    const remaining = (): number => Math.max(1, deadline - Date.now());
    const onFrame = ({
      frame: next,
    }: Protocol.Page.FrameNavigatedEvent): void => {
      if (next.parentId) {
        return;
      }
      if (
        frame &&
        (next.id !== frame.id ||
          next.loaderId !== frame.loaderId ||
          next.url !== TAB_SWITCH_CONTROL_URL)
      ) {
        fail(new Error('Hidden control document changed'));
      } else if (next.url === TAB_SWITCH_CONTROL_URL && next.loaderId) {
        committed.resolve(next);
      } else if (next.url !== '' && next.url !== 'about:blank') {
        fail(new Error('Hidden control committed an unexpected document'));
      }
    };
    const onContext = ({
      context,
    }: Protocol.Runtime.ExecutionContextCreatedEvent): void => {
      if (
        frame &&
        context.origin === TAB_SWITCH_ORIGIN &&
        record(context.auxData) &&
        context.auxData.frameId === frame.id &&
        context.auxData.isDefault === true
      ) {
        execution.resolve(context);
      }
    };
    const abort = (): void => {
      const cause: unknown = signal.reason;
      fail(
        cause instanceof Error
          ? cause
          : new Error('Hidden control preparation cancelled', {cause}),
      );
    };
    const timer = setTimeout(
      () =>
        fail(
          markTabFailure(
            new Error('Hidden control document deadline expired'),
            'deadline',
          ),
        ),
      remaining(),
    );
    control.on('Page.frameNavigated', onFrame);
    control.on('Runtime.executionContextCreated', onContext);
    signal.addEventListener('abort', abort, {once: true});
    try {
      check();
      await control.send('Page.enable', {}, {timeout: remaining()});
      check();
      const initial = await control.send('Page.getFrameTree', undefined, {
        timeout: remaining(),
      });
      onFrame({frame: initial.frameTree.frame, type: 'Navigation'});
      const ready = await committed.promise;
      if (ready instanceof Error) {
        throw ready;
      }
      frame = ready;
      check();
      await control.send('Runtime.enable', undefined, {timeout: remaining()});
      const context = await execution.promise;
      if (context instanceof Error) {
        throw context;
      }
      check();
      if (!context.uniqueId) {
        throw new Error('Hidden control execution identity is unavailable');
      }
      const {executionContextId} = await control.send(
        'Page.createIsolatedWorld',
        {
          frameId: frame.id,
          worldName: 'agentic-tab-switch-identity',
        },
        {timeout: remaining()},
      );
      check();
      const {result, exceptionDetails} = await control.send(
        'Runtime.evaluate',
        {
          expression: '({href: location.href, documentUrl: document.URL})',
          contextId: executionContextId,
          returnByValue: true,
        },
        {timeout: remaining()},
      );
      if (exceptionDetails) {
        throw remoteException(exceptionDetails);
      }
      const identity: unknown = result.value;
      if (
        !record(identity) ||
        identity.href !== TAB_SWITCH_CONTROL_URL ||
        identity.documentUrl !== TAB_SWITCH_CONTROL_URL
      ) {
        throw markTabFailure(
          new Error('Hidden control isolated document identity mismatch'),
          'bridge-identity',
        );
      }
      check();
      const {frameTree} = await control.send('Page.getFrameTree', undefined, {
        timeout: remaining(),
      });
      if (
        frameTree.frame.id !== frame.id ||
        frameTree.frame.loaderId !== frame.loaderId ||
        frameTree.frame.url !== TAB_SWITCH_CONTROL_URL
      ) {
        throw new Error(
          'Hidden control committed document changed during preparation',
        );
      }
      check();
      return context.uniqueId;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      control.off('Page.frameNavigated', onFrame);
      control.off('Runtime.executionContextCreated', onContext);
    }
  }

  async #openBrowserSession(
    connection: CdpBrowser['_connection'],
    targetInfo: Protocol.Target.TargetInfo,
    preparation: {signal: AbortSignal; deadline: number},
    cleanupErrors: unknown[],
  ): Promise<BrowserCDPSession> {
    const {signal, deadline} = preparation;
    const stopped = Promise.withResolvers<never>();
    const abort = (): void => stopped.reject(signal.reason);
    const timer = setTimeout(
      () =>
        stopped.reject(
          markTabFailure(
            new Error('Bridge operation deadline expired'),
            'deadline',
          ),
        ),
      Math.max(1, deadline - Date.now()),
    );
    let waiting = true;
    let acquired: BrowserCDPSession | undefined;
    const release = (session: BrowserCDPSession): void => {
      void connection
        .send(
          'Target.detachFromTarget',
          {sessionId: session.id()},
          {timeout: 1000},
        )
        .catch(error => {
          cleanupErrors.push(error);
        });
    };
    signal.addEventListener('abort', abort, {once: true});
    try {
      this.#check(preparation);
      const attachment = connection.createSession(targetInfo).then(session => {
        if (waiting) {
          acquired = session;
        } else {
          release(session);
        }
        return session;
      });
      const session = await Promise.race([attachment, stopped.promise]);
      this.#check(preparation);
      acquired = undefined;
      return session;
    } finally {
      waiting = false;
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      if (acquired) {
        release(acquired);
      }
    }
  }

  async #withControl<T>(
    signal: AbortSignal,
    action: (operation: Operation) => Promise<T>,
    observationScope = false,
    diagnostic?: TabDiagnostics,
  ): Promise<T> {
    signal.throwIfAborted();
    if (this.#observationOperation) {
      const operation = this.#observationOperation;
      if (observationScope || operation.signal !== signal) {
        throw new TabSwitchBridgeError('another bridge operation is active');
      }
      operation.deadline = Date.now() + 5000;
      return await action(operation);
    }
    if (this.#busy) {
      throw new TabSwitchBridgeError('another bridge operation is active');
    }
    this.#busy = true;
    const deadline = Date.now() + 5000;
    const preparation = {signal, deadline};
    const operationId = randomUUID();
    const connection = this.#connection;
    let rootSessionId: string | undefined;
    let root: BrowserCDPSession | undefined;
    let control: BrowserCDPSession | undefined;
    let controlContextUniqueId: string | undefined;
    let targetId: string | undefined;
    let operation: Operation | undefined;
    let stage: BridgeStage = 'open-browser-session';
    const setStage = (next: BridgeStage): void => {
      stage = next;
      diagnostic?.bridgeStage(next);
    };
    setStage(stage);
    let failedStage: BridgeStage | undefined;
    let completed: {value: T} | undefined;
    let actionStarted = false;
    let primary: unknown;
    const cleanupErrors: unknown[] = [];
    let cancellation: Promise<unknown> | undefined;
    const cancel = (): void => {
      if (control && controlContextUniqueId) {
        cancellation = control
          .send(
            'Runtime.evaluate',
            {
              expression: `globalThis.tabSwitchControl.cancel(${JSON.stringify(operationId)})`,
              uniqueContextId: controlContextUniqueId,
              returnByValue: true,
            },
            {timeout: 1000},
          )
          .catch(error => {
            cleanupErrors.push(error);
          });
      }
    };
    try {
      if (!connection) {
        throw new Error('Live browser CDP connection unavailable');
      }
      this.#check(preparation);
      const {targetInfo: browserTarget} = await connection.send(
        'Target.getTargetInfo',
        undefined,
        {timeout: Math.max(1, deadline - Date.now())},
      );
      this.#check(preparation);
      if (
        browserTarget.type !== 'browser' ||
        typeof browserTarget.targetId !== 'string' ||
        !browserTarget.targetId.trim()
      ) {
        throw new Error('Live browser CDP target identity unavailable');
      }
      root = await this.#openBrowserSession(
        connection,
        browserTarget,
        preparation,
        cleanupErrors,
      );
      rootSessionId = root.id();
      this.#check(preparation);
      setStage('create-hidden-control');
      ({targetId} = await root.send(
        'Target.createTarget',
        {
          url: TAB_SWITCH_CONTROL_URL,
          hidden: true,
          background: true,
        },
        {timeout: Math.max(1, deadline - Date.now())},
      ));
      this.#check(preparation);
      setStage('inspect-hidden-control');
      const {targetInfo} = await root.send(
        'Target.getTargetInfo',
        {targetId},
        {
          timeout: Math.max(1, deadline - Date.now()),
        },
      );
      this.#checkControlTarget(targetInfo, targetId, true);
      this.#check(preparation);
      setStage('attach-hidden-control');
      control = await this.#attach(root, targetId, deadline, cleanupErrors);
      this.#check(preparation);
      setStage('wait-hidden-control');
      controlContextUniqueId = await this.#waitForControlDocument(
        control,
        signal,
        deadline,
      );
      this.#check(preparation);
      const committedTarget = await root.send(
        'Target.getTargetInfo',
        {targetId},
        {
          timeout: Math.max(1, deadline - Date.now()),
        },
      );
      this.#checkControlTarget(committedTarget.targetInfo, targetId);
      this.#check(preparation);
      setStage('evaluate-hidden-control');
      const {result, exceptionDetails} = await control.send(
        'Runtime.evaluate',
        {
          expression: `(async () => {
          if (document.readyState === 'loading') {
            const loaded = Promise.withResolvers();
            document.addEventListener('DOMContentLoaded', loaded.resolve, {once: true});
            await loaded.promise;
          }
          return await globalThis.tabSwitchControl.hello();
        })()`,
          awaitPromise: true,
          returnByValue: true,
          uniqueContextId: controlContextUniqueId,
        },
        {timeout: Math.max(1, deadline - Date.now())},
      );
      if (exceptionDetails) {
        throw remoteException(exceptionDetails);
      }
      this.#check(preparation);
      setStage('validate-hidden-control');
      const hello: unknown = result.value;
      if (!record(hello)) {
        throw markTabFailure(
          new Error('Hidden extension control returned no identity'),
          'invalid-response',
        );
      }
      const expected = {
        id: TAB_SWITCH_EXTENSION_ID,
        href: TAB_SWITCH_CONTROL_URL,
        version: TAB_SWITCH_VERSION,
        protocol: TAB_SWITCH_PROTOCOL,
        api: true,
        hasTab: false,
      };
      for (const [field, value] of Object.entries(expected)) {
        if (tabData(hello, field) !== value) {
          throw markTabFailure(
            new Error(`Hidden extension control mismatch: ${field}`),
            field === 'version' || field === 'protocol'
              ? 'bridge-incompatible'
              : 'bridge-identity',
          );
        }
      }
      operation = {
        diagnostic,
        root,
        control,
        controlContextUniqueId,
        operationId,
        deadline,
        signal,
        effectPossible: false,
        stage,
        cleanupErrors,
      };
      signal.addEventListener('abort', cancel, {once: true});
      this.#check(operation);
      actionStarted = true;
      completed = {value: await action(operation)};
      this.#check(operation);
    } catch (error) {
      failedStage =
        error instanceof TabSwitchBridgeError
          ? error.stage
          : (operation?.stage ?? stage);
      primary = error;
      diagnostic?.fail(
        error,
        signal.aborted
          ? (tabFailureReason(signal.reason) ?? 'cancelled')
          : undefined,
      );
    } finally {
      diagnostic?.phase('cleanup', 1000);
      signal.removeEventListener('abort', cancel);
      await cancellation;
      if (operation) {
        try {
          if (!primary && !observationScope) {
            operation.deadline = Date.now() + 1000;
            await this.#invoke(operation, 'finish', {});
          }
        } catch (error) {
          primary = error;
        } finally {
          try {
            const teardown = await operation.control.send(
              'Runtime.evaluate',
              {
                expression: 'globalThis.tabSwitchControl.dispose()',
                uniqueContextId: operation.controlContextUniqueId,
                returnByValue: true,
              },
              {timeout: 1000},
            );
            operation.diagnostic?.receiveTeardown(teardown.result.value);
          } catch (error) {
            cleanupErrors.push(error);
          }
        }
      }
      if (root && control) {
        try {
          await root.send(
            'Target.detachFromTarget',
            {
              sessionId: control.id(),
            },
            {timeout: 1000},
          );
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (root && targetId) {
        try {
          const {success} = await root.send(
            'Target.closeTarget',
            {targetId},
            {timeout: 1000},
          );
          if (!success) {
            throw new Error('Hidden control cleanup refused');
          }
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      if (connection && rootSessionId) {
        try {
          await connection.send(
            'Target.detachFromTarget',
            {sessionId: rootSessionId},
            {timeout: 1000},
          );
        } catch (error) {
          cleanupErrors.push(error);
        }
      }
      this.#busy = false;
    }
    if (primary || cleanupErrors.length) {
      let reason = tabFailureReason(primary) ?? 'cleanup-failed';
      if (signal.aborted) {
        reason = tabFailureReason(signal.reason) ?? 'cancelled';
      } else if (primary && !tabFailureReason(primary)) {
        reason = 'bridge-unavailable';
      }
      diagnostic?.bridgeStage(failedStage ?? operation?.stage ?? stage);
      if (
        diagnostic?.data.bridge &&
        (!actionStarted || primary instanceof TabSwitchBridgeError || !primary)
      ) {
        diagnostic.data.bridge.reason ??= reason;
      }
      for (const error of cleanupErrors) {
        diagnostic?.cleanup(error, 'bridge');
      }
      if (
        observationScope &&
        actionStarted &&
        primary instanceof Error &&
        !(primary instanceof TabSwitchBridgeError) &&
        !cleanupErrors.length
      ) {
        throw primary;
      }
      const original =
        primary instanceof TabSwitchBridgeError ? primary : undefined;
      throw new TabSwitchBridgeError('operation failed', {
        cause: primary,
        stage: original?.stage ?? operation?.stage ?? stage,
        refusalReason: original?.refusalReason,
        effectPossible: operation?.effectPossible ?? false,
        unresolvedMarkers:
          !observationScope && completed?.value
            ? 2
            : original?.unresolvedMarkers,
        cleanupErrors: [...(original?.cleanupErrors ?? []), ...cleanupErrors],
        diagnosticReason: reason,
      });
    }
    if (!completed) {
      throw new TabSwitchBridgeError('operation did not complete');
    }
    return completed.value;
  }

  #checkControlTarget(
    info: Protocol.Target.TargetInfo,
    targetId: string,
    allowInitialDocument = false,
  ): void {
    const initial =
      allowInitialDocument && (info.url === '' || info.url === 'about:blank');
    if (
      info.targetId !== targetId ||
      (info.type !== 'page' && info.type !== 'other') ||
      (info.url !== TAB_SWITCH_CONTROL_URL && !initial)
    ) {
      let document = 'unexpected';
      if (info.url === TAB_SWITCH_CONTROL_URL) {
        document = 'control';
      } else if (info.url === 'about:blank') {
        document = 'initial-blank';
      }
      throw markTabFailure(
        new Error(
          `Hidden control target identity mismatch: ${info.type}, ${document}`,
          {
            cause: info,
          },
        ),
        'bridge-identity',
      );
    }
  }
}
