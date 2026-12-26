// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {randomUUID} from 'node:crypto';

import {
  markTabFailure,
  readVisibilityEvidence,
  tabData,
  tabFailureReason,
  type TabDiagnostics,
  type TabDiagnosticReason,
  type TabSide,
  type TabVisibilityEvidence,
} from './TabDiagnostics.js';
import type {Frame, Page, Protocol} from './third_party/browser.js';

export interface TabVisibilityObservation {
  assertInitial(): Promise<void>;
  arm(): Promise<void>;
  confirm(): Promise<void>;
  dispose(): Promise<void>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export async function observeTabVisibility(
  page: Page,
  initial: 'visible' | 'hidden',
  signal: AbortSignal,
  diagnostic?: {diagnostics: TabDiagnostics; side: TabSide},
): Promise<TabVisibilityObservation> {
  signal.throwIfAborted();
  const session = await page.createCDPSession();
  const deadline = Date.now() + 5000;
  const failure = Promise.withResolvers<Error>();
  const contexts = new Map<
    number,
    Protocol.Runtime.ExecutionContextDescription
  >();
  let frame: Protocol.Page.Frame | undefined;
  let context: Protocol.Runtime.ExecutionContextDescription | undefined;
  const observerKey = `agentic-tab-visibility-${randomUUID()}`;
  let installed = false;
  let confirmed = false;
  let invalid: Error | undefined;
  let contextLost = false;
  let disposed = false;
  let observationStage: NonNullable<TabVisibilityEvidence['lostAt']> =
    'prepare';
  let evidence: TabVisibilityEvidence = {
    initial,
    expected: initial === 'visible' ? 'hidden' : 'visible',
    current: 'unknown',
    armed: false,
    confirmed: false,
    count: 0,
    events: [],
    truncated: false,
  };
  const capture = (value?: unknown): void => {
    const next = readVisibilityEvidence(value);
    if (next) {
      next.sampledAt = observationStage;
      next.reason = evidence.reason ?? next.reason;
      next.lostAt = evidence.lostAt ?? next.lostAt;
      evidence = next;
    }
    evidence.confirmed = confirmed;
    diagnostic?.diagnostics.visibility(diagnostic.side, {...evidence});
  };
  const fail = (error: Error, reason: TabDiagnosticReason): void => {
    evidence.reason ??= reason;
    evidence.lostAt ??= observationStage;
    capture();
    invalid ??= markTabFailure(error, reason);
    failure.resolve(invalid);
  };
  const check = (): void => {
    signal.throwIfAborted();
    if (invalid) {
      throw invalid;
    }
    if (disposed) {
      throw new Error('Visibility observation is disposed');
    }
  };
  const remaining = (): {timeout: number} => ({
    timeout: Math.max(1, deadline - Date.now()),
  });
  const guarded = async <T>(operation: Promise<T>): Promise<T> => {
    check();
    return await Promise.race([
      operation,
      failure.promise.then(error => {
        throw error;
      }),
    ]);
  };
  const lost = (): void => {
    contextLost = true;
    fail(
      new Error('Visibility document or execution context changed'),
      'context-lost',
    );
  };
  const lostDocument = (): void => {
    contextLost = true;
    fail(
      new Error('Visibility document or execution context changed'),
      'document-changed',
    );
  };
  const onClose = (): void => {
    contextLost = true;
    fail(
      new Error('Visibility document or execution context changed'),
      'target-unavailable',
    );
  };
  const onFrame = ({frame: next}: Protocol.Page.FrameNavigatedEvent): void => {
    if (
      frame &&
      !next.parentId &&
      (frame.id !== next.id || frame.loaderId !== next.loaderId)
    ) {
      lostDocument();
    }
  };
  const onDetached = (event: Protocol.Page.FrameDetachedEvent): void => {
    if (event.frameId === frame?.id) {
      lostDocument();
    }
  };
  const onContext = (
    event: Protocol.Runtime.ExecutionContextCreatedEvent,
  ): void => {
    contexts.set(event.context.id, event.context);
  };
  const onDestroyed = (
    event: Protocol.Runtime.ExecutionContextDestroyedEvent,
  ): void => {
    contexts.delete(event.executionContextId);
    if (
      event.executionContextUniqueId === context?.uniqueId ||
      event.executionContextId === context?.id
    ) {
      lost();
    }
  };
  const onNavigation = (current: Frame): void => {
    if (page.mainFrame() === current) {
      lostDocument();
    }
  };
  const onDialog = (): void =>
    fail(new Error('A dialog interrupted visibility observation'), 'dialog');
  const onAbort = (): void =>
    fail(
      new Error('Visibility observation cancelled', {cause: signal.reason}),
      'cancelled',
    );
  const timer = setTimeout(
    () =>
      fail(
        new Error('Visibility confirmation timed out after 5000ms'),
        'visibility-timeout',
      ),
    5000,
  );
  session.on('Page.frameNavigated', onFrame);
  session.on('Page.frameDetached', onDetached);
  session.on('Runtime.executionContextCreated', onContext);
  session.on('Runtime.executionContextDestroyed', onDestroyed);
  session.on('Runtime.executionContextsCleared', lost);
  session.on('Page.javascriptDialogOpening', onDialog);
  page.on('close', onClose);
  page.on('framenavigatednewdocument', onNavigation);
  signal.addEventListener('abort', onAbort, {once: true});

  const call = async (
    method: 'assertInitial' | 'arm' | 'confirm',
  ): Promise<void> => {
    observationStage = method === 'assertInitial' ? 'initial' : method;
    check();
    if (!installed || !context) {
      throw new Error('Visibility observer is unavailable');
    }
    const result = await guarded(
      session.send(
        'Runtime.evaluate',
        {
          uniqueContextId: context.uniqueId,
          expression: `globalThis[${JSON.stringify(observerKey)}].${method}()`,
          awaitPromise: true,
          returnByValue: true,
        },
        remaining(),
      ),
    );
    const reply: unknown = result.result.value;
    capture(tabData(reply, 'evidence'));
    if (result.exceptionDetails || tabData(reply, 'ok') !== true) {
      evidence.lostAt ??= observationStage;
      capture();
      throw markTabFailure(
        new Error('Visibility evidence rejected', {
          cause: result.exceptionDetails ?? tabData(reply, 'cause'),
        }),
        evidence.reason ?? 'invalid-response',
      );
    }
    check();
    const current = await guarded(
      session.send('Page.getFrameTree', undefined, remaining()),
    );
    if (
      current.frameTree.frame.id !== frame?.id ||
      current.frameTree.frame.loaderId !== frame?.loaderId
    ) {
      lostDocument();
    }
    check();
    if (method === 'confirm') {
      confirmed = true;
    }
    capture();
  };
  const dispose = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    observationStage = 'dispose';
    const errors: unknown[] = [];
    try {
      if (context && !contextLost) {
        try {
          const key = JSON.stringify(observerKey);
          const result = await session.send(
            'Runtime.evaluate',
            {
              uniqueContextId: context.uniqueId,
              expression: `(async () => {try { return await globalThis[${key}]?.dispose(${confirmed}); } finally { delete globalThis[${key}]; }})()`,
              returnByValue: true,
              awaitPromise: true,
            },
            {timeout: 1000},
          );
          const reply: unknown = result.result.value;
          capture(tabData(reply, 'evidence'));
          if (
            result.exceptionDetails ||
            (installed && tabData(reply, 'ok') !== true)
          ) {
            errors.push(
              result.exceptionDetails ??
                markTabFailure(
                  new Error('Visibility evidence rejected during cleanup', {
                    cause: tabData(reply, 'cause'),
                  }),
                  evidence.reason ?? 'invalid-response',
                ),
            );
          }
        } catch (error) {
          errors.push(error);
        }
      }
      installed = false;
      try {
        await session.detach();
      } catch (error) {
        errors.push(error);
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      session.off('Page.frameNavigated', onFrame);
      session.off('Page.frameDetached', onDetached);
      session.off('Runtime.executionContextCreated', onContext);
      session.off('Runtime.executionContextDestroyed', onDestroyed);
      session.off('Runtime.executionContextsCleared', lost);
      session.off('Page.javascriptDialogOpening', onDialog);
      page.off('close', onClose);
      page.off('framenavigatednewdocument', onNavigation);
      contexts.clear();
      context = undefined;
      frame = undefined;
    }
    capture();
    if (invalid) {
      errors.push(invalid);
    }
    if (errors.length) {
      throw new AggregateError(errors, 'Visibility observer cleanup failed');
    }
  };
  try {
    check();
    await guarded(session.send('Page.enable', {}, remaining()));
    const tree = await guarded(
      session.send('Page.getFrameTree', undefined, remaining()),
    );
    frame = tree.frameTree.frame;
    if (!frame.loaderId) {
      throw markTabFailure(
        new Error('Visibility document identity is unavailable'),
        'document-changed',
      );
    }
    await guarded(session.send('Runtime.enable', undefined, remaining()));
    const worldName = 'agentic-tab-visibility';
    const world = await guarded(
      session.send(
        'Page.createIsolatedWorld',
        {frameId: frame.id, worldName},
        remaining(),
      ),
    );
    context = contexts.get(world.executionContextId);
    if (
      !context?.uniqueId ||
      context.name !== worldName ||
      !record(context.auxData) ||
      context.auxData.frameId !== frame.id ||
      context.auxData.isDefault !== false
    ) {
      throw markTabFailure(
        new Error('Visibility isolated execution identity is unavailable'),
        'context-lost',
      );
    }
    // Установка может успеть до отмены; ждём ответ и чистим по известному ключу.
    const result = await session.send(
      'Runtime.evaluate',
      {
        uniqueContextId: context.uniqueId,
        returnByValue: true,
        expression: `globalThis[${JSON.stringify(observerKey)}] = (() => {
        const initial = ${JSON.stringify(initial)};
        const final = initial === 'visible' ? 'hidden' : 'visible';
        const done = Promise.withResolvers();
        let armed = false, count = 0, invalid, reason, confirmed = false;
        const events = [];
        const reject = (code, message) => {reason ??= code; invalid ??= message;};
        const state = () => ['visible', 'hidden'].includes(document.visibilityState) ? document.visibilityState : 'unknown';
        const snapshot = () => ({initial, expected: final, current: state(), armed, confirmed,
          count: Math.min(255, count), events, truncated: count > 16, ...(reason ? {reason} : {})});
        const run = async action => {
          try {await action(); return {ok: true, evidence: snapshot()};}
          catch (error) {return {ok: false, evidence: snapshot(), cause: {name: error.name, message: error.message}};}
        };
        const listener = event => {
          count++;
          if (events.length < 16) {events.push({order: Math.min(255, count), state: state(), trusted: event.isTrusted === true, armed});}
          if (!armed) {reject('early-event', 'Visibility changed before arming');}
          if (!event.isTrusted) {reject('untrusted-event', 'Visibility event is not trusted');}
          if (count !== 1 || document.visibilityState !== final) {
            reject('unexpected-transition', 'Unexpected visibility transition');
          }
          done.resolve();
        };
        document.addEventListener('visibilitychange', listener);
        const check = () => {if (invalid) {throw new Error(invalid);}};
        const assertInitial = () => {
          check();
          if (count || document.visibilityState !== initial) {
            reject('initial-visibility', 'Initial visibility changed'); check();
          }
        };
        return {
          assertInitial() {return run(assertInitial);},
          arm() {return run(() => {assertInitial(); armed = true;});},
          confirm() {return run(async () => {
            if (!armed) {reject('early-event', 'Visibility observer is not armed'); check();}
            await done.promise;
            check();
            if (count !== 1 || document.visibilityState !== final) {
              reject('unexpected-transition', 'Final visibility mismatch'); check();
            }
            confirmed = true;
          });},
          dispose(confirmed) {return run(() => {
            document.removeEventListener('visibilitychange', listener);
            done.resolve();
            check();
            if (confirmed && (count !== 1 || document.visibilityState !== final)) {
              reject('unexpected-transition', 'Visibility changed during cleanup'); check();
            }
          });}
        };
      })(); true`,
      },
      remaining(),
    );
    if (result.exceptionDetails) {
      throw new Error('Initial visibility observation failed', {
        cause: result.exceptionDetails,
      });
    }
    installed = true;
    await call('assertInitial');
    return {
      assertInitial: () => call('assertInitial'),
      arm: () => call('arm'),
      confirm: () => call('confirm'),
      dispose,
    };
  } catch (cause) {
    evidence.reason ??= tabFailureReason(cause) ?? 'unknown';
    evidence.lostAt ??= observationStage;
    capture();
    try {
      await dispose();
    } catch (cleanup) {
      throw new AggregateError([cleanup], 'Visibility preparation failed', {
        cause,
      });
    }
    throw cause;
  }
}
