// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {InstalledTabBridgeState} from '../src/agentChrome/bridge-state.mjs';
import type {ParsedArguments} from '../src/config/mcp-options.js';
import {FileLocks} from '../src/ownership/FileLocks.js';
import {OwnershipError} from '../src/ownership/types.js';
import {TabBridgeLease, TabBridgeUpdate} from '../src/TabBridgeUpdate.js';
import {getTabDiagnostic} from '../src/TabDiagnostics.js';
import {TabPairs} from '../src/TabPairs.js';
import {
  TabSwitchBridge,
  TabSwitchBridgeError,
  type NativePair,
} from '../src/TabSwitchBridge.js';
import {TabOperationError} from '../src/tools/ToolDefinition.js';
import {TAB_SWITCH_MARKER_URL} from '../src/utils/tabSwitchOrigin.js';

import {
  createMockCDPSession,
  createMockMcpPage,
  createMockPuppeteerBrowser,
  createMockPuppeteerConnection,
  createMockPuppeteerTarget,
  createMockServerConfig,
  createMockTabOwnershipContext,
  createMockVisibilityDocument,
} from './mocks.js';
import {createTestTabOwnership} from './utils.js';

function pairFixture(options: Partial<ParsedArguments> = {}) {
  const events: string[] = [];
  sinon.stub(process, 'platform').value('darwin');
  const connection = createMockPuppeteerConnection();
  const browser = createMockPuppeteerBrowser(connection);
  const first = createMockVisibilityDocument(
    'visible',
    `${TAB_SWITCH_MARKER_URL}#first`,
  );
  const second = createMockVisibilityDocument(
    'hidden',
    `${TAB_SWITCH_MARKER_URL}#second`,
  );
  const firstTarget = createMockPuppeteerTarget({
    page: first.pptrPage,
    targetId: 'first',
  });
  const secondTarget = createMockPuppeteerTarget({
    page: second.pptrPage,
    targetId: 'second',
  });
  firstTarget.url.callsFake(() => first.document.URL);
  secondTarget.url.callsFake(() => second.document.URL);
  firstTarget.browser.returns(browser);
  secondTarget.browser.returns(browser);
  const targets = [firstTarget, secondTarget];
  browser.targets.callsFake(() => targets);
  connection.send.withArgs('Target.getTargets').callsFake(async () => ({
    targetInfos: [
      ...targets.map(target => ({
        ...target._getTargetInfo(),
        url: target.url(),
      })),
      {
        ...firstTarget._getTargetInfo(),
        targetId: 'neighbor',
        url: 'https://neighbor.test/',
      },
    ],
  }));
  const a = createMockMcpPage({
    id: 101,
    pptrPage: first.pptrPage,
    target: firstTarget,
  });
  const b = createMockMcpPage({
    id: 102,
    pptrPage: second.pptrPage,
    target: secondTarget,
  });
  Object.defineProperty(a, 'nativeVisibility', {value: true});
  Object.defineProperty(b, 'nativeVisibility', {value: true});
  Object.defineProperty(a, 'targetId', {value: 'first'});
  Object.defineProperty(b, 'targetId', {value: 'second'});
  first.pptrPage.browser.returns(browser);
  second.pptrPage.browser.returns(browser);
  const bridge = sinon.createStubInstance(TabSwitchBridge);
  bridge.withObservation.callsFake(async (_signal, action) => {
    events.push('observation');
    try {
      return await action();
    } finally {
      events.push('observation-cleanup');
    }
  });
  const native: NativePair = {
    windowId: 7,
    first: {tabId: 11, targetId: 'first'},
    second: {tabId: 12, targetId: 'second'},
  };
  bridge.createPair.resolves(native);
  bridge.verify.callsFake(async (_pair, activeTabId) => {
    const active =
      first.document.visibilityState === 'visible'
        ? native.first
        : native.second;
    if (activeTabId !== active.tabId) {
      throw new TabSwitchBridgeError('Native pair direction rejected', {
        stage: 'verify',
        refusalReason: 'PAIR_CHANGED',
      });
    }
  });
  bridge.activate.callsFake(async (_pair, from) => {
    first.emit(from === 11 ? 'hidden' : 'visible');
    second.emit(from === 11 ? 'visible' : 'hidden');
  });
  const ownership = createMockTabOwnershipContext();
  ownership.withOwnedPair.callsFake(
    async (_first, _second, action) =>
      await action(['first-revision', 'second-revision']),
  );
  let selected = 0;
  const publish = sinon.spy();
  const assertEligible = sinon.stub().resolves();
  const beforeOpen = sinon.stub().callsFake(async () => {
    events.push('beforeOpen');
  });
  const assertNoPending = sinon
    .stub<[AbortSignal, TabBridgeLease], Promise<void>>()
    .resolves();
  const release = sinon.stub().callsFake(async () => {
    events.push('release');
  });
  const acquireLease = sinon
    .stub()
    .callsFake(async () => new TabBridgeLease({release}));
  const pairs = new TabPairs({
    acquireLease,
    assertNoPending,
    beforeOpen,
    browser,
    assertEligible,
    ownership,
    bridge,
    config: createMockServerConfig({
      bringPagesToFront: false,
      channel: 'beta',
      ...options,
    }),
    createPage: target => (target === firstTarget ? a : b),
    isCurrent: page => targets.some(target => target === page.target),
    publish,
    finishCreation: () => {},
    select: page => {
      selected = page.id;
    },
    isVisible: info => info.type === 'page' && info.url.startsWith('https:'),
  });
  const open = (signal = new AbortController().signal) =>
    pairs.open(
      {firstUrl: 'https://example.test/a', secondUrl: 'https://example.test/b'},
      signal,
    );
  return {
    events,
    pairs,
    bridge,
    assertEligible,
    assertNoPending,
    beforeOpen,
    acquireLease,
    release,
    ownership,
    native,
    browser,
    connection,
    first,
    second,
    a,
    b,
    firstTarget,
    secondTarget,
    targets,
    publish,
    open,
    selected: () => selected,
  };
}

describe('TabPairs', () => {
  it('finishes deferred bridge synchronization before any pair effects under the lease', async () => {
    const f = pairFixture();
    f.beforeOpen.rejects(new Error('Bridge update blocked'));
    await assert.rejects(f.open(), /Bridge update blocked/);
    sinon.assert.notCalled(f.ownership.withActiveSession);
    sinon.assert.notCalled(f.bridge.withObservation);
    sinon.assert.callOrder(f.acquireLease, f.beforeOpen, f.release);
  });

  it(
    'blocks switch dispatch under the lease while a timed-out install promise is still pending',
    {timeout: 5000},
    async () => {
      const f = pairFixture();
      await f.open();
      const state = sinon.createStubInstance(InstalledTabBridgeState);
      state.enabled.resolves(true);
      state.assertCurrent.resolves();
      state.resolve.resolves('/isolated/tab-switch/' + 'a'.repeat(64));
      state.legacyProcesses.resolves(false);
      let pending = false;
      state.pending.callsFake(async () => pending);
      state.fence.callsFake(async () => {
        pending = true;
        return {
          version: 1,
          attemptId: '00000000-0000-4000-8000-000000000001',
          releaseId: 'release-' + 'b'.repeat(64),
          payloadHash: 'a'.repeat(64),
          phase: 'pending',
        };
      });
      const endpoint =
        'ws://127.0.0.1:9333/devtools/browser/12345678-1234-4123-8123-123456789abc';
      f.browser.wsEndpoint.returns(endpoint);
      f.connection.send
        .withArgs('Extensions.getExtensions')
        .resolves({extensions: []});
      const started = Promise.withResolvers<void>();
      const install = Promise.withResolvers<never>();
      f.browser.installExtension.callsFake(() => {
        started.resolve();
        return install.promise;
      });
      const locks = sinon.createStubInstance(FileLocks);
      locks.tryAcquire.resolves({release: f.release});
      const updater = new TabBridgeUpdate({
        state,
        locks,
        probe: async () => ({status: 'ready', endpoint}),
        connect: async () => ({browser: f.browser, disconnect: async () => {}}),
        bridge: () => f.bridge,
      });
      f.assertNoPending.callsFake((signal, lease) =>
        updater.assertNoPending(signal, lease),
      );
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      try {
        const update = updater.sync(new AbortController().signal);
        await started.promise;
        await clock.tickAsync(5001);
        assert.equal((await update).status, 'uncertain');
        f.ownership.withOwnedPair.resetHistory();
        f.bridge.withObservation.resetHistory();
        await assert.rejects(
          f.pairs.switch(
            {fromPageId: 101, pageId: 102},
            new AbortController().signal,
          ),
          /pending/,
        );
        sinon.assert.notCalled(f.ownership.withOwnedPair);
        sinon.assert.notCalled(f.bridge.withObservation);
        sinon.assert.notCalled(f.bridge.activate);
        sinon.assert.calledOnce(f.beforeOpen);
        sinon.assert.notCalled(state.complete);
        assert.equal(pending, true);
      } finally {
        install.reject(new Error('isolated late response'));
        clock.restore();
      }
    },
  );

  it('blocks open before synchronization when the persisted management barrier is pending', async () => {
    const f = pairFixture();
    f.assertNoPending.rejects(new Error('Tab bridge management is pending'));
    await assert.rejects(f.open(), /pending/);
    sinon.assert.notCalled(f.beforeOpen);
    sinon.assert.notCalled(f.ownership.withActiveSession);
    sinon.assert.notCalled(f.bridge.withObservation);
    sinon.assert.callOrder(f.acquireLease, f.assertNoPending, f.release);
  });

  it('invalidates the pair if lease cleanup fails after successful creation', async () => {
    const f = pairFixture();
    f.release.rejects(new Error('Lease cleanup failed'));
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.equal(getTabDiagnostic(error)?.status, 'uncertain');
      return true;
    });
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
    );
    sinon.assert.notCalled(f.bridge.activate);
    sinon.assert.calledOnce(f.bridge.createPair);
  });

  it('holds the common lease through bridge teardown and never updates during switch', async () => {
    const f = pairFixture();
    await f.open();
    assert.deepEqual(f.events, [
      'beforeOpen',
      'observation',
      'observation-cleanup',
      'release',
    ]);
    f.events.length = 0;
    await f.pairs.switch(
      {fromPageId: 101, pageId: 102},
      new AbortController().signal,
    );
    sinon.assert.calledOnce(f.beforeOpen);
    sinon.assert.calledTwice(f.acquireLease);
    assert.deepEqual(f.events, [
      'observation',
      'observation-cleanup',
      'release',
    ]);
  });

  it('reports the preserved reverse proof without dispatching a wrong-from activation', async () => {
    const f = pairFixture();
    await f.open();
    f.first.emit('hidden');
    f.second.emit('visible');
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      error => {
        const d = getTabDiagnostic(error);
        assert.ok(d);
        assert.equal(d.pair, 'preserved');
        assert.equal(d.dispatch, false);
        assert.equal(d.expected?.active, 'first');
        assert.equal(d.observed?.active, 'second');
        assert.equal(d.reason, 'wrong-source');
        return true;
      },
    );
    sinon.assert.notCalled(f.bridge.activate);
    assert.equal(f.selected(), 101);
    await f.pairs.switch(
      {fromPageId: 102, pageId: 101},
      new AbortController().signal,
    );
    sinon.assert.calledOnce(f.bridge.activate);
  });

  it('keeps dispatch separate from unknown Chrome execution after a lost activation response', async () => {
    const f = pairFixture();
    await f.open();
    f.bridge.activate.rejects(
      new TabSwitchBridgeError('lost', {effectPossible: true}),
    );
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      error => {
        assert.ok(error instanceof TabOperationError);
        const d = getTabDiagnostic(error);
        assert.ok(d);
        assert.equal(d.status, 'uncertain');
        assert.equal(d.dispatch, true);
        assert.equal(d.chromeCall, 'unknown');
        assert.equal(d.effect, 'unknown');
        assert.equal(d.pair, 'invalidated');
        return true;
      },
    );
    sinon.assert.calledOnce(f.bridge.activate);
    assert.equal(f.selected(), 101);
  });

  for (const operation of ['open', 'switch'] as const) {
    for (const sampling of ['failed', 'disconnected', 'empty'] as const) {
      it(`distinguishes ${sampling} survivor sampling after uncertain ${operation}`, async () => {
        const f = pairFixture();
        if (operation === 'switch') {
          await f.open();
        }
        const primary = new TabSwitchBridgeError('Response lost', {
          effectPossible: true,
        });
        const fail = async (): Promise<never> => {
          if (sampling === 'failed') {
            f.connection.send
              .withArgs('Target.getTargets')
              .rejects(new Error('Snapshot unavailable'));
          } else if (sampling === 'disconnected') {
            Object.defineProperty(f.browser, 'connected', {get: () => false});
          } else {
            f.connection.send
              .withArgs('Target.getTargets')
              .resolves({targetInfos: []});
          }
          throw primary;
        };
        if (operation === 'open') {
          f.second.pptrPage.goto.callsFake(fail);
        } else {
          f.bridge.activate.callsFake(fail);
        }
        await assert.rejects(
          operation === 'open'
            ? f.open()
            : f.pairs.switch(
                {fromPageId: 101, pageId: 102},
                new AbortController().signal,
              ),
          error => {
            assert.ok(error instanceof TabOperationError);
            assert.equal(error.cause, primary);
            assert.deepEqual(error.tabOperation.survivingPageIds, []);
            assert.equal(
              error.tabOperation.unresolvedMarkers,
              operation === 'open' ? 1 : 0,
            );
            const d = getTabDiagnostic(error);
            assert.ok(d);
            assert.equal(d.status, 'uncertain');
            if (sampling === 'empty') {
              assert.deepEqual(d.remaining, {
                pages: 0,
                markers: operation === 'open' ? 1 : 0,
              });
            } else {
              assert.equal(d.remaining, undefined);
            }
            return true;
          },
        );
        assert.equal(f.selected(), operation === 'open' ? 0 : 101);
        sinon.assert.notCalled(f.first.pptrPage.close);
        sinon.assert.notCalled(f.second.pptrPage.close);
      });
    }
  }

  it('reports completed observer preparation before an arming failure', async () => {
    const f = pairFixture();
    await f.open();
    const primary = new Error('Arming failed');
    const push = f.first.sessions.push.bind(f.first.sessions);
    sinon.stub(f.first.sessions, 'push').callsFake((...sessions) => {
      for (const session of sessions) {
        session.on('Runtime.executionContextCreated', () => {
          session.send
            .withArgs(
              'Runtime.evaluate',
              sinon.match.has('expression', sinon.match(/\.arm\(\)$/)),
            )
            .rejects(primary);
        });
      }
      return push(...sessions);
    });
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      error => {
        assert.equal(error, primary);
        const d = getTabDiagnostic(error);
        assert.ok(d);
        assert.equal(d.stage, 'arm');
        assert.equal(d.lastPassed, 'observe');
        assert.equal(d.dispatch, false);
        return true;
      },
    );
    sinon.assert.notCalled(f.bridge.activate);
    assert.equal(f.selected(), 101);
  });

  it('retains a document read failure when detaching that session also fails', async () => {
    const f = pairFixture();
    await f.open();
    const primary = new Error('Document read failed');
    f.first.pptrPage.createCDPSession.callsFake(async () => {
      const session = createMockCDPSession();
      session.send.withArgs('Page.getFrameTree').rejects(primary);
      session.detach.rejects(new TypeError('PRIVATE release failure'));
      return session;
    });
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      error => {
        assert.equal(error, primary);
        const d = getTabDiagnostic(error);
        assert.ok(d);
        assert.equal(d.stage, 'document');
        assert.equal(d.cleanup?.errors[0].kind, 'release');
        assert.equal(d.cleanup?.errors[0].type, 'type');
        assert.doesNotMatch(JSON.stringify(d), /PRIVATE/);
        return true;
      },
    );
    sinon.assert.notCalled(f.bridge.activate);
    assert.equal(f.selected(), 101);
  });

  it('isolates queued failure evidence from an earlier activation and its cleanup', async () => {
    const f = pairFixture();
    await f.open();
    f.bridge.activate.rejects(
      new TabSwitchBridgeError('lost', {effectPossible: true}),
    );
    const failures = await Promise.allSettled([
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      f.pairs.switch(
        {fromPageId: 102, pageId: 101},
        new AbortController().signal,
      ),
    ]);
    const diagnostics = failures.map(result => {
      assert.equal(result.status, 'rejected');
      assert.ok('reason' in result);
      const d = getTabDiagnostic(result.reason);
      assert.ok(d);
      return d;
    });
    assert.equal(diagnostics[0].dispatch, true);
    assert.equal(diagnostics[1].dispatch, false);
    assert.equal(diagnostics[1].reason, 'pair-unavailable');
    assert.equal(diagnostics[1].visibility, undefined);
    sinon.assert.calledOnce(f.bridge.activate);
  });

  for (const [timeout, expectedTimeout] of [
    [10000, 20000],
    [45000, 45000],
    [0, 0],
  ]) {
    it(`waits for DOM readiness in order with navigation limit ${timeout} and the operation signal`, async () => {
      const f = pairFixture();
      for (const document of [f.first, f.second]) {
        document.pptrPage.getDefaultNavigationTimeout.returns(timeout);
        document.pptrPage.goto.callsFake(async (url, options) => {
          assert.ok(options);
          assert.equal(options.waitUntil, 'domcontentloaded');
          assert.equal(options.timeout, expectedTimeout);
          assert.equal(options.signal, f.bridge.createPair.firstCall.args[0]);
          assert.equal(options.signal?.aborted, false);
          document.navigate(url);
          return null;
        });
      }
      const receipt = await f.open();
      assert.equal(receipt.activePageId, 101);
      sinon.assert.callOrder(f.first.pptrPage.goto, f.second.pptrPage.goto);
      sinon.assert.calledOnce(f.first.pptrPage.goto);
      sinon.assert.calledOnce(f.second.pptrPage.goto);
      sinon.assert.notCalled(f.first.pptrPage.setDefaultNavigationTimeout);
      sinon.assert.notCalled(f.second.pptrPage.setDefaultNavigationTimeout);
    });
  }

  for (const member of ['first', 'second']) {
    it(`reports navigate-${member} timeout without retrying or closing a started navigation`, async () => {
      const f = pairFixture();
      const cause = new Error('Navigation timeout');
      const document = member === 'first' ? f.first : f.second;
      document.pptrPage.goto.callsFake(async url => {
        document.navigate(url);
        throw cause;
      });
      await assert.rejects(f.open(), error => {
        assert.ok(error instanceof TabOperationError);
        assert.equal(error.cause, cause);
        assert.equal(error.tabOperation.stage, `navigate-${member}`);
        const d = getTabDiagnostic(error);
        assert.ok(d);
        assert.equal(d.stage, `navigate-${member}`);
        assert.equal(
          d.navigation?.[member === 'first' ? 'first' : 'second']?.state,
          'started',
        );
        assert.deepEqual(
          error.tabOperation.survivingPageIds,
          member === 'first' ? [101] : [101, 102],
        );
        assert.equal(error.tabOperation.unresolvedMarkers, 0);
        return true;
      });
      sinon.assert.calledOnce(f.first.pptrPage.goto);
      sinon.assert.notCalled(f.first.pptrPage.close);
      if (member === 'first') {
        sinon.assert.notCalled(f.second.pptrPage.goto);
        sinon.assert.calledOnceWithExactly(f.second.pptrPage.close, {
          runBeforeUnload: false,
        });
      } else {
        sinon.assert.calledOnce(f.second.pptrPage.goto);
        sinon.assert.notCalled(f.second.pptrPage.close);
      }
    });

    it(`cancels during ${member} navigation through goto signal without starting another navigation`, async () => {
      const f = pairFixture();
      const controller = new AbortController();
      const cause = new Error('Parent cancelled');
      const document = member === 'first' ? f.first : f.second;
      document.pptrPage.goto.callsFake(async (url, options) => {
        document.navigate(url);
        assert.ok(options?.signal);
        const rejected = Promise.withResolvers<never>();
        options.signal.addEventListener(
          'abort',
          () => rejected.reject(options.signal?.reason),
          {once: true},
        );
        controller.abort(cause);
        return await rejected.promise;
      });
      await assert.rejects(f.open(controller.signal), error => {
        assert.ok(error instanceof TabOperationError);
        assert.equal(error.cause, cause);
        assert.equal(error.tabOperation.stage, `navigate-${member}`);
        const d = getTabDiagnostic(error);
        assert.ok(d);
        assert.equal(d.reason, 'cancelled');
        assert.equal(d.stage, `navigate-${member}`);
        return true;
      });
      sinon.assert.calledOnce(document.pptrPage.goto);
      sinon.assert.notCalled(document.pptrPage.close);
      if (member === 'first') {
        sinon.assert.notCalled(f.second.pptrPage.goto);
      }
    });
  }

  it('stops before B after cancellation even if A completes its goto', async () => {
    const f = pairFixture();
    const controller = new AbortController();
    const cause = new Error('Cancelled after commit');
    f.first.pptrPage.goto.callsFake(async url => {
      f.first.navigate(url);
      controller.abort(cause);
      return null;
    });
    await assert.rejects(f.open(controller.signal), error => {
      assert.ok(error instanceof TabOperationError);
      assert.equal(error.cause, cause);
      assert.equal(error.tabOperation.stage, 'check-first');
      return true;
    });
    sinon.assert.notCalled(f.second.pptrPage.goto);
    sinon.assert.notCalled(f.first.pptrPage.close);
  });

  it('refuses a cross-origin redirect of A before navigating B', async () => {
    const f = pairFixture();
    f.first.pptrPage.goto.callsFake(async () => {
      f.first.navigate('https://other.test/login');
      return null;
    });
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.equal(error.tabOperation.stage, 'check-first');
      assert.match(String(error.cause), /origin changed/);
      return true;
    });
    sinon.assert.notCalled(f.second.pptrPage.goto);
    sinon.assert.notCalled(f.first.pptrPage.close);
  });

  for (const change of ['origin', 'closed']) {
    it(`retains A and refuses B when A becomes ${change} during the final bridge verification`, async () => {
      const f = pairFixture();
      f.bridge.verify.onSecondCall().callsFake(async () => {
        if (change === 'origin') {
          f.first.navigate('https://other.test/late');
        } else {
          f.a.isClosed.returns(true);
        }
      });
      await assert.rejects(f.open(), error => {
        assert.ok(error instanceof TabOperationError);
        assert.equal(error.tabOperation.stage, 'check-first');
        return true;
      });
      sinon.assert.calledOnce(f.first.pptrPage.goto);
      sinon.assert.notCalled(f.second.pptrPage.goto);
      sinon.assert.notCalled(f.first.pptrPage.close);
    });
  }

  it('refuses B when A changes origin as the final B marker check completes', async () => {
    const f = pairFixture();
    let originChanged = false;
    f.second.pptrPage.createCDPSession.callsFake(async () => {
      const session = createMockCDPSession();
      session.send.withArgs('Page.getFrameTree').callsFake(async () => {
        if (f.first.pptrPage.goto.called && !originChanged) {
          originChanged = true;
          f.first.navigate('https://other.test/late');
        }
        return {frameTree: {frame: {...f.second.frame}}};
      });
      return session;
    });
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.equal(error.tabOperation.stage, 'check-first');
      return true;
    });
    sinon.assert.notCalled(f.second.pptrPage.goto);
    sinon.assert.notCalled(f.first.pptrPage.close);
  });

  it('reports check-second after B redirects outside its origin without closing either started page', async () => {
    const f = pairFixture();
    f.second.pptrPage.goto.callsFake(async () => {
      f.second.navigate('https://other.test/login');
      return null;
    });
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.equal(error.tabOperation.stage, 'check-second');
      assert.match(String(error.cause), /origin changed/);
      assert.deepEqual(error.tabOperation.survivingPageIds, [101, 102]);
      return true;
    });
    sinon.assert.calledOnce(f.first.pptrPage.goto);
    sinon.assert.calledOnce(f.second.pptrPage.goto);
    sinon.assert.notCalled(f.first.pptrPage.close);
    sinon.assert.notCalled(f.second.pptrPage.close);
  });

  it('preserves redirects within each requested origin', async () => {
    const f = pairFixture();
    for (const document of [f.first, f.second]) {
      document.pptrPage.goto.callsFake(async () => {
        document.navigate('https://example.test/redirected');
        return null;
      });
    }
    assert.equal((await f.open()).activePageId, 101);
    sinon.assert.calledOnce(f.first.pptrPage.goto);
    sinon.assert.calledOnce(f.second.pptrPage.goto);
  });

  const creationFailures: Array<
    ['create' | 'bind-marker' | 'inspect-pair' | 'verify', string]
  > = [
    ['create', 'create'],
    ['bind-marker', 'bind'],
    ['inspect-pair', 'verify'],
    ['verify', 'verify'],
  ];
  for (const [bridgeStage, expected] of creationFailures) {
    it(`reports ${expected} after uncertain bridge ${bridgeStage} without navigation`, async () => {
      const f = pairFixture();
      const cause = new TabSwitchBridgeError('Creation failed', {
        stage: bridgeStage,
        effectPossible: true,
        unresolvedMarkers: 2,
      });
      f.bridge.createPair.rejects(cause);
      await assert.rejects(f.open(), error => {
        assert.ok(error instanceof TabOperationError);
        assert.equal(error.cause, cause);
        assert.equal(error.tabOperation.stage, expected);
        assert.equal(error.tabOperation.unresolvedMarkers, 2);
        return true;
      });
      sinon.assert.calledOnce(f.bridge.createPair);
      sinon.assert.notCalled(f.first.pptrPage.goto);
      sinon.assert.notCalled(f.second.pptrPage.goto);
    });
  }

  it('reports bind when ownership registration fails before navigation', async () => {
    const f = pairFixture();
    const cause = new Error('Registration failed');
    f.ownership.registerCreated.rejects(cause);
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.equal(error.cause, cause);
      assert.equal(error.tabOperation.stage, 'bind');
      return true;
    });
    sinon.assert.notCalled(f.first.pptrPage.goto);
    sinon.assert.notCalled(f.second.pptrPage.goto);
  });

  for (const fragment of [undefined, '#other']) {
    it(`refuses initial marker fragment ${fragment} before navigation`, async () => {
      const f = pairFixture();
      f.first.frame.urlFragment = fragment;
      await assert.rejects(f.open(), error => {
        assert.ok(error instanceof TabOperationError);
        assert.match(String(error.cause), /bound marker document changed/);
        assert.equal(error.tabOperation.stage, 'bind');
        return true;
      });
      sinon.assert.notCalled(f.first.pptrPage.goto);
      sinon.assert.notCalled(f.second.pptrPage.goto);
      sinon.assert.notCalled(f.first.pptrPage.close);
      sinon.assert.notCalled(f.second.pptrPage.close);
    });

    it(`refuses marker fragment ${fragment} changed after binding`, async () => {
      const f = pairFixture();
      f.bridge.verify.callsFake(async () => {
        f.second.frame.urlFragment = fragment;
      });
      await assert.rejects(f.open(), error => {
        assert.ok(error instanceof TabOperationError);
        assert.match(
          String(error.cause),
          /original tab pair marker document changed/,
        );
        assert.equal(error.tabOperation.unresolvedMarkers, 1);
        assert.equal(error.tabOperation.stage, 'verify');
        return true;
      });
      sinon.assert.notCalled(f.first.pptrPage.goto);
      sinon.assert.notCalled(f.second.pptrPage.goto);
      sinon.assert.notCalled(f.second.pptrPage.close);
    });

    it(`never cleans a marker with fragment ${fragment} replaced after A starts`, async () => {
      const f = pairFixture();
      const cause = new Error('A navigation failed');
      f.first.pptrPage.goto.callsFake(async url => {
        f.first.navigate(url);
        f.second.frame.urlFragment = fragment;
        throw cause;
      });
      await assert.rejects(f.open(), error => {
        assert.ok(error instanceof TabOperationError);
        assert.equal(error.cause, cause);
        assert.equal(error.tabOperation.unresolvedMarkers, 1);
        return true;
      });
      sinon.assert.notCalled(f.second.pptrPage.goto);
      sinon.assert.notCalled(f.first.pptrPage.close);
      sinon.assert.notCalled(f.second.pptrPage.close);
    });
  }

  it('counts the other split marker for cleanup without bypassing last-tab protection', async () => {
    const f = pairFixture();
    f.connection.send.withArgs('Target.getTargets').callsFake(async () => ({
      targetInfos: f.targets.map(target => ({
        ...target._getTargetInfo(),
        url: target.url(),
      })),
    }));
    const cause = new Error('registration failed');
    f.ownership.registerCreated.rejects(cause);
    f.first.pptrPage.close.callsFake(async () => {
      f.targets.shift();
    });
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.equal(error.cause, cause);
      assert.equal(error.tabOperation.unresolvedMarkers, 1);
      assert.equal(error.cleanupErrors.length, 1);
      return true;
    });
    sinon.assert.calledOnceWithExactly(f.first.pptrPage.close, {
      runBeforeUnload: false,
    });
    sinon.assert.notCalled(f.second.pptrPage.close);
    sinon.assert.notCalled(f.first.pptrPage.goto);
    sinon.assert.notCalled(f.second.pptrPage.goto);
  });
  for (const operation of ['open', 'switch']) {
    it(`keeps survivors and invalidates the pair after ${operation} native cleanup fails`, async () => {
      const f = pairFixture();
      if (operation === 'switch') {
        await f.open();
      }
      f.bridge.withObservation.callsFake(async (_signal, action) => {
        await action();
        throw new TabSwitchBridgeError('native cleanup failed', {
          effectPossible: true,
        });
      });
      await assert.rejects(
        operation === 'open'
          ? f.open()
          : f.pairs.switch(
              {fromPageId: 101, pageId: 102},
              new AbortController().signal,
            ),
        error => {
          assert.ok(error instanceof TabOperationError);
          assert.deepEqual(error.tabOperation.survivingPageIds, [101, 102]);
          assert.equal(
            error.tabOperation.stage,
            operation === 'open' ? 'finish' : undefined,
          );
          return true;
        },
      );
      await assert.rejects(
        f.pairs.switch(
          {fromPageId: 101, pageId: 102},
          new AbortController().signal,
        ),
        /same valid pair/,
      );
    });
  }
  it('refuses the second navigation after transient native interference during the first', async () => {
    const f = pairFixture();
    let observing = false;
    f.bridge.withObservation.callsFake(async (_signal, action) => {
      observing = true;
      try {
        return await action();
      } finally {
        observing = false;
      }
    });
    f.first.pptrPage.goto.callsFake(async url => {
      f.first.navigate(url);
      if (observing) {
        f.bridge.verify.rejects(new TabSwitchBridgeError('EXTERNAL_CHANGE'));
      }
      return null;
    });
    await assert.rejects(f.open(), TabOperationError);
    sinon.assert.notCalled(f.second.pptrPage.goto);
    assert.equal(observing, false);
  });

  it('reports uncertain when native interference is latched during switch observer cleanup', async () => {
    const f = pairFixture();
    await f.open();
    let observing = false;
    f.bridge.withObservation.callsFake(async (_signal, action) => {
      observing = true;
      try {
        return await action();
      } finally {
        observing = false;
      }
    });
    f.bridge.activate.callsFake(async () => {
      f.first.emit('hidden');
      f.second.emit('visible');
      const session = f.second.sessions.findLast(session =>
        session.send.calledWith('Page.createIsolatedWorld'),
      );
      assert.ok(session);
      session.detach.callsFake(async () => {
        if (observing) {
          f.bridge.verify.rejects(new TabSwitchBridgeError('EXTERNAL_CHANGE'));
        }
      });
    });
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      TabOperationError,
    );
    assert.equal(f.selected(), 101);
    assert.equal(observing, false);
  });
  it('registers both targets before navigating once and confirms an unlimited return', async () => {
    const f = pairFixture();
    const receipt = await f.open();
    assert.deepEqual(receipt, {
      first: {id: 101, targetId: 'first'},
      second: {id: 102, targetId: 'second'},
      activePageId: 101,
    });
    sinon.assert.callOrder(
      f.ownership.registerCreated,
      f.ownership.withOwnedPair,
      f.first.pptrPage.goto,
      f.second.pptrPage.goto,
    );
    sinon.assert.calledOnceWithExactly(
      f.first.pptrPage.goto,
      'https://example.test/a',
      {
        waitUntil: 'domcontentloaded',
        timeout: 20000,
        signal: f.bridge.createPair.firstCall.args[0],
      },
    );
    sinon.assert.calledOnceWithExactly(
      f.second.pptrPage.goto,
      'https://example.test/b',
      {
        waitUntil: 'domcontentloaded',
        timeout: 20000,
        signal: f.bridge.createPair.firstCall.args[0],
      },
    );
    for (const [fromPageId, pageId] of [
      [101, 102],
      [102, 101],
      [101, 102],
      [102, 101],
    ]) {
      const result = await f.pairs.switch(
        {fromPageId, pageId},
        new AbortController().signal,
      );
      assert.deepEqual(result, {
        fromPageId,
        activePageId: pageId,
        visibility: 'confirmed',
      });
      assert.equal(f.selected(), pageId);
    }
    f.pairs.dispose();
    assert.equal(
      f.first.pptrPage.listenerCount('framenavigatednewdocument'),
      0,
    );
    assert.equal(
      f.second.pptrPage.listenerCount('framenavigatednewdocument'),
      0,
    );
    sinon.assert.notCalled(f.first.pptrPage.close);
    sinon.assert.notCalled(f.second.pptrPage.close);
  });

  it('selects only after both witnesses and keeps the pair guard until confirmation', async () => {
    const f = pairFixture();
    await f.open();
    const sent = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let guarded = false;
    f.ownership.withOwnedPair.callsFake(async (_a, _b, action) => {
      guarded = true;
      try {
        return await action(['first-revision', 'second-revision']);
      } finally {
        guarded = false;
      }
    });
    f.bridge.activate.callsFake(async () => {
      f.first.emit('hidden');
      sent.resolve();
      await finish.promise;
      f.second.emit('visible');
    });
    const switching = f.pairs.switch(
      {fromPageId: 101, pageId: 102},
      new AbortController().signal,
    );
    await sent.promise;
    assert.equal(f.selected(), 101);
    assert.equal(guarded, true);
    finish.resolve();
    await switching;
    assert.equal(f.selected(), 102);
    assert.equal(guarded, false);
  });

  for (const targetId of ['first', 'second']) {
    for (const cancelled of [false, true]) {
      it(
        `holds the ${targetId} ownership revision through native cleanup and ${cancelled ? 'cancellation' : 'selection'}`,
        {timeout: 2000},
        async () => {
          await using ownership = createTestTabOwnership('browser');
          const f = pairFixture();
          let selectedAtGuardExit = 0;
          f.ownership.registerCreated.callsFake(
            ownership.tabOwnership.registerCreated.bind(ownership.tabOwnership),
          );
          f.ownership.withOwnedPair.callsFake(
            async (first, second, action) =>
              await ownership.tabOwnership.withOwnedPair(
                first,
                second,
                async revisions => {
                  try {
                    return await action(revisions);
                  } finally {
                    selectedAtGuardExit = f.selected();
                  }
                },
              ),
          );
          await f.open();
          const acquire = ownership.store.locks.acquire.bind(
            ownership.store.locks,
          );
          sinon.stub(ownership.store.locks, 'acquire').callsFake(async key => {
            if (!key.startsWith('tab:')) {
              return await acquire(key);
            }
            const lease = await ownership.store.locks.tryAcquire(key);
            if (!lease) {
              throw new OwnershipError('OWNERSHIP_BUSY');
            }
            return lease;
          });
          const key = {browserId: 'browser', targetId};
          const before = await ownership.store.readTab(key);
          assert.ok(before);
          const cleanupStarted = Promise.withResolvers<void>();
          const finishCleanup = Promise.withResolvers<void>();
          f.bridge.withObservation.callsFake(async (_signal, action) => {
            const result = await action();
            cleanupStarted.resolve();
            await finishCleanup.promise;
            return result;
          });
          const controller = new AbortController();
          let finished = false;
          const switching = f.pairs.switch(
            {fromPageId: 101, pageId: 102},
            controller.signal,
          );
          const settled = switching.then(
            () => {
              finished = true;
            },
            () => {
              finished = true;
            },
          );
          try {
            await cleanupStarted.promise;
            assert.equal(f.selected(), 101);
            assert.equal(finished, false);
            await assert.rejects(
              ownership.tabOwnership.manage(targetId, {action: 'offer'}),
              {code: 'OWNERSHIP_BUSY'},
            );
            await assert.rejects(
              ownership.tabOwnership.manage(targetId, {action: 'cancel'}),
              {code: 'OWNERSHIP_BUSY'},
            );
            await assert.rejects(
              ownership.tabOwnership.manage(targetId, {
                action: 'release',
                confirm: true,
              }),
              {code: 'OWNERSHIP_BUSY'},
            );
            assert.deepEqual(await ownership.store.readTab(key), before);
            if (cancelled) {
              controller.abort(new Error('Cancelled during native cleanup'));
              await assert.rejects(
                ownership.tabOwnership.manage(targetId, {action: 'cancel'}),
                {code: 'OWNERSHIP_BUSY'},
              );
              assert.equal(finished, false);
              assert.equal(f.selected(), 101);
            }
            finishCleanup.resolve();
            if (cancelled) {
              await assert.rejects(switching, TabOperationError);
              assert.equal(f.selected(), 101);
              assert.equal(selectedAtGuardExit, 101);
            } else {
              assert.deepEqual(await switching, {
                fromPageId: 101,
                activePageId: 102,
                visibility: 'confirmed',
              });
              assert.equal(f.selected(), 102);
              assert.equal(selectedAtGuardExit, 102);
            }
            await settled;
            sinon.assert.calledOnceWithExactly(
              f.bridge.activate,
              f.native,
              11,
              12,
              f.bridge.withObservation.lastCall.args[0],
            );
            for (const member of ['first', 'second']) {
              await ownership.tabOwnership.manage(member, {action: 'cancel'});
            }
            const after = await ownership.store.readTab(key);
            assert.ok(after);
            assert.notEqual(after.revision, before.revision);
            await ownership.tabOwnership.manage(targetId, {
              action: 'release',
              confirm: true,
            });
            assert.deepEqual(
              await ownership.tabOwnership.getOwnership(targetId),
              {state: 'unowned'},
            );
          } finally {
            finishCleanup.resolve();
            await Promise.allSettled([switching, settled]);
            f.pairs.dispose();
          }
        },
      );
    }
  }

  for (const activated of [false, true]) {
    it(`invalidates the pair after guard release failure ${activated ? 'without rolling back committed selection' : 'without preserving a wrong-from refusal'}`, async () => {
      const f = pairFixture();
      await f.open();
      const cause = new Error('Ownership guard release failed');
      f.ownership.withOwnedPair.callsFake(async (_first, _second, action) => {
        await action(['first-revision', 'second-revision']);
        throw cause;
      });
      await assert.rejects(
        f.pairs.switch(
          activated
            ? {fromPageId: 101, pageId: 102}
            : {fromPageId: 102, pageId: 101},
          new AbortController().signal,
        ),
        error => {
          if (activated) {
            assert.ok(error instanceof TabOperationError);
            assert.equal(error.cause, cause);
            assert.equal(error.tabOperation.status, 'uncertain');
          } else {
            assert.equal(error, cause);
          }
          return true;
        },
      );
      assert.equal(f.selected(), activated ? 102 : 101);
      await assert.rejects(
        f.pairs.switch(
          {fromPageId: 101, pageId: 102},
          new AbortController().signal,
        ),
        /same valid pair/,
      );
      assert.equal(f.bridge.activate.callCount, activated ? 1 : 0);
    });
  }

  it('serializes opposite directions on the context pair queue', async () => {
    const f = pairFixture();
    await f.open();
    const results = await Promise.all([
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      f.pairs.switch(
        {fromPageId: 102, pageId: 101},
        new AbortController().signal,
      ),
    ]);
    assert.deepEqual(
      results.map(result => result.activePageId),
      [102, 101],
    );
    assert.equal(f.selected(), 101);
    sinon.assert.calledTwice(f.bridge.activate);
  });

  for (const afterRoundTrip of [false, true]) {
    it(`uses the manually selected B after ${afterRoundTrip ? 'A-B-A and a same-origin reload' : 'opening'} without reversing or repeating the command`, async () => {
      const f = pairFixture();
      await f.open();
      if (afterRoundTrip) {
        for (const [fromPageId, pageId] of [
          [101, 102],
          [102, 101],
        ]) {
          await f.pairs.switch(
            {fromPageId, pageId},
            new AbortController().signal,
          );
        }
      }
      f.first.emit('hidden');
      f.second.emit('visible');
      if (afterRoundTrip) {
        f.first.navigate('https://example.test/a');
      }
      assert.equal(f.selected(), 101);
      f.bridge.activate.resetHistory();
      f.bridge.verify.resetHistory();
      assert.deepEqual(
        await f.pairs.switch(
          {fromPageId: 102, pageId: 101},
          new AbortController().signal,
        ),
        {fromPageId: 102, activePageId: 101, visibility: 'confirmed'},
      );
      const signal = f.bridge.activate.firstCall.args[3];
      sinon.assert.calledOnceWithExactly(
        f.bridge.activate,
        f.native,
        12,
        11,
        signal,
      );
      sinon.assert.calledWithExactly(
        f.bridge.verify.firstCall,
        f.native,
        12,
        signal,
      );
      assert.equal(f.selected(), 101);
      assert.deepEqual(
        await f.pairs.switch(
          {fromPageId: 101, pageId: 102},
          new AbortController().signal,
        ),
        {fromPageId: 101, activePageId: 102, visibility: 'confirmed'},
      );
      sinon.assert.calledTwice(f.bridge.activate);
      sinon.assert.calledWithExactly(
        f.bridge.activate.secondCall,
        f.native,
        11,
        12,
        f.bridge.activate.secondCall.args[3],
      );
      sinon.assert.calledOnce(f.first.pptrPage.goto);
      sinon.assert.calledOnce(f.second.pptrPage.goto);
    });
  }

  it('proves a wrong from by read-only verification and allows a later explicit valid switch', async () => {
    const f = pairFixture();
    await f.open();
    f.bridge.verify.resetHistory();
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 102, pageId: 101},
        new AbortController().signal,
      ),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.refusalReason, 'PAIR_CHANGED');
        return true;
      },
    );
    const signal = f.bridge.verify.firstCall.args[2];
    sinon.assert.calledTwice(f.bridge.verify);
    sinon.assert.calledWithExactly(
      f.bridge.verify.firstCall,
      f.native,
      12,
      signal,
    );
    sinon.assert.calledWithExactly(
      f.bridge.verify.secondCall,
      f.native,
      11,
      signal,
    );
    sinon.assert.notCalled(f.bridge.activate);
    assert.equal(f.selected(), 101);
    assert.equal(f.first.listeners.size + f.second.listeners.size, 0);
    await f.pairs.switch(
      {fromPageId: 101, pageId: 102},
      new AbortController().signal,
    );
    sinon.assert.calledOnceWithExactly(
      f.bridge.activate,
      f.native,
      11,
      12,
      f.bridge.activate.firstCall.args[3],
    );
    assert.equal(f.selected(), 102);
  });

  for (const failure of [
    'message-only',
    'wrong-stage',
    'possible-effect',
    'refusal-cleanup',
    'external-change',
    'opposite-lost',
    'cancelled',
    'document-changed',
    'invalidated',
    'observer-cleanup',
    'native-cleanup',
  ]) {
    it(`invalidates a wrong-from pair after ${failure} without activating either direction`, async () => {
      const f = pairFixture();
      await f.open();
      const controller = new AbortController();
      f.bridge.verify.resetHistory();
      const refusal = new TabSwitchBridgeError('PAIR_CHANGED', {
        stage: failure === 'wrong-stage' ? 'activate' : 'verify',
        refusalReason:
          failure === 'external-change' ? 'EXTERNAL_CHANGE' : 'PAIR_CHANGED',
        effectPossible: failure === 'possible-effect',
        cleanupErrors:
          failure === 'refusal-cleanup' ? [new Error('Cleanup failed')] : [],
      });
      f.bridge.verify
        .onFirstCall()
        .rejects(
          failure === 'message-only' ? new Error('PAIR_CHANGED') : refusal,
        );
      if (failure === 'opposite-lost') {
        f.bridge.verify.onSecondCall().rejects(refusal);
      }
      if (
        failure === 'cancelled' ||
        failure === 'document-changed' ||
        failure === 'invalidated'
      ) {
        f.bridge.verify.onSecondCall().callsFake(async () => {
          if (failure === 'cancelled') {
            controller.abort(new Error('Cancelled during proof'));
          } else if (failure === 'document-changed') {
            f.first.navigate('https://example.test/replaced-during-proof');
          } else {
            f.pairs.invalidate(f.a);
          }
        });
      }
      if (failure === 'observer-cleanup') {
        const push = f.first.sessions.push.bind(f.first.sessions);
        sinon.stub(f.first.sessions, 'push').callsFake((...sessions) => {
          for (const session of sessions) {
            session.detach.callsFake(async () => {
              if (session.send.calledWith('Page.createIsolatedWorld')) {
                throw new Error('Observer cleanup failed');
              }
            });
          }
          return push(...sessions);
        });
      }
      if (failure === 'native-cleanup') {
        f.bridge.withObservation.callsFake(async (_signal, action) => {
          await action();
          throw new TabSwitchBridgeError('Native cleanup failed', {
            cleanupErrors: [new Error('Cleanup failed')],
          });
        });
      }
      await assert.rejects(
        f.pairs.switch({fromPageId: 102, pageId: 101}, controller.signal),
      );
      const proofExpected = ![
        'message-only',
        'wrong-stage',
        'possible-effect',
        'refusal-cleanup',
        'external-change',
      ].includes(failure);
      assert.equal(f.bridge.verify.callCount, proofExpected ? 2 : 1);
      await assert.rejects(
        f.pairs.switch(
          {fromPageId: 101, pageId: 102},
          new AbortController().signal,
        ),
        /same valid pair/,
      );
      sinon.assert.notCalled(f.bridge.activate);
      assert.equal(f.selected(), 101);
    });
  }

  for (const invalidation of [
    'verify',
    'document-read',
    'final-verify',
    'native-cleanup',
  ]) {
    it(`rejects pair invalidation during ${invalidation} without later activation or selection`, async () => {
      const f = pairFixture();
      await f.open();
      f.bridge.verify.resetHistory();
      if (invalidation === 'verify' || invalidation === 'final-verify') {
        const call = invalidation === 'verify' ? 0 : 2;
        f.bridge.verify.onCall(call).callsFake(async () => {
          f.pairs.invalidate(f.a);
        });
      } else if (invalidation === 'document-read') {
        const push = f.first.sessions.push.bind(f.first.sessions);
        sinon.stub(f.first.sessions, 'push').callsFake((...sessions) => {
          for (const session of sessions) {
            session.detach.callsFake(async () => f.pairs.invalidate(f.a));
          }
          return push(...sessions);
        });
      } else {
        f.bridge.withObservation.callsFake(async (_signal, action) => {
          const result = await action();
          f.pairs.invalidate(f.a);
          return result;
        });
      }
      await assert.rejects(
        f.pairs.switch(
          {fromPageId: 101, pageId: 102},
          new AbortController().signal,
        ),
      );
      assert.equal(f.selected(), 101);
      assert.equal(
        f.bridge.activate.callCount,
        invalidation === 'final-verify' || invalidation === 'native-cleanup'
          ? 1
          : 0,
      );
      await assert.rejects(
        f.pairs.switch(
          {fromPageId: 101, pageId: 102},
          new AbortController().signal,
        ),
        /same valid pair/,
      );
    });
  }

  it('allows same-origin navigation between commands', async () => {
    const f = pairFixture();
    await f.open();
    f.first.navigate('https://example.test/another-document');
    await f.pairs.switch(
      {fromPageId: 101, pageId: 102},
      new AbortController().signal,
    );
    assert.equal(f.selected(), 102);
  });

  for (const reason of [
    'revision',
    'foreign',
    'missing',
    'origin',
    'dialog',
    'wrapper',
    'native-control',
  ]) {
    it(`rejects ${reason} interference before activation and invalidates the pair`, async () => {
      const f = pairFixture();
      await f.open();
      if (reason === 'revision') {
        f.ownership.withOwnedPair.callsFake(
          async (_a, _b, action) =>
            await action(['new-revision', 'second-revision']),
        );
      }
      if (reason === 'foreign') {
        f.ownership.withOwnedPair.rejects(new Error('TAB_OWNED_BY_OTHER'));
      }
      if (reason === 'missing') {
        f.targets.pop();
      }
      if (reason === 'origin') {
        f.first.navigate('https://foreign.test/');
      }
      if (reason === 'dialog') {
        f.a.throwIfDialogOpen.throws(new Error('A dialog is open'));
      }
      if (reason === 'wrapper') {
        f.firstTarget.browser.returns(createMockPuppeteerBrowser());
      }
      if (reason === 'native-control') {
        f.bridge.verify.rejects(new TabSwitchBridgeError('FOREIGN_ACTIVATION'));
      }
      await assert.rejects(
        f.pairs.switch(
          {fromPageId: 101, pageId: 102},
          new AbortController().signal,
        ),
      );
      sinon.assert.notCalled(f.bridge.activate);
      await assert.rejects(
        f.pairs.switch(
          {fromPageId: 101, pageId: 102},
          new AbortController().signal,
        ),
      );
      sinon.assert.notCalled(f.bridge.activate);
    });
  }

  it('keeps a valid pair after argument errors and pre-send cancellation', async () => {
    const f = pairFixture();
    await f.open();
    for (const input of [
      {fromPageId: 102, pageId: 101},
      {fromPageId: 101, pageId: 101},
      {fromPageId: 101, pageId: 999},
      {fromPageId: 0.5, pageId: 102},
    ]) {
      await assert.rejects(f.pairs.switch(input, new AbortController().signal));
    }
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        AbortSignal.abort(new Error('cancelled')),
      ),
      error => {
        const d = getTabDiagnostic(error);
        assert.ok(d);
        assert.equal(d.reason, 'cancelled');
        assert.equal(d.dispatch, false);
        return true;
      },
    );
    sinon.assert.notCalled(f.bridge.activate);
    await f.pairs.switch(
      {fromPageId: 101, pageId: 102},
      new AbortController().signal,
    );
  });

  for (const failure of [
    'untrusted',
    'duplicate',
    'document',
    'closed',
    'response-lost',
    'post-abort',
    'timeout',
    'pre-send-transition',
  ]) {
    it(`does not report success after ${failure}`, async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'Date'],
      });
      const f = pairFixture();
      const controller = new AbortController();
      try {
        await f.open();
        if (failure === 'pre-send-transition') {
          f.bridge.verify
            .onCall(f.bridge.verify.callCount)
            .callsFake(async () => {
              f.first.emit('hidden');
              f.second.emit('visible');
            });
        } else {
          f.bridge.activate.callsFake(async () => {
            if (failure === 'untrusted') {
              f.first.emit('hidden', false);
              f.second.emit('visible');
            }
            if (failure === 'duplicate') {
              f.first.emit('hidden');
              f.first.emit('hidden');
              f.second.emit('visible');
            }
            if (failure === 'document') {
              f.first.navigate('https://example.test/replaced');
            }
            if (failure === 'closed') {
              f.first.pptrPage.emit('close', undefined);
            }
            if (failure === 'response-lost') {
              throw new TabSwitchBridgeError('lost', {effectPossible: true});
            }
            if (failure === 'post-abort') {
              controller.abort(new Error('cancelled after send'));
            }
          });
        }
        const operation = f.pairs.switch(
          {fromPageId: 101, pageId: 102},
          controller.signal,
        );
        const rejected = assert.rejects(operation, error => {
          if (failure === 'pre-send-transition') {
            return error instanceof Error;
          }
          assert.ok(error instanceof TabOperationError);
          assert.equal(error.tabOperation.status, 'uncertain');
          const d = getTabDiagnostic(error);
          assert.ok(d);
          if (failure === 'untrusted') {
            assert.equal(d.visibility?.first?.reason, 'untrusted-event');
            assert.equal(d.visibility?.first?.events[0].trusted, false);
            assert.equal(d.visibility?.second?.events[0].trusted, true);
          }
          if (failure === 'timeout') {
            assert.equal(d.reason, 'deadline');
          }
          return true;
        });
        if (failure === 'timeout') {
          await clock.tickAsync(5000);
        }
        await rejected;
        assert.equal(f.selected(), 101);
        if (failure === 'pre-send-transition') {
          sinon.assert.notCalled(f.bridge.activate);
        } else {
          sinon.assert.calledOnce(f.bridge.activate);
        }
        const attempts = f.bridge.activate.callCount;
        await assert.rejects(
          f.pairs.switch(
            {fromPageId: 101, pageId: 102},
            new AbortController().signal,
          ),
        );
        assert.equal(f.bridge.activate.callCount, attempts);
      } finally {
        f.pairs.dispose();
        clock.restore();
      }
    });
  }

  it('does not navigate B after failure of A and cleans only the proven marker', async () => {
    const f = pairFixture();
    const cause = new Error('A navigation failed');
    f.first.pptrPage.goto.callsFake(async url => {
      f.first.navigate(url);
      throw cause;
    });
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.equal(error.cause, cause);
      assert.deepEqual(error.tabOperation.survivingPageIds, [101]);
      assert.equal(error.tabOperation.unresolvedMarkers, 0);
      return true;
    });
    sinon.assert.notCalled(f.second.pptrPage.goto);
    sinon.assert.notCalled(f.first.pptrPage.close);
    sinon.assert.calledOnceWithExactly(f.second.pptrPage.close, {
      runBeforeUnload: false,
    });
  });

  it('never closes a manually replaced marker and does not publish its id', async () => {
    const f = pairFixture();
    f.first.pptrPage.goto.callsFake(async url => {
      f.first.navigate(url);
      f.second.navigate(`${TAB_SWITCH_MARKER_URL}#second`);
      throw new Error('A navigation failed');
    });
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.deepEqual(error.tabOperation.survivingPageIds, [101]);
      assert.equal(error.tabOperation.unresolvedMarkers, 1);
      return true;
    });
    sinon.assert.notCalled(f.second.pptrPage.close);
    assert.equal(
      f.publish.getCalls().some(call => call.args[0] === f.b),
      false,
    );
  });

  it('does not close user pages after a post-navigation failure', async () => {
    const f = pairFixture();
    f.second.pptrPage.goto.rejects(new Error('B ambiguous'));
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.deepEqual(error.tabOperation.survivingPageIds, [101]);
      assert.equal(error.tabOperation.unresolvedMarkers, 1);
      assert.equal(error.tabOperation.stage, 'navigate-second');
      return true;
    });
    sinon.assert.notCalled(f.first.pptrPage.close);
    sinon.assert.notCalled(f.second.pptrPage.close);
  });

  it('reports only live surviving IDs after losing a target with stale Puppeteer caches', async () => {
    const f = pairFixture();
    await f.open();
    f.bridge.activate.callsFake(async () => {
      f.first.emit('hidden');
      f.second.emit('visible');
      f.connection.send.withArgs('Target.getTargets').resolves({
        targetInfos: [
          {...f.firstTarget._getTargetInfo(), url: f.first.document.URL},
        ],
      });
    });
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      error => {
        assert.ok(error instanceof TabOperationError);
        assert.deepEqual(error.tabOperation.survivingPageIds, [101]);
        return true;
      },
    );
  });

  it('keeps ownership guards until an aborted in-flight activation settles', async () => {
    const f = pairFixture();
    await f.open();
    const entered = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<void>();
    const controller = new AbortController();
    let guarded = false;
    f.ownership.withOwnedPair.callsFake(async (_a, _b, action) => {
      guarded = true;
      try {
        return await action(['first-revision', 'second-revision']);
      } finally {
        guarded = false;
      }
    });
    f.bridge.activate.callsFake(async () => {
      entered.resolve();
      await settle.promise;
    });
    const rejected = assert.rejects(
      f.pairs.switch({fromPageId: 101, pageId: 102}, controller.signal),
      TabOperationError,
    );
    await entered.promise;
    controller.abort(new Error('cancelled after send'));
    await Promise.resolve();
    assert.equal(guarded, true);
    sinon.assert.calledOnce(f.bridge.activate);
    settle.resolve();
    await rejected;
    assert.equal(guarded, false);
  });

  it('rejects document replacement during pair creation observer teardown', async () => {
    const f = pairFixture();
    const push = f.second.sessions.push.bind(f.second.sessions);
    sinon.stub(f.second.sessions, 'push').callsFake((...sessions) => {
      for (const session of sessions) {
        session.detach.callsFake(async () => {
          if (session.send.calledWith('Page.createIsolatedWorld')) {
            f.first.navigate(
              'https://example.test/replaced-during-pair-creation',
            );
          }
        });
      }
      return push(...sessions);
    });
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.equal(error.tabOperation.stage, 'finish');
      return true;
    });
    assert.equal(f.selected(), 0);
    sinon.assert.notCalled(f.bridge.activate);
    sinon.assert.notCalled(f.first.pptrPage.close);
    sinon.assert.notCalled(f.second.pptrPage.close);
  });

  it('reports observer cleanup failure without selecting the destination', async () => {
    const f = pairFixture();
    await f.open();
    f.bridge.activate.callsFake(async () => {
      f.first.emit('hidden');
      f.second.emit('visible');
      const session = f.first.sessions.findLast(session =>
        session.send.calledWith('Page.createIsolatedWorld'),
      );
      assert.ok(session);
      session.detach.rejects(new Error('detach failed'));
    });
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      error => {
        assert.ok(error instanceof TabOperationError);
        assert.equal(error.cleanupErrors.length, 1);
        return true;
      },
    );
    assert.equal(f.selected(), 101);
  });

  it('reports uncertainty when verification fails after confirmed activation', async () => {
    const f = pairFixture();
    await f.open();
    const cause = new TabSwitchBridgeError('verification response lost', {
      effectPossible: false,
    });
    f.bridge.verify
      .onCall(f.bridge.verify.callCount + 1)
      .callsFake(async () => {
        assert.equal(f.first.document.visibilityState, 'hidden');
        assert.equal(f.second.document.visibilityState, 'visible');
        throw cause;
      });
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      error => {
        assert.ok(error instanceof TabOperationError);
        assert.equal(error.cause, cause);
        assert.equal(error.tabOperation.status, 'uncertain');
        return true;
      },
    );
    assert.equal(f.selected(), 101);
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
    );
    sinon.assert.calledOnce(f.bridge.activate);
  });

  it('reports uncertainty when final verification fails after observer teardown', async () => {
    const f = pairFixture();
    await f.open();
    const cause = new TabSwitchBridgeError('final verification response lost', {
      effectPossible: false,
    });
    f.bridge.verify.onCall(f.bridge.verify.callCount + 2).rejects(cause);
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      error => {
        assert.ok(error instanceof TabOperationError);
        assert.equal(error.cause, cause);
        assert.equal(error.tabOperation.status, 'uncertain');
        return true;
      },
    );
    assert.equal(f.selected(), 101);
    sinon.assert.calledOnce(f.bridge.activate);
  });

  it('preserves a safe refusal only from activate itself', async () => {
    const f = pairFixture();
    await f.open();
    const cause = new TabSwitchBridgeError('activation refused', {
      effectPossible: false,
    });
    f.bridge.activate.rejects(cause);
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      error => error === cause,
    );
    assert.equal(f.selected(), 101);
    sinon.assert.calledOnce(f.bridge.activate);
  });

  for (const teardown of ['first', 'second']) {
    it(`rejects same-origin navigation during ${teardown} observer teardown`, async () => {
      const f = pairFixture();
      await f.open();
      f.bridge.activate.callsFake(async () => {
        f.first.emit('hidden');
        f.second.emit('visible');
        const session = (
          teardown === 'first' ? f.first : f.second
        ).sessions.findLast(session =>
          session.send.calledWith('Page.createIsolatedWorld'),
        );
        assert.ok(session);
        session.detach.callsFake(async () => {
          f.first.navigate('https://example.test/replaced-during-teardown');
        });
      });
      await assert.rejects(
        f.pairs.switch(
          {fromPageId: 101, pageId: 102},
          new AbortController().signal,
        ),
        error => {
          assert.ok(error instanceof TabOperationError);
          assert.equal(error.tabOperation.status, 'uncertain');
          return true;
        },
      );
      assert.equal(f.selected(), 101);
      await assert.rejects(
        f.pairs.switch(
          {fromPageId: 101, pageId: 102},
          new AbortController().signal,
        ),
      );
      sinon.assert.calledOnce(f.bridge.activate);
      assert.equal(f.first.listeners.size + f.second.listeners.size, 0);
      assert.equal(
        f.first.pptrPage.listenerCount('framenavigatednewdocument'),
        0,
      );
      assert.equal(
        f.second.pptrPage.listenerCount('framenavigatednewdocument'),
        0,
      );
    });
  }

  it('rejects transient document replacement restored during second teardown', async () => {
    const f = pairFixture();
    await f.open();
    f.bridge.activate.callsFake(async () => {
      f.first.emit('hidden');
      f.second.emit('visible');
      const originalUrl = f.first.document.URL;
      const originalLoader = f.first.frame.loaderId;
      const session = f.second.sessions.findLast(session =>
        session.send.calledWith('Page.createIsolatedWorld'),
      );
      assert.ok(session);
      session.detach.callsFake(async () => {
        f.first.navigate('https://example.test/transient');
        f.first.navigate(originalUrl);
        f.first.frame.loaderId = originalLoader;
      });
    });
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      TabOperationError,
    );
    assert.equal(f.selected(), 101);
    sinon.assert.calledOnce(f.bridge.activate);
  });

  it('rechecks the original document loader after both observers detach', async () => {
    const f = pairFixture();
    await f.open();
    f.bridge.activate.callsFake(async () => {
      f.first.emit('hidden');
      f.second.emit('visible');
      const session = f.second.sessions.findLast(session =>
        session.send.calledWith('Page.createIsolatedWorld'),
      );
      assert.ok(session);
      session.detach.callsFake(async () => {
        f.first.frame.loaderId += '-replaced-without-event';
      });
    });
    await assert.rejects(
      f.pairs.switch(
        {fromPageId: 101, pageId: 102},
        new AbortController().signal,
      ),
      TabOperationError,
    );
    assert.equal(f.selected(), 101);
    sinon.assert.calledOnce(f.bridge.activate);
  });

  it('stops cancellation during preparation before activating', async () => {
    const f = pairFixture();
    await f.open();
    const controller = new AbortController();
    f.bridge.verify.callsFake(async () => {
      controller.abort(new Error('cancelled before send'));
    });
    await assert.rejects(
      f.pairs.switch({fromPageId: 101, pageId: 102}, controller.signal),
    );
    sinon.assert.notCalled(f.bridge.activate);
  });

  it('binds identical application URLs by their distinct target IDs', async () => {
    const f = pairFixture();
    const receipt = await f.pairs.open(
      {
        firstUrl: 'https://example.test/same',
        secondUrl: 'https://example.test/same',
      },
      new AbortController().signal,
    );
    assert.notEqual(receipt.first.targetId, receipt.second.targetId);
    await f.pairs.switch(
      {fromPageId: 101, pageId: 102},
      new AbortController().signal,
    );
    assert.equal(f.selected(), 102);
  });

  it('does not bypass last-tab cleanup or replace the primary cause', async () => {
    const f = pairFixture();
    f.connection.send.withArgs('Target.getTargets').callsFake(async () => ({
      targetInfos: f.targets.map(target => ({
        ...target._getTargetInfo(),
        url: target.url(),
      })),
    }));
    const cause = new Error('first navigation failed');
    f.first.pptrPage.goto.callsFake(async url => {
      f.first.navigate(url);
      f.targets.shift();
      throw cause;
    });
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.equal(error.cause, cause);
      assert.equal(error.tabOperation.unresolvedMarkers, 1);
      assert.equal(error.cleanupErrors.length, 1);
      const d = getTabDiagnostic(error);
      assert.ok(d);
      assert.equal(d.stage, 'navigate-first');
      assert.equal(d.cleanup?.count, 1);
      assert.equal(d.cleanup?.errors[0].kind, 'marker');
      return true;
    });
    sinon.assert.notCalled(f.second.pptrPage.close);
  });

  it('rejects unsuitable configuration before the bridge creates targets', async () => {
    const f = pairFixture();
    f.assertEligible.rejects(new Error('Chrome Beta identity unavailable'));
    await assert.rejects(f.open(), /Chrome Beta/);
    sinon.assert.notCalled(f.bridge.createPair);
  });

  it('never retries a marker close after its response is lost', async () => {
    const f = pairFixture();
    const primary = new Error('ownership registration failed');
    f.first.pptrPage.close.rejects(new Error('close response lost'));
    f.ownership.registerCreated.callsFake(async (_id, rollback) => {
      await rollback().catch(() => {});
      throw primary;
    });
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.equal(error.cause, primary);
      return true;
    });
    sinon.assert.calledOnce(f.first.pptrPage.close);
  });

  it('preserves a safe bridge refusal without navigation or registration', async () => {
    const f = pairFixture();
    const cause = new TabSwitchBridgeError('bridge unavailable');
    f.bridge.createPair.rejects(cause);
    await assert.rejects(f.open(), error => error === cause);
    sinon.assert.notCalled(f.ownership.registerCreated);
    sinon.assert.notCalled(f.first.pptrPage.goto);
    sinon.assert.notCalled(f.second.pptrPage.goto);
  });

  it('reports unresolved creation markers without publishing hidden IDs', async () => {
    const f = pairFixture();
    f.bridge.createPair.rejects(
      new TabSwitchBridgeError('creation response lost', {
        effectPossible: true,
        unresolvedMarkers: 2,
      }),
    );
    await assert.rejects(f.open(), error => {
      assert.ok(error instanceof TabOperationError);
      assert.deepEqual(error.tabOperation.survivingPageIds, []);
      assert.equal(error.tabOperation.unresolvedMarkers, 2);
      return true;
    });
    sinon.assert.notCalled(f.publish);
    sinon.assert.notCalled(f.first.pptrPage.close);
    sinon.assert.notCalled(f.second.pptrPage.close);
  });

  it('applies the second URL blocklist before creating either target', async () => {
    const f = pairFixture({blockedUrlPattern: ['https://example.test/b']});
    await assert.rejects(f.open(), /blocklist/);
    sinon.assert.notCalled(f.bridge.createPair);
    sinon.assert.notCalled(f.ownership.registerCreated);
  });

  it('validates both URLs and policy before creating anything', async () => {
    const f = pairFixture();
    for (const secondUrl of [
      'javascript:alert(1)',
      'file:///tmp/x',
      'https://user:pass@example.test/',
      '/relative',
    ]) {
      await assert.rejects(
        f.pairs.open(
          {firstUrl: 'https://example.test/', secondUrl},
          new AbortController().signal,
        ),
      );
    }
    sinon.assert.notCalled(f.bridge.createPair);
    sinon.assert.notCalled(f.ownership.registerCreated);
  });
});
