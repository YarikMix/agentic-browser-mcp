/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {
  NetworkOverrideCleanupError,
  type NetworkOverrideInput,
} from '../../src/network/NetworkOverrideRule.js';
import {
  PageNetworkOverrides,
  type OverrideSession,
} from '../../src/network/PageNetworkOverrides.js';
import {CDPSessionEvent, type Protocol} from '../../src/third_party/browser.js';
import {
  createMockCDPSession,
  createMockHTTPRequest,
  createMockMcpPage,
} from '../mocks.js';
import {getMockRequest} from '../utils.js';

const input: NetworkOverrideInput = {
  match: {url: 'https://api.test/items'},
  action: {type: 'fulfill', status: 503, body: 'synthetic'},
};
const paused: Protocol.Fetch.RequestPausedEvent = {
  requestId: 'fetch-1',
  networkId: 'network-9',
  frameId: 'frame-1',
  resourceType: 'Fetch',
  request: {
    url: 'https://api.test/items',
    method: 'GET',
    headers: {},
    initialPriority: 'High',
    referrerPolicy: 'no-referrer',
  },
};

describe('PageNetworkOverrides', () => {
  it('invalidates destroyed targets before session disconnect without sending dead requests', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const page = createMockMcpPage();
    const controller = new PageNetworkOverrides(page, {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add({...input, delayMs: 60000});
    session.emit('Fetch.requestPaused', paused);
    session.send.resetHistory();
    controller.targetDestroyed();
    assert.equal(controller.list().rules.length, 0);
    assert.equal(controller.list().pendingCount, 0);
    assert.equal(controller.list().interceptionState, 'inactive');
    assert.equal(session.listenerCount('Fetch.requestPaused'), 0);
    assert.equal(session.listenerCount(CDPSessionEvent.Disconnected), 0);
    assert.equal(page.pptrPage.listenerCount('requestfailed'), 0);
    assert.equal(clock.countTimers(), 0);
    await clock.tickAsync(60000);
    await controller.dispose();
    sinon.assert.notCalled(session.send);
    sinon.assert.notCalled(session.detach);
    await assert.rejects(controller.add(input), /disposed/i);
  });

  it('does not retain a retry handle when a target dies during cleanup', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const disabled = Promise.withResolvers<object>();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add(input);
    session.send.withArgs('Fetch.disable').returns(disabled.promise);
    const cleanup = controller.dispose();
    await clock.tickAsync(0);
    controller.targetDestroyed();
    disabled.resolve({});
    await cleanup;
    assert.equal(controller.list().interceptionState, 'inactive');
    sinon.assert.notCalled(session.detach);
    assert.equal(clock.countTimers(), 0);
  });

  it('lazily creates one session and subscribes before narrowly enabling Fetch', async () => {
    const session = createMockCDPSession();
    const page = createMockMcpPage();
    session.send.withArgs('Fetch.enable').callsFake(async () => {
      assert.equal(session.listenerCount('Fetch.requestPaused'), 1);
      assert.equal(session.listenerCount(CDPSessionEvent.Disconnected), 1);
      assert.equal(page.pptrPage.listenerCount('requestfailed'), 1);
      return {};
    });
    const createSession = sinon.stub().resolves(session);
    const controller = new PageNetworkOverrides(page, {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession,
    });
    assert.equal(controller.hasRules(), false);
    assert.equal(controller.list().interceptionState, 'inactive');
    sinon.assert.notCalled(createSession);
    const first = await controller.add(input);
    const second = await controller.add(input);
    assert.equal(controller.hasRules(), true);
    assert.notEqual(first.ruleId, second.ruleId);
    sinon.assert.calledOnceWithExactly(createSession);
    sinon.assert.calledOnceWithExactly(session.send, 'Fetch.enable', {
      patterns: [
        {urlPattern: 'http://*', resourceType: 'XHR', requestStage: 'Request'},
        {
          urlPattern: 'http://*',
          resourceType: 'Fetch',
          requestStage: 'Request',
        },
        {urlPattern: 'https://*', resourceType: 'XHR', requestStage: 'Request'},
        {
          urlPattern: 'https://*',
          resourceType: 'Fetch',
          requestStage: 'Request',
        },
      ],
    });
    await controller.clear();
    assert.equal(controller.hasRules(), false);
    assert.equal(page.pptrPage.listenerCount('requestfailed'), 0);
  });

  it('rejects malformed rules before creating a session and caps rules at 100', async () => {
    const session = createMockCDPSession();
    const createSession = sinon.stub().resolves(session);
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession,
    });
    await assert.rejects(controller.add({...input, delayMs: -1}));
    sinon.assert.notCalled(createSession);
    for (let i = 0; i < 100; i++) {
      await controller.add(input);
    }
    await assert.rejects(controller.add(input), /100/);
    assert.equal(controller.list().rules.length, 100);
    sinon.assert.calledOnce(createSession);
    sinon.assert.calledOnce(session.send);
  });

  it('lists rules by descending priority and newest first for equal priorities', async () => {
    const session = createMockCDPSession();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    const first = await controller.add({...input, priority: 10});
    const second = await controller.add({...input, priority: 10});
    const lower = await controller.add({...input, priority: 9});

    assert.deepEqual(
      controller.list().rules.map(rule => rule.ruleId),
      [second.ruleId, first.ruleId, lower.ruleId],
    );
    await controller.clear();
  });

  it('fulfills with wire bytes and counts confirmed completion', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add(input);
    session.send.resetHistory();
    session.emit('Fetch.requestPaused', paused);
    await clock.tickAsync(0);
    sinon.assert.calledOnceWithExactly(session.send, 'Fetch.fulfillRequest', {
      requestId: 'fetch-1',
      responseCode: 503,
      responseHeaders: [
        {name: 'content-type', value: 'application/json; charset=utf-8'},
        {name: 'cache-control', value: 'no-store'},
        {name: 'content-length', value: '9'},
      ],
      body: 'c3ludGhldGlj',
    });
    assert.equal(controller.list().rules[0]?.matchedCount, 1);
    assert.equal(controller.list().rules[0]?.completedCount, 1);
    assert.equal(controller.list().pendingCount, 0);
  });

  it('retains the terminal guard after a deadline until the actual CDP command settles', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const terminal = Promise.withResolvers<object>();
    const detached = Promise.withResolvers<void>();
    let guarded: Promise<void> | undefined;
    let settled = false;
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: action => {
        guarded = action().then(() => {
          settled = true;
        });
        return guarded;
      },
      createSession: async () => session,
    });
    try {
      await controller.add(input);
      session.send.withArgs('Fetch.fulfillRequest').returns(terminal.promise);
      session.detach.returns(detached.promise);
      session.emit('Fetch.requestPaused', paused);
      await clock.tickAsync(2000);
      sinon.assert.calledOnceWithExactly(session.detach);
      assert.equal(settled, false);
      terminal.reject(new Error('CDP session detached'));
      detached.resolve();
      await guarded;
      assert.equal(settled, true);
      await clock.tickAsync(0);
      await assert.rejects(controller.dispose(), NetworkOverrideCleanupError);
      assert.equal(
        session.send
          .getCalls()
          .filter(call => call.args[0] === 'Fetch.fulfillRequest').length,
        1,
      );
    } finally {
      terminal.resolve({});
      detached.resolve();
      await guarded;
      clock.restore();
    }
  });

  it('continues unmatched requests unchanged and chooses highest priority then newest', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add({...input, priority: 10});
    const winner = await controller.add({
      ...input,
      priority: 10,
      action: {type: 'fail', errorReason: 'TimedOut'},
    });
    await controller.add({...input, priority: 9, action: {type: 'continue'}});
    session.send.resetHistory();
    session.emit('Fetch.requestPaused', {
      ...paused,
      request: {...paused.request, url: 'https://api.test/other'},
    });
    session.emit('Fetch.requestPaused', {...paused, requestId: 'fetch-2'});
    await clock.tickAsync(0);
    sinon.assert.calledWithExactly(
      session.send.firstCall,
      'Fetch.continueRequest',
      {requestId: 'fetch-1'},
    );
    sinon.assert.calledWithExactly(
      session.send.secondCall,
      'Fetch.failRequest',
      {requestId: 'fetch-2', errorReason: 'TimedOut'},
    );
    sinon.assert.calledTwice(session.send);
    assert.equal(
      controller.list().rules.find(rule => rule.ruleId === winner.ruleId)
        ?.completedCount,
      1,
    );
  });

  it('sends a delayed TimedOut failure exactly once at its deadline', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add({
      ...input,
      delayMs: 1500,
      action: {type: 'fail', errorReason: 'TimedOut'},
    });
    session.send.resetHistory();
    session.emit('Fetch.requestPaused', paused);
    await clock.tickAsync(1499);
    sinon.assert.notCalled(session.send);
    assert.equal(controller.list().pendingCount, 1);
    await clock.tickAsync(1);
    sinon.assert.calledOnceWithExactly(session.send, 'Fetch.failRequest', {
      requestId: 'fetch-1',
      errorReason: 'TimedOut',
    });
    assert.equal(controller.list().pendingCount, 0);
    assert.equal(controller.list().rules[0]?.completedCount, 1);
    await clock.tickAsync(60000);
    sinon.assert.calledOnceWithExactly(session.send, 'Fetch.failRequest', {
      requestId: 'fetch-1',
      errorReason: 'TimedOut',
    });
    assert.equal(clock.countTimers(), 0);
    await controller.clear();
  });

  it('pins delayed requests to their original rule and continues without changing request fields', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add({...input, delayMs: 50, action: {type: 'continue'}});
    session.send.resetHistory();
    session.emit('Fetch.requestPaused', paused);
    await controller.add({...input, priority: 100});
    await clock.tickAsync(49);
    sinon.assert.notCalled(session.send);
    await clock.tickAsync(1);
    sinon.assert.calledOnceWithExactly(session.send, 'Fetch.continueRequest', {
      requestId: 'fetch-1',
    });
    await clock.tickAsync(100);
    sinon.assert.calledOnce(session.send);
  });

  it('removes only the selected rules pending requests and aborts before clearing without waiting for delay', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    const first = await controller.add({...input, delayMs: 60000});
    session.emit('Fetch.requestPaused', paused);
    await controller.add({...input, priority: 1, delayMs: 60000});
    session.emit('Fetch.requestPaused', {...paused, requestId: 'fetch-2'});
    session.send.resetHistory();
    const removed = await controller.remove(first.ruleId);
    assert.equal(removed.cancelledRequestCount, 1);
    sinon.assert.calledOnceWithExactly(session.send, 'Fetch.failRequest', {
      requestId: 'fetch-1',
      errorReason: 'Aborted',
    });
    assert.equal(controller.list().pendingCount, 1);
    const cleared = await controller.clear();
    assert.equal(cleared.cancelledRequestCount, 1);
    sinon.assert.calledWithExactly(
      session.send.secondCall,
      'Fetch.failRequest',
      {requestId: 'fetch-2', errorReason: 'Aborted'},
    );
    sinon.assert.calledWithExactly(session.send.thirdCall, 'Fetch.disable');
    sinon.assert.calledOnceWithExactly(session.detach);
    assert.equal(controller.list().interceptionState, 'inactive');
    await clock.tickAsync(60000);
    sinon.assert.calledThrice(session.send);
  });

  it('clear wins a timer race and leaves the controller reusable whereas dispose forbids add', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const createSession = sinon.stub().resolves(session);
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession,
    });
    await controller.add({...input, delayMs: 10});
    session.send.resetHistory();
    session.emit('Fetch.requestPaused', paused);
    await clock.tickAsync(9);
    await controller.clear();
    await clock.tickAsync(1);
    sinon.assert.calledWithExactly(
      session.send.firstCall,
      'Fetch.failRequest',
      {requestId: 'fetch-1', errorReason: 'Aborted'},
    );
    sinon.assert.calledTwice(session.send);
    assert.equal(controller.list().interceptionState, 'inactive');
    await controller.add(input);
    sinon.assert.calledTwice(createSession);
    await controller.dispose();
    await assert.rejects(controller.add(input), /disposed/i);
  });

  it('aborts a delayed action when policy is revoked', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const assertCanOverride = sinon.stub();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride,
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add({...input, delayMs: 10});
    session.send.resetHistory();
    session.emit('Fetch.requestPaused', paused);
    assertCanOverride.throws(new Error('ownership revoked'));
    await clock.tickAsync(10);
    sinon.assert.calledWithExactly(
      session.send.firstCall,
      'Fetch.failRequest',
      {requestId: 'fetch-1', errorReason: 'Aborted'},
    );
    sinon.assert.neverCalledWith(session.send, 'Fetch.fulfillRequest');
    await controller.clear();
  });

  it('fails the 1001st matched request without spending quota on unmatched requests', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add({...input, delayMs: 60000});
    session.emit('Fetch.requestPaused', {
      ...paused,
      requestId: 'unmatched',
      request: {...paused.request, url: 'https://api.test/other'},
    });
    for (let i = 0; i < 1000; i++) {
      session.emit('Fetch.requestPaused', {...paused, requestId: `fetch-${i}`});
    }
    assert.equal(controller.list().pendingCount, 1000);
    session.send.resetHistory();
    session.emit('Fetch.requestPaused', {...paused, requestId: 'over-quota'});
    await clock.tickAsync(0);
    sinon.assert.calledOnceWithExactly(session.send, 'Fetch.failRequest', {
      requestId: 'over-quota',
      errorReason: 'Failed',
    });
    const listing = controller.list();
    assert.equal(listing.interceptionState, 'active');
    assert.equal(listing.pendingCount, 1000);
    assert.equal(listing.rules[0]?.pendingCount, 1000);
    assert.equal(listing.rules[0]?.completedCount, 1);
    assert.ok(listing.lastError);
    assert.match(
      listing.lastError.message,
      /1000.*pending.*limit|limit.*1000.*pending/i,
    );
    assert.equal(listing.lastError.uncertainRequestCount, 0);
    sinon.assert.neverCalledWith(session.send, 'Fetch.continueRequest');
    await controller.clear();
  });

  it('rolls back rejected enable and permits another add only after detach', async () => {
    const session = createMockCDPSession();
    const page = createMockMcpPage();
    session.send.withArgs('Fetch.enable').rejects(new Error('enable rejected'));
    const controller = new PageNetworkOverrides(page, {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await assert.rejects(controller.add(input), /enable rejected/);
    sinon.assert.calledOnceWithExactly(session.detach);
    assert.equal(session.listenerCount('Fetch.requestPaused'), 0);
    assert.equal(page.pptrPage.listenerCount('requestfailed'), 0);
    assert.equal(controller.list().rules.length, 0);
    assert.equal(controller.list().interceptionState, 'inactive');
  });

  it('detaches a session created after dispose without enabling interception', async () => {
    const session = createMockCDPSession();
    const creation = Promise.withResolvers<OverrideSession>();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: () => creation.promise,
    });
    const adding = assert.rejects(controller.add(input), /stopped|disposed/i);
    const disposing = controller.dispose();
    creation.resolve(session);
    await Promise.all([adding, disposing]);
    sinon.assert.neverCalledWith(session.send, 'Fetch.enable');
    sinon.assert.calledOnceWithExactly(session.detach);
  });

  it('late enable completion cannot resurrect a disposed controller', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const enabled = Promise.withResolvers<void>();
    session.send.withArgs('Fetch.enable').returns(enabled.promise);
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    const adding = assert.rejects(controller.add(input), /stopped|disposed/i);
    await clock.tickAsync(0);
    const disposing = controller.dispose();
    enabled.resolve();
    await Promise.all([adding, disposing]);
    assert.equal(controller.list().interceptionState, 'inactive');
    assert.equal(controller.list().rules.length, 0);
    sinon.assert.calledOnceWithExactly(session.detach);
  });

  it('tries detach after rejected disable and reports inactive only when detached', async () => {
    const session = createMockCDPSession();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add(input);
    session.send
      .withArgs('Fetch.disable')
      .rejects(new Error('disable rejected'));
    await controller.clear();
    sinon.assert.calledOnceWithExactly(session.detach);
    assert.equal(controller.list().interceptionState, 'inactive');
  });

  it('retains a failed cleanup handle for retry and forbids new rules', async () => {
    const session = createMockCDPSession();
    const createSession = sinon.stub().resolves(session);
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession,
    });
    await controller.add(input);
    session.send
      .withArgs('Fetch.disable')
      .rejects(new Error('disable rejected'));
    session.detach.rejects(new Error('detach rejected'));
    await assert.rejects(controller.clear(), NetworkOverrideCleanupError);
    assert.throws(() => controller.hasRules(), /unknown/i);
    assert.equal(controller.list().interceptionState, 'cleanup_failed');
    await assert.rejects(controller.add(input), /cleanup_failed/);
    session.detach.resolves();
    await controller.clear();
    sinon.assert.calledTwice(session.detach);
    sinon.assert.calledOnce(createSession);
    assert.equal(controller.list().interceptionState, 'inactive');
  });

  it('bounds disable and detach timeouts by the absolute disposal deadline and allows retry', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const never = new Promise<void>(() => {});
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add(input);
    session.send.withArgs('Fetch.disable').returns(never);
    session.detach.returns(never);
    let error: unknown;
    const disposing = controller.dispose(Date.now() + 200).catch(caught => {
      error = caught;
    });
    await clock.tickAsync(200);
    assert.ok(error instanceof NetworkOverrideCleanupError);
    assert.equal(controller.list().interceptionState, 'cleanup_failed');
    sinon.assert.calledOnceWithExactly(session.detach);
    await disposing;
    session.detach.resolves();
    const clearing = controller.clear();
    await clock.tickAsync(2000);
    await clearing;
    assert.equal(controller.list().interceptionState, 'inactive');
  });

  for (const outcome of ['reject', 'timeout']) {
    it(`reports uncertain abort ${outcome} even after confirmed detach and never continues upstream`, async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      const session = createMockCDPSession();
      const controller = new PageNetworkOverrides(createMockMcpPage(), {
        assertCanOverride: () => {},
        withOwnedPage: async action => await action(),
        createSession: async () => session,
      });
      await controller.add({...input, delayMs: 60000});
      session.emit('Fetch.requestPaused', paused);
      if (outcome === 'reject') {
        session.send
          .withArgs('Fetch.failRequest')
          .rejects(new Error('Invalid InterceptionId'));
      } else {
        session.send
          .withArgs('Fetch.failRequest')
          .returns(new Promise<void>(() => {}));
      }
      let error: unknown;
      const clearing = controller.clear().catch(caught => {
        error = caught;
      });
      await clock.tickAsync(2000);
      assert.ok(error instanceof NetworkOverrideCleanupError);
      assert.equal(error.uncertainRequestCount, 1);
      assert.equal(error.interceptionState, 'inactive');
      assert.equal(controller.list().lastError?.uncertainRequestCount, 1);
      assert.match(controller.list().lastError?.message ?? '', /fetch-1/);
      assert.match(controller.list().lastError?.message ?? '', /network-9/);
      sinon.assert.calledOnceWithExactly(session.detach);
      sinon.assert.neverCalledWith(session.send, 'Fetch.continueRequest');
      await clearing;
    });
  }

  it('unexpected disconnect clears delayed actions and invokes scope loss exactly once', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const onScopeLost = sinon.stub();
    const page = createMockMcpPage();
    const controller = new PageNetworkOverrides(page, {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
      onScopeLost,
    });
    await controller.add({...input, delayMs: 60000});
    session.emit('Fetch.requestPaused', paused);
    session.send.resetHistory();
    session.emit(CDPSessionEvent.Disconnected, undefined);
    session.emit(CDPSessionEvent.Disconnected, undefined);
    await clock.tickAsync(60000);
    sinon.assert.notCalled(session.send);
    sinon.assert.calledOnceWithExactly(onScopeLost);
    assert.equal(session.listenerCount('Fetch.requestPaused'), 0);
    assert.equal(page.pptrPage.listenerCount('requestfailed'), 0);
    assert.equal(controller.list().rules.length, 0);
    assert.equal(controller.list().pendingCount, 0);
    assert.equal(controller.list().interceptionState, 'inactive');
  });

  it('normal detach does not revoke scope and stopping events are aborted', async () => {
    const session = createMockCDPSession();
    const onScopeLost = sinon.stub();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
      onScopeLost,
    });
    await controller.add(input);
    session.send.withArgs('Fetch.disable').callsFake(async () => {
      session.emit('Fetch.requestPaused', paused);
      return {};
    });
    session.detach.callsFake(async () => {
      session.emit(CDPSessionEvent.Disconnected, undefined);
    });
    session.send.resetHistory();
    await controller.clear();
    sinon.assert.calledWithExactly(session.send, 'Fetch.failRequest', {
      requestId: 'fetch-1',
      errorReason: 'Aborted',
    });
    sinon.assert.neverCalledWith(session.send, 'Fetch.continueRequest');
    sinon.assert.notCalled(onScopeLost);
  });

  it('serializes concurrent adds so only one interception session exists', async () => {
    const session = createMockCDPSession();
    const createSession = sinon.stub().resolves(session);
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession,
    });
    await Promise.all([controller.add(input), controller.add(input)]);
    sinon.assert.calledOnceWithExactly(createSession);
    sinon.assert.calledOnce(session.send);
    assert.equal(controller.list().rules.length, 2);
  });

  it('matches the first rule when a request pauses before enable acknowledgement', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    session.send.withArgs('Fetch.enable').callsFake(async () => {
      session.emit('Fetch.requestPaused', paused);
      return {};
    });
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add(input);
    await clock.tickAsync(0);
    sinon.assert.calledWith(session.send, 'Fetch.fulfillRequest');
    sinon.assert.neverCalledWith(session.send, 'Fetch.continueRequest');
    await controller.clear();
  });

  it('a rejected terminal action tears down other pending actions and preserves diagnostics', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add({...input, delayMs: 60000});
    session.emit('Fetch.requestPaused', {...paused, requestId: 'delayed'});
    await controller.add(input);
    session.send
      .withArgs('Fetch.fulfillRequest')
      .rejects(new Error('transport failed'));
    session.emit('Fetch.requestPaused', paused);
    await clock.tickAsync(0);
    assert.equal(controller.list().interceptionState, 'inactive');
    assert.equal(controller.list().lastError?.uncertainRequestCount, 1);
    sinon.assert.calledWithExactly(session.send, 'Fetch.failRequest', {
      requestId: 'delayed',
      errorReason: 'Aborted',
    });
    sinon.assert.neverCalledWith(session.send, 'Fetch.continueRequest');
    sinon.assert.calledOnceWithExactly(session.detach);
    assert.equal(clock.countTimers(), 0);
  });

  it('a committed fulfill is never replayed or aborted by clear and counters wait for confirmation', async () => {
    const session = createMockCDPSession();
    const fulfilled = Promise.withResolvers<void>();
    session.send.withArgs('Fetch.fulfillRequest').returns(fulfilled.promise);
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add(input);
    session.emit('Fetch.requestPaused', paused);
    assert.equal(controller.list().rules[0]?.completedCount, 0);
    const clearing = controller.clear();
    fulfilled.resolve();
    await clearing;
    sinon.assert.neverCalledWith(session.send, 'Fetch.failRequest');
    sinon.assert.calledOnce(session.send.withArgs('Fetch.fulfillRequest'));
  });

  it('clears every local timer at a short cleanup deadline and absorbs late command rejection', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const aborted = Promise.withResolvers<void>();
    session.send.withArgs('Fetch.failRequest').returns(aborted.promise);
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add({...input, delayMs: 60000});
    session.emit('Fetch.requestPaused', paused);
    const disposing = assert.rejects(
      controller.dispose(Date.now() + 200),
      NetworkOverrideCleanupError,
    );
    await clock.tickAsync(200);
    await disposing;
    assert.equal(clock.countTimers(), 0);
    aborted.reject(new Error('late transport failure'));
    await clock.tickAsync(0);
    assert.equal(controller.list().lastError?.uncertainRequestCount, 1);
  });

  it('reports an unconfirmed request arriving during detach even when Disconnected is emitted', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add(input);
    session.send
      .withArgs('Fetch.failRequest')
      .returns(new Promise<void>(() => {}));
    session.detach.callsFake(async () => {
      session.emit('Fetch.requestPaused', paused);
      session.emit(CDPSessionEvent.Disconnected, undefined);
    });
    let error: unknown;
    const clearing = controller.clear().catch(caught => {
      error = caught;
    });
    await clock.tickAsync(2000);
    await clearing;
    assert.ok(error instanceof NetworkOverrideCleanupError);
    assert.equal(error.uncertainRequestCount, 1);
    assert.equal(error.interceptionState, 'inactive');
  });

  it('does not replay a delayed request after confirmed browser cancellation', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const page = createMockMcpPage();
    const request = getMockRequest({
      failure: () => ({errorText: 'net::ERR_ABORTED'}),
    });
    page.resolveCdpRequestId.withArgs('network-9').returns(7);
    page.getNetworkRequestById.withArgs(7).returns(request);
    const controller = new PageNetworkOverrides(page, {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add({...input, delayMs: 20});
    session.send.resetHistory();
    session.emit('Fetch.requestPaused', paused);
    await clock.tickAsync(20);
    sinon.assert.notCalled(session.send);
    assert.equal(controller.list().pendingCount, 0);
    assert.equal(controller.list().rules[0]?.completedCount, 0);
    assert.equal(controller.list().interceptionState, 'active');
    await controller.clear();
  });

  it('remembers browser cancellation after the request is pruned from navigation history', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const page = createMockMcpPage();
    const request = Object.assign(createMockHTTPRequest(), {id: 'network-9'});
    const controller = new PageNetworkOverrides(page, {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add({...input, delayMs: 20});
    session.send.resetHistory();
    session.send
      .withArgs('Fetch.fulfillRequest')
      .rejects(new Error('Invalid InterceptionId'));
    session.emit('Fetch.requestPaused', paused);
    page.pptrPage.emit('requestfailed', request);

    await clock.tickAsync(20);

    sinon.assert.notCalled(session.send);
    const listing = controller.list();
    assert.equal(listing.pendingCount, 0);
    assert.equal(listing.lastError, undefined);
    assert.equal(listing.interceptionState, 'active');
    assert.equal(listing.rules.length, 1);
    assert.equal(listing.rules[0]?.completedCount, 0);

    session.send.withArgs('Fetch.fulfillRequest').resolves({});
    session.emit('Fetch.requestPaused', {
      ...paused,
      requestId: 'fetch-2',
      networkId: 'network-10',
    });
    await clock.tickAsync(20);
    sinon.assert.calledOnceWithExactly(session.send, 'Fetch.fulfillRequest', {
      requestId: 'fetch-2',
      responseCode: 503,
      responseHeaders: [
        {name: 'content-type', value: 'application/json; charset=utf-8'},
        {name: 'cache-control', value: 'no-store'},
        {name: 'content-length', value: '9'},
      ],
      body: 'c3ludGhldGlj',
    });
    assert.equal(controller.list().rules[0]?.completedCount, 1);
    await controller.dispose();
    assert.equal(page.pptrPage.listenerCount('requestfailed'), 0);
  });

  it('does not hide an unconfirmed terminal action when another request for the same URL fails', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const page = createMockMcpPage();
    const otherRequest = Object.assign(
      createMockHTTPRequest({url: 'https://api.test/items'}),
      {id: 'network-other'},
    );
    otherRequest.failure.returns({errorText: 'net::ERR_ABORTED'});
    const controller = new PageNetworkOverrides(page, {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add({...input, delayMs: 20});
    session.send.resetHistory();
    session.send
      .withArgs('Fetch.fulfillRequest')
      .rejects(new Error('Invalid InterceptionId'));
    session.emit('Fetch.requestPaused', paused);
    page.pptrPage.emit('requestfailed', otherRequest);

    await clock.tickAsync(20);

    sinon.assert.calledOnce(session.send.withArgs('Fetch.fulfillRequest'));
    const listing = controller.list();
    assert.equal(listing.lastError?.uncertainRequestCount, 1);
    assert.match(listing.lastError?.message ?? '', /Invalid InterceptionId/);
    assert.equal(listing.interceptionState, 'inactive');
    sinon.assert.neverCalledWith(session.send, 'Fetch.continueRequest');
    await assert.rejects(controller.dispose(), NetworkOverrideCleanupError);
    assert.equal(page.pptrPage.listenerCount('requestfailed'), 0);
  });

  it('does not let a late enable from a detached session block a new generation', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const first = createMockCDPSession();
    const second = createMockCDPSession();
    const enable = Promise.withResolvers<void>();
    first.send.withArgs('Fetch.enable').returns(enable.promise);
    const createSession = sinon.stub();
    createSession.onFirstCall().resolves(first);
    createSession.onSecondCall().resolves(second);
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession,
    });
    const oldAdd = assert.rejects(controller.add(input), /stopped/);
    await clock.tickAsync(0);
    await controller.clear();
    let added = false;
    const newAdd = controller.add(input).then(() => {
      added = true;
    });
    await clock.tickAsync(0);
    assert.equal(added, true);
    enable.resolve();
    await Promise.all([oldAdd, newAdd]);
    assert.equal(controller.list().interceptionState, 'active');
    assert.equal(controller.list().rules.length, 1);
    sinon.assert.calledOnce(first.send.withArgs('Fetch.enable'));
    sinon.assert.calledOnce(second.send.withArgs('Fetch.enable'));
    await controller.clear();
  });

  it('recovers with a fresh session after uncertain cleanup while keeping the previous diagnostic', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const first = createMockCDPSession();
    const second = createMockCDPSession();
    const createSession = sinon.stub();
    createSession.onFirstCall().resolves(first);
    createSession.onSecondCall().resolves(second);
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession,
    });
    await controller.add({...input, delayMs: 60000});
    first.emit('Fetch.requestPaused', paused);
    first.send
      .withArgs('Fetch.failRequest')
      .rejects(new Error('transport failed'));
    await assert.rejects(controller.clear(), NetworkOverrideCleanupError);
    await controller.add(input);
    assert.equal(controller.list().lastError?.uncertainRequestCount, 1);
    second.emit('Fetch.requestPaused', paused);
    await clock.tickAsync(0);
    assert.equal(controller.list().rules[0]?.completedCount, 1);
    await controller.clear();
    sinon.assert.calledOnceWithExactly(second.detach);
  });

  it('keeps add blocked between the normal disconnect event and detach confirmation', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    const detached = Promise.withResolvers<void>();
    session.detach.callsFake(() => {
      session.emit(CDPSessionEvent.Disconnected, undefined);
      return detached.promise;
    });
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add(input);
    const clearing = controller.clear();
    await clock.tickAsync(0);
    assert.equal(controller.list().interceptionState, 'stopping');
    assert.throws(() => controller.hasRules(), /unknown/i);
    await assert.rejects(controller.add(input), /stopping/);
    detached.resolve();
    await clearing;
  });

  it('times out a terminal action without continuing upstream or leaving delayed work alive', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const session = createMockCDPSession();
    session.send
      .withArgs('Fetch.fulfillRequest')
      .returns(new Promise<void>(() => {}));
    const controller = new PageNetworkOverrides(createMockMcpPage(), {
      assertCanOverride: () => {},
      withOwnedPage: async action => await action(),
      createSession: async () => session,
    });
    await controller.add(input);
    session.emit('Fetch.requestPaused', paused);
    await clock.tickAsync(2000);
    assert.equal(controller.list().interceptionState, 'inactive');
    assert.equal(controller.list().lastError?.uncertainRequestCount, 1);
    sinon.assert.neverCalledWith(session.send, 'Fetch.continueRequest');
    sinon.assert.calledOnceWithExactly(session.detach);
    assert.equal(clock.countTimers(), 0);
  });
});
