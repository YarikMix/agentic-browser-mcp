// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {TabDiagnostics, tabData} from '../src/TabDiagnostics.js';
import {observeTabVisibility} from '../src/TabVisibility.js';

import {createMockVisibilityDocument} from './mocks.js';

describe('TabVisibility', () => {
  for (const side of ['first', 'second'] as const) {
    it(`retains bounded ${side} event order and the first rejection through teardown`, async () => {
      const initial = side === 'first' ? 'visible' : 'hidden';
      const final = side === 'first' ? 'hidden' : 'visible';
      const f = createMockVisibilityDocument(initial);
      const diagnostics = new TabDiagnostics('switch');
      const observation = await observeTabVisibility(
        f.pptrPage,
        initial,
        new AbortController().signal,
        {diagnostics, side},
      );
      await observation.arm();
      f.emit(final, false);
      for (let index = 1; index < 17; index++) {
        f.emit(final);
      }
      await assert.rejects(observation.confirm());
      await assert.rejects(observation.dispose());
      const evidence = diagnostics.finish('uncertain').visibility?.[side];
      assert.ok(evidence);
      assert.equal(evidence.reason, 'untrusted-event');
      assert.equal(evidence.events.length, 16);
      assert.equal(evidence.count, 17);
      assert.equal(evidence.truncated, true);
      assert.deepEqual(
        evidence.events.map(event => event.order),
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
      );
      assert.equal(evidence.events[0].trusted, false);
      assert.equal(f.listeners.size, 0);
    });
  }

  it('drops nested getters and arbitrary fields from an isolated-world diagnostic', async () => {
    const f = createMockVisibilityDocument('visible');
    const diagnostics = new TabDiagnostics('switch');
    const observation = await observeTabVisibility(
      f.pptrPage,
      'visible',
      new AbortController().signal,
      {diagnostics, side: 'first'},
    );
    await observation.arm();
    f.emit('hidden');
    const session = f.sessions[0];
    let getterCalls = 0;
    session.send
      .withArgs('Runtime.evaluate')
      .callsFake(async (_method, params) => {
        assert.ok(params && 'expression' in params);
        const value = await f.evaluate(params.expression);
        const evidence = tabData(value, 'evidence');
        const events = tabData(evidence, 'events');
        assert.ok(typeof evidence === 'object' && evidence !== null);
        assert.ok(Array.isArray(events));
        Object.defineProperty(events[0], 'secret', {
          configurable: true,
          get() {
            getterCalls++;
            throw new Error('SECRET');
          },
        });
        Object.assign(evidence, {url: 'SECRET'});
        return {result: {type: 'object', value}};
      });
    await observation.confirm();
    await observation.dispose();
    const evidence = diagnostics.finish('uncertain').visibility?.first;
    assert.ok(evidence);
    assert.equal(evidence.events[0].trusted, true);
    assert.equal(getterCalls, 0);
    assert.equal(f.listeners.size, 0);
    assert.doesNotMatch(JSON.stringify(evidence), /SECRET|secret|url/);
  });

  it('requires an armed trusted transition in the isolated original document', async () => {
    const f = createMockVisibilityDocument('visible');
    const observation = await observeTabVisibility(
      f.pptrPage,
      'visible',
      new AbortController().signal,
    );
    try {
      await observation.arm();
      let confirmed = false;
      const confirmation = observation.confirm().then(() => {
        confirmed = true;
      });
      await Promise.resolve();
      assert.equal(confirmed, false);
      f.emit('hidden');
      await confirmation;
      await observation.confirm();
      const session = f.sessions[0];
      assert.ok(session);
      sinon.assert.calledWithExactly(
        session.send,
        'Page.createIsolatedWorld',
        sinon.match({frameId: 'frame'}),
        sinon.match.object,
      );
      const evaluates = session.send
        .getCalls()
        .filter(call => call.args[0] === 'Runtime.evaluate');
      for (const evaluation of evaluates) {
        const params = evaluation.args[1];
        assert.ok(params && 'uniqueContextId' in params);
        assert.equal(params.uniqueContextId, 'context-1');
      }
    } finally {
      await observation.dispose();
    }
    assert.equal(f.listeners.size, 0);
    sinon.assert.calledOnceWithExactly(f.sessions[0].detach);
  });

  for (const [name, state, trusted] of [
    ['synthetic event', 'hidden', false],
    ['wrong final state', 'visible', true],
  ] as const) {
    it(`rejects ${name}`, async () => {
      const f = createMockVisibilityDocument('visible');
      const observation = await observeTabVisibility(
        f.pptrPage,
        'visible',
        new AbortController().signal,
      );
      try {
        await observation.arm();
        f.emit(state, trusted);
        await assert.rejects(observation.confirm(), /visibility|trusted/i);
      } finally {
        await assert.rejects(observation.dispose(), /cleanup|visibility/i);
      }
    });
  }

  it('rejects a duplicate even after first confirmation', async () => {
    const f = createMockVisibilityDocument('hidden');
    const observation = await observeTabVisibility(
      f.pptrPage,
      'hidden',
      new AbortController().signal,
    );
    try {
      await observation.arm();
      f.emit('visible');
      await observation.confirm();
      f.emit('visible');
      await assert.rejects(observation.confirm(), /visibility|transition/i);
    } finally {
      await assert.rejects(observation.dispose(), /cleanup|visibility/i);
    }
  });

  it('rejects a transition before arming', async () => {
    const f = createMockVisibilityDocument('visible');
    const observation = await observeTabVisibility(
      f.pptrPage,
      'visible',
      new AbortController().signal,
    );
    try {
      f.emit('hidden');
      await assert.rejects(observation.arm(), /before|visibility/i);
    } finally {
      await assert.rejects(observation.dispose(), /cleanup|visibility/i);
    }
  });

  for (const failure of [
    'navigation',
    'context',
    'close',
    'dialog',
    'abort',
    'timeout',
  ]) {
    it(`never confirms after ${failure}`, async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      const f = createMockVisibilityDocument('visible');
      const controller = new AbortController();
      const diagnostics = new TabDiagnostics('switch');
      const observation = await observeTabVisibility(
        f.pptrPage,
        'visible',
        controller.signal,
        {diagnostics, side: 'first'},
      );
      try {
        await observation.arm();
        const rejected = assert.rejects(observation.confirm());
        if (failure === 'navigation') {
          f.navigate('https://example.test/replacement');
        }
        if (failure === 'context') {
          f.sessions[0].emit('Runtime.executionContextDestroyed', {
            executionContextId: 71,
            executionContextUniqueId: 'context-1',
          });
        }
        if (failure === 'close') {
          f.pptrPage.emit('close', undefined);
        }
        if (failure === 'dialog') {
          f.sessions[0].emit('Page.javascriptDialogOpening', {});
        }
        if (failure === 'abort') {
          controller.abort(new Error('cancelled'));
        }
        if (failure === 'timeout') {
          await clock.tickAsync(5000);
        }
        await rejected;
      } finally {
        try {
          await assert.rejects(observation.dispose(), /cleanup|visibility/i);
        } finally {
          clock.restore();
        }
      }
      assert.equal(f.listeners.size, 0);
      const evidence = diagnostics.finish('uncertain').visibility?.first;
      assert.ok(evidence);
      const reasons: Record<string, string> = {
        navigation: 'document-changed',
        context: 'context-lost',
        close: 'target-unavailable',
        dialog: 'dialog',
        abort: 'cancelled',
        timeout: 'visibility-timeout',
      };
      assert.equal(evidence.reason, reasons[failure]);
      assert.equal(evidence.lostAt, 'confirm');
      assert.equal(evidence.confirmed, false);
    });
  }

  it('rejects document navigation during observer detach', async () => {
    const f = createMockVisibilityDocument('visible');
    const observation = await observeTabVisibility(
      f.pptrPage,
      'visible',
      new AbortController().signal,
    );
    await observation.arm();
    f.emit('hidden');
    await observation.confirm();
    f.sessions[0].detach.callsFake(async () => {
      f.navigate('https://example.test/during-detach');
    });
    await assert.rejects(observation.dispose(), /cleanup|document/i);
    assert.equal(f.listeners.size, 0);
    assert.equal(f.sessions[0].listenerCount('Page.frameNavigated'), 0);
    assert.equal(f.pptrPage.listenerCount('framenavigatednewdocument'), 0);
    sinon.assert.calledOnceWithExactly(f.sessions[0].detach);
  });

  it('rejects document invalidation after the last confirmation before disposal', async () => {
    const f = createMockVisibilityDocument('visible');
    const observation = await observeTabVisibility(
      f.pptrPage,
      'visible',
      new AbortController().signal,
    );
    await observation.arm();
    f.emit('hidden');
    await observation.confirm();
    f.navigate('https://example.test/before-dispose');
    await assert.rejects(observation.dispose(), /cleanup|document/i);
    assert.equal(f.listeners.size, 0);
  });

  it('rejects an extra trusted event during isolated listener teardown', async () => {
    const f = createMockVisibilityDocument('visible');
    const observation = await observeTabVisibility(
      f.pptrPage,
      'visible',
      new AbortController().signal,
    );
    await observation.arm();
    f.emit('hidden');
    await observation.confirm();
    const remove = f.document.removeEventListener.bind(f.document);
    sinon
      .stub(f.document, 'removeEventListener')
      .callsFake((name, listener) => {
        f.emit('visible');
        remove(name, listener);
      });
    await assert.rejects(observation.dispose(), /cleanup|visibility/i);
    assert.equal(f.listeners.size, 0);
  });

  it('rejects an initially wrong state and detaches its observer', async () => {
    const f = createMockVisibilityDocument('hidden');
    await assert.rejects(
      observeTabVisibility(f.pptrPage, 'visible', new AbortController().signal),
      /initial|visibility/i,
    );
    assert.equal(f.listeners.size, 0);
    sinon.assert.calledOnceWithExactly(f.sessions[0].detach);
  });
});
