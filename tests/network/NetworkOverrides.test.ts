/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {McpPage} from '../../src/McpPage.js';
import type {NetworkOverrideInput} from '../../src/network/NetworkOverrideRule.js';
import {NetworkOverrides} from '../../src/network/NetworkOverrides.js';
import {
  CDPSessionEvent,
  Locator,
  type Protocol,
} from '../../src/third_party/browser.js';
import {
  createMockCDPSession,
  createMockDialog,
  createMockMcpPage,
  createMockPuppeteerPage,
  createMockPuppeteerTarget,
  createMockServerConfig,
} from '../mocks.js';
import '../setupDevTools.js';

async function withOwnedPage<T>(
  _page: unknown,
  action: () => Promise<T>,
): Promise<T> {
  return await action();
}

const input: NetworkOverrideInput = {
  match: {url: 'https://api.test/items'},
  action: {type: 'fulfill', status: 503, body: 'synthetic'},
};
const paused: Protocol.Fetch.RequestPausedEvent = {
  requestId: 'fetch-1',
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

describe('NetworkOverrides', () => {
  it('reads empty measurement state without initialization or an ownership lock and fails closed after disposal', async () => {
    const guard = sinon.stub().rejects(new Error('Guard must not be acquired'));
    const manager = new NetworkOverrides({withOwnedPage: guard});
    const page = createMockMcpPage();
    assert.equal(manager.measurementState(page), 'inactive');
    page.isClosed.returns(true);
    assert.equal(manager.measurementState(page), 'unknown');
    page.isClosed.returns(false);
    await manager.dispose();
    assert.equal(manager.measurementState(page), 'unknown');
    sinon.assert.notCalled(guard);
    sinon.assert.notCalled(page.init);
    sinon.assert.notCalled(page.pptrPage.createCDPSession);
  });

  it('keeps confirmed cleanup inactive after URL restrictions are enabled', async () => {
    const options = {withOwnedPage, hasNetworkRestrictions: false};
    const manager = new NetworkOverrides(options);
    const page = createMockMcpPage();
    page.pptrPage.createCDPSession.resolves(createMockCDPSession());
    await manager.add(page, input);
    await manager.clear(page);
    options.hasNetworkRestrictions = true;
    assert.equal(manager.measurementState(page), 'inactive');
    await assert.rejects(manager.add(page, input), /allowlist|blocklist/);
    await manager.dispose();
  });

  it('reports uncertain terminal cleanup even after confirmed detach', async () => {
    const manager = new NetworkOverrides({withOwnedPage});
    const page = createMockMcpPage();
    const session = createMockCDPSession();
    page.pptrPage.createCDPSession.resolves(session);
    await manager.add(page, {...input, delayMs: 60000});
    session.emit('Fetch.requestPaused', paused);
    session.send
      .withArgs('Fetch.failRequest')
      .rejects(new Error('Unconfirmed'));
    await assert.rejects(manager.clear(page), /uncertainRequestCount: 1/);
    sinon.assert.calledOnceWithExactly(session.detach);
    assert.equal(manager.measurementState(page), 'unknown');
    await assert.rejects(manager.dispose(), AggregateError);
  });

  it('issues no focus during first override setup with a pre-existing open dialog', async () => {
    const pptrPage = createMockPuppeteerPage();
    const page = new McpPage(createMockPuppeteerTarget({page: pptrPage}), 1, {
      config: createMockServerConfig(),
      locatorClass: Locator,
    });
    const manager = new NetworkOverrides({withOwnedPage});
    const session = createMockCDPSession();
    pptrPage.createCDPSession.resolves(session);
    try {
      await page.init({emulateFocus: false});
      const dialog = createMockDialog();
      pptrPage.emit('dialog', dialog);
      const added = await manager.add(page, input);
      assert.equal(added.pageId, 1);
      assert.equal((await manager.list(page)).rules.length, 1);
      sinon.assert.calledWithExactly(
        session.send,
        'Fetch.enable',
        sinon.match.object,
      );
      sinon.assert.notCalled(pptrPage.emulateFocusedPage);
      assert.equal(page.settleFocusEmulation(), undefined);
      assert.equal(page.getDialog(), dialog);
      sinon.assert.notCalled(dialog.accept);
      sinon.assert.notCalled(dialog.dismiss);
    } finally {
      await manager.dispose();
      page.dispose();
    }
  });

  it('awaits the injected exclusive guard before touching interception', async () => {
    const denied = new Error('TAB_OWNED_BY_OTHER');
    const guard = sinon.stub().rejects(denied);
    const policy = {withOwnedPage: guard};
    const manager = new NetworkOverrides(policy);
    const page = createMockMcpPage();
    await assert.rejects(manager.add(page, input), denied);
    sinon.assert.calledOnceWithExactly(guard, page, sinon.match.func);
    sinon.assert.notCalled(page.init);
    sinon.assert.notCalled(page.pptrPage.createCDPSession);
  });

  it('marks only paused callbacks as internal and checks the current target wrapper', async () => {
    const guard = sinon.stub().callsFake(withOwnedPage);
    const manager = new NetworkOverrides({withOwnedPage: guard});
    const page = createMockMcpPage({id: 7});
    const replacement = createMockMcpPage({target: page.target, id: 9});
    const session = createMockCDPSession();
    page.pptrPage.createCDPSession.resolves(session);
    await manager.add(page, input);
    await manager.list(replacement);
    const handled = Promise.withResolvers<void>();
    guard.callsFake(async (_page, action) => {
      await action();
      handled.resolve();
    });
    session.emit('Fetch.requestPaused', paused);
    await handled.promise;
    sinon.assert.calledWithExactly(
      guard.lastCall,
      replacement,
      sinon.match.func,
      true,
    );
    assert.equal(guard.firstCall.args.length, 2);
    assert.equal(guard.secondCall.args.length, 2);
    await manager.dispose();
  });

  it('cancels a terminal action waiting for the guard without acquiring it again', async () => {
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let blocked = false;
    let guardCalls = 0;
    const policy = {
      async withOwnedPage<T>(
        _page: unknown,
        action: () => Promise<T>,
      ): Promise<T> {
        guardCalls++;
        if (blocked) {
          waiting.resolve();
          await resume.promise;
        }
        return await action();
      },
    };
    const manager = new NetworkOverrides(policy);
    const page = createMockMcpPage();
    const session = createMockCDPSession();
    page.pptrPage.createCDPSession.resolves(session);
    await manager.add(page, input);
    session.send.resetHistory();
    blocked = true;
    session.emit('Fetch.requestPaused', paused);
    await waiting.promise;
    sinon.assert.notCalled(session.send);
    assert.equal(guardCalls, 2);
    await manager.releasePage(page);
    assert.equal(guardCalls, 2);
    resume.resolve();
    await new Promise(resolve => setImmediate(resolve));
    sinon.assert.calledWithExactly(session.send, 'Fetch.failRequest', {
      requestId: paused.requestId,
      errorReason: 'Aborted',
    });
    assert.equal(
      session.send
        .getCalls()
        .filter(call => call.args[0] === 'Fetch.fulfillRequest').length,
      0,
    );
    sinon.assert.calledOnceWithExactly(session.detach);
  });

  it('revokes destroyed target grants and cancels delayed work before session disconnect', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const manager = new NetworkOverrides({withOwnedPage});
    const page = createMockMcpPage();
    const session = createMockCDPSession();
    page.pptrPage.createCDPSession.resolves(session);
    await manager.add(page, {...input, delayMs: 60000});
    session.emit('Fetch.requestPaused', paused);
    session.send.resetHistory();
    manager.targetDestroyed(page);
    assert.equal(manager.measurementState(page), 'unknown');
    await assert.rejects(manager.list(page), /released|not owned/i);
    await clock.tickAsync(60000);
    await manager.dispose();
    sinon.assert.notCalled(session.send);
    sinon.assert.notCalled(session.detach);
    assert.equal(clock.countTimers(), 0);
  });

  it('isolates targets and makes unknown removal idempotent only on owned pages', async () => {
    const manager = new NetworkOverrides({withOwnedPage});
    const first = createMockMcpPage();
    const second = createMockMcpPage();
    first.pptrPage.createCDPSession.resolves(createMockCDPSession());
    second.pptrPage.createCDPSession.resolves(createMockCDPSession());
    const added = await manager.add(first, input);
    assert.equal((await manager.list(first)).rules.length, 1);
    assert.equal((await manager.list(second)).rules.length, 0);
    assert.equal((await manager.remove(second, added.ruleId)).removed, false);
    sinon.assert.notCalled(second.init);
    assert.equal((await manager.list(first)).rules[0]?.ruleId, added.ruleId);
    await manager.dispose();
  });

  it('reuses the interceptor for a new wrapper and returns its current page id', async () => {
    const manager = new NetworkOverrides({withOwnedPage});
    const page = createMockMcpPage({id: 7});
    const replacement = createMockMcpPage({target: page.target, id: 9});
    page.pptrPage.createCDPSession.resolves(createMockCDPSession());
    await manager.add(page, input);
    const added = await manager.add(replacement, input);
    assert.equal(added.pageId, 9);
    assert.equal((await manager.list(replacement)).pageId, 9);
    assert.equal((await manager.remove(replacement, added.ruleId)).pageId, 9);
    assert.equal((await manager.clear(replacement)).pageId, 9);
    sinon.assert.calledOnce(page.pptrPage.createCDPSession);
    sinon.assert.notCalled(replacement.pptrPage.createCDPSession);
  });

  it('uses the current wrapper when starting a new session after clear', async () => {
    const policy = {withOwnedPage: sinon.stub().callsFake(withOwnedPage)};
    const manager = new NetworkOverrides(policy);
    const page = createMockMcpPage({id: 7});
    const replacement = createMockMcpPage({target: page.target, id: 9});
    page.pptrPage.createCDPSession.resolves(createMockCDPSession());
    replacement.pptrPage.createCDPSession.resolves(createMockCDPSession());
    await manager.add(page, input);
    await manager.clear(replacement);
    page.init.rejects(new Error('Old wrapper disposed'));
    const added = await manager.add(replacement, input);
    assert.equal(added.pageId, 9);
    sinon.assert.calledOnceWithExactly(replacement.init, {emulateFocus: false});
    sinon.assert.calledOnceWithExactly(replacement.pptrPage.createCDPSession);
    sinon.assert.calledWithExactly(
      policy.withOwnedPage.lastCall,
      replacement,
      sinon.match.func,
    );
    await manager.dispose();
  });

  it('checks injected policy for every operation and again before delayed execution', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const policy = {withOwnedPage: sinon.stub().callsFake(withOwnedPage)};
    const manager = new NetworkOverrides(policy);
    const page = createMockMcpPage();
    const session = createMockCDPSession();
    page.pptrPage.createCDPSession.resolves(session);
    await manager.add(page, {...input, delayMs: 100});
    session.emit('Fetch.requestPaused', paused);
    policy.withOwnedPage.rejects(new Error('Ownership revoked'));
    for (const operation of [
      () => manager.add(page, input),
      () => manager.list(page),
      () => manager.remove(page, 'unknown'),
      () => manager.clear(page),
    ]) {
      await assert.rejects(operation(), /Ownership revoked/);
    }
    session.send.resetHistory();
    await clock.tickAsync(100);
    sinon.assert.calledWithExactly(
      session.send.firstCall,
      'Fetch.failRequest',
      {requestId: 'fetch-1', errorReason: 'Aborted'},
    );
    assert.equal(
      session.send
        .getCalls()
        .some(call => call.args[0] === 'Fetch.fulfillRequest'),
      false,
    );
    await manager.releasePage(page);
  });

  it('revokes release immediately while allowing internal cleanup after policy revocation', async () => {
    const policy = {withOwnedPage: sinon.stub().callsFake(withOwnedPage)};
    const manager = new NetworkOverrides(policy);
    const page = createMockMcpPage();
    const session = createMockCDPSession();
    page.pptrPage.createCDPSession.resolves(session);
    await manager.add(page, input);
    const detached = Promise.withResolvers<void>();
    session.detach.returns(detached.promise);
    policy.withOwnedPage.rejects(new Error('Revoked'));
    const release = manager.releasePage(page);
    policy.withOwnedPage.callsFake(withOwnedPage);
    await assert.rejects(manager.add(page, input), /released/i);
    detached.resolve();
    await release;
    await assert.rejects(manager.list(page), /released/i);
    sinon.assert.calledOnceWithExactly(session.detach);
  });

  it('retries failed release with one shared attempt while keeping ownership revoked', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const policy = {withOwnedPage: sinon.stub().callsFake(withOwnedPage)};
    const manager = new NetworkOverrides(policy);
    const page = createMockMcpPage();
    const session = createMockCDPSession();
    page.pptrPage.createCDPSession.resolves(session);
    await manager.add(page, input);
    session.send.resetHistory();
    session.send
      .withArgs('Fetch.disable')
      .rejects(new Error('disable rejected'));
    session.detach.rejects(new Error('detach rejected'));
    policy.withOwnedPage.rejects(new Error('Ownership revoked'));
    const failed = manager.releasePage(page);
    await assert.rejects(failed, /cleanup_failed/);
    sinon.assert.calledOnceWithExactly(session.send, 'Fetch.disable');
    sinon.assert.calledOnceWithExactly(session.detach);

    session.send.withArgs('Fetch.disable').resolves({});
    const detached = Promise.withResolvers<void>();
    session.detach.returns(detached.promise);
    policy.withOwnedPage.callsFake(withOwnedPage);
    const retry = manager.releasePage(page);
    const concurrent = manager.releasePage(page);
    assert.notEqual(retry, failed);
    assert.equal(concurrent, retry);
    const retried = Promise.all([retry, concurrent]);
    await clock.tickAsync(0);
    sinon.assert.calledTwice(session.send);
    sinon.assert.calledWithExactly(session.send.secondCall, 'Fetch.disable');
    sinon.assert.calledTwice(session.detach);
    sinon.assert.calledWithExactly(session.detach.secondCall);
    for (const operation of [
      () => manager.add(page, input),
      () => manager.list(page),
      () => manager.remove(page, 'unknown'),
      () => manager.clear(page),
    ]) {
      await assert.rejects(operation(), /released/i);
    }
    detached.resolve();
    await retried;
    await manager.releasePage(page);
    sinon.assert.calledTwice(session.detach);
    await assert.rejects(manager.list(page), /released/i);
    sinon.assert.calledOnceWithExactly(page.pptrPage.createCDPSession);
    assert.equal(clock.countTimers(), 0);
  });

  it('allows add after clear, but revokes the page after session loss', async () => {
    const manager = new NetworkOverrides({withOwnedPage});
    const page = createMockMcpPage();
    const first = createMockCDPSession();
    const second = createMockCDPSession();
    page.pptrPage.createCDPSession.onFirstCall().resolves(first);
    page.pptrPage.createCDPSession.onSecondCall().resolves(second);
    assert.equal(manager.measurementState(page), 'inactive');
    await manager.add(page, input);
    assert.equal(manager.measurementState(page), 'active');
    await manager.clear(page);
    assert.equal(manager.measurementState(page), 'inactive');
    await manager.add(page, input);
    first.emit('Fetch.requestPaused', paused);
    assert.equal((await manager.list(page)).pendingCount, 0);
    second.emit(CDPSessionEvent.Disconnected, undefined);
    assert.equal(manager.measurementState(page), 'unknown');
    await assert.rejects(manager.list(page), /released|not owned/i);
  });

  it('rejects restricted add and closed pages before initialization', async () => {
    const manager = new NetworkOverrides({
      withOwnedPage,
      hasNetworkRestrictions: true,
    });
    const page = createMockMcpPage();
    await assert.rejects(manager.add(page, input), /allowlist|blocklist/);
    page.isClosed.returns(true);
    await assert.rejects(manager.list(page), /closed/i);
    sinon.assert.notCalled(page.init);
    sinon.assert.notCalled(page.pptrPage.createCDPSession);
  });

  it('enforces the 100 rule limit atomically during concurrent adds', async () => {
    const manager = new NetworkOverrides({withOwnedPage});
    const page = createMockMcpPage();
    page.pptrPage.createCDPSession.resolves(createMockCDPSession());
    const results = await Promise.allSettled(
      Array.from({length: 101}, () => manager.add(page, input)),
    );
    assert.equal(
      results.filter(result => result.status === 'fulfilled').length,
      100,
    );
    assert.equal((await manager.list(page)).rules.length, 100);
    sinon.assert.calledOnce(page.pptrPage.createCDPSession);
    await manager.dispose();
  });

  it('prevents session creation when release happens during page initialization', async () => {
    const manager = new NetworkOverrides({withOwnedPage});
    const page = createMockMcpPage();
    const initialized = Promise.withResolvers<void>();
    page.init.returns(initialized.promise);
    page.pptrPage.createCDPSession.resolves(createMockCDPSession());
    const add = assert.rejects(manager.add(page, input), /released|stopped/i);
    const release = manager.releasePage(page);
    initialized.resolve();
    await Promise.all([add, release]);
    sinon.assert.notCalled(page.pptrPage.createCDPSession);
  });

  it('disposes pages in parallel within one 2000ms budget and retains failures', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
    });
    const manager = new NetworkOverrides({withOwnedPage});
    const first = createMockMcpPage();
    const second = createMockMcpPage();
    const hung = createMockCDPSession();
    const healthy = createMockCDPSession();
    first.pptrPage.createCDPSession.resolves(hung);
    second.pptrPage.createCDPSession.resolves(healthy);
    await manager.add(first, input);
    await manager.add(second, input);
    hung.send.withArgs('Fetch.disable').returns(new Promise(() => {}));
    hung.detach.returns(new Promise(() => {}));
    const disposed = manager.dispose();
    const failed = assert.rejects(disposed, AggregateError);
    await clock.tickAsync(0);
    sinon.assert.calledOnceWithExactly(healthy.detach);
    await assert.rejects(manager.add(second, input), /disposed/i);
    await clock.tickAsync(2000);
    await failed;
    assert.equal(clock.now, 2000);
    assert.equal(manager.dispose(), disposed);
    await assert.rejects(manager.dispose(), AggregateError);
  });
});
