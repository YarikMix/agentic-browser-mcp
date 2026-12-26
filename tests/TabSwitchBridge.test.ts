// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {describe, it} from 'node:test';
import vm from 'node:vm';
import sinon from 'sinon';

import {BrowserManager} from '../src/BrowserManager.js';
import {McpResponse} from '../src/McpResponse.js';
import {TabDiagnostics} from '../src/TabDiagnostics.js';
import {TabSwitchBridge, TabSwitchBridgeError} from '../src/TabSwitchBridge.js';
import {
  BrowserConnection,
  CdpBrowser,
  type BrowserCDPSession,
  type ConnectionTransport,
  type Protocol,
} from '../src/third_party/browser.js';
import {formatToolDiagnostic} from '../src/utils/errorHandling.js';

import {
  createMockBrowserCDPSession,
  createMockPuppeteerBrowser,
  createMockPuppeteerConnection,
  createMockServerConfig,
} from './mocks.js';
import {withBrowser} from './utils.js';

const extensionId = 'bfgpgdnbokiknlpbanikkdicainnhmja';
const origin = `chrome-extension://${extensionId}`;
const markerA = '00000000-0000-4000-8000-000000000001';
const markerB = '00000000-0000-4000-8000-000000000002';

function eventSource() {
  const listeners = new Set<(...args: unknown[]) => void>();
  return {
    addListener(listener: (...args: unknown[]) => void) {
      listeners.add(listener);
    },
    removeListener(listener: (...args: unknown[]) => void) {
      listeners.delete(listener);
    },
    emit(...args: unknown[]) {
      for (const listener of listeners) {
        listener(...args);
      }
    },
    listeners,
  };
}

function controlFixture() {
  const tabs: Array<{
    id: number;
    windowId: number;
    active: boolean;
    url?: string;
  }> = [
    {
      id: 11,
      windowId: 7,
      active: true,
      url: `${origin}/marker.html#${markerA}`,
    },
    {
      id: 12,
      windowId: 7,
      active: false,
      url: `${origin}/marker.html#${markerB}`,
    },
  ];
  const window = {id: 7, type: 'normal', state: 'normal', focused: false, tabs};
  const events = {
    onActivated: eventSource(),
    onCreated: eventSource(),
    onRemoved: eventSource(),
    onAttached: eventSource(),
    onDetached: eventSource(),
    onMoved: eventSource(),
    onReplaced: eventSource(),
    onUpdated: eventSource(),
  };
  const windowEvents = {
    onFocusChanged: eventSource(),
    onRemoved: eventSource(),
    onBoundsChanged: eventSource(),
  };
  const update = sinon.stub().callsFake(async (id: number) => {
    for (const tab of tabs) {
      tab.active = tab.id === id;
    }
    events.onActivated.emit({tabId: id, windowId: 7});
    return tabs.find(tab => tab.id === id);
  });
  const remove = sinon.stub().resolves();
  const get = sinon.stub().callsFake(async () => window);
  const create = sinon.stub().callsFake(async ({url}: {url: string[]}) => {
    for (const [index, tab] of tabs.entries()) {
      tab.url = url[index];
    }
    return window;
  });
  const context = vm.createContext({
    chrome: {
      runtime: {
        id: extensionId,
        getManifest: () => ({version: '1.2'}),
        getURL: (path: string) => `${origin}/${path}`,
      },
      tabs: {
        ...events,
        update,
        remove,
        get: async (id: number) => tabs.find(tab => tab.id === id),
        getCurrent: async () => undefined,
      },
      windows: {...windowEvents, get, create},
    },
    location: {href: `${origin}/control.html`},
    document: {readyState: 'complete'},
    Date,
    Promise,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(
    readFileSync(
      'plugins/chrome-devtools/tab-switch-extension/control.js',
      'utf8',
    ),
    context,
  );
  const request = {
    operationId: markerA,
    deadline: Date.now() + 5000,
    pair: {windowId: 7, first: {tabId: 11}, second: {tabId: 12}},
    fromTabId: 11,
    toTabId: 12,
  };
  const call = async (method: string, input: object) => {
    try {
      return await vm.runInContext(
        `tabSwitchControl.${method}(${JSON.stringify(input)})`,
        context,
      );
    } finally {
      vm.runInContext('tabSwitchControl.dispose()', context);
    }
  };
  const evaluate = (expression: string) => vm.runInContext(expression, context);
  return {
    tabs,
    window,
    events,
    windowEvents,
    update,
    remove,
    get,
    create,
    request,
    call,
    evaluate,
  };
}

function bridgeFixture() {
  const f = controlFixture();
  const connection = createMockPuppeteerConnection();
  const browser = createMockPuppeteerBrowser(connection);
  const root = createMockBrowserCDPSession();
  root.id.returns('root-session');
  connection.send.withArgs('Target.getTargetInfo', undefined).resolves({
    targetInfo: {
      targetId: 'live-browser',
      type: 'browser',
      title: '',
      url: '',
      attached: true,
      canAccessOpener: false,
    },
  });
  connection.createSession.resolves(root);
  const rootRelease = connection.send
    .withArgs('Target.detachFromTarget', {sessionId: 'root-session'})
    .resolves({});
  const control = createMockBrowserCDPSession();
  control.id.returns('control-session');
  const markers = [
    createMockBrowserCDPSession(),
    createMockBrowserCDPSession(),
  ];
  root.connection.returns(connection);
  const frame: Protocol.Page.Frame = {
    id: 'control-frame',
    loaderId: 'control-loader',
    url: `${origin}/control.html`,
    domainAndRegistry: '',
    securityOrigin: origin,
    mimeType: 'text/html',
    secureContextType: 'Secure',
    crossOriginIsolatedContextType: 'NotIsolated',
    gatedAPIFeatures: [],
  };
  control.send.withArgs('Page.enable').resolves({});
  control.send.withArgs('Page.getFrameTree').resolves({frameTree: {frame}});
  control.send
    .withArgs('Page.createIsolatedWorld')
    .resolves({executionContextId: 101});
  control.send.withArgs('Runtime.enable').callsFake(async () => {
    control.emit('Runtime.executionContextCreated', {
      context: {
        id: 100,
        uniqueId: 'control-context',
        origin,
        name: '',
        auxData: {frameId: frame.id, isDefault: true},
      },
    });
    return {};
  });
  const targetInfo = (id: string, index: number) => ({
    targetId: id,
    type: 'page',
    title: '',
    url: f.tabs[index].url ?? '',
    attached: true,
    canAccessOpener: false,
  });
  root.send.rejects(new Error('Unexpected root command'));
  root.send
    .withArgs('Target.createTarget')
    .resolves({targetId: 'hidden-control'});
  root.send
    .withArgs('Target.closeTarget', {targetId: 'hidden-control'})
    .resolves({success: true});
  root.send.withArgs('Target.detachFromTarget').resolves({});
  root.send
    .withArgs('Target.getTargetInfo', {targetId: 'hidden-control'})
    .resolves({
      targetInfo: {
        targetId: 'hidden-control',
        type: 'other',
        title: '',
        url: `${origin}/control.html`,
        attached: true,
        canAccessOpener: false,
      },
    });
  root.send
    .withArgs('Target.attachToTarget', {
      targetId: 'hidden-control',
      flatten: true,
    })
    .resolves({sessionId: 'control-session'});
  connection.session.withArgs('control-session').returns(control);
  root.send.withArgs('Target.getTargets').callsFake(async () => ({
    targetInfos: [
      targetInfo('first-target', 0),
      targetInfo('second-target', 1),
    ],
  }));
  for (const [index, id] of ['first-target', 'second-target'].entries()) {
    markers[index].id.returns(id);
    root.send
      .withArgs('Target.getTargetInfo', {targetId: id})
      .callsFake(async () => ({
        targetInfo: targetInfo(id, index),
      }));
    root.send
      .withArgs('Target.attachToTarget', {targetId: id, flatten: true})
      .resolves({sessionId: id});
    connection.session.withArgs(id).returns(markers[index]);
    markers[index].send.withArgs('Runtime.evaluate').callsFake(async () => ({
      result: {
        type: 'object',
        value: {
          href: f.tabs[index].url,
          id: extensionId,
          version: '1.2',
          tabId: f.tabs[index].id,
          windowId: 7,
        },
      },
    }));
  }
  control.send
    .withArgs('Runtime.evaluate')
    .callsFake(async (_method, params) => {
      if (
        !params ||
        !('expression' in params) ||
        typeof params.expression !== 'string'
      ) {
        throw new Error('Expected fixed control expression');
      }
      if ('contextId' in params && params.contextId === 101) {
        return {
          result: {
            type: 'object',
            value: {
              href: frame.url,
              documentUrl: frame.url,
            },
          },
        };
      }
      return {
        result: {type: 'object', value: await f.evaluate(params.expression)},
      };
    });
  return {
    ...f,
    browser,
    connection,
    root,
    rootRelease,
    control,
    markers,
    frame,
    bridge: new TabSwitchBridge(connection),
  };
}

describe('TabSwitchBridge', () => {
  it('refuses a second observation scope without mixing evidence or creating another pair', async () => {
    const f = bridgeFixture();
    const signal = new AbortController().signal;
    const first = new TabDiagnostics('open');
    const second = new TabDiagnostics('open');
    await f.bridge.withObservation(
      signal,
      async () => {
        await f.bridge.createPair(signal);
        await assert.rejects(
          f.bridge.withObservation(
            new AbortController().signal,
            async () => {
              await f.bridge.createPair(new AbortController().signal);
            },
            second,
          ),
        );
      },
      first,
    );
    assert.equal(first.finish('refused').dispatch, true);
    assert.equal(second.finish('refused').dispatch, false);
    assert.equal(second.finish('refused').bridge, undefined);
    sinon.assert.calledOnce(f.create);
    sinon.assert.notCalled(f.update);
  });

  it('reports transport dispatch without inventing an update call after response loss', async () => {
    const f = bridgeFixture();
    const signal = new AbortController().signal;
    const pair = await f.bridge.createPair(signal);
    const diagnostics = new TabDiagnostics('switch');
    f.control.send
      .withArgs(
        'Runtime.evaluate',
        sinon.match.has(
          'expression',
          sinon.match(/^globalThis\.tabSwitchControl\.activate\(/),
        ),
      )
      .callsFake(async (_method, params) => {
        assert.ok(params && 'expression' in params);
        await f.evaluate(params.expression);
        throw new Error('Response lost');
      });
    await assert.rejects(
      f.bridge.withObservation(
        signal,
        async () => {
          await f.bridge.activate(pair, 11, 12, signal);
        },
        diagnostics,
      ),
    );
    const d = diagnostics.finish('uncertain');
    assert.equal(d.dispatch, true);
    assert.equal(d.chromeCall, 'unknown');
    assert.equal(d.effect, 'unknown');
    sinon.assert.calledOnceWithExactly(f.update, 12, {active: true});
  });

  it('collects latched native events through existing teardown without masking the primary error', async () => {
    const f = bridgeFixture();
    const signal = new AbortController().signal;
    const pair = await f.bridge.createPair(signal);
    const diagnostics = new TabDiagnostics('switch');
    const primary = new Error('Primary document failure');
    await assert.rejects(
      f.bridge.withObservation(
        signal,
        async () => {
          await f.bridge.verify(pair, 11, signal);
          f.events.onCreated.emit({id: 91, windowId: 7});
          diagnostics.phase('document');
          diagnostics.fail(primary, 'document-changed');
          throw primary;
        },
        diagnostics,
      ),
      error => error === primary,
    );
    const d = diagnostics.finish('refused');
    assert.equal(d.reason, 'document-changed');
    assert.equal(d.bridge?.reason, 'external-created');
    assert.equal(d.bridge?.events?.[0].type, 'created');
    assert.equal(d.bridge?.events?.[0].side, 'other');
    sinon.assert.notCalled(f.update);
    sinon.assert.notCalled(f.remove);
  });

  it('filters nested hostile browser evidence without changing a typed refusal', async () => {
    const f = bridgeFixture();
    const signal = new AbortController().signal;
    const pair = await f.bridge.createPair(signal);
    const diagnostics = new TabDiagnostics('switch');
    let getterCalls = 0;
    const snapshot = {
      active: 'second',
      tabCount: 2,
      firstPresent: true,
      secondPresent: true,
      focused: false,
      minimized: false,
    };
    Object.defineProperty(snapshot, 'url', {
      get() {
        getterCalls++;
        throw new Error('SECRET');
      },
    });
    const evidence = {
      method: 'verify',
      chromeCall: false,
      effect: false,
      reason: 'active-mismatch',
      snapshot,
      events: [
        {
          scope: 'pair',
          type: 'activated',
          side: 'other',
          order: 1,
          afterDispatch: false,
          secret: 'SECRET',
        },
      ],
      eventsTruncated: false,
    };
    f.control.send
      .withArgs(
        'Runtime.evaluate',
        sinon.match.has(
          'expression',
          sinon.match(/^globalThis\.tabSwitchControl\.verify\(/),
        ),
      )
      .resolves({
        result: {
          type: 'object',
          value: {
            ok: false,
            reason: 'PAIR_CHANGED',
            effectPossible: false,
            evidence,
          },
        },
      });
    await f.bridge.withObservation(
      signal,
      async () => {
        await assert.rejects(f.bridge.verify(pair, 11, signal), error => {
          assert.ok(error instanceof TabSwitchBridgeError);
          assert.equal(error.refusalReason, 'PAIR_CHANGED');
          return true;
        });
      },
      diagnostics,
    );
    const d = diagnostics.finish('refused');
    assert.equal(d.observed?.active, 'second');
    assert.equal(getterCalls, 0);
    assert.doesNotMatch(JSON.stringify(d), /SECRET|url|tabId|windowId/);
    sinon.assert.notCalled(f.update);
  });

  it('attaches to the live root connection without consulting a stale cached browser target', async () => {
    const f = bridgeFixture();
    f.browser.target.throws(new Error('Stale peer browser target'));
    const pair = await f.bridge.createPair(new AbortController().signal);
    assert.equal(pair.first.targetId, 'first-target');
    sinon.assert.notCalled(f.browser.target);
    sinon.assert.calledOnceWithMatch(
      f.connection.send.withArgs('Target.getTargetInfo'),
      'Target.getTargetInfo',
      undefined,
      sinon.match({timeout: sinon.match.number}),
    );
    sinon.assert.calledOnceWithExactly(
      f.rootRelease,
      'Target.detachFromTarget',
      {sessionId: 'root-session'},
      {timeout: 1000},
    );
    sinon.assert.notCalled(f.root.detach);
    sinon.assert.notCalled(f.connection.dispose);
  });

  it('opens and releases the live manual root in the isolated GN Chromium fixture', async () => {
    await withBrowser(async browser => {
      assert.ok(browser instanceof CdpBrowser);
      const connection = browser._connection;
      const send = sinon.spy(connection, 'send');
      const createSession = connection.createSession.bind(connection);
      const cached = sinon
        .stub(browser, 'target')
        .throws(new Error('Cached target must not be used'));
      const cause = new Error('Stop before hidden target creation');
      let root: BrowserCDPSession | undefined;
      const attach = sinon
        .stub(connection, 'createSession')
        .callsFake(async targetInfo => {
          assert.equal(targetInfo.type, 'browser');
          root = await createSession(targetInfo);
          const rootSend = root.send.bind(root);
          sinon
            .stub(root, 'send')
            .callThrough()
            .withArgs('Target.createTarget')
            .callsFake(async () => {
              const {targetInfos} = await rootSend(
                'Target.getTargets',
                undefined,
                {timeout: 1000},
              );
              assert.ok(targetInfos.some(info => info.type === 'page'));
              throw cause;
            });
          return root;
        });
      try {
        await assert.rejects(
          new TabSwitchBridge(connection).withObservation(
            new AbortController().signal,
            async () => assert.fail('Observation must not begin'),
          ),
          error => {
            assert.ok(error instanceof TabSwitchBridgeError);
            assert.equal(error.stage, 'create-hidden-control');
            assert.equal(error.cause, cause);
            return true;
          },
        );
        assert.ok(root);
        assert.equal(connection.session(root.id()), null);
        sinon.assert.calledOnce(attach);
        sinon.assert.calledOnceWithMatch(
          send.withArgs('Target.getTargetInfo'),
          'Target.getTargetInfo',
          undefined,
          sinon.match({timeout: sinon.match.number}),
        );
        sinon.assert.calledOnceWithExactly(
          send.withArgs('Target.detachFromTarget', {sessionId: root.id()}),
          'Target.detachFromTarget',
          {sessionId: root.id()},
          {timeout: 1000},
        );
        sinon.assert.notCalled(cached);
        assert.equal(browser.connected, true);
      } finally {
        attach.restore();
        cached.restore();
        send.restore();
      }
    });
  });

  it('keeps a committed filtered control and independent sessions isolated with the real Connection and TargetManager', async () => {
    const f = bridgeFixture();
    const commands: Array<{method: string; sessionId?: string}> = [];
    const info = (targetId: string, type: string, url = '') => ({
      targetId,
      type,
      url,
      title: '',
      attached: true,
      canAccessOpener: false,
    });
    const browserInfo = info('live-browser', 'browser');
    const controlInfo = info(
      'hidden-control',
      'other',
      `${origin}/control.html`,
    );
    const neighborInfo = info('neighbor', 'other', 'https://neighbor.test/');
    const filter = BrowserManager.makeTargetFilter();
    assert.equal(filter({url: () => controlInfo.url}), false);
    const emit = (message: object) =>
      transport.onmessage?.(JSON.stringify(message));
    const transport: ConnectionTransport = {
      send(message) {
        const command = JSON.parse(message);
        commands.push(command);
        void (async () => {
          let result: unknown = {};
          if (command.method === 'Target.getTargetInfo' && !command.sessionId) {
            result = {targetInfo: browserInfo};
          } else if (
            command.method === 'Target.attachToTarget' ||
            command.method === 'Target.attachToBrowserTarget'
          ) {
            const targetId = command.params?.targetId ?? browserInfo.targetId;
            const targetInfo =
              targetId === browserInfo.targetId ? browserInfo : controlInfo;
            const sessionId = `${targetId}-session`;
            emit({
              method: 'Target.attachedToTarget',
              sessionId: command.sessionId,
              params: {sessionId, targetInfo, waitingForDebugger: false},
            });
            result = {sessionId};
          } else if (command.method === 'Target.detachFromTarget') {
            emit({
              method: 'Target.detachedFromTarget',
              sessionId: command.sessionId,
              params: {sessionId: command.params.sessionId},
            });
          } else if (command.sessionId === 'live-browser-session') {
            result = await f.root.send(command.method, command.params);
          } else if (command.sessionId === 'hidden-control-session') {
            if (command.method === 'Runtime.enable') {
              emit({
                method: 'Runtime.executionContextCreated',
                sessionId: command.sessionId,
                params: {
                  context: {
                    id: 100,
                    uniqueId: 'control-context',
                    origin,
                    name: '',
                    auxData: {frameId: f.frame.id, isDefault: true},
                  },
                },
              });
            }
            result = await f.control.send(command.method, command.params);
          }
          emit({id: command.id, sessionId: command.sessionId, result});
        })().catch(error => {
          emit({
            id: command.id,
            sessionId: command.sessionId,
            error: {message: String(error)},
          });
        });
      },
      close() {},
    };
    const connection = new BrowserConnection(
      '',
      transport,
      0,
      1000,
      false,
      undefined,
      () => undefined,
    );
    const browser = new CdpBrowser(
      connection,
      [],
      null,
      undefined,
      undefined,
      filter,
      undefined,
      false,
      true,
      true,
      false,
      undefined,
      undefined,
      () => undefined,
    );
    const cached = sinon
      .stub(browser, 'target')
      .throws(new Error('Cached target must not be used'));
    try {
      await browser._attach(undefined);
      emit({
        method: 'Target.targetCreated',
        params: {targetInfo: neighborInfo},
      });
      emit({
        method: 'Target.attachedToTarget',
        params: {
          sessionId: 'neighbor-session',
          targetInfo: neighborInfo,
          waitingForDebugger: false,
        },
      });
      const neighbor = connection.session('neighbor-session');
      assert.ok(neighbor);
      const targets = browser.targets();
      assert.ok(targets.some(target => target.url() === neighborInfo.url));
      await new TabSwitchBridge(connection).withObservation(
        new AbortController().signal,
        async () => {
          const control = connection.session('hidden-control-session');
          assert.ok(control);
          assert.equal(control.detached, false);
          assert.equal(connection.session('neighbor-session'), neighbor);
          assert.deepEqual(browser.targets(), targets);
          assert.equal(
            commands.some(
              command =>
                command.method === 'Target.setAutoAttach' &&
                command.sessionId === 'live-browser-session',
            ),
            false,
          );
        },
      );
      assert.equal(connection.session('live-browser-session'), null);
      assert.equal(connection.session('hidden-control-session'), null);
      assert.equal(connection.session('neighbor-session'), neighbor);
      assert.equal(neighbor.detached, false);
      assert.deepEqual(browser.targets(), targets);
      sinon.assert.notCalled(cached);
    } finally {
      browser._detach();
      browser._targetManager().dispose();
      connection.dispose();
    }
  });

  it('does not create a hidden target after cancellation during root attachment', async () => {
    const f = bridgeFixture();
    const controller = new AbortController();
    const cause = new Error('Cancelled during attachment');
    f.connection.createSession.callsFake(async () => {
      controller.abort(cause);
      return f.root;
    });
    await assert.rejects(
      f.bridge.withObservation(controller.signal, async () =>
        assert.fail('No callback'),
      ),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'open-browser-session');
        assert.equal(error.cause, cause);
        return true;
      },
    );
    sinon.assert.calledOnce(f.rootRelease);
    sinon.assert.notCalled(f.root.send);
  });

  for (const targetInfo of [
    {targetId: 'not-browser', type: 'page'},
    {targetId: '', type: 'browser'},
  ]) {
    it(`refuses invalid live browser identity ${JSON.stringify(targetInfo)} before attachment`, async () => {
      const f = bridgeFixture();
      f.connection.send.withArgs('Target.getTargetInfo', undefined).resolves({
        targetInfo: {
          ...targetInfo,
          title: '',
          url: '',
          attached: false,
          canAccessOpener: false,
        },
      });
      await assert.rejects(
        f.bridge.createPair(new AbortController().signal),
        error => {
          assert.ok(error instanceof TabSwitchBridgeError);
          assert.equal(error.stage, 'open-browser-session');
          return true;
        },
      );
      sinon.assert.notCalled(f.connection.createSession);
      sinon.assert.notCalled(f.root.send);
    });
  }

  for (const stop of ['abort', 'deadline']) {
    it(`releases a late manual root once without blocking ${stop} or leaking its timer`, async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['Date', 'setTimeout', 'clearTimeout'],
      });
      try {
        const f = bridgeFixture();
        const controller = new AbortController();
        const pending = Promise.withResolvers<BrowserCDPSession>();
        const entered = Promise.withResolvers<void>();
        f.connection.createSession.callsFake(() => {
          entered.resolve();
          return pending.promise;
        });
        const failure = assert.rejects(
          f.bridge.createPair(controller.signal),
          error => {
            assert.ok(error instanceof TabSwitchBridgeError);
            assert.equal(error.stage, 'open-browser-session');
            assert.equal(error.effectPossible, false);
            return true;
          },
        );
        await entered.promise;
        if (stop === 'abort') {
          controller.abort(new Error('Cancelled while attaching'));
        } else {
          await clock.tickAsync(5000);
        }
        await failure;
        sinon.assert.notCalled(f.rootRelease);
        assert.equal(clock.countTimers(), 0);
        pending.resolve(f.root);
        await clock.tickAsync(0);
        sinon.assert.calledOnce(f.rootRelease);
        sinon.assert.notCalled(f.root.send);
        assert.equal(clock.countTimers(), 0);
      } finally {
        clock.restore();
      }
    });
  }

  it('preserves a root attachment failure before observation without retry', async () => {
    const f = bridgeFixture();
    const cause = new Error('Root attachment failed');
    f.connection.createSession.rejects(cause);
    await assert.rejects(
      f.bridge.withObservation(new AbortController().signal, async () =>
        assert.fail('No callback'),
      ),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'open-browser-session');
        assert.equal(error.cause, cause);
        assert.equal(error.effectPossible, false);
        return true;
      },
    );
    sinon.assert.calledOnce(f.connection.createSession);
    sinon.assert.notCalled(f.rootRelease);
    sinon.assert.notCalled(f.root.send);
  });

  it('preserves attach-hidden-control and its cause before observation without creating a pair', async () => {
    const f = bridgeFixture();
    const cause = new Error('Hidden target disappeared');
    f.root.send
      .withArgs('Target.attachToTarget', {
        targetId: 'hidden-control',
        flatten: true,
      })
      .rejects(cause);
    await assert.rejects(
      f.bridge.withObservation(new AbortController().signal, async () =>
        assert.fail('No callback'),
      ),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'attach-hidden-control');
        assert.equal(error.cause, cause);
        assert.equal(error.effectPossible, false);
        return true;
      },
    );
    sinon.assert.calledOnce(f.root.send.withArgs('Target.createTarget'));
    sinon.assert.calledOnce(f.root.send.withArgs('Target.attachToTarget'));
    sinon.assert.calledOnce(f.rootRelease);
    sinon.assert.notCalled(f.create);
  });

  for (const sessionId of ['control-session', 'first-target']) {
    it(`releases missing attached session ${sessionId} by ID once`, async () => {
      const f = bridgeFixture();
      const release = new Error('Missing session release failed');
      f.connection.session.withArgs(sessionId).returns(null);
      f.root.send
        .withArgs('Target.detachFromTarget', {sessionId})
        .rejects(release);
      await assert.rejects(
        f.bridge.createPair(new AbortController().signal),
        error => {
          assert.ok(error instanceof TabSwitchBridgeError);
          assert.equal(
            error.stage,
            sessionId === 'control-session'
              ? 'attach-hidden-control'
              : 'bind-marker',
          );
          assert.ok(error.cleanupErrors.includes(release));
          return true;
        },
      );
      sinon.assert.calledOnce(
        f.root.send.withArgs('Target.detachFromTarget', {sessionId}),
      );
      sinon.assert.calledOnce(f.rootRelease);
      sinon.assert.notCalled(f.markers[1].send);
      if (sessionId === 'control-session') {
        sinon.assert.notCalled(f.create);
      }
    });
  }

  it('preserves a callback error without misclassifying it as bridge preparation', async () => {
    const f = bridgeFixture();
    const cause = new Error('Application navigation failed');
    await assert.rejects(
      f.bridge.withObservation(new AbortController().signal, async () => {
        throw cause;
      }),
      error => error === cause,
    );
    sinon.assert.calledOnce(f.rootRelease);
    sinon.assert.notCalled(f.create);
  });

  it('redacts privileged native rejection details only in the public response', async () => {
    for (const detail of [
      'No window with id: 7',
      `${origin}/marker.html#${markerA}`,
    ]) {
      const f = bridgeFixture();
      const signal = new AbortController().signal;
      const pair = await f.bridge.createPair(signal);
      f.get.rejects(new Error(detail));
      f.rootRelease.rejects(new Error(`cleanup ${origin}/control.html`));
      let rejection: unknown;
      try {
        await f.bridge.verify(pair, 11, signal);
      } catch (error) {
        rejection = error;
      }
      assert.ok(rejection instanceof TabSwitchBridgeError);
      assert.ok(rejection.cleanupErrors.length);
      assert.ok(
        formatToolDiagnostic(new Error(detail), 'execution').message.includes(
          detail,
        ),
      );
      const response = new McpResponse(createMockServerConfig());
      response.setError(rejection);
      const serialized = JSON.stringify(await response.handle({} as never));
      assert.match(serialized, /API_FAILED/);
      assert.doesNotMatch(
        serialized,
        /id: 7|bfgpgdnbokiknlpbanikkdicainnhmja|00000000-0000-4000-8000-000000000001/,
      );
      assert.ok((rejection.cause as Error).cause instanceof Error);
      assert.equal(((rejection.cause as Error).cause as Error).message, detail);
    }
  });
  it('keeps a structured verify refusal typed while the opposite proof stays read-only in one observation', async () => {
    const f = bridgeFixture();
    const signal = new AbortController().signal;
    const pair = await f.bridge.createPair(signal);
    await f.bridge.withObservation(signal, async () => {
      await assert.rejects(f.bridge.verify(pair, 12, signal), error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'verify');
        assert.equal(error.refusalReason, 'PAIR_CHANGED');
        assert.equal(error.effectPossible, false);
        assert.deepEqual(error.cleanupErrors, []);
        return true;
      });
      await f.bridge.verify(pair, 11, signal);
    });
    sinon.assert.notCalled(f.update);
    sinon.assert.notCalled(f.remove);
    sinon.assert.calledOnce(f.create);
    sinon.assert.calledTwice(f.root.send.withArgs('Target.createTarget'));
    await f.bridge.activate(pair, 11, 12, signal);
    sinon.assert.calledOnceWithExactly(f.update, 12, {active: true});
  });

  const refusalFallbacks: Array<{
    name: string;
    refusal: string;
    reason: string;
    evidence?: unknown;
  }> = [
    {
      name: 'without evidence',
      refusal: 'WINDOW_FOCUSED',
      reason: 'window-focused',
    },
    {
      name: 'with malformed evidence',
      refusal: 'WINDOW_FOCUSED',
      reason: 'window-focused',
      evidence: {
        method: 'verify',
        chromeCall: false,
        effect: false,
        reason: 'window-minimized',
        events: 'invalid',
        eventsTruncated: false,
      },
    },
    {
      name: 'with an unknown evidence reason',
      refusal: 'WINDOW_FOCUSED',
      reason: 'window-focused',
      evidence: {
        method: 'verify',
        chromeCall: false,
        effect: false,
        reason: 'unknown',
        events: [],
        eventsTruncated: false,
      },
    },
    {
      name: 'with an unrecognized refusal code',
      refusal: 'UNRECOGNIZED_REFUSAL',
      reason: 'unknown',
    },
  ];
  for (const {name, refusal, reason, evidence} of refusalFallbacks) {
    it(`retains only the available closed refusal reason ${name}`, async () => {
      const f = bridgeFixture();
      const signal = new AbortController().signal;
      const pair = await f.bridge.createPair(signal);
      const diagnostics = new TabDiagnostics('switch');
      f.control.send
        .withArgs(
          'Runtime.evaluate',
          sinon.match.has(
            'expression',
            sinon.match(/^globalThis\.tabSwitchControl\.verify\(/),
          ),
        )
        .resolves({
          result: {
            type: 'object',
            value: {
              ok: false,
              reason: refusal,
              effectPossible: false,
              evidence,
            },
          },
        });
      await assert.rejects(
        f.bridge.withObservation(
          signal,
          async () => await f.bridge.verify(pair, 11, signal),
          diagnostics,
        ),
        error => {
          assert.ok(error instanceof TabSwitchBridgeError);
          assert.equal(error.stage, 'verify');
          assert.equal(error.refusalReason, refusal);
          assert.equal(error.effectPossible, false);
          return true;
        },
      );
      const d = diagnostics.finish('refused');
      assert.equal(d.reason, reason);
      assert.equal(d.bridge?.reason, reason);
      assert.equal(d.dispatch, false);
      assert.equal(d.observed, undefined);
      sinon.assert.notCalled(f.update);
      sinon.assert.notCalled(f.remove);
    });
  }

  it('does not derive a typed pair refusal from API error text', async () => {
    const f = bridgeFixture();
    const signal = new AbortController().signal;
    const pair = await f.bridge.createPair(signal);
    f.control.send
      .withArgs(
        'Runtime.evaluate',
        sinon.match.has(
          'expression',
          sinon.match(/^globalThis\.tabSwitchControl\.verify\(/),
        ),
      )
      .resolves({
        result: {
          type: 'object',
          value: {
            ok: false,
            reason: 'API_FAILED',
            effectPossible: false,
            cause: {message: 'PAIR_CHANGED'},
          },
        },
      });
    await assert.rejects(f.bridge.verify(pair, 11, signal), error => {
      assert.ok(error instanceof TabSwitchBridgeError);
      assert.equal(error.refusalReason, 'API_FAILED');
      assert.equal(error.effectPossible, false);
      return true;
    });
    sinon.assert.notCalled(f.update);
  });

  for (const effectPossible of [undefined, true]) {
    it(`does not certify an ambiguous PAIR_CHANGED refusal with effectPossible=${effectPossible}`, async () => {
      const f = bridgeFixture();
      const signal = new AbortController().signal;
      const pair = await f.bridge.createPair(signal);
      f.control.send
        .withArgs(
          'Runtime.evaluate',
          sinon.match.has(
            'expression',
            sinon.match(/^globalThis\.tabSwitchControl\.verify\(/),
          ),
        )
        .resolves({
          result: {
            type: 'object',
            value: {ok: false, reason: 'PAIR_CHANGED', effectPossible},
          },
        });
      await assert.rejects(f.bridge.verify(pair, 11, signal), error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.refusalReason, undefined);
        return true;
      });
      sinon.assert.notCalled(f.update);
    });
  }

  for (const interference of [
    'extra-tab',
    'focused',
    'minimized',
    'missing-target',
    'external-change',
    'late-external-change',
  ]) {
    it(`rejects ${interference} during a read-only wrong-from proof`, async () => {
      const f = bridgeFixture();
      const signal = new AbortController().signal;
      const pair = await f.bridge.createPair(signal);
      const observation = f.bridge.withObservation(signal, async () => {
        await assert.rejects(f.bridge.verify(pair, 12, signal));
        if (interference === 'late-external-change') {
          await f.bridge.verify(pair, 11, signal);
          f.events.onActivated.emit({tabId: 12, windowId: 7});
          f.events.onActivated.emit({tabId: 11, windowId: 7});
          return;
        }
        if (interference === 'extra-tab') {
          f.tabs.push({id: 13, windowId: 7, active: false});
        } else if (interference === 'focused') {
          f.window.focused = true;
        } else if (interference === 'minimized') {
          f.window.state = 'minimized';
        } else if (interference === 'missing-target') {
          f.root.send.withArgs('Target.getTargets').resolves({targetInfos: []});
        } else {
          f.events.onActivated.emit({tabId: 12, windowId: 7});
          f.events.onActivated.emit({tabId: 11, windowId: 7});
        }
        await assert.rejects(f.bridge.verify(pair, 11, signal));
      });
      if (
        interference === 'external-change' ||
        interference === 'late-external-change'
      ) {
        await assert.rejects(observation, error => {
          assert.ok(error instanceof TabSwitchBridgeError);
          assert.equal(error.refusalReason, 'EXTERNAL_CHANGE');
          return true;
        });
      } else {
        await observation;
      }
      sinon.assert.notCalled(f.update);
      sinon.assert.notCalled(f.remove);
      sinon.assert.calledOnce(f.create);
    });
  }

  for (const interference of ['membership', 'focus']) {
    for (const afterSend of [false, true]) {
      it(`latches ${interference} between RPCs ${afterSend ? 'after' : 'before'} activation`, async () => {
        const f = bridgeFixture();
        const signal = new AbortController().signal;
        const pair = await f.bridge.createPair(signal);
        await assert.rejects(
          f.bridge.withObservation(signal, async () => {
            await f.bridge.verify(pair, 11, signal);
            if (afterSend) {
              await f.bridge.activate(pair, 11, 12, signal);
            }
            if (interference === 'membership') {
              f.events.onCreated.emit({id: 13, windowId: 7, active: false});
              f.events.onRemoved.emit(13, {windowId: 7});
            } else {
              f.windowEvents.onFocusChanged.emit(7);
              f.windowEvents.onFocusChanged.emit(-1);
            }
            if (!afterSend) {
              await f.bridge.activate(pair, 11, 12, signal);
            }
            await f.bridge.verify(pair, 12, signal);
          }),
          error => {
            assert.ok(error instanceof TabSwitchBridgeError);
            assert.match(
              formatToolDiagnostic(error, 'execution').message,
              /EXTERNAL_CHANGE/,
            );
            assert.equal(error.effectPossible, afterSend);
            return true;
          },
        );
        assert.equal(f.update.callCount, afterSend ? 1 : 0);
        for (const event of [
          ...Object.values(f.events),
          ...Object.values(f.windowEvents),
        ]) {
          assert.equal(event.listeners.size, 0);
        }
      });
    }
  }

  it('keeps the native observer after creation while navigation is awaited', async () => {
    const f = bridgeFixture();
    const signal = new AbortController().signal;
    await assert.rejects(
      f.bridge.withObservation(signal, async () => {
        const pair = await f.bridge.createPair(signal);
        await f.bridge.verify(pair, 11, signal);
        f.events.onUpdated.emit(11, {status: 'loading'});
        f.events.onCreated.emit({id: 13, windowId: 7, active: false});
        f.events.onRemoved.emit(13, {windowId: 7});
        await f.bridge.verify(pair, 11, signal);
      }),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.match(
          formatToolDiagnostic(error, 'execution').message,
          /EXTERNAL_CHANGE/,
        );
        assert.equal(error.effectPossible, true);
        return true;
      },
    );
    assert.equal(f.update.callCount, 0);
    for (const event of [
      ...Object.values(f.events),
      ...Object.values(f.windowEvents),
    ]) {
      assert.equal(event.listeners.size, 0);
    }
  });
  it('bounds every creation transport request by the operation deadline', async () => {
    const f = bridgeFixture();
    await f.bridge.createPair(new AbortController().signal);
    for (const session of [f.connection, f.root, f.control, ...f.markers]) {
      for (const call of session.send.getCalls()) {
        const timeout = call.args[2]?.timeout;
        assert.ok(
          timeout && timeout > 0 && timeout <= 5000,
          `Unbounded transport request: ${call.args[0]}`,
        );
      }
    }
  });

  it('invalidates a pair after an activation whose control cleanup failed', async () => {
    const f = bridgeFixture();
    const signal = new AbortController().signal;
    const pair = await f.bridge.createPair(signal);
    const release = f.root.send.withArgs('Target.detachFromTarget', {
      sessionId: 'control-session',
    });
    release.rejects(new Error('Lost control cleanup response'));
    await assert.rejects(f.bridge.activate(pair, 11, 12, signal), error => {
      assert.ok(error instanceof TabSwitchBridgeError);
      assert.equal(error.effectPossible, true);
      return true;
    });
    release.resolves({});
    await assert.rejects(
      f.bridge.activate(pair, 12, 11, signal),
      /pair is not bound to this browser/,
    );
    sinon.assert.calledOnce(f.update);
    sinon.assert.calledTwice(f.root.send.withArgs('Target.createTarget'));
  });

  it('accepts only its exact non-tab other control and pins the committed context', async () => {
    const f = bridgeFixture();
    await f.bridge.createPair(new AbortController().signal);
    sinon.assert.calledOnce(f.create);
    sinon.assert.calledWithMatch(
      f.control.send,
      'Runtime.evaluate',
      sinon.match({
        contextId: 101,
        returnByValue: true,
      }),
    );
    const calls = f.control.send
      .getCalls()
      .filter(
        call =>
          call.args[0] === 'Runtime.evaluate' &&
          call.args[1] &&
          !('contextId' in call.args[1]),
      );
    for (const call of calls) {
      assert.ok(call.args[1] && 'uniqueContextId' in call.args[1]);
      assert.equal(call.args[1].uniqueContextId, 'control-context');
    }
  });

  it('waits for the created hidden target to commit, without replaying creation', async () => {
    const f = bridgeFixture();
    const info = f.root.send.withArgs('Target.getTargetInfo', {
      targetId: 'hidden-control',
    });
    info.onFirstCall().resolves({
      targetInfo: {
        targetId: 'hidden-control',
        type: 'other',
        title: '',
        url: '',
        attached: true,
        canAccessOpener: false,
      },
    });
    f.control.send
      .withArgs('Page.getFrameTree')
      .onFirstCall()
      .callsFake(async () => {
        queueMicrotask(() =>
          f.control.emit('Page.frameNavigated', {
            frame: f.frame,
            type: 'Navigation',
          }),
        );
        return {
          frameTree: {
            frame: {...f.frame, url: 'about:blank', loaderId: 'initial-loader'},
          },
        };
      });
    await f.bridge.createPair(new AbortController().signal);
    sinon.assert.calledOnce(f.create);
    sinon.assert.calledOnce(f.root.send.withArgs('Target.createTarget'));
    assert.equal(f.control.listenerCount('Page.frameNavigated'), 0);
    assert.equal(f.control.listenerCount('Runtime.executionContextCreated'), 0);
  });

  it('does not call the controller after a committed document replacement', async () => {
    const f = bridgeFixture();
    f.control.send
      .withArgs('Page.getFrameTree')
      .onSecondCall()
      .resolves({
        frameTree: {frame: {...f.frame, loaderId: 'replacement-loader'}},
      });
    await assert.rejects(
      f.bridge.createPair(new AbortController().signal),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'wait-hidden-control');
        assert.equal(error.effectPossible, false);
        return true;
      },
    );
    sinon.assert.notCalled(f.create);
    sinon.assert.notCalled(
      f.control.send.withArgs(
        'Runtime.evaluate',
        sinon.match.has('uniqueContextId', 'control-context'),
      ),
    );
  });

  it('aborts a pending hidden commit without creating another target', async () => {
    const f = bridgeFixture();
    const controller = new AbortController();
    f.control.send.withArgs('Page.getFrameTree').callsFake(async () => {
      controller.abort(new Error('cancelled while pending'));
      return {frameTree: {frame: {...f.frame, url: 'about:blank'}}};
    });
    await assert.rejects(f.bridge.createPair(controller.signal), error => {
      assert.ok(error instanceof TabSwitchBridgeError);
      assert.equal(error.stage, 'wait-hidden-control');
      assert.equal(error.effectPossible, false);
      return true;
    });
    sinon.assert.calledOnce(f.root.send.withArgs('Target.createTarget'));
    sinon.assert.notCalled(f.create);
    assert.equal(f.control.listenerCount('Page.frameNavigated'), 0);
    assert.equal(f.control.listenerCount('Runtime.executionContextCreated'), 0);
  });

  for (const invalid of [
    'type',
    'target',
    'url',
    'has-tab',
    'isolated-document',
  ]) {
    it(`refuses an invalid other control (${invalid}) before pair creation`, async () => {
      const f = bridgeFixture();
      const info = f.root.send.withArgs('Target.getTargetInfo', {
        targetId: 'hidden-control',
      });
      if (invalid === 'type' || invalid === 'target' || invalid === 'url') {
        info.resolves({
          targetInfo: {
            targetId:
              invalid === 'target' ? 'another-target' : 'hidden-control',
            type: invalid === 'type' ? 'service_worker' : 'other',
            title: '',
            url:
              invalid === 'url'
                ? 'chrome-extension://another/control.html'
                : `${origin}/control.html`,
            attached: true,
            canAccessOpener: false,
          },
        });
      } else if (invalid === 'has-tab') {
        f.control.send
          .withArgs(
            'Runtime.evaluate',
            sinon.match.has('uniqueContextId', 'control-context'),
          )
          .resolves({
            result: {
              type: 'object',
              value: {
                id: extensionId,
                href: `${origin}/control.html`,
                version: '1.2',
                protocol: 3,
                api: true,
                hasTab: true,
              },
            },
          });
      } else {
        f.control.send
          .withArgs('Runtime.evaluate', sinon.match.has('contextId', 101))
          .resolves({
            result: {
              type: 'object',
              value: {href: 'about:blank', documentUrl: 'about:blank'},
            },
          });
      }
      await assert.rejects(
        f.bridge.createPair(new AbortController().signal),
        error => {
          assert.ok(error instanceof TabSwitchBridgeError);
          assert.equal(error.effectPossible, false);
          return true;
        },
      );
      sinon.assert.notCalled(f.create);
      sinon.assert.notCalled(f.update);
      sinon.assert.calledOnce(f.rootRelease);
    });
  }

  it('does not accept an other marker target', async () => {
    const f = bridgeFixture();
    f.root.send.withArgs('Target.getTargets').callsFake(async () => ({
      targetInfos: [
        {
          targetId: 'first-target',
          type: 'other',
          title: '',
          url: f.tabs[0].url ?? '',
          attached: true,
          canAccessOpener: false,
        },
        {
          targetId: 'second-target',
          type: 'page',
          title: '',
          url: f.tabs[1].url ?? '',
          attached: true,
          canAccessOpener: false,
        },
      ],
    }));
    await assert.rejects(
      f.bridge.createPair(new AbortController().signal),
      TabSwitchBridgeError,
    );
    sinon.assert.notCalled(f.update);
  });

  it('retains the original hidden-target exception with its safe stage', async () => {
    const f = bridgeFixture();
    const original = new Error(
      'Protocol error (Target.createTarget): hidden unsupported',
    );
    f.root.send.withArgs('Target.createTarget').rejects(original);
    await assert.rejects(
      f.bridge.createPair(new AbortController().signal),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'create-hidden-control');
        assert.equal(error.cause, original);
        assert.equal(error.effectPossible, false);
        return true;
      },
    );
    sinon.assert.notCalled(f.update);
    sinon.assert.calledOnce(f.rootRelease);
  });

  it('retains a page-side hidden-control exception instead of an identity refusal', async () => {
    const f = bridgeFixture();
    const exceptionDetails: Protocol.Runtime.ExceptionDetails = {
      exceptionId: 1,
      text: 'Uncaught',
      lineNumber: 0,
      columnNumber: 0,
      exception: {
        type: 'object',
        description: 'TypeError: chrome.tabs is undefined',
      },
    };
    f.control.send
      .withArgs(
        'Runtime.evaluate',
        sinon.match.has('uniqueContextId', 'control-context'),
      )
      .resolves({
        result: {type: 'undefined'},
        exceptionDetails,
      });
    await assert.rejects(
      f.bridge.createPair(new AbortController().signal),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'evaluate-hidden-control');
        assert.ok(error.cause instanceof Error);
        assert.match(error.cause.message, /chrome.tabs is undefined/);
        assert.equal(error.cause.cause, exceptionDetails);
        return true;
      },
    );
    sinon.assert.notCalled(f.update);
  });

  it('binds both native tabs to their marker targets and releases every operation session', async () => {
    const f = bridgeFixture();
    const signal = new AbortController().signal;
    const pair = await f.bridge.createPair(signal);
    assert.deepEqual(pair, {
      windowId: 7,
      first: {tabId: 11, targetId: 'first-target'},
      second: {tabId: 12, targetId: 'second-target'},
    });
    await f.bridge.activate(pair, 11, 12, signal);
    await f.bridge.activate(pair, 12, 11, signal);
    await f.bridge.verify(pair, 11, signal);
    sinon.assert.calledWithExactly(f.update.firstCall, 12, {active: true});
    sinon.assert.calledWithExactly(f.update.secondCall, 11, {active: true});
    sinon.assert.callCount(f.rootRelease, 4);
    sinon.assert.callCount(
      f.root.send.withArgs('Target.detachFromTarget', {
        sessionId: 'control-session',
      }),
      4,
    );
    sinon.assert.notCalled(f.control.detach);
    for (const [index, marker] of f.markers.entries()) {
      sinon.assert.calledOnce(
        f.root.send.withArgs('Target.detachFromTarget', {
          sessionId: index === 0 ? 'first-target' : 'second-target',
        }),
      );
      sinon.assert.notCalled(marker.detach);
    }
  });

  it('counts a failed native rollback once without replacing the marker binding failure', async () => {
    const f = bridgeFixture();
    const signal = new AbortController().signal;
    const diagnostics = new TabDiagnostics('open');
    const primary = new Error('Marker evaluation failed');
    const rollback = new TypeError('PRIVATE rollback failure');
    f.markers[0].send.withArgs('Runtime.evaluate').rejects(primary);
    const discard = f.control.send.withArgs(
      'Runtime.evaluate',
      sinon.match.has(
        'expression',
        sinon.match(/^globalThis\.tabSwitchControl\.discard\(/),
      ),
    );
    discard.rejects(rollback);
    await assert.rejects(
      f.bridge.withObservation(
        signal,
        async () => await f.bridge.createPair(signal),
        diagnostics,
      ),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'bind-marker');
        assert.ok(error.cause instanceof TabSwitchBridgeError);
        assert.equal(error.cause.cause, primary);
        assert.deepEqual(error.cleanupErrors, [rollback]);
        return true;
      },
    );
    const d = diagnostics.finish('uncertain');
    assert.deepEqual(d.cleanup, {
      count: 1,
      errors: [{kind: 'bridge', type: 'type', count: 1}],
    });
    assert.doesNotMatch(JSON.stringify(d), /PRIVATE|rollback failure/);
    sinon.assert.calledOnce(discard);
    sinon.assert.calledOnce(f.create);
    sinon.assert.calledOnce(f.rootRelease);
    sinon.assert.notCalled(f.markers[1].send);
    sinon.assert.notCalled(f.update);
    sinon.assert.notCalled(f.remove);
  });

  it('retains primary marker metadata when rollback returns a refusal with evidence', async () => {
    const f = bridgeFixture();
    const signal = new AbortController().signal;
    const diagnostics = new TabDiagnostics('open');
    f.markers[0].send.withArgs('Runtime.evaluate').resolves({
      result: {type: 'object', value: {}},
    });
    const discard = f.control.send.withArgs(
      'Runtime.evaluate',
      sinon.match.has(
        'expression',
        sinon.match(/^globalThis\.tabSwitchControl\.discard\(/),
      ),
    );
    discard.resolves({
      result: {
        type: 'object',
        value: {
          ok: false,
          reason: 'API_FAILED',
          effectPossible: true,
          evidence: {
            method: 'discard',
            chromeCall: true,
            effect: 'unknown',
            reason: 'api-failed',
            events: [
              {
                scope: 'pair',
                type: 'removed',
                side: 'first',
                order: 1,
                afterDispatch: true,
              },
            ],
            eventsTruncated: false,
          },
        },
      },
    });
    await assert.rejects(
      f.bridge.withObservation(
        signal,
        async () => await f.bridge.createPair(signal),
        diagnostics,
      ),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'bind-marker');
        assert.equal(error.cleanupErrors.length, 1);
        return true;
      },
    );
    const d = diagnostics.finish('uncertain');
    assert.equal(d.reason, 'marker-changed');
    assert.equal(d.bridge?.stage, 'bind-marker');
    assert.equal(d.bridge?.reason, 'marker-changed');
    assert.notEqual(d.bridge?.method, 'discard');
    assert.ok(
      d.bridge?.events?.some(
        event => event.type === 'removed' && event.side === 'first',
      ),
    );
    assert.deepEqual(d.cleanup, {
      count: 1,
      errors: [{kind: 'bridge', type: 'error', count: 1}],
    });
    sinon.assert.calledOnce(discard);
    sinon.assert.calledOnce(f.create);
    sinon.assert.calledOnce(f.rootRelease);
    sinon.assert.notCalled(f.markers[1].send);
    sinon.assert.notCalled(f.update);
    sinon.assert.notCalled(f.remove);
  });

  it('keeps the marker evaluation cause when its parent-session release also fails', async () => {
    const f = bridgeFixture();
    const original = new Error('Marker evaluation failed');
    const release = new Error('Marker child release failed');
    f.markers[0].send.withArgs('Runtime.evaluate').rejects(original);
    f.root.send
      .withArgs('Target.detachFromTarget', {
        sessionId: 'first-target',
      })
      .rejects(release);
    await assert.rejects(
      f.bridge.createPair(new AbortController().signal),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'bind-marker');
        assert.ok(error.cause instanceof TabSwitchBridgeError);
        assert.equal(error.cause.cause, original);
        assert.deepEqual(error.cleanupErrors, [release]);
        return true;
      },
    );
    sinon.assert.notCalled(f.markers[0].detach);
    sinon.assert.notCalled(f.markers[1].send);
    sinon.assert.calledOnce(f.rootRelease);
    sinon.assert.calledOnce(
      f.root.send.withArgs('Target.detachFromTarget', {
        sessionId: 'control-session',
      }),
    );
  });

  it('rejects a marker release failure without binding or retrying the second target', async () => {
    const f = bridgeFixture();
    const release = new Error('Marker child release failed');
    f.root.send
      .withArgs('Target.detachFromTarget', {
        sessionId: 'first-target',
      })
      .rejects(release);
    await assert.rejects(
      f.bridge.createPair(new AbortController().signal),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'bind-marker');
        assert.deepEqual(error.cleanupErrors, [release]);
        return true;
      },
    );
    sinon.assert.notCalled(f.markers[1].send);
    sinon.assert.notCalled(f.markers[0].detach);
    sinon.assert.calledOnce(f.root.send.withArgs('Target.createTarget'));
    sinon.assert.calledOnce(f.rootRelease);
  });

  it('retains the hidden-control primary error alongside parent and root cleanup failures', async () => {
    const f = bridgeFixture();
    const original = new Error('Control handshake failed');
    const release = new Error('Control child release failed');
    const close = new Error('Hidden target close failed');
    const rootRelease = new Error('Root detach failed');
    f.control.send
      .withArgs(
        'Runtime.evaluate',
        sinon.match.has('uniqueContextId', 'control-context'),
      )
      .rejects(original);
    f.root.send
      .withArgs('Target.detachFromTarget', {
        sessionId: 'control-session',
      })
      .rejects(release);
    f.root.send
      .withArgs('Target.closeTarget', {
        targetId: 'hidden-control',
      })
      .rejects(close);
    f.rootRelease.rejects(rootRelease);
    await assert.rejects(
      f.bridge.createPair(new AbortController().signal),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.stage, 'evaluate-hidden-control');
        assert.equal(error.cause, original);
        assert.deepEqual(error.cleanupErrors, [release, close, rootRelease]);
        return true;
      },
    );
    sinon.assert.notCalled(f.control.detach);
    sinon.assert.notCalled(f.create);
    sinon.assert.calledOnce(f.rootRelease);
  });

  for (const cleanup of ['control child', 'hidden target', 'root session']) {
    it(`reports both created markers when ${cleanup} cleanup fails`, async () => {
      const f = bridgeFixture();
      const release = new Error(`${cleanup} cleanup failed`);
      if (cleanup === 'control child') {
        f.root.send
          .withArgs('Target.detachFromTarget', {
            sessionId: 'control-session',
          })
          .rejects(release);
      } else if (cleanup === 'hidden target') {
        f.root.send
          .withArgs('Target.closeTarget', {targetId: 'hidden-control'})
          .rejects(release);
      } else {
        f.rootRelease.rejects(release);
      }
      await assert.rejects(
        f.bridge.createPair(new AbortController().signal),
        error => {
          assert.ok(error instanceof TabSwitchBridgeError);
          assert.equal(error.effectPossible, true);
          assert.equal(error.unresolvedMarkers, 2);
          assert.deepEqual(error.cleanupErrors, [release]);
          return true;
        },
      );
      sinon.assert.calledOnce(f.create);
      sinon.assert.notCalled(f.remove);
      sinon.assert.notCalled(f.control.detach);
      sinon.assert.calledOnce(
        f.root.send.withArgs('Target.closeTarget', {
          targetId: 'hidden-control',
        }),
      );
      sinon.assert.calledOnce(f.rootRelease);
    });
  }

  it('reports both created markers when the deadline expires after pair completion', async () => {
    const f = bridgeFixture();
    const now = Date.now();
    let verified = false;
    let responseChecks = 0;
    const clock = sinon.stub(Date, 'now').callsFake(() => {
      // Срок истекает после проверки ответа Chrome, но до возврата пары.
      if (verified && ++responseChecks > 1) {
        return now + 5000;
      }
      return now;
    });
    try {
      f.control.send
        .withArgs(
          'Runtime.evaluate',
          sinon.match.has('uniqueContextId', 'control-context'),
        )
        .callsFake(async (_method, params) => {
          assert.ok(
            params &&
              'expression' in params &&
              typeof params.expression === 'string',
          );
          const value = await f.evaluate(params.expression);
          if (
            params.expression.startsWith('globalThis.tabSwitchControl.verify(')
          ) {
            verified = true;
          }
          return {result: {type: 'object', value}};
        });
      await assert.rejects(
        f.bridge.createPair(new AbortController().signal),
        error => {
          assert.ok(error instanceof TabSwitchBridgeError);
          assert.ok(error.cause instanceof Error);
          assert.match(error.cause.message, /deadline expired/);
          assert.equal(error.effectPossible, true);
          assert.equal(error.unresolvedMarkers, 2);
          assert.deepEqual(error.cleanupErrors, []);
          return true;
        },
      );
      sinon.assert.calledOnce(f.create);
      sinon.assert.notCalled(f.remove);
      sinon.assert.calledOnce(f.rootRelease);
    } finally {
      clock.restore();
    }
  });

  it('refuses a marker whose native ID belongs to the other target', async () => {
    const f = bridgeFixture();
    f.markers[1].send.withArgs('Runtime.evaluate').callsFake(async () => ({
      result: {
        type: 'object',
        value: {
          href: f.tabs[1].url,
          id: extensionId,
          version: '1.2',
          tabId: 11,
          windowId: 7,
        },
      },
    }));
    await assert.rejects(
      f.bridge.createPair(new AbortController().signal),
      TabSwitchBridgeError,
    );
    sinon.assert.notCalled(f.update);
    sinon.assert.calledOnce(f.rootRelease);
  });

  it('accounts for a partial native creation without deleting unbound targets', async () => {
    const f = bridgeFixture();
    f.create.callsFake(async ({url}: {url: string[]}) => {
      f.tabs[0].url = url[0];
      return {...f.window, tabs: [f.tabs[0]]};
    });
    await assert.rejects(
      f.bridge.createPair(new AbortController().signal),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.effectPossible, true);
        assert.equal(error.unresolvedMarkers, 1);
        return true;
      },
    );
    sinon.assert.notCalled(f.remove);
    sinon.assert.notCalled(f.markers[0].send);
    sinon.assert.calledOnce(f.create);
    sinon.assert.calledOnce(f.rootRelease);
  });

  it('refuses a concurrent creation rather than starting a second window', async () => {
    const f = bridgeFixture();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<{
      frameTree: {frame: Protocol.Page.Frame};
    }>();
    f.control.send
      .withArgs('Page.getFrameTree')
      .onFirstCall()
      .callsFake(async () => {
        entered.resolve();
        return await gate.promise;
      });
    const first = f.bridge.createPair(new AbortController().signal);
    await entered.promise;
    await assert.rejects(
      f.bridge.createPair(new AbortController().signal),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.effectPossible, false);
        return true;
      },
    );
    gate.resolve({frameTree: {frame: f.frame}});
    await first;
    sinon.assert.calledOnce(f.create);
    sinon.assert.calledOnce(f.root.send.withArgs('Target.createTarget'));
  });

  for (const mismatch of ['api', 'version', 'protocol']) {
    it(`refuses a hidden bridge with incompatible ${mismatch} before native creation`, async () => {
      const f = bridgeFixture();
      f.control.send
        .withArgs(
          'Runtime.evaluate',
          sinon.match.has('uniqueContextId', 'control-context'),
        )
        .resolves({
          result: {
            type: 'object',
            value: {
              id: extensionId,
              href: `${origin}/control.html`,
              version: mismatch === 'version' ? '1.1' : '1.2',
              protocol: mismatch === 'protocol' ? 2 : 3,
              api: mismatch !== 'api',
              hasTab: false,
            },
          },
        });
      await assert.rejects(
        f.bridge.createPair(new AbortController().signal),
        error => {
          assert.ok(error instanceof TabSwitchBridgeError);
          assert.equal(error.effectPossible, false);
          return true;
        },
      );
      sinon.assert.notCalled(f.create);
      sinon.assert.notCalled(f.update);
      sinon.assert.calledOnce(f.rootRelease);
    });
  }

  it('refuses an incompatible hidden document before opening a pair', async () => {
    const f = bridgeFixture();
    f.control.send
      .withArgs(
        'Runtime.evaluate',
        sinon.match.has('uniqueContextId', 'control-context'),
      )
      .resolves({
        result: {
          type: 'object',
          value: {
            id: 'another-extension',
            href: `${origin}/control.html`,
            version: '1.2',
            protocol: 3,
            api: true,
            hasTab: false,
          },
        },
      });
    await assert.rejects(
      f.bridge.createPair(new AbortController().signal),
      error => {
        assert.ok(error instanceof TabSwitchBridgeError);
        assert.equal(error.effectPossible, false);
        return true;
      },
    );
    sinon.assert.notCalled(f.update);
    sinon.assert.notCalled(f.remove);
    sinon.assert.calledOnce(f.rootRelease);
  });
});

describe('closed tab switch controller', () => {
  it('waits for committed markers and binds URLs rather than returned tab order', async () => {
    const f = controlFixture();
    for (const tab of f.tabs) {
      tab.url = undefined;
    }
    f.create.resolves({
      ...f.window,
      tabs: f.tabs.map(tab => ({...tab})).reverse(),
    });
    f.get.onFirstCall().callsFake(async () => {
      const pending = {...f.window, tabs: f.tabs.map(tab => ({...tab}))};
      queueMicrotask(() => {
        f.tabs[0].url = `${origin}/marker.html#${markerA}`;
        f.tabs[1].url = `${origin}/marker.html#${markerB}`;
        for (const tab of f.tabs) {
          f.events.onUpdated.emit(tab.id, {url: tab.url}, tab);
        }
      });
      return pending;
    });
    const result = await f.call('create', {
      ...f.request,
      markers: [markerA, markerB],
    });
    assert.equal(result.ok, true);
    assert.equal(result.value.first.tabId, 11);
    assert.equal(result.value.second.tabId, 12);
    sinon.assert.calledOnce(f.create);
    sinon.assert.notCalled(f.update);
    for (const event of [
      ...Object.values(f.events),
      ...Object.values(f.windowEvents),
    ]) {
      assert.equal(event.listeners.size, 0);
    }
  });

  it('expires an uncommitted marker wait and releases listeners', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout'],
    });
    try {
      const f = controlFixture();
      for (const tab of f.tabs) {
        tab.url = undefined;
      }
      f.create.resolves(f.window);
      const pending = f.call('create', {
        ...f.request,
        markers: [markerA, markerB],
      });
      await clock.tickAsync(5001);
      const result = await pending;
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'DEADLINE');
      assert.equal(result.effectPossible, true);
      sinon.assert.calledOnce(f.create);
      sinon.assert.notCalled(f.update);
      for (const event of [
        ...Object.values(f.events),
        ...Object.values(f.windowEvents),
      ]) {
        assert.equal(event.listeners.size, 0);
      }
    } finally {
      clock.restore();
    }
  });

  it('refuses a pending marker replaced before commit', async () => {
    const f = controlFixture();
    for (const tab of f.tabs) {
      tab.url = undefined;
    }
    f.create.resolves(f.window);
    f.get.onFirstCall().callsFake(async () => {
      queueMicrotask(() => f.events.onReplaced.emit(99, 11));
      return f.window;
    });
    const result = await f.call('create', {
      ...f.request,
      markers: [markerA, markerB],
    });
    assert.equal(result.ok, false);
    assert.equal(result.effectPossible, true);
    sinon.assert.calledOnce(f.create);
    sinon.assert.notCalled(f.update);
    assert.equal(f.events.onReplaced.listeners.size, 0);
  });

  for (const invalid of [
    'extra-tab',
    'minimized',
    'focused',
    'from',
    'deadline',
  ]) {
    it(`does not send an activation for ${invalid}`, async () => {
      const f = controlFixture();
      if (invalid === 'extra-tab') {
        f.tabs.push({
          id: 13,
          windowId: 7,
          active: false,
          url: 'https://example.test/',
        });
      } else if (invalid === 'minimized') {
        f.window.state = 'minimized';
      } else if (invalid === 'focused') {
        f.window.focused = true;
      } else if (invalid === 'from') {
        f.request.fromTabId = 12;
        f.request.toTabId = 11;
      } else {
        f.request.deadline = Date.now() - 1;
      }
      const result = await f.call('activate', f.request);
      assert.equal(result.ok, false);
      assert.equal(result.effectPossible, false);
      assert.equal(result.evidence.chromeCall, false);
      assert.equal(result.evidence.effect, false);
      const reasons: Record<string, string> = {
        'extra-tab': 'membership-changed',
        minimized: 'window-minimized',
        focused: 'window-focused',
        from: 'active-mismatch',
        deadline: 'deadline',
      };
      assert.equal(result.evidence.reason, reasons[invalid]);
      sinon.assert.notCalled(f.update);
    });
  }

  const externalEvents = [
    ['external-removed', 'second'],
    ['external-attached', 'first'],
    ['external-detached', 'second'],
    ['external-moved', 'first'],
    ['external-replaced', 'second'],
    ['external-loading', 'first'],
    ['external-discarded', 'second'],
    ['external-activation', 'other'],
    ['external-focus', 'unknown'],
    ['external-window-removed', 'unknown'],
    ['external-minimized', 'unknown'],
  ];
  for (const [reason, side] of externalEvents) {
    it(`retains ${reason} and its safe side without dispatching`, async () => {
      const f = controlFixture();
      f.get.onFirstCall().callsFake(async () => {
        switch (reason) {
          case 'external-removed':
            f.events.onRemoved.emit(12, {windowId: 7});
            break;
          case 'external-attached':
            f.events.onAttached.emit(11, {newWindowId: 7});
            break;
          case 'external-detached':
            f.events.onDetached.emit(12, {oldWindowId: 7});
            break;
          case 'external-moved':
            f.events.onMoved.emit(11, {windowId: 7});
            break;
          case 'external-replaced':
            f.events.onReplaced.emit(99, 12);
            break;
          case 'external-loading':
            f.events.onUpdated.emit(11, {status: 'loading'});
            break;
          case 'external-discarded':
            f.events.onUpdated.emit(12, {discarded: true});
            break;
          case 'external-activation':
            f.events.onActivated.emit({tabId: 99, windowId: 7});
            break;
          case 'external-focus':
            f.windowEvents.onFocusChanged.emit(7);
            break;
          case 'external-window-removed':
            f.windowEvents.onRemoved.emit(7);
            break;
          case 'external-minimized':
            f.windowEvents.onBoundsChanged.emit({id: 7, state: 'minimized'});
            break;
        }
        return f.window;
      });
      const result = await f.call('activate', f.request);
      assert.equal(result.ok, false);
      assert.equal(result.evidence.reason, reason);
      assert.equal(result.evidence.events[0].side, side);
      assert.equal(result.evidence.chromeCall, false);
      assert.equal(result.evidence.effect, false);
      assert.doesNotMatch(JSON.stringify(result.evidence), /tabId|windowId/);
      sinon.assert.notCalled(f.update);
    });
  }

  it('retains at most sixteen native events and preserves the first interference reason', async () => {
    const f = controlFixture();
    f.get.onFirstCall().callsFake(async () => {
      for (let index = 0; index < 17; index++) {
        f.events.onCreated.emit({id: 13, windowId: 7});
      }
      return f.window;
    });
    const result = await f.call('activate', f.request);
    assert.equal(result.ok, false);
    assert.equal(result.evidence.reason, 'external-created');
    assert.equal(result.evidence.events.length, 16);
    assert.equal(result.evidence.eventsTruncated, true);
    assert.equal(result.evidence.events[0].side, 'other');
    sinon.assert.notCalled(f.update);
  });

  it('checks the deadline again after the final asynchronous inspection', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout'],
    });
    try {
      const f = controlFixture();
      f.get.callsFake(async () => {
        clock.tick(5001);
        return f.window;
      });
      const result = await f.call('activate', f.request);
      assert.equal(result.ok, false);
      sinon.assert.notCalled(f.update);
    } finally {
      clock.restore();
    }
  });

  it('requires exactly the requested activation and removes listeners', async () => {
    const f = controlFixture();
    const result = await f.call('activate', f.request);
    assert.equal(result.ok, true);
    sinon.assert.calledOnceWithExactly(f.update, 12, {active: true});
    for (const event of [
      ...Object.values(f.events),
      ...Object.values(f.windowEvents),
    ]) {
      assert.equal(event.listeners.size, 0);
    }
  });

  it('rejects a change that is restored during an operation', async () => {
    const f = controlFixture();
    f.get.onFirstCall().callsFake(async () => {
      f.events.onAttached.emit(13, {newWindowId: 7});
      f.events.onDetached.emit(13, {oldWindowId: 7});
      return f.window;
    });
    const result = await f.call('activate', f.request);
    assert.equal(result.ok, false);
    sinon.assert.notCalled(f.update);
  });

  it('does not report success when update may have taken effect before failing', async () => {
    const f = controlFixture();
    f.update.rejects(new Error('lost response'));
    const result = await f.call('activate', f.request);
    assert.equal(result.ok, false);
    assert.equal(result.effectPossible, true);
    assert.equal(result.cause.message, 'lost response');
    sinon.assert.calledOnce(f.update);
  });

  it('does not delete a marker replaced by another document', async () => {
    const f = controlFixture();
    f.tabs[1].url = 'https://example.test/';
    const result = await f.call('discard', {
      operationId: markerA,
      deadline: Date.now() + 5000,
      windowId: 7,
      tabs: [{tabId: 12, marker: markerB}],
    });
    assert.equal(result.ok, false);
    sinon.assert.notCalled(f.remove);
    sinon.assert.notCalled(f.update);
  });
});
