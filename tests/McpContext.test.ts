/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';
import sinon from 'sinon';

import {InstalledTabBridgeState} from '../src/agentChrome/bridge-state.mjs';
import {UncaughtError} from '../src/collectors/PageCollector.js';
import {ExtensionItemStore} from '../src/collectors/ServiceWorkerCollector.js';
import type {ParsedArguments} from '../src/config/mcp-options.js';
import type {ServerConfig} from '../src/config/ServerConfig.js';
import {NetworkFormatter} from '../src/formatters/NetworkFormatter.js';
import {McpContext} from '../src/McpContext.js';
import {McpPage} from '../src/McpPage.js';
import {McpResponse} from '../src/McpResponse.js';
import type {NetworkOverrideInput} from '../src/network/NetworkOverrideRule.js';
import {NetworkOverrides} from '../src/network/NetworkOverrides.js';
import {FileLocks} from '../src/ownership/FileLocks.js';
import {OwnershipStore} from '../src/ownership/OwnershipStore.js';
import {TabRegistry} from '../src/ownership/TabRegistry.js';
import {TabSession} from '../src/ownership/TabSession.js';
import {OwnershipError} from '../src/ownership/types.js';
import {HeapSnapshotManager} from '../src/processors/HeapSnapshotManager.js';
import {
  parseRawTraceBuffer,
  type TraceResult,
  traceResultIsSuccess,
} from '../src/processors/PerformanceTrace.js';
import {TabOwnershipContext} from '../src/TabOwnershipContext.js';
import {TabSwitchBridge} from '../src/TabSwitchBridge.js';
import {TextSnapshot} from '../src/TextSnapshot.js';
import {ToolHandler} from '../src/ToolHandler.js';
import {
  type Browser,
  BrowserContext,
  type Cookie,
  type HTTPResponse,
  type Page,
  Locator,
  CdpScreenRecording,
  type Target,
  TargetType,
} from '../src/third_party/browser.js';
import {listPages, selectPage} from '../src/tools/pages.js';
import {resolveCanonicalPath} from '../src/utils/files.js';
import {stableIdSymbol} from '../src/utils/id.js';
import {TAB_SWITCH_MARKER_URL} from '../src/utils/tabSwitchOrigin.js';
import {TaskRunner} from '../src/utils/TaskRunner.js';

import {
  createMockExtension,
  createMockHTTPRequest,
  createMockMcpWorker,
  createMockServerConfig,
  createMockPuppeteerBrowser,
  createMockPuppeteerTarget,
  createMockPuppeteerPage,
  createMockPuppeteerConnection,
  createMockCDPSession,
  createMockMcpPage,
  createMockMcpResponse,
  createMockParsedArguments,
  createMockTabOwnershipContext,
  createMockWebWorker,
  createMockVisibilityDocument,
} from './mocks.js';
import {serverHooks, TestServer} from './server.js';
import {loadTraceAsBuffer} from './trace-processing/fixtures/load.js';
import {
  assertNoServiceWorkerReported,
  createConnectedMcpContext,
  createTempDir,
  createTestTabOwnership,
  createTempFile,
  getMockBrowser,
  getMockRequest,
  settle,
  html,
  withBrowser,
  withMcpContext,
  stabilizeStructuredContent,
} from './utils.js';

describe('McpContext browser failure inventory', () => {
  for (const structured of [false, true]) {
    for (const warm of [false, true]) {
      for (const vanished of [false, true]) {
        it(`selected initialization fails at cold or warm inventory (warm=${warm}, vanished=${vanished}, structured=${structured})`, async () => {
          const connection = createMockPuppeteerConnection();
          const browser = createMockPuppeteerBrowser(connection);
          const pptrPage = createMockPuppeteerPage();
          const target = createMockPuppeteerTarget({page: pptrPage});
          browser.targets.returns([target]);
          connection.send.withArgs('Target.getTargets').resolves({
            targetInfos: [target._getTargetInfo()],
          });
          const ownership = createMockTabOwnershipContext();
          const args = createMockParsedArguments({
            experimentalStructuredContent: structured,
            performanceCrux: false,
          });
          const config = createMockServerConfig(args);
          const context = McpContext.create(undefined, {
            config,
            taskRunner: new TaskRunner(),
            getBrowser: async () => browser,
            tabOwnership: ownership,
            heapSnapshotManager: sinon.createStubInstance(HeapSnapshotManager),
          });
          sinon.stub(context, 'getDevToolsData').resolves(undefined);
          const confirm = sinon.spy(context, 'confirmTabList');
          const init = sinon.stub(McpPage.prototype, 'init').resolves();
          const entered = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          try {
            if (warm) {
              await context.ensureBrowser();
            }
            init.callsFake(async () => {
              entered.resolve();
              await release.promise;
              throw new Error('fixture selected init failed');
            });
            const pending = new ToolHandler(
              listPages(args), config, async () => context, () => {},
            ).handle({ownership: 'mine'});
            await entered.promise;
            if (vanished) {
              pptrPage.isClosed.returns(true);
              browser.targets.returns([]);
              browser.emit('targetdestroyed', target);
            }
            release.resolve();
            const result = await pending;
            assert.equal(result.isError, true);
            const data = result.structuredContent;
            assert.ok(data && typeof data === 'object');
            assert.equal(Reflect.get(data, 'pages'), undefined);
            assert.match(
              JSON.stringify(Reflect.get(data, 'diagnostic')),
              /fixture selected init failed/,
            );
            assert.deepEqual(Reflect.get(data, 'browserFailure'), {
              operation: 'list_pages', source: 'server', stage: warm ? 'inventory' : 'connection',
              code: vanished ? 'TARGET_LOST' : 'INVENTORY_FAILED', outcome: warm ? 'failed' : 'refused',
            });
            sinon.assert.notCalled(confirm);
          } finally {
            release.resolve();
            context.dispose();
            init.restore();
          }
        });
      }
    }

    for (const timing of ['before-lookup', 'pending-lookup']) {
      it(`mine separates vanished wrapper from store failure ${timing} (structured=${structured})`, async () => {
        const connection = createMockPuppeteerConnection();
        const browser = createMockPuppeteerBrowser(connection);
        const target = createMockPuppeteerTarget();
        browser.targets.returns([target]);
        connection.send.withArgs('Target.getTargets').resolves({
          targetInfos: [target._getTargetInfo()],
        });
        const ownership = createMockTabOwnershipContext();
        ownership.sessionInfo.resolves({sessionId: 'fixture-owner'});
        const init = sinon.stub(McpPage.prototype, 'init').resolves();
        const args = createMockParsedArguments({
          experimentalStructuredContent: structured,
          performanceCrux: false,
        });
        const context = await createConnectedMcpContext(browser, {
          config: createMockServerConfig(args),
          tabOwnership: ownership,
          heapSnapshotManager: sinon.createStubInstance(HeapSnapshotManager),
        });
        sinon.stub(context, 'getDevToolsData').resolves(undefined);
        const page = context.getSelectedMcpPage();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const getPageOwnership = context.getPageOwnership.bind(context);
        const lookup = sinon.stub(context, 'getPageOwnership').callThrough();
        const confirm = sinon.spy(context, 'confirmTabList');
        if (timing === 'before-lookup') {
          lookup.callsFake(async pageId => {
            entered.resolve();
            await release.promise;
            return await getPageOwnership(pageId);
          });
        } else {
          ownership.getOwnership.callsFake(async () => {
            entered.resolve();
            await release.promise;
            return {state: 'owned', sessionId: 'fixture-owner'};
          });
        }
        const pending = new ToolHandler(
          listPages(args),
          createMockServerConfig(args),
          async () => context,
          () => {},
        ).handle({ownership: 'mine'});
        try {
          await entered.promise;
          browser.targets.returns([]);
          browser.emit('targetdestroyed', target);
          assert.throws(() => context.getPageById(page.id), /No page found/);
          release.resolve();
          const result = await pending;
          assert.equal(result.isError, true);
          const data = result.structuredContent;
          assert.ok(data && typeof data === 'object');
          assert.equal(Reflect.get(data, 'pages'), undefined);
          assert.deepEqual(Reflect.get(data, 'browserFailure'), {
            operation: 'list_pages', source: 'server', stage: 'ownership',
            code: 'TARGET_LOST', outcome: 'failed',
          });
          sinon.assert.notCalled(confirm);
        } finally {
          release.resolve();
          context.dispose();
          init.restore();
        }
      });
    }
  }
});

describe('McpContext native tab pairs', () => {
  async function setupPair(options: Partial<ParsedArguments> = {}) {
    sinon.stub(process, 'platform').value('darwin');
    sinon
      .stub(FileLocks.prototype, 'tryAcquire')
      .resolves({release: async () => {}});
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
      targetId: 'pair-first',
    });
    const secondTarget = createMockPuppeteerTarget({
      page: second.pptrPage,
      targetId: 'pair-second',
    });
    firstTarget.url.callsFake(() => first.document.URL);
    secondTarget.url.callsFake(() => second.document.URL);
    firstTarget.browser.returns(browser);
    secondTarget.browser.returns(browser);
    const neighborPage = createMockPuppeteerPage();
    neighborPage.url.returns('https://neighbor.test/');
    const neighbor = createMockPuppeteerTarget({
      page: neighborPage,
      targetId: 'neighbor',
      url: 'https://neighbor.test/',
    });
    neighbor.browser.returns(browser);
    const targets = [neighbor];
    browser.targets.callsFake(() => targets);
    connection.send.withArgs('Target.getTargets').callsFake(async () => ({
      targetInfos: targets.map(target => ({
        ...target._getTargetInfo(),
        url: target.url(),
      })),
    }));
    const assertTabPairBrowser = sinon
      .stub()
      .callsFake(async (candidate: Browser, signal: AbortSignal) => {
        signal.throwIfAborted();
        assert.equal(candidate, browser);
      });
    const context = await createConnectedMcpContext(browser, {
      assertTabPairBrowser,
      config: createMockServerConfig({
        bringPagesToFront: false,
        channel: 'beta',
        performanceCrux: false,
        ...options,
      }),
      heapSnapshotManager: sinon.createStubInstance(HeapSnapshotManager),
    });
    sinon
      .stub(TabSwitchBridge.prototype, 'withObservation')
      .callsFake(async (_signal, action) => await action());
    const createPair = sinon
      .stub(TabSwitchBridge.prototype, 'createPair')
      .callsFake(async () => {
        targets.push(firstTarget, secondTarget);
        browser.emit('targetcreated', firstTarget);
        browser.emit('targetcreated', secondTarget);
        await context.createPagesSnapshot();
        assert.deepEqual(
          context.getPages().map(page => page.targetId),
          ['neighbor'],
        );
        return {
          windowId: 7,
          first: {tabId: 11, targetId: 'pair-first'},
          second: {tabId: 12, targetId: 'pair-second'},
        };
      });
    sinon.stub(TabSwitchBridge.prototype, 'verify').resolves();
    const activate = sinon
      .stub(TabSwitchBridge.prototype, 'activate')
      .callsFake(async (_pair, from) => {
        first.emit(from === 11 ? 'hidden' : 'visible');
        second.emit(from === 11 ? 'visible' : 'hidden');
      });
    return {
      context,
      browser,
      first,
      second,
      neighborPage,
      activate,
      firstTarget,
      assertTabPairBrowser,
      createPair,
    };
  }

  it('rejects failed or cancelled identity proof before creating bridge targets', async () => {
    const f = await setupPair();
    try {
      const primary = new Error('Unverified connected browser');
      f.assertTabPairBrowser.rejects(primary);
      await assert.rejects(
        f.context.openTabPair(
          {
            firstUrl: 'https://example.test/a',
            secondUrl: 'https://example.test/b',
          },
          new AbortController().signal,
        ),
        error => error === primary,
      );
      const controller = new AbortController();
      f.assertTabPairBrowser.callsFake(async () => controller.abort());
      await assert.rejects(
        f.context.openTabPair(
          {
            firstUrl: 'https://example.test/a',
            secondUrl: 'https://example.test/b',
          },
          controller.signal,
        ),
      );
      sinon.assert.notCalled(f.createPair);
      sinon.assert.notCalled(f.first.pptrPage.goto);
      sinon.assert.notCalled(f.second.pptrPage.goto);
    } finally {
      f.context.dispose();
    }
  });

  it('checks the native persisted pending barrier for both pair commands without repairing it', async () => {
    using home = createTempDir('tab-pair-pending-home-');
    const marker = process.env['CHROME_DEVTOOLS_MCP_NATIVE_TRANSPORT'];
    delete process.env['CHROME_DEVTOOLS_MCP_NATIVE_TRANSPORT'];
    const f = await setupPair({browserUrl: 'http://127.0.0.1:9333'});
    try {
      const pair = await f.context.openTabPair(
        {
          firstUrl: 'https://example.test/a',
          secondUrl: 'https://example.test/b',
        },
        new AbortController().signal,
      );
      sinon.stub(os, 'homedir').returns(home.path);
      process.env['CHROME_DEVTOOLS_MCP_NATIVE_TRANSPORT'] = 'omp-stdio';
      const enabled = sinon
        .stub(InstalledTabBridgeState.prototype, 'enabled')
        .resolves(true);
      const pending = sinon
        .stub(InstalledTabBridgeState.prototype, 'pending')
        .resolves(true);
      const fence = sinon.stub(InstalledTabBridgeState.prototype, 'fence');
      const complete = sinon.stub(
        InstalledTabBridgeState.prototype,
        'complete',
      );
      const resolve = sinon.stub(InstalledTabBridgeState.prototype, 'resolve');
      await assert.rejects(
        f.context.switchTab(
          {fromPageId: pair.first.id, pageId: pair.second.id},
          new AbortController().signal,
        ),
        /pending/,
      );
      await assert.rejects(
        f.context.openTabPair(
          {
            firstUrl: 'https://example.test/a',
            secondUrl: 'https://example.test/b',
          },
          new AbortController().signal,
        ),
        /pending/,
      );
      sinon.assert.calledTwice(enabled);
      sinon.assert.calledTwice(pending);
      sinon.assert.notCalled(fence);
      sinon.assert.notCalled(complete);
      sinon.assert.notCalled(resolve);
      sinon.assert.notCalled(f.activate);
      sinon.assert.calledOnce(f.createPair);
    } finally {
      f.context.dispose();
      if (marker === undefined) {
        delete process.env['CHROME_DEVTOOLS_MCP_NATIVE_TRANSPORT'];
      } else {
        process.env['CHROME_DEVTOOLS_MCP_NATIVE_TRANSPORT'] = marker;
      }
    }
  });

  it('hides markers, selects only confirmed pages and keeps native visibility after discovery', async () => {
    const f = await setupPair();
    try {
      const pair = await f.context.openTabPair(
        {
          firstUrl: 'https://example.test/a',
          secondUrl: 'https://example.test/b',
        },
        new AbortController().signal,
      );
      const a = f.context.getPageById(pair.first.id);
      const b = f.context.getPageById(pair.second.id);
      assert.equal(f.context.getSelectedMcpPage().id, a.id);
      await f.context.createPagesSnapshot();
      for (const page of [a, b]) {
        await page.init({emulateFocus: false});
        await page.init({emulateFocus: true});
        await page.init();
      }
      sinon.assert.notCalled(f.first.pptrPage.emulateFocusedPage);
      sinon.assert.notCalled(f.second.pptrPage.emulateFocusedPage);
      const unrelated = f.context
        .getPages()
        .find(page => page.targetId === 'neighbor');
      assert.ok(unrelated);
      f.context.selectPage(unrelated);
      const result = await f.context.switchTab(
        {fromPageId: a.id, pageId: b.id},
        new AbortController().signal,
      );
      assert.deepEqual(result, {
        fromPageId: a.id,
        activePageId: b.id,
        visibility: 'confirmed',
      });
      assert.equal(f.context.getSelectedMcpPage().id, b.id);
      const neighbor = f.context
        .getPages()
        .find(page => page.targetId === 'neighbor');
      assert.ok(neighbor);
      await neighbor.init();
      sinon.assert.calledOnceWithExactly(
        f.neighborPage.emulateFocusedPage,
        true,
      );
    } finally {
      f.context.dispose();
    }
    assert.deepEqual(f.context.getPages(), []);
    sinon.assert.notCalled(f.first.pptrPage.close);
    sinon.assert.notCalled(f.second.pptrPage.close);
  });

  it('keeps native visibility after another actor reads and selects the pair', async () => {
    const f = await setupPair();
    let observerContext: McpContext | undefined;
    try {
      const pair = await f.context.openTabPair(
        {
          firstUrl: 'https://example.test/a',
          secondUrl: 'https://example.test/b',
        },
        new AbortController().signal,
      );
      const config = createMockServerConfig({
        bringPagesToFront: false,
        channel: 'beta',
        performanceCrux: false,
      });
      observerContext = await createConnectedMcpContext(f.browser, {
        config,
        heapSnapshotManager: sinon.createStubInstance(HeapSnapshotManager),
      });
      const foreignPage = observerContext
        .getPages()
        .find(page => page.targetId === pair.first.targetId);
      assert.ok(foreignPage);
      await selectPage(config.resolved).handler(
        {params: {pageId: foreignPage.id}},
        createMockMcpResponse(),
        observerContext,
      );
      await observerContext.createPagesSnapshot();
      sinon.assert.notCalled(f.first.pptrPage.emulateFocusedPage);
      sinon.assert.notCalled(f.second.pptrPage.emulateFocusedPage);
      await f.context.switchTab(
        {fromPageId: pair.first.id, pageId: pair.second.id},
        new AbortController().signal,
      );
      assert.equal(f.context.getSelectedMcpPage().id, pair.second.id);
    } finally {
      observerContext?.dispose();
      f.context.dispose();
    }
  });

  it('invalidates destroyed targets without re-creating a pair', async () => {
    const f = await setupPair();
    try {
      const pair = await f.context.openTabPair(
        {
          firstUrl: 'https://example.test/a',
          secondUrl: 'https://example.test/b',
        },
        new AbortController().signal,
      );
      f.browser.emit('targetdestroyed', f.firstTarget);
      await assert.rejects(
        f.context.switchTab(
          {fromPageId: pair.first.id, pageId: pair.second.id},
          new AbortController().signal,
        ),
      );
      sinon.assert.notCalled(f.activate);
    } finally {
      f.context.dispose();
    }
  });
});

const EXTENSION_WITH_SW_PATH = path.resolve(
  'tests/tools/fixtures/extension-sw',
);

describe('McpContext network override lifecycle', () => {
  const resources: Array<ReturnType<typeof createTestTabOwnership>> = [];
  afterEach(async () => {
    for (const resource of resources.splice(0)) {
      await resource[Symbol.asyncDispose]();
    }
  });

  async function setup(options: Partial<ParsedArguments> = {}) {
    const connection = createMockPuppeteerConnection();
    const browser = createMockPuppeteerBrowser(connection);
    const resource = createTestTabOwnership('browser');
    resources.push(resource);
    const ownership = resource.tabOwnership;
    const pptrPage = createMockPuppeteerPage();
    const target = createMockPuppeteerTarget({page: pptrPage});
    target.type.returns(TargetType.PAGE);
    connection.send.resolves({
      targetInfos: [
        target._getTargetInfo(),
        {...target._getTargetInfo(), targetId: 'other-visible'},
      ],
    });
    browser.targets.returns([target]);
    browser.browserContexts.returns([]);
    browser.newPage.resolves(pptrPage);
    const init = sinon.stub(McpPage.prototype, 'init').resolves();
    sinon.stub(McpPage.prototype, 'pptrPage').get(() => pptrPage);
    const context = await createConnectedMcpContext(browser, {
      tabOwnership: ownership,
      heapSnapshotManager: sinon.createStubInstance(HeapSnapshotManager),
      config: createMockServerConfig({performanceCrux: false, ...options}),
    });
    return {context, browser, pptrPage, target, init};
  }

  it('keeps a mine-list usable when targetdestroyed occurs during getTargetInfos before late diagnostics', async () => {
    const {context, browser, target} = await setup();
    const page = await context.newPage();
    const response = new McpResponse(createMockServerConfig());
    response.setIncludePages(true);
    response.setPagesOwnershipFilter('mine');
    response.setIncludeLateNavigationDiagnostics();
    response.setIncludeLateClickDiagnostics();
    sinon.stub(context, 'getTargetInfos').callsFake(async () => {
      browser.emit('targetdestroyed', target);
      assert.throws(() => context.getPageById(page.id), /No page found/);
      return new Map();
    });
    try {
      const result = await response.handle(context);
      assert.ok(result.structuredContent);
      const pages = Reflect.get(result.structuredContent, 'pages');
      assert.equal(
        Reflect.get(result.structuredContent, 'browserFailure'),
        undefined,
      );
      assert.equal(pages[0].id, page.id);
      assert.equal(pages[0].navigationDiagnostic, undefined);
      assert.equal(pages[0].clickDiagnostic, undefined);
    } finally {
      context.dispose();
    }
  });

  it('restores overrides after initialization disconnects and fails', async () => {
    const firstBrowser = createMockPuppeteerBrowser();
    const connection = createMockPuppeteerConnection();
    const replacement = createMockPuppeteerBrowser(connection);
    const resource = createTestTabOwnership('browser');
    resources.push(resource);
    const before = await resource.tabOwnership.sessionInfo();
    const pptrPage = createMockPuppeteerPage();
    const target = createMockPuppeteerTarget({page: pptrPage});
    replacement.targets.returns([target]);
    replacement.newPage.resolves(pptrPage);
    connection.send.withArgs('Target.getTargets').resolves({
      targetInfos: [target._getTargetInfo()],
    });
    const getBrowser = sinon.stub<[], Promise<Browser>>().resolves(replacement);
    getBrowser.onFirstCall().resolves(firstBrowser);
    const taskRunner = new TaskRunner();
    const context = McpContext.create(undefined, {
      getBrowser,
      taskRunner,
      tabOwnership: resource.tabOwnership,
      heapSnapshotManager: new HeapSnapshotManager(taskRunner),
      config: createMockServerConfig({performanceCrux: false}),
    });
    sinon.stub(McpPage.prototype, 'init').resolves();
    sinon.stub(McpPage.prototype, 'pptrPage').get(() => pptrPage);
    const started = Promise.withResolvers<void>();
    const initializing = Promise.withResolvers<McpPage[]>();
    sinon
      .stub(context, 'createPagesSnapshot')
      .callThrough()
      .onFirstCall()
      .callsFake(() => {
        started.resolve();
        return initializing.promise;
      });
    try {
      const first = context.ensureBrowser();
      await started.promise;
      firstBrowser.emit('disconnected', undefined);
      initializing.reject(new Error('initialization failed after disconnect'));
      await assert.rejects(first, /initialization failed after disconnect/);
      assert.throws(() => context.browser, /Not connected to a browser/);

      assert.strictEqual(await context.ensureBrowser(), replacement);
      assert.strictEqual(context.browser, replacement);
      const page = await context.newPage();
      assert.equal((await context.getPageOwnership(page.id)).state, 'self');
      assert.equal(
        (await resource.tabOwnership.sessionInfo()).sessionId,
        before.sessionId,
      );
      const session = createMockCDPSession();
      pptrPage.createCDPSession.resolves(session);
      const input: NetworkOverrideInput = {
        match: {url: 'https://fixture.test/reconnected'},
        action: {type: 'continue'},
      };
      const added = await context.addNetworkOverride(page.id, input);
      assert.equal(added.interceptionState, 'active');
      assert.equal(
        (await context.listNetworkOverrides(page.id)).rules[0]?.ruleId,
        added.ruleId,
      );
      assert.equal(
        (await context.removeNetworkOverride(page.id, added.ruleId)).removed,
        true,
      );
      await context.addNetworkOverride(page.id, input);
      assert.equal(
        (await context.clearNetworkOverrides(page.id)).removedRuleCount,
        1,
      );
    } finally {
      await context.disposeNetworkOverrides();
      context.dispose();
    }
  });

  it('passes network restrictions to the manager after real ownership authorization', async () => {
    const {context, pptrPage, init} = await setup({
      allowedUrlPattern: [],
    });
    const page = await context.newPage();
    await assert.rejects(
      context.listNetworkOverrides(page.id),
      /allowlist|blocklist/,
    );
    await assert.rejects(
      context.removeNetworkOverride(
        page.id,
        'e7bcad83-eebd-461a-8d0b-91f034228712',
      ),
      /allowlist|blocklist/,
    );
    await assert.rejects(
      context.clearNetworkOverrides(page.id),
      /allowlist|blocklist/,
    );
    init.resetHistory();
    await assert.rejects(
      context.addNetworkOverride(page.id, {
        match: {url: 'https://api.test/items'},
        action: {type: 'continue'},
      }),
      /allowlist|blocklist/,
    );
    sinon.assert.notCalled(init);
    sinon.assert.notCalled(pptrPage.createCDPSession);
    context.dispose();
  });

  it('grants only successfully returned newPage targets, never listed or selected targets', async () => {
    const {context, browser} = await setup();
    const listed = context.getSelectedMcpPage();
    await assert.rejects(
      context.listNetworkOverrides(listed.id),
      /TAB_UNOWNED/,
    );
    context.selectPage(listed);
    await assert.rejects(
      context.clearNetworkOverrides(listed.id),
      /TAB_UNOWNED/,
    );
    const created = await context.newPage();
    assert.equal(
      (await context.listNetworkOverrides(created.id)).interceptionState,
      'inactive',
    );
    const popupTarget = createMockPuppeteerTarget({targetId: 'popup'});
    popupTarget.type.returns(TargetType.PAGE);
    popupTarget.opener.returns(created.target);
    browser.emit('targetcreated', popupTarget);
    const popup = context.getPages().find(page => page.target === popupTarget);
    assert.ok(popup);
    await assert.rejects(context.listNetworkOverrides(popup.id), /TAB_UNOWNED/);
    context.dispose();
  });

  it('retains ownership of a created page when initialization fails', async () => {
    const {context, init} = await setup();
    const page = context.getSelectedMcpPage();
    init.rejects(new Error('Initialization failed'));
    await assert.rejects(context.newPage(), /Initialization failed/);
    assert.equal(
      (await context.listNetworkOverrides(page.id)).interceptionState,
      'inactive',
    );
    context.dispose();
  });

  it('waits for release before closing and removing the wrapper', async () => {
    const {context, browser, target} = await setup();
    const other = createMockPuppeteerTarget();
    other.type.returns(TargetType.PAGE);
    browser.targets.returns([target, other]);
    await context.createPagesSnapshot();
    const page = context.getSelectedMcpPage();
    await context.managePageOwnership(page.id, {
      action: 'adopt',
      confirm: true,
    });
    const pending = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const release = sinon
      .stub(NetworkOverrides.prototype, 'releasePage')
      .callsFake(() => {
        entered.resolve();
        return pending.promise;
      });
    const close = sinon.stub(page, 'close').resolves();
    const closing = context.closePage(page.id);
    await entered.promise;
    sinon.assert.calledOnceWithExactly(release, page);
    sinon.assert.notCalled(close);
    assert.equal(context.getPageById(page.id), page);
    pending.resolve();
    await closing;
    sinon.assert.calledOnceWithExactly(close);
    assert.throws(() => context.getPageById(page.id), /No page found/);
    context.dispose();
  });

  it('retries closing a page after release fails without restoring its grant', async () => {
    const {context, browser, target, pptrPage} = await setup();
    const other = createMockPuppeteerTarget();
    other.type.returns(TargetType.PAGE);
    browser.targets.returns([target, other]);
    const page = await context.newPage();
    const session = createMockCDPSession();
    pptrPage.createCDPSession.resolves(session);
    const input: NetworkOverrideInput = {
      match: {url: 'https://api.test/items'},
      action: {type: 'continue'},
    };
    await context.addNetworkOverride(page.id, input);
    const close = sinon.stub(page, 'close').resolves();
    session.send.resetHistory();
    session.send
      .withArgs('Fetch.disable')
      .rejects(new Error('disable rejected'));
    session.detach.rejects(new Error('detach rejected'));
    await assert.rejects(context.closePage(page.id), /cleanup_failed/);
    sinon.assert.notCalled(close);
    assert.equal(context.getPageById(page.id), page);
    sinon.assert.calledOnceWithExactly(session.send, 'Fetch.disable');
    sinon.assert.calledOnceWithExactly(session.detach);
    await assert.rejects(
      context.addNetworkOverride(page.id, input),
      /released/i,
    );
    await assert.rejects(context.clearNetworkOverrides(page.id), /released/i);

    session.send.withArgs('Fetch.disable').resolves({});
    const detaching = Promise.withResolvers<void>();
    const finishDetach = Promise.withResolvers<void>();
    session.detach.callsFake(async () => {
      detaching.resolve();
      await finishDetach.promise;
    });
    const retry = context.closePage(page.id);
    try {
      await detaching.promise;
      await settle();
      sinon.assert.notCalled(close);
      assert.equal(context.getPageById(page.id), page);
    } finally {
      finishDetach.resolve();
      await retry;
    }
    sinon.assert.calledTwice(session.send);
    sinon.assert.calledWithExactly(session.send.secondCall, 'Fetch.disable');
    sinon.assert.calledTwice(session.detach);
    sinon.assert.calledWithExactly(session.detach.secondCall);
    sinon.assert.calledOnceWithExactly(close);
    assert.throws(() => context.getPageById(page.id), /No page found/);
    context.dispose();
  });

  it('waits for pruning cleanup before disposing a live unselected wrapper', async () => {
    const {context, browser, target} = await setup();
    const other = createMockPuppeteerTarget();
    other.type.returns(TargetType.PAGE);
    browser.targets.returns([target, other]);
    await context.createPagesSnapshot();
    const page = context.getPages().find(page => page.target === other);
    assert.ok(page);
    const pending = Promise.withResolvers<void>();
    const release = sinon
      .stub(NetworkOverrides.prototype, 'releasePage')
      .returns(pending.promise);
    const dispose = sinon.spy(page, 'dispose');
    browser.targets.returns([target]);
    const snapshot = context.createPagesSnapshot();
    await settle();
    sinon.assert.calledOnceWithExactly(release, page);
    sinon.assert.notCalled(dispose);
    assert.equal(context.getPageById(page.id), page);
    pending.resolve();
    await snapshot;
    sinon.assert.calledOnce(dispose);
    context.dispose();
  });

  it('retains rules for a live selected orphan and revokes them when selection leaves it', async () => {
    const {context, browser, pptrPage} = await setup();
    const page = await context.newPage();
    const session = createMockCDPSession();
    pptrPage.createCDPSession.resolves(session);
    await context.addNetworkOverride(page.id, {
      match: {url: 'https://api.test/items'},
      action: {type: 'continue'},
    });
    browser.targets.returns([]);
    await context.createPagesSnapshot();
    sinon.assert.notCalled(session.detach);
    browser.targets.returns([page.target]);
    await context.createPagesSnapshot();
    assert.equal((await context.listNetworkOverrides(page.id)).rules.length, 1);
    browser.targets.returns([]);
    await context.createPagesSnapshot();
    const other = createMockPuppeteerTarget();
    other.type.returns(TargetType.PAGE);
    browser.emit('targetcreated', other);
    const replacement = context.getPages()[0];
    assert.ok(replacement);
    context.selectPage(replacement);
    await context.disposeNetworkOverrides();
    sinon.assert.calledOnceWithExactly(session.detach);
    context.dispose();
  });

  it('targetdestroyed releases both listed and selected orphan scopes immediately', async () => {
    const {context, browser, target} = await setup();
    const page = await context.newPage();
    browser.targets.returns([]);
    await context.createPagesSnapshot();
    const destroyed = sinon.stub(NetworkOverrides.prototype, 'targetDestroyed');
    browser.emit('targetdestroyed', target);
    sinon.assert.calledOnceWithExactly(destroyed, page);
    assert.equal(page.isClosed(), true);
    context.dispose();
  });

  it('starts cleanup before sync wrapper disposal and invalidates immediately on browser disconnect', async () => {
    const {context, browser} = await setup();
    const page = await context.newPage();
    const cleanup = sinon.spy(NetworkOverrides.prototype, 'dispose');
    const dispose = sinon.spy(page, 'dispose');
    browser.emit('disconnected', undefined);
    sinon.assert.calledOnce(cleanup);
    await assert.rejects(context.listNetworkOverrides(page.id), /disposed/i);
    context.dispose();
    sinon.assert.callOrder(cleanup, dispose);
    await context.disposeNetworkOverrides();
  });

  it('awaits network cleanup before onBrowserClosed resets live state', async () => {
    const {context, browser} = await setup();
    const page = await context.newPage();
    const cleanup = Promise.withResolvers<void>();
    const release = sinon
      .stub(context, 'disposeNetworkOverrides')
      .returns(cleanup.promise);
    const dispose = sinon.spy(page, 'dispose');
    const closing = context.onBrowserClosed();
    try {
      await settle();
      sinon.assert.calledOnceWithExactly(release);
      sinon.assert.notCalled(dispose);
      assert.strictEqual(context.browser, browser);
    } finally {
      cleanup.resolve();
      await closing;
    }
    sinon.assert.calledOnceWithExactly(dispose);
    assert.throws(() => context.browser, /Not connected/);
  });

  it('retains live state when onBrowserClosed cannot confirm network cleanup', async () => {
    const {context, browser} = await setup();
    const page = await context.newPage();
    const release = sinon
      .stub(context, 'disposeNetworkOverrides')
      .rejects(new Error('cleanup unconfirmed'));
    const dispose = sinon.spy(page, 'dispose');
    try {
      await assert.rejects(context.onBrowserClosed(), /cleanup unconfirmed/);
      sinon.assert.notCalled(dispose);
      assert.strictEqual(context.browser, browser);
    } finally {
      release.restore();
      await context.disposeNetworkOverrides();
      context.dispose();
    }
  });

  it('sync dispose starts the same retained cleanup before disposing page wrappers', async () => {
    const {context} = await setup();
    const page = await context.newPage();
    const cleanup = sinon.spy(NetworkOverrides.prototype, 'dispose');
    const dispose = sinon.stub(page, 'dispose').callsFake(() => {
      sinon.assert.calledOnceWithExactly(cleanup);
    });
    context.dispose();
    sinon.assert.called(dispose);
    const first = context.disposeNetworkOverrides();
    assert.equal(first, context.disposeNetworkOverrides());
    await first;
  });
});
const EXTENSION_CONTENT_SCRIPT_PATH = path.resolve(
  'tests/tools/fixtures/extension-content-script',
);

describe('McpContext ownership core', () => {
  async function fixture() {
    const resource = createTestTabOwnership('browser');
    const {store, session, registry, tabOwnership: ownership} = resource;
    const cdp = createMockPuppeteerConnection();
    const browser = createMockPuppeteerBrowser(cdp);
    browser.targets.returns([]);
    browser.browserContexts.returns([]);
    cdp.send.resolves({targetInfos: []});
    const heapSnapshotManager = new HeapSnapshotManager(new TaskRunner());
    const context = await createConnectedMcpContext(browser, {
      config: createMockServerConfig({performanceCrux: false}),
      tabOwnership: ownership,
      heapSnapshotManager,
    });
    const pptrPage = createMockPuppeteerPage();
    const target = createMockPuppeteerTarget({page: pptrPage, targetId: 'tab'});
    const page = createMockMcpPage({pptrPage, target});
    Object.defineProperty(page, 'id', {value: 1});
    const lookup = sinon.stub(context, 'getPageById');
    lookup.withArgs(page.id).returns(page);
    const other = createMockPuppeteerTarget({targetId: 'other'});
    cdp.send.resolves({
      targetInfos: [target._getTargetInfo(), other._getTargetInfo()],
    });
    return {
      store,
      session,
      registry,
      ownership,
      stateDir: path.join(resource.path, 'client-sessions'),
      browser,
      cdp,
      page,
      pptrPage,
      target,
      context,
      lookup,
      async [Symbol.asyncDispose]() {
        context.dispose();
        heapSnapshotManager.dispose();
        await resource[Symbol.asyncDispose]();
      },
    };
  }

  it('binds navigation evidence to the current owner revision and revokes it on ownership change', async () => {
    await using f = await fixture();
    await f.ownership.registerCreated('tab', async () => {});
    const first = await f.context.getNavigationOwnershipRevision(f.page.id);
    assert.ok(first);
    await f.context.getLateNavigationDiagnostic(f.page.id);
    sinon.assert.calledOnceWithExactly(f.page.readNavigationDiagnostic, first);
    await f.context.managePageOwnership(f.page.id, {
      action: 'release',
      confirm: true,
    });
    sinon.assert.calledOnce(f.page.invalidateNavigationDiagnostic);
    assert.equal(
      await f.context.getLateNavigationDiagnostic(f.page.id),
      undefined,
    );
    await f.context.managePageOwnership(f.page.id, {
      action: 'adopt',
      confirm: true,
    });
    const next = await f.context.getNavigationOwnershipRevision(f.page.id);
    assert.notEqual(next, first);
  });

  it('does not expose click after ownership transfer or disappearing target', async () => {
    await using f = await fixture();
    await f.ownership.registerCreated('tab', async () => {});
    const first = await f.context.getNavigationOwnershipRevision(f.page.id);
    assert.ok(first);
    await f.context.getLateClickDiagnostic(f.page.id);
    sinon.assert.calledOnceWithExactly(f.page.readClickDiagnostic, first);
    await f.context.managePageOwnership(f.page.id, {
      action: 'release',
      confirm: true,
    });
    sinon.assert.calledOnce(f.page.invalidateClickDiagnostic);
    assert.equal(await f.context.getLateClickDiagnostic(f.page.id), undefined);
    await f.context.managePageOwnership(f.page.id, {
      action: 'adopt',
      confirm: true,
    });
    const next = await f.context.getNavigationOwnershipRevision(f.page.id);
    assert.notEqual(next, first);
    f.page.readClickDiagnostic.resetHistory();
    f.cdp.send.resolves({targetInfos: []});
    assert.equal(await f.context.getLateClickDiagnostic(f.page.id), undefined);
    sinon.assert.notCalled(f.page.readClickDiagnostic);
  });

  it('omits retained click facts after its browser generation is cleared', async () => {
    await using f = await fixture();
    await f.ownership.registerCreated('tab', async () => {});
    await f.context.onBrowserClosed();
    assert.equal(await f.context.getLateClickDiagnostic(f.page.id), undefined);
    sinon.assert.notCalled(f.page.readClickDiagnostic);
    sinon.assert.calledOnce(f.page.invalidateClickDiagnostic);
  });

  it('uses real ownership for overrides on adopted targets and denies unowned targets', async () => {
    await using f = await fixture();
    const input: NetworkOverrideInput = {
      match: {url: 'https://api.test/items'},
      action: {type: 'fulfill', body: 'synthetic'},
    };
    const operations = [
      () => f.context.addNetworkOverride(f.page.id, input),
      () => f.context.listNetworkOverrides(f.page.id),
      () => f.context.removeNetworkOverride(f.page.id, 'unknown'),
      () => f.context.clearNetworkOverrides(f.page.id),
    ];
    for (const operation of operations) {
      await assert.rejects(operation(), {code: 'TAB_UNOWNED'});
    }
    sinon.assert.notCalled(f.page.init);
    sinon.assert.notCalled(f.pptrPage.createCDPSession);
    await f.context.managePageOwnership(f.page.id, {
      action: 'adopt',
      confirm: true,
    });
    assert.equal(
      (await f.context.listNetworkOverrides(f.page.id)).interceptionState,
      'inactive',
    );
    assert.equal(
      (await f.context.removeNetworkOverride(f.page.id, 'unknown')).removed,
      false,
    );
    await f.context.managePageOwnership(f.page.id, {
      action: 'release',
      confirm: true,
    });
    await assert.rejects(f.context.listNetworkOverrides(f.page.id), {
      code: 'TAB_UNOWNED',
    });
    await f.context.managePageOwnership(f.page.id, {
      action: 'adopt',
      confirm: true,
    });
    await assert.rejects(
      f.context.listNetworkOverrides(f.page.id),
      /released/i,
    );
  });

  it('allows overrides after session resume in a fresh context and denies a fresh foreign session', async () => {
    await using f = await fixture();
    await f.ownership.registerCreated('tab', async () => {});
    await f.session.bootstrap('omp', 'fixture-overrides');
    await f.context.disposeNetworkOverrides();
    f.context.dispose();
    await f.registry.close();
    await f.session.close();
    const session = new TabSession(f.store, f.stateDir);
    const registry = new TabRegistry(f.store, session);
    const context = await createConnectedMcpContext(f.browser, {
      config: createMockServerConfig({performanceCrux: false}),
      heapSnapshotManager: sinon.createStubInstance(HeapSnapshotManager),
      tabOwnership: new TabOwnershipContext(session, registry, 'browser'),
    });
    sinon.stub(context, 'getPageById').withArgs(f.page.id).returns(f.page);
    try {
      await assert.rejects(context.listNetworkOverrides(f.page.id), {
        code: 'TAB_OWNED_BY_OTHER',
      });
      for (const operation of [
        () =>
          context.addNetworkOverride(f.page.id, {
            match: {url: 'https://api.test/items'},
            action: {type: 'fulfill', body: 'foreign'},
          }),
        () => context.removeNetworkOverride(f.page.id, 'unknown'),
        () => context.clearNetworkOverrides(f.page.id),
      ]) {
        await assert.rejects(operation(), {code: 'TAB_OWNED_BY_OTHER'});
      }
      sinon.assert.notCalled(f.pptrPage.createCDPSession);
      await context.bootstrapTabSession('omp', 'fixture-overrides');
      assert.equal(
        (await context.listNetworkOverrides(f.page.id)).interceptionState,
        'inactive',
      );
      const cdp = createMockCDPSession();
      f.pptrPage.createCDPSession.resolves(cdp);
      await context.addNetworkOverride(f.page.id, {
        match: {url: 'https://api.test/items'},
        action: {type: 'fulfill', body: 'resumed'},
      });
      sinon.assert.calledWithExactly(
        cdp.send,
        'Fetch.enable',
        sinon.match.object,
      );
    } finally {
      await context.disposeNetworkOverrides();
      context.dispose();
      await registry.close();
      await session.close();
    }
  });

  for (const resume of [false, true]) {
    it(`blocks fresh override contexts during a pending offer after ${resume ? 'resume' : 'reconnect'}`, async () => {
      await using f = await fixture();
      await f.ownership.registerCreated('tab', async () => {});
      await f.session.bootstrap('omp', 'fixture-overrides');
      const offer = await f.context.managePageOwnership(f.page.id, {
        action: 'offer',
      });
      const original = await f.store.readTab({
        browserId: 'browser',
        targetId: 'tab',
      });
      await f.context.disposeNetworkOverrides();
      f.context.dispose();
      const session = resume ? new TabSession(f.store, f.stateDir) : f.session;
      const registry = resume ? new TabRegistry(f.store, session) : f.registry;
      if (resume) {
        await f.registry.close();
        await f.session.close();
        await session.bootstrap('omp', 'fixture-overrides');
      }
      const context = await createConnectedMcpContext(f.browser, {
        config: createMockServerConfig({performanceCrux: false}),
        heapSnapshotManager: sinon.createStubInstance(HeapSnapshotManager),
        tabOwnership: new TabOwnershipContext(session, registry, 'browser'),
      });
      sinon.stub(context, 'getPageById').withArgs(f.page.id).returns(f.page);
      const input: NetworkOverrideInput = {
        match: {url: 'https://api.test/items'},
        action: {type: 'fulfill', body: 'stale'},
      };
      const denied = {
        code: 'OWNERSHIP_BUSY',
        message: /pending transfer.*cancel/i,
      };
      try {
        await assert.rejects(context.listNetworkOverrides(f.page.id), denied);
        await assert.rejects(
          context.addNetworkOverride(f.page.id, input),
          denied,
        );
        await assert.rejects(
          context.removeNetworkOverride(f.page.id, 'unknown'),
          denied,
        );
        await assert.rejects(context.clearNetworkOverrides(f.page.id), denied);
        sinon.assert.notCalled(f.pptrPage.createCDPSession);
        assert.deepStrictEqual(
          await f.store.readTab({browserId: 'browser', targetId: 'tab'}),
          original,
        );
        await context.withOwnedPage(f.page.id, async () => {});
        for (const action of ['offer', 'release']) {
          const cleanup = sinon
            .stub(NetworkOverrides.prototype, 'releasePage')
            .rejects(new Error('cleanup failed'));
          await assert.rejects(
            context.managePageOwnership(
              f.page.id,
              action === 'offer'
                ? {action: 'offer'}
                : {action: 'release', confirm: true},
            ),
            /cleanup failed/,
          );
          cleanup.restore();
          await assert.rejects(
            context.addNetworkOverride(f.page.id, input),
            denied,
          );
          assert.deepStrictEqual(
            await f.store.readTab({browserId: 'browser', targetId: 'tab'}),
            original,
          );
        }
        const clock = sinon.stub(Date, 'now');
        assert.ok(offer.expiresAt);
        clock.returns(offer.expiresAt - 1);
        await assert.rejects(context.listNetworkOverrides(f.page.id), denied);
        clock.returns(offer.expiresAt);
        assert.equal(
          (await context.listNetworkOverrides(f.page.id)).interceptionState,
          'inactive',
        );
        clock.restore();
        await context.managePageOwnership(f.page.id, {action: 'cancel'});
        const cdp = createMockCDPSession();
        f.pptrPage.createCDPSession.resolves(cdp);
        await context.addNetworkOverride(f.page.id, input);
        sinon.assert.calledWithExactly(
          cdp.send,
          'Fetch.enable',
          sinon.match.object,
        );
      } finally {
        await context.disposeNetworkOverrides();
        context.dispose();
        if (resume) {
          await registry.close();
          await session.close();
        }
      }
    });
  }

  it('allows the owner to close a tab with a pending offer', async () => {
    await using f = await fixture();
    await f.ownership.registerCreated('tab', async () => {});
    await f.context.managePageOwnership(f.page.id, {action: 'offer'});
    await f.context.closePage(f.page.id);
    sinon.assert.calledOnceWithExactly(f.page.close);
    assert.equal(
      await f.store.readTab({browserId: 'browser', targetId: 'tab'}),
      undefined,
    );
  });

  it('holds the exclusive owner guard through terminal CDP dispatch before offering the tab', async () => {
    await using f = await fixture();
    await f.ownership.registerCreated('tab', async () => {});
    const session = createMockCDPSession();
    f.pptrPage.createCDPSession.resolves(session);
    const sending = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    session.send.withArgs('Fetch.fulfillRequest').callsFake(async () => {
      sending.resolve();
      await finish.promise;
      return {};
    });
    await f.context.addNetworkOverride(f.page.id, {
      match: {url: 'https://api.test/items'},
      action: {type: 'fulfill', body: 'synthetic'},
    });
    session.emit('Fetch.requestPaused', {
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
    });
    await sending.promise;
    const offer = f.context.managePageOwnership(f.page.id, {action: 'offer'});
    assert.equal(
      (await f.store.readTab({browserId: 'browser', targetId: 'tab'}))
        ?.transfer,
      undefined,
    );
    sinon.assert.notCalled(session.detach);
    finish.resolve();
    assert.ok((await offer).transferToken);
    sinon.assert.calledOnceWithExactly(session.detach);
    await f.context.managePageOwnership(f.page.id, {action: 'cancel'});
    await assert.rejects(
      f.context.listNetworkOverrides(f.page.id),
      /released/i,
    );
  });

  for (const action of ['offer', 'release']) {
    it(`retains ownership when network cleanup before ${action} fails`, async () => {
      await using f = await fixture();
      await f.ownership.registerCreated('tab', async () => {});
      const before = await f.store.readTab({
        browserId: 'browser',
        targetId: 'tab',
      });
      const cleanup = sinon
        .stub(NetworkOverrides.prototype, 'releasePage')
        .rejects(new Error('cleanup failed'));
      await assert.rejects(
        f.context.managePageOwnership(
          f.page.id,
          action === 'offer'
            ? {action: 'offer'}
            : {action: 'release', confirm: true},
        ),
        /cleanup failed/,
      );
      sinon.assert.calledOnceWithExactly(cleanup, f.page);
      assert.deepStrictEqual(
        await f.store.readTab({browserId: 'browser', targetId: 'tab'}),
        before,
      );
    });
  }

  it('presents live ownership as self, other or unowned without adopting tabs', async () => {
    await using f = await fixture();
    assert.deepStrictEqual(await f.context.getPageOwnership(f.page.id), {
      state: 'unowned',
      canClose: false,
    });
    await f.ownership.registerCreated('tab', async () => {});
    const {sessionId} = await f.session.info();
    assert.deepStrictEqual(await f.context.getPageOwnership(f.page.id), {
      state: 'self',
      ownerSessionId: sessionId,
      canClose: true,
    });
    await f.store.writeTab({
      version: 1,
      browserId: 'browser',
      targetId: 'tab',
      ownerSessionId: 'other-session',
      revision: crypto.randomUUID(),
      createdAt: 0,
      updatedAt: 0,
    });
    assert.deepStrictEqual(await f.context.getPageOwnership(f.page.id), {
      state: 'other',
      ownerSessionId: 'other-session',
      canClose: false,
    });
    sinon.assert.notCalled(f.pptrPage.close);
  });

  it('presents ownership failures as unknown and fails closed', async () => {
    await using f = await fixture();
    const lookup = sinon.stub(f.ownership, 'getOwnership');
    lookup.rejects(new OwnershipError('BROWSER_ID_UNAVAILABLE'));
    assert.deepStrictEqual(await f.context.getPageOwnership(f.page.id), {
      state: 'unknown',
      canClose: false,
      errorCode: 'BROWSER_ID_UNAVAILABLE',
    });
    lookup.rejects(new Error('private filesystem detail'));
    assert.deepStrictEqual(await f.context.getPageOwnership(f.page.id), {
      state: 'unknown',
      canClose: false,
      errorCode: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
  });

  it('rejects unowned and foreign tabs before invoking close', async () => {
    await using f = await fixture();
    await assert.rejects(f.context.closePage(f.page.id), {code: 'TAB_UNOWNED'});
    await f.store.writeTab({
      version: 1,
      browserId: 'browser',
      targetId: 'tab',
      ownerSessionId: 'other-session',
      revision: crypto.randomUUID(),
      createdAt: 0,
      updatedAt: 0,
    });
    await assert.rejects(f.context.closePage(f.page.id), {
      code: 'TAB_OWNED_BY_OTHER',
    });
    sinon.assert.notCalled(f.pptrPage.close);
  });

  it('closes an owned target and forgets it only after CDP success', async () => {
    await using f = await fixture();
    await f.ownership.registerCreated('tab', async () => {});
    f.pptrPage.close.rejects(new Error('CDP failed'));
    await assert.rejects(f.context.closePage(f.page.id), /CDP failed/);
    assert.equal((await f.ownership.getOwnership('tab')).state, 'owned');
    f.pptrPage.close.resolves();
    await f.context.closePage(f.page.id);
    sinon.assert.calledWithExactly(f.pptrPage.close.firstCall, {
      runBeforeUnload: false,
    });
    sinon.assert.calledWithExactly(f.pptrPage.close.secondCall, {
      runBeforeUnload: false,
    });
    assert.deepEqual(await f.ownership.getOwnership('tab'), {state: 'unowned'});
  });

  const cookie: Cookie = {
    name: 'solution429',
    value: 'SYNTHETIC_COOKIE_SECRET',
    domain: 'api.example.test',
    path: '/',
    secure: true,
    httpOnly: true,
    session: true,
    expires: -1,
    size: 12,
  };
  const cookieInput = {pageId: 1, domain: cookie.domain};

  function cookieStore() {
    const store = Object.assign(sinon.createStubInstance(BrowserContext), {
      cookies: sinon.stub<[], Promise<Cookie[]>>().resolves([cookie]),
    });
    store.deleteCookie.resolves();
    return store;
  }

  it('uses the explicit owned context rather than the selected context with routing off', async () => {
    await using f = await fixture();
    await f.ownership.registerCreated('tab', async () => {});
    const store = cookieStore();
    f.pptrPage.browserContext.returns(store);
    const selected = sinon.spy(f.context, 'getSelectedMcpPage');
    const result = await f.context.listCookies(cookieInput);
    assert.equal(result.count, 1);
    assert.ok(!JSON.stringify(result).includes(cookie.value));
    store.cookies.onThirdCall().resolves([]);
    assert.deepEqual(
      await f.context.deleteCookies({
        ...cookieInput,
        selection: {kind: 'one', name: cookie.name},
      }),
      {status: 'deleted', matched: 1, remaining: 0},
    );
    sinon.assert.calledOnceWithExactly(store.deleteCookie, cookie);
    sinon.assert.notCalled(selected);
    sinon.assert.calledTwice(f.pptrPage.browserContext);
  });

  it('denies foreign, unowned, closed, stale or missing page before cookie access', async () => {
    await using f = await fixture();
    const store = cookieStore();
    f.pptrPage.browserContext.returns(store);
    const remove = () =>
      f.context.deleteCookies({
        ...cookieInput,
        selection: {kind: 'one', name: cookie.name},
      });
    const operations = [() => f.context.listCookies(cookieInput), remove];
    for (const operation of operations) {
      await assert.rejects(operation, /TAB_UNOWNED/);
    }
    await f.store.writeTab({
      version: 1,
      browserId: 'browser',
      targetId: 'tab',
      ownerSessionId: 'other-session',
      revision: crypto.randomUUID(),
      createdAt: 0,
      updatedAt: 0,
    });
    for (const operation of operations) {
      await assert.rejects(operation, /TAB_OWNED_BY_OTHER/);
    }
    await f.store.deleteTab({browserId: 'browser', targetId: 'tab'});
    await f.ownership.registerCreated('tab', async () => {});
    f.cdp.send.resolves({targetInfos: []});
    for (const operation of operations) {
      await assert.rejects(operation, /TAB_NOT_FOUND/);
    }
    f.cdp.send.resolves({targetInfos: [f.target._getTargetInfo()]});
    f.pptrPage.isClosed.returns(true);
    for (const operation of operations) {
      await assert.rejects(operation, /TAB_NOT_FOUND/);
    }
    f.pptrPage.isClosed.returns(false);
    f.lookup.withArgs(1).throws(new Error('No page found'));
    for (const operation of operations) {
      await assert.rejects(operation, /No page found/);
    }
    sinon.assert.notCalled(store.cookies);
    sinon.assert.notCalled(store.deleteCookie);
  });

  for (const lost of ['target', 'connection', 'abort']) {
    it(`does not write when ${lost} changes during cookie read`, async () => {
      await using f = await fixture();
      await f.ownership.registerCreated('tab', async () => {});
      const store = cookieStore();
      f.pptrPage.browserContext.returns(store);
      const controller = new AbortController();
      store.cookies.callsFake(async () => {
        if (lost === 'target') {
          f.cdp.send.resolves({targetInfos: []});
        } else if (lost === 'connection') {
          Object.defineProperty(f.browser, 'connected', {get: () => false});
          f.browser.emit('disconnected', undefined);
        } else {
          controller.abort();
        }
        return [cookie];
      });
      await assert.rejects(
        f.context.deleteCookies(
          {...cookieInput, selection: {kind: 'one', name: cookie.name}},
          controller.signal,
        ),
      );
      sinon.assert.notCalled(store.deleteCookie);
    });
  }

  it('holds ownership until write settles after cancellation', async () => {
    await using f = await fixture();
    await f.ownership.registerCreated('tab', async () => {});
    const store = cookieStore();
    f.pptrPage.browserContext.returns(store);
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    store.deleteCookie.callsFake(async () => {
      started.resolve();
      await finished.promise;
    });
    store.cookies.onSecondCall().resolves([]);
    const controller = new AbortController();
    const pending = f.context.deleteCookies(
      {...cookieInput, selection: {kind: 'one', name: cookie.name}},
      controller.signal,
    );
    await started.promise;
    controller.abort();
    let released = false;
    const release = f.context
      .managePageOwnership(1, {action: 'release', confirm: true})
      .then(() => {
        released = true;
      });
    try {
      await settle();
      assert.equal(released, false);
    } finally {
      finished.resolve();
      await pending;
      await release;
    }
    assert.equal(released, true);
    sinon.assert.calledOnceWithExactly(store.deleteCookie, cookie);
  });

  it('requires a live exact target before an owned effect and preserves the last visible page', async () => {
    await using f = await fixture();
    await f.ownership.registerCreated('tab', async () => {});
    f.cdp.send.resolves({targetInfos: []});
    const effect = sinon.stub().resolves();
    await assert.rejects(f.context.withOwnedPage(f.page.id, effect), {
      code: 'TAB_NOT_FOUND',
    });
    sinon.assert.notCalled(effect);
    f.cdp.send.resolves({targetInfos: [f.target._getTargetInfo()]});
    await assert.rejects(
      f.context.closePage(f.page.id),
      /The last open page cannot be closed/,
    );
    sinon.assert.notCalled(f.pptrPage.close);
  });

  it('keeps the page map after close fails and keeps reading pages when cleanup fails', async () => {
    await using f = await fixture();
    f.lookup.restore();
    f.browser.targets.returns([f.target]);
    f.target.type.returns(TargetType.PAGE);
    sinon.stub(McpPage.prototype, 'init').resolves();
    sinon.stub(McpPage.prototype, 'updateTimeouts');
    await f.ownership.registerCreated('tab', async () => {});
    sinon
      .stub(f.ownership, 'reconcile')
      .rejects(new Error('cleanup unavailable'));
    const pages = await f.context.createPagesSnapshot();
    assert.equal(pages.length, 1);
    const page = pages[0];
    f.pptrPage.close.rejects(new Error('close failed'));
    await assert.rejects(f.context.closePage(page.id), /close failed/);
    assert.deepEqual(f.context.getPages(), [page]);
    assert.equal((await f.ownership.getOwnership('tab')).state, 'owned');
  });

  it('reuses the live initialized page after a failed close without losing selection or ownership', async () => {
    await using f = await fixture();
    f.lookup.restore();
    f.pptrPage.isClosed.returns(false);
    f.browser.targets.returns([f.target]);
    f.target.type.returns(TargetType.PAGE);
    await f.ownership.registerCreated('tab', async () => {});
    const owner = await f.ownership.getOwnership('tab');
    const [page] = await f.context.createPagesSnapshot();
    f.pptrPage.close.rejects(new Error('CDP close failed'));

    await assert.rejects(f.context.closePage(page.id), /CDP close failed/);
    const [retained] = await f.context.createPagesSnapshot();
    assert.strictEqual(retained, page);
    await retained.init();
    assert.equal(retained.isClosed(), false);
    assert.strictEqual(f.context.getSelectedMcpPage(), page);
    assert.equal(f.context.getSelectedPageFallback(), undefined);
    await retained.emulate({viewport: {width: 800, height: 600}});
    sinon.assert.calledOnceWithExactly(f.pptrPage.setViewport, {
      width: 800,
      height: 600,
      deviceScaleFactor: 1,
      isMobile: false,
      hasTouch: false,
      isLandscape: false,
    });
    sinon.assert.calledOnceWithExactly(f.pptrPage.close, {
      runBeforeUnload: false,
    });
    assert.deepStrictEqual(await f.ownership.getOwnership('tab'), owner);
  });

  it('holds the session scope from before CDP creation until a late target settles during shutdown', async () => {
    await using f = await fixture();
    const info = await f.ownership.bootstrap('omp', 'fixture-drain');
    const entered = Promise.withResolvers<void>();
    const created =
      Promise.withResolvers<ReturnType<typeof createMockPuppeteerPage>>();
    f.browser.newPage.callsFake(() => {
      entered.resolve();
      return created.promise;
    });
    const operation = f.context.newPage(true);
    await entered.promise;
    await assert.rejects(f.ownership.bootstrap('omp', 'fixture-drain'), {
      code: 'OWNERSHIP_BUSY',
    });
    const drain = f.registry.close();
    const contender = new TabSession(f.store, f.stateDir);
    try {
      await assert.rejects(contender.bootstrap('omp', 'fixture-drain'), {
        code: 'SESSION_IN_USE',
      });
      created.resolve(f.pptrPage);
      await assert.rejects(operation, /tab/);
      await drain;
      sinon.assert.notCalled(f.pptrPage.close);
      await f.session.close();
      assert.equal(
        (await contender.bootstrap('omp', 'fixture-drain')).sessionId,
        info.sessionId,
      );
    } finally {
      created.resolve(f.pptrPage);
      await operation.catch(() => {});
      await contender.close();
    }
  });

  it('records a created target before initialization', async () => {
    await using f = await fixture();
    f.browser.newPage.resolves(f.pptrPage);
    f.browser.targets.returns([f.target]);
    f.target.type.returns(TargetType.PAGE);
    sinon.stub(McpPage.prototype, 'init').callsFake(async function (
      this: McpPage,
    ) {
      assert.equal(
        (await f.ownership.getOwnership(this.targetId)).state,
        'owned',
      );
    });
    sinon.stub(McpPage.prototype, 'updateTimeouts');
    const created = await f.context.newPage(true);
    sinon.assert.calledOnceWithExactly(f.browser.newPage, {background: true});
    assert.equal(
      (await f.ownership.getOwnership(created.targetId)).state,
      'owned',
    );
  });
});

describe('McpContext', () => {
  describe('openBackgroundPopup', () => {
    const server = serverHooks();

    async function capture(source: McpPage, url: string): Promise<string> {
      await source.pptrPage.setContent(
        `<button onclick="window.open(${JSON.stringify(url).replaceAll('"', '&quot;')}, '_blank')">Preview</button>`,
      );
      source.textSnapshot = await TextSnapshot.create(source);
      const button = [...source.textSnapshot.idToNode.values()].find(
        node => node.role === 'button',
      );
      assert.ok(button);
      return await source.capturePopupClick(button.id);
    }

    it('uses the actual isolated source context without selecting or owning the destination', async () => {
      server.addHtmlRoute('/source', '<h1>Source</h1>');
      server.addHtmlRoute('/preview', '<h1>Preview</h1>');
      await withMcpContext(async (_response, context) => {
        const browserContext = await context.browser.createBrowserContext();
        const sourcePage = await browserContext.newPage({background: true});
        await sourcePage.goto(server.getRoute('/source'));
        await context.createPagesSnapshot();
        const source = context
          .getPages()
          .find(page => page.target === sourcePage.target());
        assert.ok(source);
        await context.managePageOwnership(source.id, {
          action: 'adopt',
          confirm: true,
        });
        await source.init({emulateFocus: false});
        context.selectPage(source);
        const create = sinon.spy(browserContext, 'newPage');
        const defaultCreate = sinon.spy(context.browser, 'newPage');
        const select = sinon.spy(context, 'selectPage');
        const id = await context.withOwnedPage(source.id, async () => {
          const url = await capture(source, server.getRoute('/preview'));
          const id = await context.openBackgroundPopup(
            source.id,
            url,
            server.getRoute('/preview'),
          );
          await assert.rejects(
            context.openBackgroundPopup(
              source.id,
              url,
              server.getRoute('/preview'),
            ),
            /No matching live source document/i,
          );
          return id;
        });
        const popup = context.getPageById(id);
        sinon.assert.calledOnceWithExactly(create, {background: true});
        sinon.assert.notCalled(defaultCreate);
        sinon.assert.notCalled(select);
        assert.equal(popup.target.browserContext(), browserContext);
        assert.equal(context.getSelectedMcpPage(), source);
        assert.equal((await context.getPageOwnership(id)).state, 'unowned');
        assert.equal((await context.getPageOwnership(source.id)).state, 'self');
        await browserContext.close();
      });
    });

    it('sends no GET when another client adopts the created blank before navigation', async () => {
      let requests = 0;
      server.addHtmlRoute('/source', '<h1>Source</h1>');
      server.addRoute('/preview?token=secret', (_req, res) => {
        requests++;
        res.end('Unexpected preview navigation');
      });
      await withBrowser(async browser => {
        await using owned = createTestTabOwnership('popup-adoption');
        const foreignStore = new OwnershipStore(owned.path);
        const foreignSession = new TabSession(
          foreignStore,
          path.join(owned.path, 'client-sessions'),
        );
        const foreignRegistry = new TabRegistry(foreignStore, foreignSession);
        const foreign = new TabOwnershipContext(
          foreignSession,
          foreignRegistry,
          'popup-adoption',
        );
        const context = await createConnectedMcpContext(browser, {
          config: createMockServerConfig({performanceCrux: false}),
          tabOwnership: owned.tabOwnership,
          heapSnapshotManager: sinon.createStubInstance(HeapSnapshotManager),
        });
        try {
          const source = context.getSelectedMcpPage();
          await source.pptrPage.goto(server.getRoute('/source'));
          await context.managePageOwnership(source.id, {
            action: 'adopt',
            confirm: true,
          });
          const browserContext = source.pptrPage.browserContext();
          const newPage = browserContext.newPage.bind(browserContext);
          let popup: Page | undefined;
          let popupId: number | undefined;
          let navigate: sinon.SinonSpy | undefined;
          const create = sinon
            .stub(browserContext, 'newPage')
            .callsFake(async options => {
              const created = await newPage(options);
              popup = created;
              navigate = sinon.spy(created, 'goto');
              await context.createPagesSnapshot();
              const tracked = context
                .getPages()
                .find(page => page.target === created.target());
              assert.ok(tracked);
              popupId = tracked.id;
              await foreign.manage(tracked.targetId, {
                action: 'adopt',
                confirm: true,
              });
              return created;
            });
          await context.withOwnedPage(source.id, async () => {
            const captured = await capture(
              source,
              `${server.baseUrl}/preview?token=secret`,
            );
            await assert.rejects(
              context.openBackgroundPopup(
                source.id,
                captured,
                `${server.baseUrl}/preview`,
              ),
              error => {
                assert.ok(error instanceof Error);
                assert.match(error.message, /uncertain/i);
                assert.equal(error.message.includes('secret'), false);
                assert.equal(
                  error.message.includes(foreignSession.sessionId),
                  false,
                );
                assert.ok(error.cause instanceof OwnershipError);
                assert.equal(error.cause.code, 'TAB_OWNED_BY_OTHER');
                return true;
              },
            );
          });
          assert.ok(popup);
          assert.ok(popupId !== undefined);
          assert.ok(navigate);
          sinon.assert.calledOnceWithExactly(create, {background: true});
          sinon.assert.notCalled(navigate);
          assert.equal(requests, 0);
          assert.equal(popup.url(), 'about:blank');
          assert.equal(popup.isClosed(), false);
          assert.deepEqual(await context.getPageOwnership(popupId), {
            state: 'other',
            ownerSessionId: foreignSession.sessionId,
            canClose: false,
          });
          assert.equal(context.getSelectedMcpPage(), source);
          assert.equal(
            (await context.getPageOwnership(source.id)).state,
            'self',
          );
        } finally {
          await context.disposeNetworkOverrides();
          context.dispose();
          await foreignRegistry.close();
          await foreignSession.close();
        }
      });
    });

    it('rejects initial destinations and credentials before creating a target', async () => {
      server.addHtmlRoute('/source', '<h1>Source</h1>');
      await withMcpContext(async (_response, context) => {
        const source = context.getSelectedMcpPage();
        await source.pptrPage.goto(server.getRoute('/source'));
        const create = sinon.spy(source.pptrPage.browserContext(), 'newPage');
        const expected = 'https://preview.test/new';
        for (const destination of [
          'https://other.test/new?token=secret',
          'https://preview.test/other?token=secret',
          'https://preview.test:444/new?token=secret',
          'https://user:password@preview.test/new?token=secret',
          'javascript:alert("secret")',
          'data:text/html,secret',
        ]) {
          await context.withOwnedPage(source.id, async () => {
            const url = await capture(source, destination);
            await assert.rejects(
              context.openBackgroundPopup(source.id, url, expected),
              error => {
                assert.ok(error instanceof Error);
                assert.equal(/secret|password/.test(error.message), false);
                return true;
              },
            );
          });
        }
        sinon.assert.notCalled(create);
      });
    });

    it('requires the existing ownership scope and a capture from the live source document', async () => {
      server.addHtmlRoute('/source', '<h1>Source</h1>');
      server.addHtmlRoute('/preview', '<h1>Preview</h1>');
      await withMcpContext(async (_response, context) => {
        const source = context.getSelectedMcpPage();
        await source.pptrPage.goto(server.getRoute('/source'));
        const expected = server.getRoute('/preview');
        const create = sinon.spy(source.pptrPage.browserContext(), 'newPage');
        const captured = await capture(source, expected);
        await assert.rejects(
          context.openBackgroundPopup(source.id, captured, expected),
          /ownership/i,
        );
        await context.withOwnedPage(source.id, async () => {
          await assert.rejects(
            context.openBackgroundPopup(
              source.id,
              `${captured}?forged=1`,
              expected,
            ),
            /No matching live source document/i,
          );
        });
        await context.withOwnedPage(source.id, async () => {
          const url = await capture(source, expected);
          await source.pptrPage.reload();
          await assert.rejects(
            context.openBackgroundPopup(source.id, url, expected),
            /source document|uncertain/i,
          );
        });
        sinon.assert.notCalled(create);
      });
    });

    it('does not navigate a late blank target after the source document changes', async () => {
      server.addHtmlRoute('/source', '<h1>Source</h1>');
      server.addHtmlRoute('/preview', '<h1>Preview</h1>');
      await withMcpContext(async (_response, context) => {
        const source = context.getSelectedMcpPage();
        await source.pptrPage.goto(server.getRoute('/source'));
        const browserContext = source.pptrPage.browserContext();
        const newPage = browserContext.newPage.bind(browserContext);
        let goto: sinon.SinonSpy | undefined;
        sinon.stub(browserContext, 'newPage').callsFake(async options => {
          const page = await newPage(options);
          goto = sinon.spy(page, 'goto');
          await source.pptrPage.reload();
          return page;
        });
        await context.withOwnedPage(source.id, async () => {
          const url = await capture(source, server.getRoute('/preview'));
          await assert.rejects(
            context.openBackgroundPopup(
              source.id,
              url,
              server.getRoute('/preview'),
            ),
            /source document|uncertain/i,
          );
        });
        assert.ok(goto);
        sinon.assert.notCalled(goto);
      });
    });

    it('preserves the target and navigation cause without retrying', async () => {
      server.addHtmlRoute('/source', '<h1>Source</h1>');
      server.addHtmlRoute('/preview', '<h1>Preview</h1>');
      await withMcpContext(async (_response, context) => {
        const source = context.getSelectedMcpPage();
        await source.pptrPage.goto(server.getRoute('/source'));
        const browserContext = source.pptrPage.browserContext();
        const newPage = browserContext.newPage.bind(browserContext);
        let popup: Page | undefined;
        let navigate: sinon.SinonStub | undefined;
        let close: sinon.SinonSpy | undefined;
        const failure = new Error(
          'Navigation failed: net::ERR_CONNECTION_REFUSED',
        );
        sinon.stub(browserContext, 'newPage').callsFake(async options => {
          popup = await newPage(options);
          navigate = sinon.stub(popup, 'goto').rejects(failure);
          close = sinon.spy(popup, 'close');
          return popup;
        });
        await context.withOwnedPage(source.id, async () => {
          const url = await capture(
            source,
            `${server.getRoute('/preview')}?token=secret`,
          );
          await assert.rejects(
            context.openBackgroundPopup(
              source.id,
              url,
              server.getRoute('/preview'),
            ),
            error => {
              assert.ok(error instanceof Error);
              assert.match(error.message, /uncertain.*page \d+/i);
              assert.equal(/secret|password/.test(error.message), false);
              assert.equal(error.cause, failure);
              return true;
            },
          );
        });
        assert.ok(popup);
        assert.ok(navigate);
        assert.ok(close);
        sinon.assert.calledOnce(navigate);
        sinon.assert.notCalled(close);
        assert.equal(popup.isClosed(), false);
        const target = popup.target();
        const tracked = context.getPages().find(page => page.target === target);
        assert.ok(tracked);
        assert.equal(
          (await context.getPageOwnership(tracked.id)).state,
          'unowned',
        );
        assert.equal(context.getSelectedMcpPage(), source);
      });
    });

    it('retains browser redirect blocking instead of trusting the final landing', async () => {
      let landingRequests = 0;
      server.addHtmlRoute('/source', '<h1>Source</h1>');
      server.addRoute('/preview', (_req, res) => {
        res.writeHead(302, {Location: '/blocked'});
        res.end();
      });
      server.addRoute('/blocked', (_req, res) => {
        landingRequests++;
        res.end('Must be blocked');
      });
      await withMcpContext(
        async (_response, context) => {
          const source = context.getSelectedMcpPage();
          await source.pptrPage.goto(server.getRoute('/source'));
          await context.withOwnedPage(source.id, async () => {
            const url = await capture(source, server.getRoute('/preview'));
            await assert.rejects(
              context.openBackgroundPopup(
                source.id,
                url,
                server.getRoute('/preview'),
              ),
              /uncertain/i,
            );
          });
          assert.equal(landingRequests, 0);
          const popup = context.getPages().find(page => page !== source);
          assert.ok(popup);
          assert.equal(
            (await context.getPageOwnership(popup.id)).state,
            'unowned',
          );
        },
        {blockedUrlPattern: [`${server.baseUrl}/blocked`]},
      );
    });

    it('rejects an initially blocked or non-allowlisted destination before target creation', async () => {
      server.addHtmlRoute('/source', '<h1>Source</h1>');
      server.addHtmlRoute('/preview', '<h1>Preview</h1>');
      for (const policy of [
        {blockedUrlPattern: [server.getRoute('/preview')]},
        {allowedUrlPattern: [server.getRoute('/source')]},
      ]) {
        await withMcpContext(async (_response, context) => {
          const source = context.getSelectedMcpPage();
          await source.pptrPage.goto(server.getRoute('/source'));
          const create = sinon.spy(source.pptrPage.browserContext(), 'newPage');
          try {
            await context.withOwnedPage(source.id, async () => {
              const url = await capture(source, server.getRoute('/preview'));
              await assert.rejects(
                context.openBackgroundPopup(
                  source.id,
                  url,
                  server.getRoute('/preview'),
                ),
                /server URL policy/i,
              );
            });
            sinon.assert.notCalled(create);
          } finally {
            create.restore();
          }
        }, policy);
      }
    });

    it('does not navigate a late target after the source closes', async () => {
      server.addHtmlRoute('/source', '<h1>Source</h1>');
      server.addHtmlRoute('/preview', '<h1>Preview</h1>');
      await withMcpContext(async (_response, context) => {
        const source = context.getSelectedMcpPage();
        await source.pptrPage.goto(server.getRoute('/source'));
        const browserContext = source.pptrPage.browserContext();
        const newPage = browserContext.newPage.bind(browserContext);
        let navigate: sinon.SinonSpy | undefined;
        sinon.stub(browserContext, 'newPage').callsFake(async options => {
          const page = await newPage(options);
          navigate = sinon.spy(page, 'goto');
          await source.pptrPage.close();
          return page;
        });
        await context.withOwnedPage(source.id, async () => {
          const url = await capture(source, server.getRoute('/preview'));
          await assert.rejects(
            context.openBackgroundPopup(
              source.id,
              url,
              server.getRoute('/preview'),
            ),
            /uncertain/i,
          );
        });
        assert.ok(navigate);
        sinon.assert.notCalled(navigate);
      });
    });
  });

  it('preserves real focus during page listing and automatic fallback', async () => {
    const focusStates: boolean[] = [];
    await withMcpContext(async (_response, context) => {
      const initialPage = context.getSelectedMcpPage().pptrPage;
      const fallbackPage = await context.browser.newPage();
      const foregroundPage = await context.browser.newPage();
      await foregroundPage.bringToFront();

      focusStates.push(await initialPage.evaluate(() => document.hasFocus()));
      await context.createPagesSnapshot();
      focusStates.push(await initialPage.evaluate(() => document.hasFocus()));

      await initialPage.close();
      await context.createPagesSnapshot();
      assert.strictEqual(context.getSelectedMcpPage().pptrPage, fallbackPage);
      focusStates.push(await fallbackPage.evaluate(() => document.hasFocus()));

      const createdPage = await context.newPage(true);
      focusStates.push(
        await createdPage.pptrPage.evaluate(() => document.hasFocus()),
        await fallbackPage.evaluate(() => document.hasFocus()),
      );
    });
    assert.deepStrictEqual(focusStates, [false, false, false, true, false]);
  });

  it('keeps ownership of its exact target after failed navigation', async () => {
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage(true);
      await assert.rejects(page.pptrPage.goto('http://127.0.0.1:1'));
      const effect = sinon.stub().resolves();
      await context.withOwnedPage(page.id, effect);
      sinon.assert.calledOnceWithExactly(effect);
    });
  });

  it('preserves the last visible page across concurrent closes from two contexts', async () => {
    await withBrowser(async (browser, initialPage) => {
      await using ownership = createTestTabOwnership('shared-browser');
      const secondSession = new TabSession(new OwnershipStore(ownership.path));
      const secondRegistry = new TabRegistry(
        new OwnershipStore(ownership.path),
        secondSession,
      );
      const manager = new HeapSnapshotManager(new TaskRunner());
      const options = {
        config: createMockServerConfig({performanceCrux: false}),
        heapSnapshotManager: manager,
      };
      const first = await createConnectedMcpContext(
        browser,
        {...options, tabOwnership: ownership.tabOwnership},
        Locator,
      );
      const second = await createConnectedMcpContext(
        browser,
        {
          ...options,
          tabOwnership: new TabOwnershipContext(
            secondSession,
            secondRegistry,
            'shared-browser',
          ),
        },
        Locator,
      );
      try {
        const pageA = await first.newPage(true);
        const pageB = await second.newPage(true);
        await initialPage.close();
        const results = await Promise.allSettled([
          first.closePage(pageA.id),
          second.closePage(pageB.id),
        ]);
        assert.equal(
          results.filter(result => result.status === 'fulfilled').length,
          1,
        );
        const failures = results.filter(result => result.status === 'rejected');
        assert.equal(failures.length, 1);
        assert.match(
          String(failures[0].reason),
          /The last open page cannot be closed/,
        );
        assert.equal((await browser.pages()).length, 1);
      } finally {
        first.dispose();
        second.dispose();
        manager.dispose();
        await secondRegistry.close();
        await secondSession.close();
      }
    });
  });

  function createPageTarget() {
    const page = createMockPuppeteerPage();
    page.emulateFocusedPage.resolves();
    const target = createMockPuppeteerTarget({page});
    target.type.returns(TargetType.PAGE);
    return {page, target};
  }

  async function createMockContext(options?: {
    browser?: sinon.SinonStubbedInstance<Browser>;
    config?: ServerConfig;
    heapSnapshotManager?: HeapSnapshotManager;
    targets?: Target[];
  }) {
    const browser = options?.browser ?? createMockPuppeteerBrowser();
    const defaultTarget = createMockPuppeteerTarget();
    browser.targets.returns(options?.targets ?? [defaultTarget]);
    return await createConnectedMcpContext(
      browser,
      {
        config: options?.config ?? createMockServerConfig(),
        heapSnapshotManager:
          options?.heapSnapshotManager ??
          new HeapSnapshotManager(new TaskRunner()),
      },
      Locator,
    );
  }

  describe('getServiceWorkerConsoleData', () => {
    it('resolves the service worker ID to the collector extension ID', async () => {
      const browser = createMockPuppeteerBrowser();
      browser.targets.returns([]);
      const context = await createConnectedMcpContext(
        browser,
        {
          config: createMockServerConfig({
            performanceCrux: false,
          }),
          heapSnapshotManager: new HeapSnapshotManager(new TaskRunner()),
        },
        Locator,
      );
      const worker = createMockMcpWorker({
        id: 'sw-3',
        url: 'chrome-extension://extension-id/background.js',
      });
      const getWorkerById = sinon
        .stub(context, 'getWorkerById')
        .returns(worker);
      const messages = [
        Object.assign(
          new UncaughtError(
            {
              exceptionId: 1,
              text: 'Service worker error',
              lineNumber: 0,
              columnNumber: 0,
            },
            'extension-id',
          ),
          {[stableIdSymbol]: 1},
        ),
      ];
      const getData = sinon
        .stub(ExtensionItemStore.prototype, 'getData')
        .returns(messages);

      const result = context.getServiceWorkerConsoleData('sw-3');

      sinon.assert.calledOnceWithExactly(getWorkerById, 'sw-3');
      sinon.assert.calledOnceWithExactly(getData, 'extension-id');
      assert.strictEqual(result, messages);
      context.dispose();
    });

    for (const serviceWorkerId of ['sw-404', 'extension-id', 'dw-1', 'shw-2']) {
      it(`rejects ${serviceWorkerId} without reading console data`, async () => {
        const browser = createMockPuppeteerBrowser();
        browser.targets.returns([]);
        const context = await createConnectedMcpContext(
          browser,
          {
            config: createMockServerConfig({
              performanceCrux: false,
            }),
            heapSnapshotManager: new HeapSnapshotManager(new TaskRunner()),
          },
          Locator,
        );
        const getWorkerById = sinon.stub(context, 'getWorkerById');
        getWorkerById
          .withArgs('dw-1')
          .returns(createMockMcpWorker({id: 'dw-1', type: 'dedicated_worker'}));
        getWorkerById
          .withArgs('shw-2')
          .returns(createMockMcpWorker({id: 'shw-2', type: 'shared_worker'}));
        const getData = sinon.stub(ExtensionItemStore.prototype, 'getData');

        assert.throws(
          () => context.getServiceWorkerConsoleData(serviceWorkerId),
          new RegExp(
            `Service worker ${serviceWorkerId} not found\\. Call list_pages to get the current sw-N IDs\\.`,
          ),
        );

        sinon.assert.calledOnceWithExactly(getWorkerById, serviceWorkerId);
        sinon.assert.notCalled(getData);
        context.dispose();
      });
    }
  });

  describe('getServiceWorkerConsoleMessageById', () => {
    it('resolves the service worker ID to the collector extension ID', async () => {
      const browser = createMockPuppeteerBrowser();
      browser.targets.returns([]);
      const context = await createConnectedMcpContext(
        browser,
        {
          config: createMockServerConfig({
            performanceCrux: false,
          }),
          heapSnapshotManager: new HeapSnapshotManager(new TaskRunner()),
        },
        Locator,
      );
      const worker = createMockMcpWorker({
        id: 'sw-3',
        url: 'chrome-extension://extension-id/background.js',
      });
      const getWorkerById = sinon
        .stub(context, 'getWorkerById')
        .returns(worker);
      const message = Object.assign(
        new UncaughtError(
          {
            exceptionId: 1,
            text: 'Service worker error',
            lineNumber: 0,
            columnNumber: 0,
          },
          'extension-id',
        ),
        {[stableIdSymbol]: 2},
      );
      const getById = sinon
        .stub(ExtensionItemStore.prototype, 'getById')
        .returns(message);

      const result = context.getServiceWorkerConsoleMessageById('sw-3', 2);

      sinon.assert.calledOnceWithExactly(getWorkerById, 'sw-3');
      sinon.assert.calledOnceWithExactly(getById, 'extension-id', 2);
      assert.strictEqual(result, message);
      context.dispose();
    });
  });

  describe('service worker network data', () => {
    it('returns requests emitted by the service worker', async () => {
      const worker = createMockWebWorker();
      const target = createMockPuppeteerTarget({
        url: 'chrome-extension://extension-id/background.js',
        type: TargetType.SERVICE_WORKER,
      });
      target.worker.resolves(worker);
      const browser = createMockPuppeteerBrowser();
      browser.targets.returns([target]);
      const context = await createConnectedMcpContext(
        browser,
        {
          config: createMockServerConfig({
            performanceCrux: false,
          }),
          heapSnapshotManager: new HeapSnapshotManager(new TaskRunner()),
        },
        Locator,
      );
      await new Promise(resolve => setTimeout(resolve, 0));
      const [serviceWorker] = context.getWorkers();
      assert.ok(serviceWorker);
      const request = createMockHTTPRequest();

      worker.emit('request', request);

      assert.deepStrictEqual(
        context.getServiceWorkerNetworkData(serviceWorker.id),
        [request],
      );
      assert.strictEqual(
        context.getServiceWorkerNetworkRequestById(serviceWorker.id, 1),
        request,
      );
      context.dispose();
    });
  });
  it('list pages', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        html`<button>Click me</button>
          <input
            type="text"
            value="Input"
          />`,
      );
      page.textSnapshot = await TextSnapshot.create(page);
      assert.ok(await page.getElementByUid('1_1'));
      page.textSnapshot = await TextSnapshot.create(page);
      await page.getElementByUid('1_1');
    });
  });

  it('can store and retrieve the latest performance trace', async () => {
    await withMcpContext(async (_response, context) => {
      const fakeTrace1 = {} as unknown as TraceResult;
      const fakeTrace2 = {} as unknown as TraceResult;
      context.storeTraceRecording(fakeTrace1);
      context.storeTraceRecording(fakeTrace2);
      assert.deepEqual(context.recordedTraces(), [fakeTrace2]);
    });
  });

  it('should update default timeout when cpu throttling changes', async () => {
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage();
      const timeoutBefore = page.pptrPage.getDefaultTimeout();
      await context.getSelectedMcpPage().emulate({cpuThrottlingRate: 2});
      const timeoutAfter = page.pptrPage.getDefaultTimeout();
      assert(timeoutBefore < timeoutAfter, 'Timeout was less then expected');
    });
  });

  it('should update default timeout when network conditions changes', async () => {
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage();
      const timeoutBefore = page.pptrPage.getDefaultNavigationTimeout();
      await context
        .getSelectedMcpPage()
        .emulate({networkConditions: 'Slow 3G'});
      const timeoutAfter = page.pptrPage.getDefaultNavigationTimeout();
      assert(timeoutBefore < timeoutAfter, 'Timeout was less then expected');
    });
  });

  it('should call waitForEventsAfterAction with correct multipliers', async () => {
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage();

      await context.getSelectedMcpPage().emulate({
        cpuThrottlingRate: 2,
        networkConditions: 'Slow 3G',
      });
      const stub = sinon.spy(page, 'createWaitForHelper');

      await page.waitForEventsAfterAction(async () => {
        // trigger the waiting only
      });

      sinon.assert.calledWithExactly(stub, 2, 10);
    });
  });

  it('should detect open DevTools pages', async () => {
    await withMcpContext(
      async (_response, context) => {
        const page = await context.newPage();
        await context.createPagesSnapshot();
        assert.ok(await page.getDevToolsPage());

        // A devtools page is tracked but excluded from the listing, so its id
        // must not resolve through `getPageById()` (which backs `select_page`
        // and every other pageId tool). A second snapshot guarantees the
        // devtools page is enrolled.
        await context.createPagesSnapshot();
        const listed = context.getPages();
        assert.ok(
          listed.every(
            mcpPage => !mcpPage.pptrPage.url().startsWith('devtools://'),
          ),
          'listing should exclude devtools pages',
        );
        const listedIds = new Set(listed.map(mcpPage => mcpPage.id));
        for (let id = 1; id < 30; id++) {
          if (listedIds.has(id)) {
            continue;
          }
          assert.throws(() => context.getPageById(id), /No page found/);
        }
      },
      {
        autoOpenDevTools: true,
      },
    );
  });

  it('drops pages reaching internal chrome or chrome-untrusted schemes by any route', async () => {
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage();
      const pageId = page.id;
      assert.strictEqual(context.getPageById(pageId), page);

      const urlStub = sinon
        .stub(page.pptrPage, 'url')
        .returns('chrome://settings');
      try {
        await context.createPagesSnapshot();
        const listed = context.getPages();
        assert.ok(
          !listed.some(p => p.id === pageId),
          'page reaching chrome://settings should be dropped from listing',
        );
        assert.throws(() => context.getPageById(pageId), /No page found/);
      } finally {
        urlStub.restore();
      }
    });
  });

  it('drops pages with chrome-extension schemes unless categoryExtensions is enabled', async () => {
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage();
      const pageId = page.id;

      const urlStub = sinon
        .stub(page.pptrPage, 'url')
        .returns('chrome-extension://some-ext-id/popup.html');
      try {
        await context.createPagesSnapshot();
        const listed = context.getPages();
        assert.ok(
          !listed.some(p => p.id === pageId),
          'extension page should be dropped from listing when categoryExtensions is disabled',
        );
        assert.throws(() => context.getPageById(pageId), /No page found/);
      } finally {
        urlStub.restore();
      }
    });
  });

  it('keeps pages with chrome://newtab/ and chrome://inspect', async () => {
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage();
      const pageId = page.id;

      const newtabStub = sinon
        .stub(page.pptrPage, 'url')
        .returns('chrome://newtab/');
      try {
        await context.createPagesSnapshot();
        const listed = context.getPages();
        assert.ok(
          listed.some(p => p.id === pageId),
          'chrome://newtab/ should be kept in listing',
        );
        assert.strictEqual(context.getPageById(pageId), page);
      } finally {
        newtabStub.restore();
      }

      const inspectStub = sinon
        .stub(page.pptrPage, 'url')
        .returns('chrome://inspect/#devices');
      try {
        await context.createPagesSnapshot();
        const listed = context.getPages();
        assert.ok(
          listed.some(p => p.id === pageId),
          'chrome://inspect should be kept in listing',
        );
        assert.strictEqual(context.getPageById(pageId), page);
      } finally {
        inspectStub.restore();
      }
    });
  });

  it('resolves uid from a non-selected page snapshot', async () => {
    await withMcpContext(async (_response, context) => {
      // Page 1: set content and snapshot
      const page1 = context.getSelectedMcpPage();
      await page1.pptrPage.setContent(html`<button>Page1 Button</button>`);
      page1.textSnapshot = await TextSnapshot.create(page1, {
        verbose: false,
      });

      // Capture a uid from page1's snapshot (snapshotId=1, button is node 1)
      const page1Uid = '1_1';
      const page1Node = page1.getAXNodeByUid(page1Uid);
      assert.ok(page1Node, 'uid should resolve from page1 snapshot');

      // Page 2: new page, set content, snapshot
      const page2 = await context.newPage();
      context.selectPage(page2);
      await page2.pptrPage.setContent(html`<button>Page2 Button</button>`);
      page2.textSnapshot = await TextSnapshot.create(page2, {
        verbose: false,
      });

      // Page 2 is now selected. Page 1's uid should still resolve.
      const node = page1.getAXNodeByUid(page1Uid);
      assert.ok(node, 'page1 uid should still resolve after page2 snapshot');
      assert.strictEqual(node?.name, 'Page1 Button');

      // The element should also be retrievable when the target page is provided.
      const element = await page1.getElementByUid(page1Uid);
      assert.ok(element, 'should get element handle from page1 snapshot uid');
    });
  });

  it('reports the fallback when the selected page is closed', async () => {
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage();
      assert.ok(context.isPageSelected(page));

      await page.pptrPage.close();
      await context.createPagesSnapshot();

      const [firstPage] = context.getPages();
      assert.ok(firstPage);
      assert.ok(context.isPageSelected(firstPage));

      const fallback = context.getSelectedPageFallback();
      assert.ok(fallback, 'fallback should be reported');
      assert.strictEqual(fallback.wasClosed, true);
    });
  });

  it('clears the fallback on the next snapshot with a valid selection', async () => {
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage();
      await page.pptrPage.close();
      await context.createPagesSnapshot();
      assert.ok(context.getSelectedPageFallback());

      // A later snapshot keeps a valid selection (e.g. the one taken before the
      // next response, or after an explicit select), so the note is not repeated.
      await context.createPagesSnapshot();
      assert.strictEqual(context.getSelectedPageFallback(), undefined);
    });
  });

  it('preserves an unread fallback across snapshots until read', async () => {
    const browser = createMockPuppeteerBrowser();
    const {target: firstTarget} = createPageTarget();
    const {page: secondPptrPage, target: secondTarget} = createPageTarget();
    const context = await createMockContext({
      browser,
      targets: [firstTarget, secondTarget],
    });
    const [, secondPage] = context.getPages();
    assert.ok(secondPage);
    context.selectPage(secondPage);
    await secondPage.init();

    secondPptrPage.isClosed.returns(true);
    browser.targets.returns([firstTarget]);

    // First snapshot detects the fallback.
    await context.createPagesSnapshot();
    // Second snapshot runs before the fallback has been read by the response
    // formatter.
    await context.createPagesSnapshot();

    assert.deepStrictEqual(context.getSelectedPageFallback(), {
      wasClosed: true,
    });

    await context.createPagesSnapshot();
    assert.strictEqual(context.getSelectedPageFallback(), undefined);
  });

  it('overwrites an unread fallback when a second fallback occurs before it is read', async () => {
    const browser = createMockPuppeteerBrowser();
    const {page: firstPptrPage, target: firstTarget} = createPageTarget();
    const {target: secondTarget} = createPageTarget();
    const {page: thirdPptrPage, target: thirdTarget} = createPageTarget();
    const context = await createMockContext({
      browser,
      targets: [firstTarget, secondTarget, thirdTarget],
    });
    const [firstPage, secondPage, thirdPage] = context.getPages();
    assert.ok(firstPage);
    assert.ok(secondPage);
    assert.ok(thirdPage);
    context.selectPage(thirdPage);
    await thirdPage.init();

    // First snapshot: thirdPage triggers a fallback to firstPage (recording
    // wasClosed: false on the third isClosed() call so it is distinguishable
    // from the second fallback).
    thirdPptrPage.isClosed
      .onFirstCall()
      .returns(true)
      .onSecondCall()
      .returns(true)
      .returns(false);
    browser.targets.returns([firstTarget, secondTarget]);
    await context.createPagesSnapshot();
    assert.ok(context.isPageSelected(firstPage));

    // Second snapshot before getSelectedPageFallback() is read: the newly
    // selected firstPage also closes and falls back to secondPage.
    firstPptrPage.isClosed.returns(true);
    browser.targets.returns([secondTarget]);
    await context.createPagesSnapshot();
    assert.ok(context.isPageSelected(secondPage));

    assert.deepStrictEqual(context.getSelectedPageFallback(), {
      wasClosed: true,
    });

    await context.createPagesSnapshot();
    assert.strictEqual(context.getSelectedPageFallback(), undefined);
  });

  it('clears the fallback when selectPage is called explicitly', async () => {
    const browser = createMockPuppeteerBrowser();
    const {target: firstTarget} = createPageTarget();
    const {page: secondPptrPage, target: secondTarget} = createPageTarget();
    const context = await createMockContext({
      browser,
      targets: [firstTarget, secondTarget],
    });
    const [firstPage, secondPage] = context.getPages();
    assert.ok(firstPage);
    assert.ok(secondPage);
    context.selectPage(secondPage);
    await secondPage.init();

    secondPptrPage.isClosed.returns(true);
    browser.targets.returns([firstTarget]);
    await context.createPagesSnapshot();

    context.selectPage(firstPage);
    assert.strictEqual(context.getSelectedPageFallback(), undefined);
  });

  it('disposes the selected page only once when context is disposed', async () => {
    const context = await createMockContext();
    const page = context.getSelectedMcpPage();
    const disposeSpy = sinon.spy(page, 'dispose');

    context.dispose();

    sinon.assert.calledOnceWithExactly(disposeSpy);
  });

  it('disposes a selected page that closed after being pruned from the snapshot', async () => {
    const browser = createMockPuppeteerBrowser();
    const {page: pptrPage, target} = createPageTarget();
    const context = await createMockContext({
      browser,
      targets: [target],
    });
    const page = context.getSelectedMcpPage();
    const disposeSpy = sinon.spy(page, 'dispose');

    // Prune the target from #mcpPages while the selected page is still open.
    browser.targets.returns([]);
    await context.createPagesSnapshot();
    sinon.assert.notCalled(disposeSpy);

    // The selected page closes before another snapshot runs.
    pptrPage.isClosed.returns(true);
    context.dispose();

    sinon.assert.calledOnceWithExactly(disposeSpy);
  });

  async function updateConfig(
    config: ServerConfig,
    context: McpContext,
    next: Partial<ServerConfig['resolved']>,
  ): Promise<void> {
    const previousArgs = config.resolved;
    config.commit(createMockServerConfig({...previousArgs, ...next}));
    await context.onConfigChanged(previousArgs);
  }

  it('falls back when the selected page is no longer a valid page target', async () => {
    const regularTarget = createMockPuppeteerTarget();
    const bgTarget = createMockPuppeteerTarget({
      type: TargetType.BACKGROUND_PAGE,
    });
    const config = createMockServerConfig({
      experimentalIncludeAllPages: true,
    });
    const context = await createMockContext({
      config,
      targets: [regularTarget, bgTarget],
    });
    const [regularPage, bgPage] = context.getPages();
    assert.ok(regularPage);
    assert.ok(bgPage);
    context.selectPage(bgPage);
    const disposeSpy = sinon.spy(bgPage, 'dispose');

    await updateConfig(config, context, {
      experimentalIncludeAllPages: false,
    });

    assert.ok(context.isPageSelected(regularPage));
    sinon.assert.calledOnceWithExactly(disposeSpy);
    assert.deepStrictEqual(context.getSelectedPageFallback(), {
      wasClosed: false,
    });
  });

  it('clears the selection when the selected page is no longer a valid page target and no other pages exist', async () => {
    const bgTarget = createMockPuppeteerTarget({
      type: TargetType.BACKGROUND_PAGE,
    });
    const config = createMockServerConfig({
      experimentalIncludeAllPages: true,
    });
    const context = await createMockContext({
      config,
      targets: [bgTarget],
    });
    const bgPage = context.getSelectedMcpPage();
    const disposeSpy = sinon.spy(bgPage, 'dispose');

    await updateConfig(config, context, {
      experimentalIncludeAllPages: false,
    });

    sinon.assert.calledOnceWithExactly(disposeSpy);
    assert.throws(() => context.getSelectedMcpPage(), /No page selected/);
    assert.deepStrictEqual(context.getSelectedPageFallback(), {
      wasClosed: false,
    });
  });

  it('preserves an unread fallback when the selection is cleared and a later snapshot selects a new page', async () => {
    const browser = createMockPuppeteerBrowser();
    const bgTarget = createMockPuppeteerTarget({
      type: TargetType.BACKGROUND_PAGE,
    });
    const config = createMockServerConfig({
      experimentalIncludeAllPages: true,
    });
    const context = await createMockContext({
      browser,
      config,
      targets: [bgTarget],
    });

    await updateConfig(config, context, {
      experimentalIncludeAllPages: false,
    });
    assert.throws(() => context.getSelectedMcpPage(), /No page selected/);

    const regularTarget = createMockPuppeteerTarget();
    browser.targets.returns([regularTarget, bgTarget]);
    await context.createPagesSnapshot();

    const [regularPage] = context.getPages();
    assert.ok(regularPage);
    assert.ok(context.isPageSelected(regularPage));
    assert.deepStrictEqual(context.getSelectedPageFallback(), {
      wasClosed: false,
    });
  });

  it('ignores prerender page targets and tab targets in createPagesSnapshot', async () => {
    const regularTarget = createMockPuppeteerTarget({
      url: 'https://example.com/',
    });
    const prerenderTarget = createMockPuppeteerTarget({
      url: 'https://example.com/prerendered',
      subtype: 'prerender',
    });
    const tabTarget = createMockPuppeteerTarget({
      url: 'https://example.com/',
      type: TargetType.TAB,
    });
    const context = await createMockContext({
      targets: [tabTarget, prerenderTarget, regularTarget],
    });

    const pages = context.getPages();
    assert.strictEqual(pages.length, 1);
    assert.strictEqual(pages[0].target, regularTarget);
    assert.ok(context.isPageSelected(pages[0]));
  });

  it('ignores prerender page targets on targetcreated', async () => {
    const browser = createMockPuppeteerBrowser();
    const regularTarget = createMockPuppeteerTarget({
      url: 'https://example.com/',
    });
    const context = await createMockContext({
      browser,
      targets: [regularTarget],
    });
    const prerenderTarget = createMockPuppeteerTarget({
      url: 'https://example.com/prerendered',
      subtype: 'prerender',
    });

    browser.emit('targetcreated', prerenderTarget);

    const pages = context.getPages();
    assert.strictEqual(pages.length, 1);
    assert.strictEqual(pages[0].target, regularTarget);
  });

  it('does not operate on a closed and already-disposed selected page in onConfigChanged or release methods', async () => {
    const browser = createMockPuppeteerBrowser();
    const pptrPage = createMockPuppeteerPage();
    const target = createMockPuppeteerTarget({page: pptrPage});
    const config = createMockServerConfig();
    const context = await createMockContext({
      browser,
      config,
      targets: [target],
    });
    const page = context.getSelectedMcpPage();
    pptrPage.isClosed.returns(true);
    browser.targets.returns([]);

    await context.createPagesSnapshot();

    const syncSourceMapsSpy = sinon.spy(page, 'syncSourceMaps');
    const disposeCommentBridgeSpy = sinon.spy(page, 'disposeCommentBridge');
    const disposeSpy = sinon.spy(page, 'dispose');

    await updateConfig(config, context, {sourceMaps: false});
    await context.releaseScreencasts();
    context.releaseDevToolsComments();
    context.dispose();

    sinon.assert.notCalled(syncSourceMapsSpy);
    sinon.assert.notCalled(disposeCommentBridgeSpy);
    sinon.assert.notCalled(disposeSpy);
  });

  it('does not report a fallback for a regular selection', async () => {
    await withMcpContext(async (_response, context) => {
      await context.newPage();
      await context.createPagesSnapshot();
      assert.strictEqual(context.getSelectedPageFallback(), undefined);
    });
  });

  it('keeps a still-open selected page that is missing from the list', async () => {
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage();
      assert.ok(context.isPageSelected(page));

      // A live page that is temporarily missing from the targets list must keep
      // its selection — only a genuinely closed page is replaced.
      const targets = context.browser.targets();
      const stub = sinon
        .stub(context.browser, 'targets')
        .returns(targets.filter(otherTarget => otherTarget !== page.target));
      try {
        await context.createPagesSnapshot();
      } finally {
        stub.restore();
      }

      assert.ok(
        context.isPageSelected(page),
        'a still-open page should keep its selection',
      );
      assert.strictEqual(context.getSelectedPageFallback(), undefined);
    });
  });

  it('enumerates page targets without initializing unselected pages', async () => {
    await withMcpContext(async (_response, context) => {
      const selectedPage = context.getSelectedMcpPage();
      const unselectedPptrPage = await context.browser.newPage();
      const unselectedTarget = unselectedPptrPage.target();

      await context.createPagesSnapshot();

      const unselectedMcpPage = context
        .getPages()
        .find(p => p.target === unselectedTarget);
      assert.ok(unselectedMcpPage, 'unselected target should be discovered');
      assert.notStrictEqual(unselectedMcpPage, selectedPage);
      assert.throws(() => unselectedMcpPage.pptrPage, /is not initialized/);

      await unselectedMcpPage.init();
      assert.strictEqual(unselectedMcpPage.pptrPage, unselectedPptrPage);
      await unselectedPptrPage.close();
    });
  });

  it('continues page ids across contexts so stale ids do not resolve', async () => {
    await withBrowser(async browser => {
      await using ownership = createTestTabOwnership();
      const options = {
        tabOwnership: ownership.tabOwnership,
        config: createMockServerConfig({
          performanceCrux: false,
        }),
        heapSnapshotManager: new HeapSnapshotManager(new TaskRunner()),
      };
      const first = await createConnectedMcpContext(browser, options, Locator);
      const idBeforeReconnect = (await first.newPage()).id;
      first.dispose();

      // A new context (as created after a browser reconnect) continues the
      // shared id counter, so an id handed out before no longer resolves and
      // the next page keeps counting up rather than colliding with it.
      const second = await createConnectedMcpContext(browser, options, Locator);
      try {
        assert.throws(
          () => second.getPageById(idBeforeReconnect),
          /No page found/,
        );
        assert.ok(
          (await second.newPage()).id > idBeforeReconnect,
          'ids continue past the pre-reconnect ids',
        );
      } finally {
        second.dispose();
        options.heapSnapshotManager.dispose();
      }
    });
  });

  it('reports an unknown page id before the last-page guard on close', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await assert.rejects(context.closePage(99), /No page found/);
      await assert.rejects(
        context.closePage(page.id),
        /The last open page cannot be closed/,
      );
      assert.ok(!page.pptrPage.isClosed());
    });
  });

  describe('lazy browser connection', () => {
    function createLazyContext(getBrowser: () => Promise<Browser>) {
      const taskRunner = new TaskRunner();
      return McpContext.create(
        undefined,
        {
          config: createMockServerConfig({
            performanceCrux: false,
          }),
          heapSnapshotManager: new HeapSnapshotManager(taskRunner),
          taskRunner,
          tabOwnership: createMockTabOwnershipContext(),
          getBrowser,
        },
        Locator,
      );
    }

    function createBrowser() {
      const browser = createMockPuppeteerBrowser();
      browser.targets.returns([]);
      return browser;
    }

    it('serializes concurrent createPagesSnapshot() calls', async () => {
      const browser = createBrowser();
      browser.targets.returns([createMockPuppeteerTarget()]);
      const {promise: initDone, resolve: finishInit} =
        Promise.withResolvers<void>();
      const init = sinon.stub(McpPage.prototype, 'init').resolves();
      init.onSecondCall().returns(initDone);
      const context = createLazyContext(async () => browser);
      await context.ensureBrowser();
      sinon.assert.calledOnce(init);

      const first = context.createPagesSnapshot();
      const second = context.createPagesSnapshot();
      await new Promise(resolve => setImmediate(resolve));
      sinon.assert.calledTwice(init);

      finishInit();
      await Promise.all([first, second]);
      sinon.assert.calledThrice(init);
      context.dispose();
    });

    it('returns one page task queue per page id', async () => {
      const browser = createBrowser();
      browser.targets.returns([
        createMockPuppeteerTarget(),
        createMockPuppeteerTarget(),
      ]);
      sinon.stub(McpPage.prototype, 'init').resolves();
      const context = createLazyContext(async () => browser);
      await context.ensureBrowser();
      const [first, second] = context.getPages();
      const queue = context.pageTaskQueue(first.id);
      assert.strictEqual(context.pageTaskQueue(first.id), queue);
      assert.notStrictEqual(context.pageTaskQueue(second.id), queue);
      assert.strictEqual(queue.parent, context.taskQueue);
      context.dispose();
    });

    it('returns the context task queue for a page id without a page', async () => {
      const browser = createBrowser();
      browser.targets.returns([createMockPuppeteerTarget()]);
      sinon.stub(McpPage.prototype, 'init').resolves();
      const context = createLazyContext(async () => browser);
      assert.strictEqual(context.pageTaskQueue(1), context.taskQueue);

      await context.ensureBrowser();
      const page = context.getSelectedMcpPage();
      assert.strictEqual(
        context.pageTaskQueue(page.id + 1000),
        context.taskQueue,
      );

      context.dispose();
      assert.strictEqual(context.pageTaskQueue(page.id), context.taskQueue);
    });

    it('disposes the page task queue with the page', async () => {
      const browser = createBrowser();
      browser.targets.returns([createMockPuppeteerTarget()]);
      sinon.stub(McpPage.prototype, 'init').resolves();
      const context = createLazyContext(async () => browser);
      await context.ensureBrowser();
      const page = context.getSelectedMcpPage();
      const {promise: release, resolve: finishRunning} =
        Promise.withResolvers<void>();
      const running = (async () => {
        using guard = await context.pageTaskQueue(page.id).scheduleTask();
        await release;
      })();
      const waiting = context.pageTaskQueue(page.id).scheduleTask();

      context.dispose();

      await assert.rejects(waiting, new RegExp(`Page ${page.id} is closed\\.`));
      finishRunning();
      await running;
    });

    it('does not connect until ensureBrowser() is called', async () => {
      const browser = createBrowser();
      const getBrowser = sinon.stub<[], Promise<Browser>>().resolves(browser);
      const context = createLazyContext(getBrowser);

      sinon.assert.notCalled(getBrowser);
      assert.throws(() => context.browser, /Not connected to a browser/);

      assert.strictEqual(await context.ensureBrowser(), browser);
      assert.strictEqual(context.browser, browser);
      sinon.assert.calledOnce(getBrowser);
      context.dispose();
    });

    it('resets the browser state and reports a reconnect notice once when the browser changes', async () => {
      const firstBrowser = createBrowser();
      firstBrowser.targets.returns([createMockPuppeteerTarget()]);
      const secondBrowser = createBrowser();
      const getBrowser = sinon.stub<[], Promise<Browser>>();
      getBrowser.onFirstCall().resolves(firstBrowser);
      getBrowser.onSecondCall().resolves(secondBrowser);
      const context = createLazyContext(getBrowser);

      await context.ensureBrowser();
      assert.ok(!context.consumeReconnectNotice());
      context.getSelectedMcpPage().setIsRunningPerformanceTrace(true);

      await context.ensureBrowser();

      assert.strictEqual(context.browser, secondBrowser);
      assert.ok(!context.isRunningPerformanceTrace());
      sinon.assert.calledWith(
        firstBrowser.off,
        'targetcreated',
        sinon.match.func,
      );
      assert.ok(context.consumeReconnectNotice(), 'notice available once');
      assert.ok(!context.consumeReconnectNotice(), 'notice does not repeat');
      context.dispose();
    });

    it('starts over if initializing the browser state fails', async () => {
      const browser = createBrowser();
      browser.targets.onFirstCall().throws(new Error('init failed'));
      const context = createLazyContext(async () => browser);

      await assert.rejects(context.ensureBrowser(), /init failed/);
      assert.throws(() => context.browser, /Not connected to a browser/);

      await context.ensureBrowser();
      assert.strictEqual(context.browser, browser);
      assert.ok(!context.consumeReconnectNotice());
      context.dispose();
    });

    describe('when the browser is replaced during a hanging initialization', () => {
      function setUpHangingInit() {
        const firstBrowser = createBrowser();
        const secondBrowser = createBrowser();
        const getBrowser = sinon.stub<[], Promise<Browser>>();
        getBrowser.onFirstCall().resolves(firstBrowser);
        getBrowser.onSecondCall().resolves(secondBrowser);
        const context = createLazyContext(getBrowser);
        const hangingSnapshot = Promise.withResolvers<McpPage[]>();
        sinon
          .stub(context, 'createPagesSnapshot')
          .callThrough()
          .onFirstCall()
          .returns(hangingSnapshot.promise);
        return {context, firstBrowser, secondBrowser, hangingSnapshot};
      }

      it('does not touch the new browser state once the stale call resumes', async () => {
        const {context, firstBrowser, secondBrowser, hangingSnapshot} =
          setUpHangingInit();

        const staleCall = context.ensureBrowser();
        await context.ensureBrowser();
        for (const call of firstBrowser.on.getCalls()) {
          sinon.assert.calledWithExactly(firstBrowser.off, ...call.args);
        }
        const firstBrowserOnCalls = firstBrowser.on.callCount;
        const secondBrowserOnCalls = secondBrowser.on.callCount;

        hangingSnapshot.resolve([]);
        await assert.rejects(staleCall, /Browser was replaced/);

        assert.strictEqual(context.browser, secondBrowser);
        sinon.assert.callCount(firstBrowser.on, firstBrowserOnCalls);
        sinon.assert.callCount(secondBrowser.on, secondBrowserOnCalls);
        assert.ok(!context.consumeReconnectNotice());
        context.dispose();
      });

      it('does not reset the new browser state when the stale call fails', async () => {
        const {context, secondBrowser, hangingSnapshot} = setUpHangingInit();

        const staleCall = context.ensureBrowser();
        await context.ensureBrowser();

        hangingSnapshot.reject(new Error('init failed'));
        await assert.rejects(staleCall, /init failed/);

        assert.strictEqual(context.browser, secondBrowser);
        sinon.assert.notCalled(secondBrowser.off);
        context.dispose();
      });
    });

    describe('when the same browser is returned during a hanging initialization', () => {
      function setUpHangingInit() {
        const browser = createBrowser();
        const context = createLazyContext(async () => browser);
        const hangingSnapshot = Promise.withResolvers<McpPage[]>();
        const createPagesSnapshot = sinon
          .stub(context, 'createPagesSnapshot')
          .callThrough()
          .onFirstCall()
          .returns(hangingSnapshot.promise);
        return {context, browser, hangingSnapshot, createPagesSnapshot};
      }

      it('waits for the pending initialization', async () => {
        const {context, browser, hangingSnapshot, createPagesSnapshot} =
          setUpHangingInit();

        const firstCall = context.ensureBrowser();
        let joinedCallSettled = false;
        const joinedCall = context.ensureBrowser().finally(() => {
          joinedCallSettled = true;
        });
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(!joinedCallSettled);

        hangingSnapshot.resolve([]);
        assert.strictEqual(await firstCall, browser);
        assert.strictEqual(await joinedCall, browser);
        sinon.assert.calledOnce(createPagesSnapshot);
        sinon.assert.notCalled(browser.off);
        context.dispose();
      });

      it('fails the joined call too and starts over on the next call', async () => {
        const {context, browser, hangingSnapshot, createPagesSnapshot} =
          setUpHangingInit();

        const firstCall = context.ensureBrowser();
        const joinedCall = context.ensureBrowser();
        hangingSnapshot.reject(new Error('init failed'));
        await assert.rejects(firstCall, /init failed/);
        await assert.rejects(joinedCall, /init failed/);
        assert.throws(() => context.browser, /Not connected to a browser/);

        assert.strictEqual(await context.ensureBrowser(), browser);
        sinon.assert.calledTwice(createPagesSnapshot);
        context.dispose();
      });
    });
  });

  it('should include network requests in structured content', async t => {
    await withMcpContext(async (response, context) => {
      const mockRequest = getMockRequest({
        url: 'http://example.com/api',
        stableId: 123,
      });

      sinon
        .stub(context.getSelectedMcpPage(), 'getNetworkRequests')
        .returns([mockRequest]);

      response.setIncludeNetworkRequests(true);
      const result = await response.handle(context);
      t.assert.snapshot(stabilizeStructuredContent(result.structuredContent));
    });
  });

  it('should include detailed network request in structured content', async t => {
    await withMcpContext(async (response, context) => {
      const mockRequest = getMockRequest({
        url: 'http://example.com/detail',
        stableId: 456,
      });

      sinon
        .stub(context.getSelectedMcpPage(), 'getNetworkRequestById')
        .returns(mockRequest);

      response.attachNetworkRequest(456);
      const result = await response.handle(context);

      t.assert.snapshot(stabilizeStructuredContent(result.structuredContent));
    });
  });

  it('should include file paths in structured content when saving to file', async t => {
    await withMcpContext(async (response, context) => {
      const mockRequest = getMockRequest({
        url: 'http://example.com/file-save',
        stableId: 789,
        hasPostData: true,
        postData: 'some detailed data',
        response: {
          status: () => 200,
          headers: () => ({'content-type': 'text/plain'}),
          buffer: async () => Buffer.from('some response data'),
        } as unknown as HTTPResponse,
      });

      sinon
        .stub(context.getSelectedMcpPage(), 'getNetworkRequestById')
        .returns(mockRequest);

      // Use os.tmpdir() so validatePath passes on all platforms (macOS tmpdir
      // is /var/folders/..., not /tmp, so hardcoded /tmp paths are rejected).
      const reqFilePath = path.join(os.tmpdir(), 'req.txt');
      const resFilePath = path.join(os.tmpdir(), 'res.txt');

      // We stub NetworkFormatter.from to avoid actual file system writes and verify arguments
      const fromStub = sinon
        .stub(NetworkFormatter, 'from')
        .callsFake(async (_req, opts) => {
          // Verify we received the platform-correct file paths
          assert.strictEqual(opts?.requestFilePath, reqFilePath);
          assert.strictEqual(opts?.responseFilePath, resFilePath);
          // Return fixed strings in toJSONDetailed so the snapshot is stable
          // across platforms (os.tmpdir() differs on macOS vs Linux/Windows).
          return {
            toStringDetailed: () => 'Detailed string',
            toJSONDetailed: () => ({
              requestBody: '/tmp/req.txt',
              responseBody: '/tmp/res.txt',
            }),
          } as unknown as NetworkFormatter;
        });

      response.attachNetworkRequest(789, {
        requestFilePath: reqFilePath,
        responseFilePath: resFilePath,
      });
      const result = await response.handle(context);

      t.assert.snapshot(stabilizeStructuredContent(result.structuredContent));

      fromStub.restore();
    });
  });

  it('can store and retrieve roots', async () => {
    await withMcpContext(async (_response, context) => {
      const roots = [{uri: 'file:///test', name: 'test'}];
      context.setRoots(roots);
      const actualRoots = context.roots();
      assert.ok(
        actualRoots?.some(r => r.name === 'test'),
        'Should contain the set root',
      );
      assert.ok(
        actualRoots?.some(r => r.name === 'temp'),
        'Should contain the temp root',
      );
    });
  });

  it('does not log configured root URIs or filesystem errors when a root cannot be resolved', async () => {
    const taskRunner = new TaskRunner();
    const getBrowser = sinon.stub<[], Promise<Browser>>();
    const context = McpContext.create(
      undefined,
      {
        config: createMockServerConfig({performanceCrux: false}),
        heapSnapshotManager: new HeapSnapshotManager(taskRunner),
        taskRunner,
        tabOwnership: createMockTabOwnershipContext(),
        getBrowser,
      },
      Locator,
    );
    const rootPath = path.resolve(os.homedir(), 'ROOT_URI_CANARY');
    const targetPath = path.join(rootPath, 'document.txt');
    const rootUri = pathToFileURL(rootPath).href;
    context.setRoots([{uri: rootUri, name: 'workspace'}]);
    const realpath = sinon.stub(fs, 'realpath').callThrough();
    realpath.withArgs(targetPath).resolves(targetPath);
    realpath.withArgs(rootPath).rejects(new Error('LOG_CANARY'));
    const warn = sinon.stub(console, 'warn');
    try {
      await assert.rejects(context.validatePath(targetPath), /Access denied/);
      const logOutput = warn
        .getCalls()
        .map(call => call.args.join(' '))
        .join('\n');
      assert.match(logOutput, /Could not resolve configured root/);
      assert.doesNotMatch(logOutput, /LOG_CANARY|ROOT_URI_CANARY/);
      sinon.assert.notCalled(getBrowser);
    } finally {
      warn.restore();
      realpath.restore();
      context.dispose();
    }
  });

  it('validatePath allows paths within roots', async () => {
    using workspace = createTempDir('workspace-test-', os.homedir());
    await withMcpContext(async (_response, context) => {
      const roots = [
        {uri: pathToFileURL(workspace.path).href, name: 'workspace'},
      ];
      context.setRoots(roots);
      // Valid path within root
      const targetPath = path.join(workspace.path, 'test.txt');
      const resolved = await context.validatePath(targetPath);
      assert.strictEqual(resolved, await resolveCanonicalPath(targetPath));
      const resolvedWorkspace = await context.validatePath(workspace.path);
      assert.strictEqual(
        resolvedWorkspace,
        await resolveCanonicalPath(workspace.path),
      );

      // Invalid path outside root and outside temp dir
      const outsidePath = path.resolve(os.homedir(), 'outside-test.txt');
      await assert.rejects(context.validatePath(outsidePath), /Access denied/);
    });
  });

  it('validatePath allows non-existent nested paths within roots', async () => {
    using workspace = createTempDir('workspace-test-nested-', os.homedir());
    await withMcpContext(async (_response, context) => {
      const roots = [
        {uri: pathToFileURL(workspace.path).href, name: 'workspace'},
      ];
      context.setRoots(roots);
      // Valid path within root with non-existent intermediate directories
      const targetPath = path.join(workspace.path, 'dir1', 'dir2', 'test.txt');
      const resolved = await context.validatePath(targetPath);
      assert.strictEqual(resolved, await resolveCanonicalPath(targetPath));
    });
  });

  it('validatePath returns undefined if filePath is undefined', async () => {
    await withMcpContext(async (_response, context) => {
      const resolved = await context.validatePath(undefined);
      assert.strictEqual(resolved, undefined);
    });
  });

  it('validatePath returns resolved absolute path for relative paths', async () => {
    await withMcpContext(async (_response, context) => {
      const tmpDir = os.tmpdir();
      const relativeTmpPath = path.relative(
        process.cwd(),
        path.join(tmpDir, 'test.txt'),
      );
      const resolved = await context.validatePath(relativeTmpPath);
      assert.strictEqual(resolved, await resolveCanonicalPath(relativeTmpPath));
    });
  });

  it('validatePath denies paths outside tmpdir if roots are undefined', async () => {
    await withMcpContext(async (_response, context) => {
      // setRoots() never called — simulates a client that skips roots capability.
      const outsidePath = path.resolve(os.homedir(), 'anywhere.txt');
      await assert.rejects(context.validatePath(outsidePath), /Access denied/);
      // Temp dir must still be reachable.
      const tmpPath = path.join(os.tmpdir(), 'test.txt');
      const resolved = await context.validatePath(tmpPath);
      assert.strictEqual(resolved, await resolveCanonicalPath(tmpPath));
    });
  });

  it('validatePath denies paths outside os.tmpdir() if roots list is empty', async () => {
    await withMcpContext(async (_response, context) => {
      context.setRoots([]);
      // Should allow temp dir
      const tmpPath = path.join(os.tmpdir(), 'test.txt');
      const resolved = await context.validatePath(tmpPath);
      assert.strictEqual(resolved, await resolveCanonicalPath(tmpPath));

      // Should deny outside temp dir
      await assert.rejects(
        context.validatePath(path.resolve(os.homedir(), 'anywhere.txt')),
        /Access denied/,
      );
    });
  });

  describe('symlink security checks', () => {
    // Symlinks are not followed on Windows by default.
    if (os.platform() === 'win32') {
      return;
    }

    it('validatePath resolves symlinks and returns the canonical path', async () => {
      using tmpDir = createTempDir('validate-symlink-test-');
      await withMcpContext(async (_response, context) => {
        const targetDir = path.join(tmpDir.path, 'target');
        await fs.mkdir(targetDir);
        const targetFile = path.join(targetDir, 'file.txt');
        await fs.writeFile(targetFile, 'hello');

        const symlinkDir = path.join(tmpDir.path, 'symlink_dir');
        await fs.symlink(targetDir, symlinkDir, 'dir');

        const canonicalTarget = await fs.realpath(targetDir);
        context.setRoots([
          {uri: pathToFileURL(canonicalTarget).href, name: 'target'},
        ]);

        const filePathWithSymlink = path.join(symlinkDir, 'file.txt');
        const resolved = await context.validatePath(filePathWithSymlink);
        assert.strictEqual(resolved, path.join(canonicalTarget, 'file.txt'));
      });
    });

    it('saveFile allows writing to a symlinked file if it resolves to an allowed path', async () => {
      using tmpDir = createTempDir('mcp-symlink-test-');
      await withMcpContext(async (_response, context) => {
        context.setRoots([
          {uri: pathToFileURL(tmpDir.path).href, name: 'temp'},
        ]);

        const targetPath = path.join(tmpDir.path, 'target.txt');
        await fs.writeFile(targetPath, 'original content', 'utf-8');

        const symlinkPath = path.join(tmpDir.path, 'symlink.txt');
        await fs.symlink(targetPath, symlinkPath);

        const data = new TextEncoder().encode('content');
        await context.saveFile(data, symlinkPath, '.txt');
        await context.saveFile(data, targetPath, '.txt');

        const content = await fs.readFile(targetPath, 'utf-8');
        assert.strictEqual(content, 'content');
      });
    });

    it('saveFile refuses to write through a dangling symlink to a non-existent file', async () => {
      using tmpDir = createTempDir('mcp-symlink-test-');
      using outsideDir = createTempDir('mcp-outside-test-');
      await withMcpContext(async (_response, context) => {
        context.setRoots([
          {uri: pathToFileURL(tmpDir.path).href, name: 'temp'},
        ]);

        const outsideTarget = path.join(outsideDir.path, 'target.txt');
        const symlinkPath = path.join(tmpDir.path, 'symlink.txt');
        await fs.symlink(outsideTarget, symlinkPath);

        const data = new TextEncoder().encode('malicious content');
        await assert.rejects(
          context.saveFile(data, symlinkPath, '.txt'),
          /Could not write/,
        );

        await assert.rejects(fs.stat(outsideTarget));
      });
    });

    it('saveFile allows writing to a file within an allowed symlinked directory', async () => {
      using tmpDir = createTempDir('mcp-symlink-test-');
      await withMcpContext(async (_response, context) => {
        context.setRoots([
          {uri: pathToFileURL(tmpDir.path).href, name: 'temp'},
        ]);

        const realDir = path.join(tmpDir.path, 'real_dir');
        await fs.mkdir(realDir, {recursive: true});

        const symlinkedDir = path.join(tmpDir.path, 'symlinked_dir');
        await fs.symlink(realDir, symlinkedDir);

        const targetFilePath = path.join(symlinkedDir, 'test.txt');
        const data = new TextEncoder().encode('allowed content');

        const result = await context.saveFile(data, targetFilePath, '.txt');
        assert.strictEqual(
          result.filename,
          await resolveCanonicalPath(targetFilePath),
        );
        const content = await fs.readFile(
          path.join(realDir, 'test.txt'),
          'utf-8',
        );
        assert.strictEqual(content, 'allowed content');
      });
    });
  });

  describe('loadResource', () => {
    describe('file protocol', () => {
      it('rejects blocked file URLs before accessing the filesystem', async () => {
        const context = await createMockContext({
          config: createMockServerConfig({blockedUrlPattern: ['file:///*']}),
        });
        const validatePath = sinon.stub(context, 'validatePath');
        try {
          await assert.rejects(
            context.loadResource('file:///tmp/blocked.map'),
            /Blocked by blocklist/,
          );
          sinon.assert.notCalled(validatePath);
        } finally {
          context.dispose();
        }
      });

      it('calls validatePath', async () => {
        using testFile = createTempFile(
          'test content',
          'load-resource-test.txt',
        );
        await withMcpContext(async (_response, context) => {
          const validatePathSpy = sinon.spy(context, 'validatePath');
          const url = pathToFileURL(testFile.path).href;
          const content = await context.loadResource(url);
          assert.strictEqual(content, 'test content');
          sinon.assert.calledWith(validatePathSpy, testFile.path);
        });
      });

      it('is not blocked by allowlist', async () => {
        using testFile = createTempFile(
          'test content',
          'load-resource-test-allow.txt',
        );
        await withMcpContext(
          async (_response, context) => {
            const url = pathToFileURL(testFile.path).href;
            const content = await context.loadResource(url);
            assert.strictEqual(content, 'test content');
          },
          {
            allowedUrlPattern: ['https://example.com/allowed*'],
          },
        );
      });
    });

    describe('https protocol', () => {
      it('rejects non-success responses and redacts the resource URL', async () => {
        const context = await createMockContext();
        const response = new Response('not found', {status: 404});
        const text = sinon.spy(response, 'text');
        sinon.stub(globalThis, 'fetch').resolves(response);
        try {
          await assert.rejects(
            context.loadResource(
              'https://example.com/missing.map?token=secret',
            ),
            {
              message:
                'Failed to load resource: https://example.com/missing.map?REDACTED',
            },
          );
          sinon.assert.notCalled(text);
        } finally {
          context.dispose();
        }
      });

      async function createNetworkPolicyContext(options: {
        allowlist?: string[];
        blocklist?: string[];
      }) {
        const browser = getMockBrowser();
        browser.pages = async () => [];
        browser.targets = () => [];
        return await createConnectedMcpContext(
          browser,
          {
            config: createMockServerConfig({
              performanceCrux: false,
              allowedUrlPattern: options.allowlist,
              blockedUrlPattern: options.blocklist,
            }),
            heapSnapshotManager: new HeapSnapshotManager(new TaskRunner()),
            tabOwnership: createMockTabOwnershipContext(),
          },
          Locator,
        );
      }

      async function withServers<T>(
        servers: TestServer[],
        callback: () => Promise<T>,
      ): Promise<T> {
        for (const server of servers) {
          await server.start();
        }
        try {
          return await callback();
        } finally {
          for (const server of servers.reverse()) {
            await server.stop();
          }
        }
      }
      it('respects blocklist by throwing if blocked', async () => {
        await withMcpContext(
          async (_response, context) => {
            await assert.rejects(() =>
              context.loadResource('https://example.com/blocked'),
            );
          },
          {
            blockedUrlPattern: ['https://example.com/blocked*'],
          },
        );
      });

      it('respects blocklist by not throwing if not blocked', async () => {
        await withMcpContext(
          async (_response, context) => {
            sinon.stub(globalThis, 'fetch').resolves({
              ok: true,
              text: async () => 'mock data',
            } as Response);

            const content = await context.loadResource(
              'https://example.com/allowed',
            );
            assert.strictEqual(content, 'mock data');
          },
          {
            blockedUrlPattern: ['https://example.com/blocked*'],
          },
        );
      });

      it('respects allowlist by throwing if not allowed', async () => {
        await withMcpContext(
          async (_response, context) => {
            await assert.rejects(() =>
              context.loadResource('https://example.com/blocked'),
            );
          },
          {
            allowedUrlPattern: ['https://example.com/allowed*'],
          },
        );
      });

      it('respects allowlist by not throwing if allowed', async () => {
        await withMcpContext(
          async (_response, context) => {
            sinon.stub(globalThis, 'fetch').resolves({
              ok: true,
              text: async () => 'mock data',
            } as Response);

            const content = await context.loadResource(
              'https://example.com/allowed',
            );
            assert.strictEqual(content, 'mock data');
          },
          {
            allowedUrlPattern: ['https://example.com/allowed*'],
          },
        );
      });

      it('rejects redirects outside the allowlist', async () => {
        const allowedServer = new TestServer(TestServer.randomPort());
        const forbiddenServer = new TestServer(TestServer.randomPort());
        forbiddenServer.addRoute('/secret', (_req, res) => {
          res.end('FORBIDDEN_BODY');
        });
        allowedServer.addRoute('/redirect', (_req, res) => {
          res.writeHead(302, {
            Location: forbiddenServer.getRoute('/secret'),
          });
          res.end();
        });
        await withServers([allowedServer, forbiddenServer], async () => {
          const context = await createNetworkPolicyContext({
            allowlist: [allowedServer.getRoute('/redirect')],
          });
          try {
            await assert.rejects(
              () => context.loadResource(allowedServer.getRoute('/redirect')),
              /Not allowed by allowlist/,
            );
          } finally {
            context.dispose();
          }
        });
      });

      it('rejects redirects into the blocklist', async () => {
        const allowedServer = new TestServer(TestServer.randomPort());
        const forbiddenServer = new TestServer(TestServer.randomPort());
        forbiddenServer.addRoute('/secret', (_req, res) => {
          res.end('FORBIDDEN_BODY');
        });
        allowedServer.addRoute('/redirect', (_req, res) => {
          res.writeHead(302, {
            Location: forbiddenServer.getRoute('/secret'),
          });
          res.end();
        });
        await withServers([allowedServer, forbiddenServer], async () => {
          const context = await createNetworkPolicyContext({
            blocklist: [forbiddenServer.getRoute('/secret')],
          });
          try {
            await assert.rejects(
              () => context.loadResource(allowedServer.getRoute('/redirect')),
              /Blocked by blocklist/,
            );
          } finally {
            context.dispose();
          }
        });
      });

      it('rejects a blocked intermediate redirect hop', async () => {
        const startServer = new TestServer(TestServer.randomPort());
        const blockedServer = new TestServer(TestServer.randomPort());
        const finalServer = new TestServer(TestServer.randomPort());
        finalServer.addRoute('/final', (_req, res) => {
          res.end('FINAL_BODY');
        });
        blockedServer.addRoute('/bounce', (_req, res) => {
          res.writeHead(302, {
            Location: finalServer.getRoute('/final'),
          });
          res.end();
        });
        startServer.addRoute('/redirect', (_req, res) => {
          res.writeHead(302, {
            Location: blockedServer.getRoute('/bounce'),
          });
          res.end();
        });
        await withServers(
          [startServer, blockedServer, finalServer],
          async () => {
            const context = await createNetworkPolicyContext({
              blocklist: [blockedServer.getRoute('/bounce')],
            });
            try {
              await assert.rejects(
                () => context.loadResource(startServer.getRoute('/redirect')),
                /Blocked by blocklist/,
              );
            } finally {
              context.dispose();
            }
          },
        );
      });

      it('follows redirects when every hop is allowed', async () => {
        const server = new TestServer(TestServer.randomPort());
        server.addRoute('/final', (_req, res) => {
          res.end('ALLOWED_BODY');
        });
        server.addRoute('/redirect', (_req, res) => {
          res.writeHead(302, {
            Location: server.getRoute('/final'),
          });
          res.end();
        });
        await withServers([server], async () => {
          const context = await createNetworkPolicyContext({
            allowlist: [server.baseUrl + '/*'],
          });
          try {
            assert.strictEqual(
              await context.loadResource(server.getRoute('/redirect')),
              'ALLOWED_BODY',
            );
          } finally {
            context.dispose();
          }
        });
      });
    });

    describe('getDevToolsData', () => {
      it('returns devtools data from passed page', async () => {
        await withMcpContext(async (_response, context) => {
          const mockPage = sinon.createStubInstance(McpPage);
          mockPage.getDevToolsData.resolves({cdpBackendNodeId: 42});
          const result = await context.getDevToolsData(mockPage);
          assert.deepStrictEqual(result, {cdpBackendNodeId: 42});
        });
      });

      it('returns undefined when getDevToolsData times out', async () => {
        await withMcpContext(async (_response, context) => {
          const mockPage = sinon.createStubInstance(McpPage);
          mockPage.getDevToolsData.returns(
            new Promise(resolve => {
              setTimeout(() => resolve({cdpBackendNodeId: 100}), 600);
            }),
          );
          const result = await context.getDevToolsData(mockPage);
          assert.strictEqual(result, undefined);
        });
      });

      it('returns empty object from selected page when devtools is closed', async () => {
        await withMcpContext(async (_response, context) => {
          const result = await context.getDevToolsData();
          assert.deepStrictEqual(result, {});
        });
      });
    });

    describe('getSelectedMcpPageUrl', () => {
      it('returns url from passed page when open', async () => {
        await withMcpContext(async (_response, context) => {
          const page = await context.newPage();
          const result = context.getSelectedMcpPageUrl(page);
          assert.strictEqual(result, page.pptrPage.url());
        });
      });

      it('returns undefined from passed page when closed', async () => {
        await withMcpContext(async (_response, context) => {
          const page = await context.newPage();
          await page.pptrPage.close();
          const result = context.getSelectedMcpPageUrl(page);
          assert.strictEqual(result, undefined);
        });
      });

      it('returns url from selected page when no page passed', async () => {
        await withMcpContext(async (_response, context) => {
          const page = context.getSelectedMcpPage();
          const result = context.getSelectedMcpPageUrl();
          assert.strictEqual(result, page.pptrPage.url());
        });
      });

      it('returns undefined when getSelectedMcpPage throws', async () => {
        await withMcpContext(async (_response, context) => {
          sinon
            .stub(context, 'getSelectedMcpPage')
            .throws(new Error('No page selected'));
          const result = context.getSelectedMcpPageUrl();
          assert.strictEqual(result, undefined);
        });
      });

      it('returns undefined when selected page is closed and getSelectedMcpPage throws', async () => {
        await withMcpContext(async (_response, context) => {
          const page = context.getSelectedMcpPage();
          await page.pptrPage.close();
          assert.throws(() => context.getSelectedMcpPage());
          const result = context.getSelectedMcpPageUrl();
          assert.strictEqual(result, undefined);
        });
      });
    });
  });

  describe('onConfigChanged', () => {
    it('reads the updated CrUX setting from the shared config', async () => {
      const config = createMockServerConfig({
        performanceCrux: true,
      });
      const context = await createMockContext({config});

      await updateConfig(config, context, {performanceCrux: false});

      assert.strictEqual(context.isCruxEnabled(), false);
    });

    it('updates sourceMaps on existing pages only when changed', async () => {
      const config = createMockServerConfig({
        sourceMaps: true,
      });
      const context = await createMockContext({config});
      const mcpPage = context.getSelectedMcpPage();
      const syncSourceMapsSpy = sinon.spy(mcpPage, 'syncSourceMaps');

      await updateConfig(config, context, {sourceMaps: true});
      sinon.assert.notCalled(syncSourceMapsSpy);

      await updateConfig(config, context, {sourceMaps: false});
      sinon.assert.calledOnceWithExactly(syncSourceMapsSpy);

      syncSourceMapsSpy.resetHistory();
      await updateConfig(config, context, {
        performanceCrux: false,
        sourceMaps: false,
      });
      sinon.assert.notCalled(syncSourceMapsSpy);

      await updateConfig(config, context, {sourceMaps: true});
      sinon.assert.calledOnceWithExactly(syncSourceMapsSpy);
    });

    it('updates browser network restrictions only when blockedUrlPattern or allowedUrlPattern changes', async () => {
      const browser = createMockPuppeteerBrowser();
      const config = createMockServerConfig();
      const context = await createMockContext({browser, config});
      const mcpPage = context.getSelectedMcpPage();
      const clearNetworkConditionsSpy = sinon.spy(
        mcpPage,
        'clearNetworkConditions',
      );

      await updateConfig(config, context, {performanceCrux: false});
      sinon.assert.notCalled(browser.restrictNetwork);
      sinon.assert.notCalled(clearNetworkConditionsSpy);

      await updateConfig(config, context, {
        blockedUrlPattern: ['https://blocked.example.com/*'],
      });
      sinon.assert.calledOnceWithExactly(clearNetworkConditionsSpy);
      sinon.assert.calledOnceWithExactly(browser.restrictNetwork, {
        blocklist: ['https://blocked.example.com/*'],
        allowlist: undefined,
      });
      sinon.assert.callOrder(
        clearNetworkConditionsSpy,
        browser.restrictNetwork,
      );

      browser.restrictNetwork.resetHistory();
      clearNetworkConditionsSpy.resetHistory();
      await updateConfig(config, context, {
        blockedUrlPattern: ['https://blocked.example.com/*'],
      });
      sinon.assert.notCalled(browser.restrictNetwork);
      sinon.assert.notCalled(clearNetworkConditionsSpy);

      await updateConfig(config, context, {
        blockedUrlPattern: undefined,
        allowedUrlPattern: ['https://allowed.example.com/*'],
      });
      sinon.assert.calledOnceWithExactly(clearNetworkConditionsSpy);
      sinon.assert.calledOnceWithExactly(browser.restrictNetwork, {
        blocklist: undefined,
        allowlist: ['https://allowed.example.com/*'],
      });
      sinon.assert.callOrder(
        clearNetworkConditionsSpy,
        browser.restrictNetwork,
      );

      browser.restrictNetwork.resetHistory();
      clearNetworkConditionsSpy.resetHistory();
      await updateConfig(config, context, {
        allowedUrlPattern: undefined,
      });
      sinon.assert.calledOnceWithExactly(browser.restrictNetwork, {
        blocklist: undefined,
        allowlist: undefined,
      });
      sinon.assert.notCalled(clearNetworkConditionsSpy);
    });

    it('does not connect a browser when network restrictions change before ensureBrowser() is called', async () => {
      const config = createMockServerConfig();
      const getBrowser = sinon
        .stub<[], Promise<Browser>>()
        .resolves(createMockPuppeteerBrowser());
      const taskRunner = new TaskRunner();
      const context = McpContext.create(
        undefined,
        {
          config,
          heapSnapshotManager: new HeapSnapshotManager(taskRunner),
          taskRunner,
          tabOwnership: createMockTabOwnershipContext(),
          getBrowser,
        },
        Locator,
      );

      await updateConfig(config, context, {
        blockedUrlPattern: ['https://blocked.example.com/*'],
      });

      sinon.assert.notCalled(getBrowser);
      context.dispose();
    });

    it('reads updated blockedUrlPattern and allowedUrlPattern in loadResource', async () => {
      sinon.stub(globalThis, 'fetch').callsFake(async () => new Response('ok'));
      const config = createMockServerConfig();
      const context = await createMockContext({config});

      assert.strictEqual(
        await context.loadResource('https://example.com/resource.map'),
        'ok',
      );

      await updateConfig(config, context, {
        blockedUrlPattern: ['https://example.com/*'],
      });
      await assert.rejects(
        context.loadResource('https://example.com/resource.map'),
        /Blocked by blocklist/,
      );

      await updateConfig(config, context, {
        blockedUrlPattern: undefined,
        allowedUrlPattern: ['https://allowed.example.com/*'],
      });
      await assert.rejects(
        context.loadResource('https://example.com/resource.map'),
        /Not allowed by allowlist/,
      );
      assert.strictEqual(
        await context.loadResource('https://allowed.example.com/resource.map'),
        'ok',
      );
    });

    it('refreshes the pages when experimentalIncludeAllPages changes', async () => {
      const config = createMockServerConfig({
        experimentalIncludeAllPages: false,
      });
      const context = await createMockContext({config});
      const snapshotSpy = sinon.spy(context, 'createPagesSnapshot');

      await updateConfig(config, context, {experimentalIncludeAllPages: true});

      sinon.assert.calledOnceWithExactly(snapshotSpy);
    });

    it('releases feature state when capabilities transition from enabled to disabled', async () => {
      const config = createMockServerConfig({
        memoryDebugging: true,
      });
      const context = await createMockContext({config});
      const releaseScreencasts = sinon
        .stub(context, 'releaseScreencasts')
        .resolves();
      const releaseHeapSnapshots = sinon.stub(context, 'releaseHeapSnapshots');
      const releasePerformanceTrace = sinon
        .stub(context, 'releasePerformanceTrace')
        .resolves();
      const releaseDevToolsComments = sinon.stub(
        context,
        'releaseDevToolsComments',
      );

      await updateConfig(config, context, {
        categoryDebugging: false,
        categoryPerformance: false,
        memoryDebugging: false,
      });

      sinon.assert.calledOnceWithExactly(releaseScreencasts);
      sinon.assert.calledOnceWithExactly(releaseHeapSnapshots);
      sinon.assert.calledOnceWithExactly(releasePerformanceTrace);
      sinon.assert.calledOnceWithExactly(releaseDevToolsComments);
    });

    it('does not release state of capabilities that stay enabled or stay disabled', async () => {
      const config = createMockServerConfig({
        memoryDebugging: false,
      });
      const context = await createMockContext({config});
      const releaseScreencasts = sinon
        .stub(context, 'releaseScreencasts')
        .resolves();
      const releaseHeapSnapshots = sinon.stub(context, 'releaseHeapSnapshots');
      const releasePerformanceTrace = sinon
        .stub(context, 'releasePerformanceTrace')
        .resolves();
      const releaseDevToolsComments = sinon.stub(
        context,
        'releaseDevToolsComments',
      );

      await updateConfig(config, context, {
        memoryDebugging: false,
      });

      sinon.assert.notCalled(releaseScreencasts);
      sinon.assert.notCalled(releaseHeapSnapshots);
      sinon.assert.notCalled(releasePerformanceTrace);
      sinon.assert.notCalled(releaseDevToolsComments);
    });
  });

  describe('releaseState', () => {
    it('stops and clears the screencast recording', async () => {
      const context = await createMockContext();
      const page = context.getSelectedMcpPage();
      const recorder = sinon.createStubInstance(CdpScreenRecording);
      recorder.stop.resolves();
      page.setScreenRecorder({recorder, filePath: '/tmp/video.mp4'});

      await context.releaseScreencasts();

      sinon.assert.calledOnceWithExactly(recorder.stop);
      assert.strictEqual(page.getScreenRecorder(), null);
    });

    it('retains the screencast recording and reports an unconfirmed stop', async () => {
      const context = await createMockContext();
      const page = context.getSelectedMcpPage();
      const recorder = sinon.createStubInstance(CdpScreenRecording);
      recorder.stop.rejects(new Error('native recording error'));
      const recording = {recorder, filePath: '/tmp/video.mp4'};
      page.setScreenRecorder(recording);

      await assert.rejects(
        context.releaseScreencasts(),
        /native recording error/,
      );

      sinon.assert.calledOnceWithExactly(recorder.stop);
      assert.strictEqual(page.getScreenRecorder(), recording);
      recorder.stop.resolves();
      await context.releaseScreencasts();
      assert.strictEqual(page.getScreenRecorder(), null);
    });

    it('retains a running trace and reports an unconfirmed stop', async () => {
      const {page: pptrPage, target} = createPageTarget();
      const context = await createMockContext({targets: [target]});
      const page = context.getSelectedMcpPage();
      page.setIsRunningPerformanceTrace(true);
      pptrPage.tracing.stop.rejects(new Error('trace stop unconfirmed'));

      await assert.rejects(
        context.releasePerformanceTrace(),
        /trace stop unconfirmed/,
      );

      sinon.assert.calledOnceWithExactly(pptrPage.tracing.stop);
      assert.strictEqual(context.isRunningPerformanceTrace(), true);
      pptrPage.tracing.stop.resolves(new Uint8Array());
      await context.releasePerformanceTrace();
      assert.strictEqual(context.isRunningPerformanceTrace(), false);
    });

    it('disposes loaded heap snapshots', async () => {
      const heapSnapshotManager = new HeapSnapshotManager(new TaskRunner());
      const context = await createMockContext({
        heapSnapshotManager,
      });
      await context.getHeapSnapshotStats(
        path.join(process.cwd(), 'tests/fixtures/example.heapsnapshot'),
      );

      context.releaseHeapSnapshots();

      assert.strictEqual(heapSnapshotManager.hasSnapshots(), false);
    });

    it('does not dispose heapSnapshotManager when no snapshots are loaded', async () => {
      const heapSnapshotManager = new HeapSnapshotManager(new TaskRunner());
      const disposeSpy = sinon.spy(heapSnapshotManager, 'dispose');
      const context = await createMockContext({heapSnapshotManager});

      context.releaseHeapSnapshots();

      sinon.assert.notCalled(disposeSpy);
    });

    it('stops the running performance trace and clears recorded traces', async () => {
      const {page: pptrPage, target} = createPageTarget();
      const context = await createMockContext({targets: [target]});
      context.getSelectedMcpPage().setIsRunningPerformanceTrace(true);
      const traceResult = await parseRawTraceBuffer(
        loadTraceAsBuffer('basic-trace.json.gz'),
      );
      assert.ok(traceResultIsSuccess(traceResult));
      context.storeTraceRecording(traceResult);

      await context.releasePerformanceTrace();

      sinon.assert.calledOnceWithExactly(pptrPage.tracing.stop);
      assert.strictEqual(context.isRunningPerformanceTrace(), false);
      assert.deepStrictEqual(context.recordedTraces(), []);
    });

    it('disposes comment bridges once per page when devtoolsComments is released', async () => {
      const context = await createMockContext();
      const mcpPage = context.getSelectedMcpPage();
      const disposeCommentBridgeSpy = sinon.spy(
        mcpPage,
        'disposeCommentBridge',
      );

      context.releaseDevToolsComments();

      sinon.assert.calledOnceWithExactly(disposeCommentBridgeSpy);
    });
  });

  describe('onBrowserClosed', () => {
    it('disposes browser state and surfaces a reconnect notice on the next connection', async () => {
      const browser1 = createMockPuppeteerBrowser();
      browser1.targets.returns([createPageTarget().target]);
      const browser2 = createMockPuppeteerBrowser();
      browser2.targets.returns([createPageTarget().target]);
      const getBrowser = sinon
        .stub<[], Promise<Browser>>()
        .onFirstCall()
        .resolves(browser1)
        .onSecondCall()
        .resolves(browser2);
      const taskRunner = new TaskRunner();
      const context = McpContext.create(
        undefined,
        {
          config: createMockServerConfig(),
          heapSnapshotManager: new HeapSnapshotManager(taskRunner),
          taskRunner,
          tabOwnership: createMockTabOwnershipContext(),
          getBrowser,
        },
        Locator,
      );

      await context.ensureBrowser();
      assert.strictEqual(context.consumeReconnectNotice(), false);
      const [firstPage] = context.getPages();
      assert.ok(firstPage);
      const disposeSpy = sinon.spy(firstPage, 'dispose');

      await context.onBrowserClosed();

      sinon.assert.calledOnceWithExactly(disposeSpy);
      assert.deepStrictEqual(context.getPages(), []);
      assert.throws(() => context.browser, /Not connected to a browser/);

      await context.ensureBrowser();
      assert.strictEqual(context.consumeReconnectNotice(), true);
      context.dispose();
    });

    it('is a no-op before a browser connects', async () => {
      const browser = createMockPuppeteerBrowser();
      browser.targets.returns([createPageTarget().target]);
      const getBrowser = sinon.stub<[], Promise<Browser>>().resolves(browser);
      const taskRunner = new TaskRunner();
      const context = McpContext.create(
        undefined,
        {
          config: createMockServerConfig(),
          heapSnapshotManager: new HeapSnapshotManager(taskRunner),
          taskRunner,
          tabOwnership: createMockTabOwnershipContext(),
          getBrowser,
        },
        Locator,
      );

      await context.onBrowserClosed();
      await context.ensureBrowser();

      assert.strictEqual(context.consumeReconnectNotice(), false);
      context.dispose();
    });
  });

  describe('extension operation deadline', () => {
    it('leaves no deadline timer pending after an install completes', async () => {
      const browser = createMockPuppeteerBrowser();
      browser.installExtension.resolves(createMockExtension({id: 'abcdef'}));
      const context = await createMockContext({browser});
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });

      const id = await context.installExtension('/tmp/extension');

      assert.strictEqual(id, 'abcdef');
      sinon.assert.calledOnceWithExactly(
        browser.installExtension,
        '/tmp/extension',
      );
      assert.strictEqual(clock.countTimers(), 0);
    });

    it('leaves no deadline timer pending after an uninstall completes', async () => {
      const browser = createMockPuppeteerBrowser();
      browser.uninstallExtension.resolves();
      const context = await createMockContext({browser});
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });

      await context.uninstallExtension('abcdef');

      sinon.assert.calledOnceWithExactly(browser.uninstallExtension, 'abcdef');
      assert.strictEqual(clock.countTimers(), 0);
    });

    it('reports an install past the deadline as possibly still completing', async () => {
      const browser = createMockPuppeteerBrowser();
      browser.installExtension.returns(new Promise(() => {}));
      const context = await createMockContext({browser});
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });

      const assertion = assert.rejects(
        context.installExtension('/tmp/extension'),
        /may still complete/,
      );
      await clock.runAllAsync();
      await assertion;
    });

    it('reports an uninstall past the deadline with the retry hazard', async () => {
      const browser = createMockPuppeteerBrowser();
      browser.uninstallExtension.returns(new Promise(() => {}));
      const context = await createMockContext({browser});
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });

      const assertion = assert.rejects(
        context.uninstallExtension('abcdef'),
        /could not find extension/,
      );
      await clock.runAllAsync();
      await assertion;
    });
  });

  describe('extensions', () => {
    const server = serverHooks();

    it('manages extension lifecycle (install, list, get, reload, triggerAction, and uninstall)', async () => {
      await withMcpContext(
        async (_response, context) => {
          const extensionId = await context.installExtension(
            EXTENSION_WITH_SW_PATH,
          );

          let extensions = await context.listExtensions();
          assert.ok(
            extensions.has(extensionId),
            `Extension with ID "${extensionId}" should be installed`,
          );

          const extension = await context.getExtension(extensionId);
          assert.ok(extension, 'Extension should be returned');
          assert.strictEqual(extension.id, extensionId);
          assert.strictEqual(extension.path, EXTENSION_WITH_SW_PATH);

          await context.installExtension(extension.path);
          extensions = await context.listExtensions();
          assert.ok(
            extensions.has(extensionId),
            'Extension should still be installed after reload',
          );

          const targetsBefore = context.browser.targets();
          const pageTargetBefore = targetsBefore.find(
            t => t.type() === 'page' && t.url().includes(extensionId),
          );
          assert.ok(!pageTargetBefore, 'Page should not exist before action');

          await context.triggerExtensionAction(extensionId);

          const pageTargetAfter = await context.browser.waitForTarget(
            t => t.type() === 'page' && t.url().includes(extensionId),
          );
          assert.ok(pageTargetAfter, 'Page should exist after action');

          await context.uninstallExtension(extensionId);
          extensions = await context.listExtensions();
          assert.ok(
            !extensions.has(extensionId),
            `Extension with ID "${extensionId}" should NOT be installed`,
          );

          const targets = context.browser.targets();
          assertNoServiceWorkerReported(targets, extensionId);
        },
        {},
        {
          categoryExtensions: true,
        },
      );
    });

    it('verifies that content script console logs are received', async () => {
      await withMcpContext(
        async (_response, context) => {
          server.addHtmlRoute(
            '/test-content-script',
            html`<h1>Test Content Script</h1>`,
          );
          const url = server.getRoute('/test-content-script');

          const extensionId = await context.installExtension(
            EXTENSION_CONTENT_SCRIPT_PATH,
          );

          const mcpPage = context.getSelectedMcpPage();
          const page = mcpPage.pptrPage;

          await page.goto(url);

          const messages = mcpPage.getConsoleData(true);
          const hasContentScriptLog = messages.some(
            message =>
              'text' in message &&
              typeof message.text === 'function' &&
              message.text().includes('from content script!'),
          );
          assert.ok(
            hasContentScriptLog,
            'Console output should contain message from content script.',
          );

          await context.uninstallExtension(extensionId);
        },
        {},
        {
          categoryExtensions: true,
        },
      );
    });
  });
});
