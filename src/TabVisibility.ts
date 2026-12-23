// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {randomUUID} from 'node:crypto';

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
  const fail = (error: Error): void => {
    invalid ??= error;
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
    fail(new Error('Visibility document or execution context changed'));
  };
  const onFrame = ({frame: next}: Protocol.Page.FrameNavigatedEvent): void => {
    if (
      frame &&
      !next.parentId &&
      (frame.id !== next.id || frame.loaderId !== next.loaderId)
    ) {
      lost();
    }
  };
  const onDetached = (event: Protocol.Page.FrameDetachedEvent): void => {
    if (event.frameId === frame?.id) {
      lost();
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
      lost();
    }
  };
  const onDialog = (): void =>
    fail(new Error('A dialog interrupted visibility observation'));
  const onAbort = (): void =>
    fail(new Error('Visibility observation cancelled', {cause: signal.reason}));
  const timer = setTimeout(
    () => fail(new Error('Visibility confirmation timed out after 5000ms')),
    5000,
  );
  session.on('Page.frameNavigated', onFrame);
  session.on('Page.frameDetached', onDetached);
  session.on('Runtime.executionContextCreated', onContext);
  session.on('Runtime.executionContextDestroyed', onDestroyed);
  session.on('Runtime.executionContextsCleared', lost);
  session.on('Page.javascriptDialogOpening', onDialog);
  page.on('close', lost);
  page.on('framenavigatednewdocument', onNavigation);
  signal.addEventListener('abort', onAbort, {once: true});

  const call = async (
    method: 'assertInitial' | 'arm' | 'confirm',
  ): Promise<void> => {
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
    if (result.exceptionDetails) {
      throw new Error('Visibility evidence rejected', {
        cause: result.exceptionDetails,
      });
    }
    check();
    const current = await guarded(
      session.send('Page.getFrameTree', undefined, remaining()),
    );
    if (
      current.frameTree.frame.id !== frame?.id ||
      current.frameTree.frame.loaderId !== frame?.loaderId
    ) {
      lost();
    }
    check();
    if (method === 'confirm') {
      confirmed = true;
    }
  };
  const dispose = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    const errors: unknown[] = [];
    try {
      if (context && !contextLost) {
        try {
          const key = JSON.stringify(observerKey);
          const result = await session.send(
            'Runtime.evaluate',
            {
              uniqueContextId: context.uniqueId,
              expression: `try { globalThis[${key}]?.dispose(${confirmed}); } finally { delete globalThis[${key}]; }`,
              returnByValue: true,
            },
            {timeout: 1000},
          );
          if (result.exceptionDetails) {
            errors.push(result.exceptionDetails);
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
      page.off('close', lost);
      page.off('framenavigatednewdocument', onNavigation);
      contexts.clear();
      context = undefined;
      frame = undefined;
    }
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
      throw new Error('Visibility document identity is unavailable');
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
      throw new Error('Visibility isolated execution identity is unavailable');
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
        if (document.visibilityState !== initial) {throw new Error('Wrong initial visibility');}
        const done = Promise.withResolvers();
        let armed = false, count = 0, invalid;
        const listener = event => {
          count++;
          if (!armed) {invalid ??= 'Visibility changed before arming';}
          if (!event.isTrusted) {invalid ??= 'Visibility event is not trusted';}
          if (count !== 1 || document.visibilityState !== final) {
            invalid ??= 'Unexpected visibility transition';
          }
          done.resolve();
        };
        document.addEventListener('visibilitychange', listener);
        const check = () => {if (invalid) {throw new Error(invalid);}};
        const assertInitial = () => {
          check();
          if (count || document.visibilityState !== initial) {throw new Error('Initial visibility changed');}
        };
        return {
          assertInitial,
          arm() {assertInitial(); armed = true;},
          async confirm() {
            if (!armed) {throw new Error('Visibility observer is not armed');}
            await done.promise;
            check();
            if (count !== 1 || document.visibilityState !== final) {throw new Error('Final visibility mismatch');}
          },
          dispose(confirmed) {
            document.removeEventListener('visibilitychange', listener);
            done.resolve();
            check();
            if (confirmed && (count !== 1 || document.visibilityState !== final)) {
              throw new Error('Visibility changed during cleanup');
            }
          }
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
