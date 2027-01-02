// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert';
import {ChildProcess, spawn} from 'node:child_process';
import {getEventListeners} from 'node:events';
import {chmod, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {afterEach, describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';
import sinon from 'sinon';

import {ConfigLocator} from '../src/config/ConfigLocator.js';
import {ConfigParser} from '../src/config/ConfigParser.js';
import {McpContext} from '../src/McpContext.js';
import {McpPage} from '../src/McpPage.js';
import {McpResponse} from '../src/McpResponse.js';
import {ownershipStoreError} from '../src/ownership/FileLocks.js';
import {loadState, resolveClientKey} from '../src/ownership/session-state.mjs';
import {OwnershipError} from '../src/ownership/types.js';
import {HeapSnapshotManager} from '../src/processors/HeapSnapshotManager.js';
import {TabDiagnostics} from '../src/TabDiagnostics.js';
import {ClearcutLogger} from '../src/telemetry/ClearcutLogger.js';
import {FilePersistence} from '../src/telemetry/persistence.js';
import {McpClient, WatchdogMessageType} from '../src/telemetry/types.js';
import {WatchdogClient} from '../src/telemetry/WatchdogClient.js';
import {TimeoutError, type Browser} from '../src/third_party/browser.js';
import {
  ProtocolError,
  ProtocolErrorCode,
  zod,
} from '../src/third_party/index.js';
import {TOOL_CALL_TIMEOUT_MS, ToolHandler} from '../src/ToolHandler.js';
import {ToolCategory} from '../src/tools/categories.js';
import {emulate} from '../src/tools/emulation.js';
import {
  click,
  fill,
  hover,
  fillForm,
  pressKey,
  typeText,
} from '../src/tools/input.js';
import {listNetworkRequests} from '../src/tools/network.js';
import {
  managePageOwnership,
  listPages,
  navigatePage,
  newPage,
  openTabPair,
  switchTab,
  selectPage,
  tabSession,
} from '../src/tools/pages.js';
import {startScreencast} from '../src/tools/screencast.js';
import {screenshot} from '../src/tools/screenshot.js';
import {evaluateScript} from '../src/tools/script.js';
import {takeSnapshot, waitFor} from '../src/tools/snapshot.js';
import {
  ElementLookupError,
  defineBrowserlessTool,
  definePageTool,
  defineTool,
  type AnyToolDefinition,
  type BrowserlessToolDefinition,
  type DefinedPageTool,
  type DevToolsData,
  type ToolDefinition,
  type ToolConcurrency,
} from '../src/tools/ToolDefinition.js';
import {createTools} from '../src/tools/tools.js';
import {executeWebMcpTool} from '../src/tools/webmcp.js';
import {formatToolDiagnostic, markToolError} from '../src/utils/errorHandling.js';
import {saveLogsToFile, flushLogs} from '../src/utils/logger.js';
import {TaskRunner, type TaskQueue} from '../src/utils/TaskRunner.js';

import {
  createMockMcpContext,
  createMockClickObservation,
  createMockParsedArguments,
  createMockPuppeteerBrowser,
  createMockPuppeteerConnection,
  createMockPuppeteerTarget,
  createMockMcpPage,
  createMockServerConfig,
  createMockElementHandle,
  createMockDialog,
  createMockWebMCPTool,
} from './mocks.js';
import {createSessionPair} from './ownership/utils.js';
import {
  createTempDir,
  createTestTabOwnership,
  getMockBrowser,
  getMockResponse,
  getTextContent,
  settle,
  withMcpContext,
} from './utils.js';

describe('ToolHandler', () => {
  for (const structured of [false, true]) {
    for (const operation of ['list_pages', 'new_page', 'take_snapshot']) {
      for (const stage of ['setup', 'queue', 'validation', 'connection']) {
        it(`unmarked failures have bounded stages: ${operation}/${stage} (structured=${structured})`, async () => {
          const args = createMockParsedArguments({
            experimentalStructuredContent: structured,
          });
          const context = createMockMcpContext();
          context.ensureBrowser.resolves(createMockPuppeteerBrowser());
          const original = new Error('fixture failure', {
            cause: new TypeError('fixture cause'),
          });
          if (stage === 'queue') {
            sinon.stub(context.taskQueue, 'scheduleTask').rejects(original);
          }
          if (stage === 'connection') {
            context.ensureBrowser.rejects(original);
          }
          const tool = createTools(args).find(tool => tool.name === operation);
          assert.ok(tool);
          const result = await new ToolHandler(
            tool,
            createMockServerConfig(args),
            async () => {
              if (stage === 'setup') {
                throw original;
              }
              return context;
            },
            () => {},
          ).handle(stage === 'validation' ? {unexpected: true} : {
            ...(operation === 'new_page' ? {url: 'https://fixture.test/'} : {}),
            ...(operation === 'take_snapshot' && stage === 'connection'
              ? {pageId: 1}
              : {}),
          });
          if (stage === 'connection') {
            sinon.assert.calledOnce(context.ensureBrowser);
          }
          assert.equal(result.isError, true);
          const data = result.structuredContent;
          assert.ok(data && typeof data === 'object');
          const diagnostic = Reflect.get(data, 'diagnostic');
          assert.ok(diagnostic && typeof diagnostic === 'object');
          assert.equal(Reflect.get(diagnostic, 'stage'), stage);
          if (stage !== 'validation') {
            assert.match(getTextContent(result.content[0]), /fixture failure\nCause: TypeError: fixture cause/);
          }
          assert.equal(Reflect.get(data, 'errorCode'), undefined);
          const codes: Record<string, string> = {
            setup: 'SETUP_FAILED',
            queue: 'QUEUE_FAILED',
            validation: 'INVALID_BROWSER_ARGUMENTS',
            connection: 'CONNECTION_FAILED',
          };
          assert.deepEqual(Reflect.get(data, 'browserFailure'), {
            operation,
            source: 'server',
            stage,
            code: codes[stage],
            outcome: 'refused',
            ...(operation === 'new_page' ? {creation: 'not-started'} : {}),
          });
          sinon.assert.notCalled(context.confirmTabList);
        });
      }
    }

    it(`unmarked admission is bounded and cancellation stays cancellation (structured=${structured})`, async () => {
      const args = createMockParsedArguments({experimentalStructuredContent: structured});
      const context = createMockMcpContext();
      context.assertTabListCurrent.throws(new Error('TAB_LIST_REQUIRED'));
      const handler = new ToolHandler(takeSnapshot(args), createMockServerConfig(args), async () => context, () => {});
      const result = await handler.handle();
      assert.equal(result.isError, true);
      const data = result.structuredContent;
      assert.ok(data && typeof data === 'object');
      assert.equal(Reflect.get(data, 'errorCode'), undefined);
      assert.deepEqual(Reflect.get(data, 'browserFailure'), {
        operation: 'take_snapshot', source: 'server', stage: 'admission',
        code: 'TOOL_UNAVAILABLE', outcome: 'refused',
      });
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(handler.handle({}, {signal: controller.signal}), {name: 'AbortError'});
    });

    it(`disabled snapshot refuses admission without connecting (structured=${structured})`, async () => {
      const args = createMockParsedArguments({
        experimentalStructuredContent: structured,
        categoryDebugging: false,
      });
      const context = createMockMcpContext();
      const result = await new ToolHandler(
        takeSnapshot(args),
        createMockServerConfig(args),
        async () => context,
        () => {},
      ).handle();
      assert.equal(result.isError, true);
      const data = result.structuredContent;
      assert.ok(data && typeof data === 'object');
      assert.deepEqual(Reflect.get(data, 'browserFailure'), {
        operation: 'take_snapshot',
        source: 'server',
        stage: 'admission',
        code: 'TOOL_UNAVAILABLE',
        outcome: 'refused',
      });
      sinon.assert.notCalled(context.ensureBrowser);
    });

    it(`unknown execution site does not infer a typed reason (structured=${structured})`, async () => {
      const args = createMockParsedArguments({experimentalStructuredContent: structured});
      const context = createMockMcpContext();
      context.ensureBrowser.resolves(createMockPuppeteerBrowser());
      const tool = {...listPages(args), handler: async () => {
        throw Object.assign(new Error('TARGET_LOST'), {code: 'TAB_NOT_FOUND'});
      }};
      const result = await new ToolHandler(tool, createMockServerConfig(args), async () => context, () => {}).handle();
      assert.equal(result.isError, true);
      const data = result.structuredContent;
      assert.ok(data && typeof data === 'object');
      assert.equal(Reflect.get(data, 'errorCode'), undefined);
      assert.deepEqual(Reflect.get(data, 'browserFailure'), {
        operation: 'list_pages', source: 'server', stage: 'response',
        code: 'UNCLASSIFIED', outcome: 'failed',
      });
    });

    for (const typed of [false, true]) {
      for (const secondary of [false, true]) {
        it(`connection ignores forged codes but preserves trusted legacy codes (typed=${typed}, secondary=${secondary}, structured=${structured})`, async () => {
          const args = createMockParsedArguments({
            experimentalStructuredContent: structured,
          });
          const context = createMockMcpContext();
          const error = Object.assign(new Error('AGENT_CHROME_TIMEOUT'), {
            code: 'AGENT_CHROME_TIMEOUT',
          });
          if (typed) {
            markToolError(error, 'AGENT_CHROME_TIMEOUT');
          }
          context.ensureBrowser.rejects(error);
          const formatting = secondary
            ? sinon.stub(McpResponse.prototype, 'handle').rejects(new Error('secondary formatter'))
            : undefined;
          try {
            const result = await new ToolHandler(
              listPages(args),
              createMockServerConfig(args),
              async () => context,
              () => {},
            ).handle();
            assert.equal(result.isError, true);
            const data = result.structuredContent;
            assert.ok(data && typeof data === 'object');
            assert.equal(
              Reflect.get(data, 'errorCode'),
              typed ? 'AGENT_CHROME_TIMEOUT' : undefined,
            );
            assert.deepEqual(Reflect.get(data, 'diagnostic'), {
              stage: 'connection', message: 'Error: AGENT_CHROME_TIMEOUT',
            });
            assert.deepEqual(Reflect.get(data, 'browserFailure'), {
              operation: 'list_pages',
              source: 'server',
              stage: 'connection',
              code: typed ? 'CONNECTION_TIMEOUT' : 'CONNECTION_FAILED',
              outcome: 'refused',
            });
          } finally {
            formatting?.restore();
          }
        });
      }
    }

    for (const missing of [false, true]) {
      it(`missing or untyped connection error cannot claim a timeout (missing=${missing}, structured=${structured})`, async () => {
        const args = createMockParsedArguments({
          experimentalStructuredContent: structured,
        });
        const context = createMockMcpContext();
        let accesses = 0;
        const untyped = Object.defineProperty(new Error('CONNECTION_TIMEOUT'), 'code', {
          get() {
            accesses++;
            throw new Error('fixture code getter');
          },
        });
        context.ensureBrowser.callsFake(async () => {
          throw missing ? undefined : untyped;
        });
        const result = await new ToolHandler(
          listPages(args), createMockServerConfig(args), async () => context, () => {},
        ).handle();
        assert.equal(result.isError, true);
        const data = result.structuredContent;
        assert.ok(data && typeof data === 'object');
        assert.equal(Reflect.get(data, 'errorCode'), undefined);
        assert.deepEqual(Reflect.get(data, 'browserFailure'), {
          operation: 'list_pages', source: 'server', stage: 'connection',
          code: 'CONNECTION_FAILED', outcome: 'refused',
        });
        assert.equal(accesses, 0);
      });
    }

    it(`own connection deadline alone proves CONNECTION_TIMEOUT (structured=${structured})`, async () => {
      const clock = sinon.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']});
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<Browser>();
      const args = createMockParsedArguments({experimentalStructuredContent: structured});
      const context = createMockMcpContext();
      context.ensureBrowser.callsFake(() => {
        entered.resolve();
        return release.promise;
      });
      const abandon = sinon.spy();
      try {
        const pending = new ToolHandler(listPages(args), createMockServerConfig(args), async () => context, abandon).handle();
        await entered.promise;
        await clock.tickAsync(TOOL_CALL_TIMEOUT_MS);
        const result = await pending;
        assert.equal(result.isError, true);
        const data = result.structuredContent;
        assert.ok(data && typeof data === 'object');
        assert.deepEqual(Reflect.get(data, 'browserFailure'), {
          operation: 'list_pages', source: 'server', stage: 'connection',
          code: 'CONNECTION_TIMEOUT', outcome: 'refused',
        });
        sinon.assert.calledOnce(abandon);
        sinon.assert.notCalled(context.confirmTabList);
      } finally {
        release.resolve(createMockPuppeteerBrowser());
        clock.restore();
      }
    });

    for (const phase of ['before-connection', 'after-connection']) {
      it(`admission preserves TAB_LIST_REQUIRED ${phase} (structured=${structured})`, async () => {
        const args = createMockParsedArguments({experimentalStructuredContent: structured});
        const context = createMockMcpContext();
        context.ensureBrowser.resolves(createMockPuppeteerBrowser());
        const failure = markToolError(new Error('fixture admission'), 'TAB_LIST_REQUIRED');
        if (phase === 'before-connection') {
          context.assertTabListCurrent.throws(failure);
        } else {
          context.assertTabListCurrent.onSecondCall().throws(failure);
        }
        const result = await new ToolHandler(takeSnapshot(args), createMockServerConfig(args), async () => context, () => {}).handle({pageId: 1});
        if (phase === 'after-connection') {
          sinon.assert.calledOnce(context.ensureBrowser);
          sinon.assert.calledTwice(context.assertTabListCurrent);
        } else {
          sinon.assert.notCalled(context.ensureBrowser);
          sinon.assert.calledOnce(context.assertTabListCurrent);
        }
        assert.equal(result.isError, true);
        const data = result.structuredContent;
        assert.ok(data && typeof data === 'object');
        assert.equal(Reflect.get(data, 'errorCode'), 'TAB_LIST_REQUIRED');
        assert.deepEqual(Reflect.get(data, 'browserFailure'), {
          operation: 'take_snapshot', source: 'server', stage: 'admission',
          code: 'TAB_LIST_REQUIRED', outcome: 'refused',
        });
        sinon.assert.notCalled(context.confirmTabList);
      });
    }

    for (const notice of [false, true]) {
      for (const fallback of [false, true]) {
        for (const neighbor of [false, true]) {
          it(`notice survives structured false and response fallback (structured=${structured}, notice=${notice}, fallback=${fallback}, neighbor=${neighbor})`, async () => {
            const args = createMockParsedArguments({experimentalStructuredContent: structured});
            const context = createMockMcpContext();
            context.ensureBrowser.resolves(createMockPuppeteerBrowser());
            context.consumeReconnectNotice.returns(notice);
            const formatting = fallback ? sinon.stub(McpResponse.prototype, 'handle').rejects(new Error('fixture formatter')) : undefined;
            try {
              const tool = neighbor ? defineTool(() => ({
                name: 'fixture_neighbor', description: 'Fixture',
                annotations: {category: ToolCategory.NAVIGATION, readOnlyHint: true},
                schema: {}, blockedByDialog: false, concurrency: 'exclusive',
                verifyFilesSchema: {},
                handler: async (_request, response) => { response.appendResponseLine('fixture success'); },
              }))(args) : listPages(args);
              const result = await new ToolHandler(tool, createMockServerConfig(args), async () => context, () => {}).handle();
              assert.equal(result.isError === true, fallback);
              const data = result.structuredContent;
              if (!structured && !fallback && !notice) {
                assert.equal(data, undefined);
              } else {
                assert.ok(data && typeof data === 'object');
                assert.equal(Reflect.get(data, 'reconnected'), notice ? true : undefined);
                if (neighbor || !fallback) {
                  assert.equal(Reflect.get(data, 'browserFailure'), undefined);
                } else {
                  assert.deepEqual(Reflect.get(data, 'browserFailure'), {
                    operation: 'list_pages', source: 'server', stage: 'response',
                    code: 'UNCLASSIFIED', outcome: 'failed',
                  });
                }
                if (!structured && !fallback) {
                  assert.deepEqual(data, {reconnected: true});
                }
              }
              if (fallback) {
                sinon.assert.notCalled(context.confirmTabList);
              }
            } finally {
              formatting?.restore();
            }
          });
        }
      }
    }
  }
  for (const phase of ['devtools', 'response']) {
    for (const canceled of [false, true]) {
      it(`keeps cancellation bound to the exact click until ${phase} delivery (canceled=${canceled})`, async () => {
        const clock = sinon.useFakeTimers({
          toFake: ['setTimeout', 'clearTimeout', 'performance'],
        });
        const f = await createMockClickObservation();
        const args = createMockParsedArguments();
        const page = createMockMcpPage({id: 7, pptrPage: f.page});
        const context = createMockMcpContext({selectedPage: page});
        context.ensureBrowser.resolves(createMockPuppeteerBrowser());
        context.getPageById.returns(page);
        context.getNavigationOwnershipRevision.resolves('revision-a');
        page.getElementByUid.resolves(f.handle);
        page.beginClick.returns(f.observation);
        f.handle.click.callsFake(async () => {
          f.request();
        });
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        if (phase === 'devtools') {
          context.getDevToolsData.callsFake(async () => {
            entered.resolve();
            await release.promise;
            return undefined;
          });
        } else {
          const handle = McpResponse.prototype.handle;
          sinon.stub(McpResponse.prototype, 'handle').callsFake(async function (
            this: McpResponse,
            context,
          ) {
            entered.resolve();
            await release.promise;
            return await handle.call(this, context);
          });
        }
        const controller = new AbortController();
        const handler = new ToolHandler(
          click(args),
          createMockServerConfig(args),
          async () => context,
          () => {},
        );
        const pending = handler.handle(
          {pageId: 7, uid: 'fixture'},
          {signal: controller.signal},
        );
        try {
          await entered.promise;
          assert.equal(f.observation.finish().dispatch, 'returned');
          assert.ok(f.observation.readLate('revision-a'));
          if (canceled) {
            controller.abort();
            await assert.rejects(pending, {name: 'AbortError'});
            assert.equal(f.observation.readLate('revision-a'), undefined);
            assert.equal(f.session.listenerCount('Network.loadingFinished'), 0);
            assert.equal(clock.countTimers(), 0);
          }
          release.resolve();
          await settle();
          if (!canceled) {
            await pending;
            controller.abort();
            f.response();
            f.finished();
            assert.equal(
              f.observation.readLate('revision-a')?.late?.network?.requests[0]
                ?.httpStatus,
              503,
            );
          }
          assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
          sinon.assert.calledOnceWithExactly(f.handle.click, {
            count: 1,
            button: undefined,
          });
        } finally {
          release.resolve();
          f.observation.dispose();
          clock.restore();
        }
      });
    }
  }

  for (const structured of [false, true]) {
    it(`keeps click and navigation late evidence on the same mine row (structured=${structured})`, async () => {
      const args = createMockParsedArguments({
        experimentalStructuredContent: structured,
      });
      const page = createMockMcpPage({id: 7});
      const context = createMockMcpContext({selectedPage: page});
      context.ensureBrowser.resolves(createMockPuppeteerBrowser());
      context.getPageOwnership.resolves({
        state: 'self',
        ownerSessionId: 'owner',
        canClose: true,
      });
      context.getLateClickDiagnostic.resolves({
        stage: 'complete',
        dispatch: 'returned',
        delivery: 'unknown',
        late: {state: 'pending', elapsedMs: 10},
      });
      context.getLateNavigationDiagnostic.resolves({
        operation: 'navigate_page',
        mode: 'reload',
        outcome: 'uncertain',
        stage: 'load',
        reason: 'load-timeout',
        late: {state: 'pending'},
      });
      const result = await new ToolHandler(
        listPages(args),
        createMockServerConfig(args),
        async () => context,
        () => {},
      ).handle({ownership: 'mine'});
      assert.equal(result.isError, undefined);
      assert.ok(result.structuredContent);
      const rows = Reflect.get(result.structuredContent, 'pages');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, 7);
      assert.equal(rows[0].clickDiagnostic.late.state, 'pending');
      assert.equal(rows[0].navigationDiagnostic.late.state, 'pending');
    });
  }

  for (const structured of [false, true]) {
    for (const fallback of [false, true]) {
      for (const rejected of [false, true]) {
        it(`delivers click dispatch and the original cause (structured=${structured}, fallback=${fallback}, rejected=${rejected})`, async () => {
          const args = createMockParsedArguments({
            experimentalStructuredContent: structured,
          });
          const page = createMockMcpPage({id: 7});
          const context = createMockMcpContext({selectedPage: page});
          context.ensureBrowser.resolves(createMockPuppeteerBrowser());
          context.getPageById.withArgs(page.id).returns(page);
          const {handle} = createMockElementHandle();
          page.getElementByUid.resolves(handle);
          if (rejected) {
            handle.click.rejects(
              new TypeError('native failure', {cause: new Error('inner')}),
            );
          }
          if (fallback) {
            sinon
              .stub(McpResponse.prototype, 'handle')
              .rejects(new Error('formatter failure'));
          }
          const result = await new ToolHandler(
            click(args),
            createMockServerConfig(args),
            async () => context,
            () => {},
          ).handle({pageId: page.id, uid: 'fixture'});
          assert.equal(result.isError === true, rejected || fallback);
          assert.ok(result.structuredContent);
          const report = Reflect.get(
            result.structuredContent,
            'clickDiagnostic',
          );
          assert.equal(report.dispatch, rejected ? 'attempted' : 'returned');
          assert.equal(report.delivery, 'unknown');
          const text = getTextContent(result.content[0]);
          const line = JSON.stringify({clickDiagnostic: report});
          assert.equal(text.split(line).length, 2);
          if (rejected) {
            assert.match(text, /native failure\nCause: Error: inner/);
            assert.ok(text.indexOf('native failure') < text.indexOf(line));
          }
          sinon.assert.calledOnceWithExactly(handle.click, {
            count: 1,
            button: undefined,
          });
        });
      }
    }

    for (const stage of [
      'setup',
      'validation',
      'admission',
      'connection',
      'resolve',
    ]) {
      it(`reports only confirmed early click state at ${stage} (structured=${structured})`, async () => {
        const args = createMockParsedArguments({
          experimentalStructuredContent: structured,
        });
        const page = createMockMcpPage({id: 7});
        const context = createMockMcpContext({selectedPage: page});
        context.ensureBrowser.resolves(createMockPuppeteerBrowser());
        context.getPageById.withArgs(page.id).returns(page);
        if (stage === 'admission') {
          context.assertTabListCurrent.throws(new Error('admission failure'));
        } else if (stage === 'connection') {
          context.ensureBrowser.rejects(new Error('connection failure'));
        } else if (stage === 'resolve') {
          page.getElementByUid.rejects(
            new ElementLookupError('stale fixture', 'INTERACTION_STALE_UID'),
          );
        }
        const result = await new ToolHandler(
          click(args),
          createMockServerConfig(args),
          async () => {
            if (stage === 'setup') {
              throw new Error('setup failure');
            }
            return context;
          },
          () => {},
        ).handle({pageId: 7, uid: stage === 'validation' ? 123 : 'fixture'});
        assert.equal(result.isError, true);
        assert.ok(result.structuredContent);
        const report = Reflect.get(result.structuredContent, 'clickDiagnostic');
        assert.equal(report.stage, stage);
        assert.equal(report.dispatch, 'not-sent');
        assert.equal(report.delivery, 'unknown');
        assert.equal(report.events, undefined);
      });
    }
  }

  for (const structured of [false, true]) {
    for (const fallback of [false, true]) {
      it(`keeps navigation evidence and cause in the response (structured=${structured}, fallback=${fallback})`, async () => {
        const args = createMockParsedArguments({
          experimentalStructuredContent: structured,
        });
        const page = createMockMcpPage({id: 7});
        const context = createMockMcpContext({selectedPage: page});
        context.ensureBrowser.resolves(createMockPuppeteerBrowser());
        context.getPageById.withArgs(page.id).returns(page);
        const error = new Error('original', {cause: new TypeError('inner')});
        page.pptrPage.reload.rejects(error);
        if (fallback) {
          sinon
            .stub(McpResponse.prototype, 'handle')
            .rejects(new Error('formatter'));
        }
        const result = await new ToolHandler(
          navigatePage(args),
          createMockServerConfig(args),
          async () => context,
          () => {},
        ).handle({pageId: page.id, type: 'reload'});
        assert.equal(result.isError, true);
        assert.ok(result.structuredContent);
        assert.equal(
          Reflect.get(result.structuredContent, 'navigationDiagnostic')
            .operation,
          'navigate_page',
        );
        assert.equal(
          Reflect.get(result.structuredContent, 'diagnostic').message,
          'Error: original\nCause: TypeError: inner',
        );
        const text = getTextContent(result.content[0]);
        const navigationLine = JSON.stringify({
          navigationDiagnostic: Reflect.get(
            result.structuredContent,
            'navigationDiagnostic',
          ),
        });
        assert.equal(text.split(navigationLine).length, 2);
        assert.ok(text.includes('Error: original\nCause: TypeError: inner'));
        assert.ok(
          text.indexOf('Error: original\nCause: TypeError: inner') <
            text.indexOf(navigationLine),
        );
        sinon.assert.calledOnceWithExactly(page.pptrPage.reload, {
          timeout: undefined,
          ignoreCache: undefined,
        });
      });
    }

    for (const operation of ['new_page', 'navigate_page']) {
      for (const fallback of [false, true]) {
        it(`keeps HTTP 503 observable for ${operation} with structured=${structured}, fallback=${fallback}`, async () => {
          const args = createMockParsedArguments({
            experimentalStructuredContent: structured,
          });
          const page = createMockMcpPage({id: 7});
          page.pptrPage.reload.resolves(getMockResponse({status: 503}));
          page.pptrPage.goto.resolves(getMockResponse({status: 503}));
          const context = createMockMcpContext({selectedPage: page});
          context.newPage.resolves(page);
          context.ensureBrowser.resolves(createMockPuppeteerBrowser());
          context.getPageById.withArgs(page.id).returns(page);
          if (fallback) {
            sinon
              .stub(McpResponse.prototype, 'handle')
              .rejects(new Error('formatter'));
          }
          const tool =
            operation === 'new_page' ? newPage(args) : navigatePage(args);
          const params =
            operation === 'new_page'
              ? {url: 'https://example.test/'}
              : {pageId: page.id, type: 'reload'};
          const result = await new ToolHandler(
            tool,
            createMockServerConfig(args),
            async () => context,
            () => {},
          ).handle(params);
          assert.equal(result.isError === true, fallback);
          assert.ok(result.structuredContent);
          const d = Reflect.get(
            result.structuredContent,
            'navigationDiagnostic',
          );
          assert.equal(d.outcome, 'http-error');
          assert.equal(d.httpStatus, 503);
        });
      }
    }

    for (const operation of ['new_page', 'navigate_page']) {
      it(`provides minimal ${operation} evidence before browser setup with structured=${structured}`, async () => {
        const args = createMockParsedArguments({
          experimentalStructuredContent: structured,
        });
        const tool =
          operation === 'new_page' ? newPage(args) : navigatePage(args);
        const result = await new ToolHandler(
          tool,
          createMockServerConfig(args),
          async () => {
            throw new Error('setup');
          },
          () => {},
        ).handle({url: 'https://example.test/'});
        assert.ok(result.structuredContent);
        assert.deepEqual(
          Reflect.get(result.structuredContent, 'navigationDiagnostic'),
          {
            operation,
            mode: 'unknown',
            outcome: 'refused',
            stage: 'setup',
            reason: 'unavailable',
          },
        );
      });
    }
  }

  for (const structured of [false, true]) {
    for (const failure of [
      'setup',
      'validation',
      'connection',
      'execution',
      'fallback',
    ] as const) {
      it(`reports safe tab diagnostics at ${failure} with structured=${structured}`, async () => {
        const args = createMockParsedArguments({
          experimentalStructuredContent: structured,
          bringPagesToFront: false,
          pageIdRouting: true,
          javascriptEvaluation: true,
        });
        const context = createMockMcpContext();
        context.ensureBrowser.resolves(createMockPuppeteerBrowser());
        const cause = new Error('Fixture failure');
        const diagnostics = new TabDiagnostics('switch');
        diagnostics.phase('dispatch');
        diagnostics.dispatched();
        diagnostics.data.pair = 'invalidated';
        diagnostics.attach(cause, 'uncertain');
        context.switchTab.rejects(cause);
        if (failure === 'connection') {
          context.ensureBrowser.rejects(new Error('No browser'));
        }
        if (failure === 'fallback') {
          sinon
            .stub(McpResponse.prototype, 'handle')
            .rejects(new Error('Formatting failed'));
        }
        const handler = new ToolHandler(
          switchTab(args),
          createMockServerConfig(args),
          async () => {
            if (failure === 'setup') {
              throw new Error('No context');
            }
            return context;
          },
          () => {},
        );
        const result = await handler.handle(
          failure === 'validation' ? {pageId: 2} : {fromPageId: 1, pageId: 2},
        );
        assert.equal(result.isError, true);
        assert.ok(result.structuredContent);
        const d = Reflect.get(result.structuredContent, 'tabDiagnostic');
        assert.equal(d.operation, 'switch');
        assert.equal(
          d.status,
          failure === 'execution' || failure === 'fallback'
            ? 'uncertain'
            : 'refused',
        );
        assert.equal(
          d.stage,
          failure === 'execution' || failure === 'fallback'
            ? 'dispatch'
            : failure,
        );
        assert.match(getTextContent(result.content[0]), /"tabDiagnostic":/);
        if (failure !== 'execution' && failure !== 'fallback') {
          assert.equal(d.dispatch, undefined);
          assert.equal(d.observed, undefined);
          sinon.assert.notCalled(context.switchTab);
        }
        sinon.assert.notCalled(context.getDevToolsData);
      });
    }
  }

  for (const structured of [false, true]) {
    it(`keeps the successful switch receipt short and unchanged with structured=${structured}`, async () => {
      const args = createMockParsedArguments({
        experimentalStructuredContent: structured,
        pageIdRouting: true,
        javascriptEvaluation: true,
      });
      const context = createMockMcpContext();
      context.ensureBrowser.resolves(createMockPuppeteerBrowser());
      context.switchTab.resolves({
        fromPageId: 1,
        activePageId: 2,
        visibility: 'confirmed',
      });
      const result = await new ToolHandler(
        switchTab(args),
        createMockServerConfig(args),
        async () => context,
        () => {},
      ).handle({fromPageId: 1, pageId: 2});
      assert.notEqual(result.isError, true);
      assert.equal(
        getTextContent(result.content[0]),
        '{"tabSwitch":{"fromPageId":1,"activePageId":2,"visibility":"confirmed"}}',
      );
      assert.doesNotMatch(JSON.stringify(result), /tabDiagnostic/);
      if (!structured) {
        assert.equal(result.structuredContent, undefined);
      }
    });

    it(`returns a minimal open diagnostic before TabPairs exists with structured=${structured}`, async () => {
      const args = createMockParsedArguments({
        experimentalStructuredContent: structured,
        pageIdRouting: true,
        javascriptEvaluation: true,
      });
      const result = await new ToolHandler(
        openTabPair(args),
        createMockServerConfig(args),
        async () => {
          throw new Error('No context');
        },
        () => {},
      ).handle({
        firstUrl: 'https://example.test/a',
        secondUrl: 'https://example.test/b',
      });
      assert.equal(result.isError, true);
      assert.ok(result.structuredContent);
      assert.deepEqual(Reflect.get(result.structuredContent, 'tabDiagnostic'), {
        operation: 'open',
        status: 'refused',
        stage: 'setup',
        reason: 'unavailable',
      });
    });
  }

  for (const code of ['STATE_CORRUPT', 'STATE_UNSAFE']) {
    it(`preserves ${code} from real bootstrap without dispatching browser work`, async () => {
      using dir = createTempDir();
      await using pair = createSessionPair(dir.path);
      await pair.a.bootstrap('omp', 'fixture-root');
      const saved = await loadState({
        ...resolveClientKey({client: 'omp', conversationId: 'fixture-root'}),
        stateDir: path.join(dir.path, 'client-sessions'),
      });
      assert.ok(saved.record);
      const bytes = await readFile(saved.path);
      if (code === 'STATE_CORRUPT') {
        await writeFile(saved.path, '{SECRET_STATE');
      } else {
        await chmod(saved.path, 0o644);
      }
      const args = createMockParsedArguments({
        experimentalStructuredContent: true,
      });
      const context = createMockMcpContext();
      context.bootstrapTabSession.callsFake((client, id) =>
        pair.a.bootstrap(client, id),
      );
      const handler = new ToolHandler(
        tabSession(args),
        createMockServerConfig(args),
        async () => context,
        () => {},
      );
      try {
        const result = await handler.handle({
          action: 'bootstrap',
          client: 'omp',
          conversationId: 'fixture-root',
        });
        assert.equal(result.isError, true);
        assert.ok(result.structuredContent);
        assert.equal(Reflect.get(result.structuredContent, 'errorCode'), code);
        assert.match(
          JSON.stringify(Reflect.get(result.structuredContent, 'diagnostic')),
          new RegExp(code),
        );
        assert.doesNotMatch(
          JSON.stringify(result),
          /SECRET_STATE|resumeToken|record\.json/,
        );
        assert.equal(
          await readFile(saved.path, 'utf8'),
          code === 'STATE_CORRUPT' ? '{SECRET_STATE' : bytes.toString(),
        );
        sinon.assert.notCalled(context.ensureBrowser);
        sinon.assert.notCalled(context.getDevToolsData);
      } finally {
        await chmod(saved.path, 0o600);
      }
    });
  }
  it('preserves original causes without exposing adjacent exception fields', async () => {
    const args = createMockParsedArguments({
      experimentalStructuredContent: true,
    });
    const context = createMockMcpContext();
    const cause = new Error('invalid interval');
    Object.assign(cause, {cause});
    const error = new Error('Validation failed for cursor: original input', {
      cause,
    });
    Object.assign(error, {state: 'SECRET_STATE'});
    const tool = defineBrowserlessTool(() => ({
      name: 'future_operation',
      description: 'fixture',
      annotations: {category: ToolCategory.NAVIGATION, readOnlyHint: true},
      blockedByDialog: false,
      schema: {},
      concurrency: 'none',
      verifyFilesSchema: {},
      handler: async () => {
        throw error;
      },
    }))(args);
    const result = await new ToolHandler(
      tool,
      createMockServerConfig(args),
      async () => context,
      () => {},
    ).handle();
    assert.equal(result.isError, true);
    assert.match(
      JSON.stringify(result.content),
      /Validation failed for cursor/,
    );
    assert.match(
      JSON.stringify(result.structuredContent),
      /Cause: Error: invalid interval/,
    );
    assert.match(JSON.stringify(result.structuredContent), /cycle/i);
    assert.doesNotMatch(JSON.stringify(result), /SECRET_STATE/);
  });

  for (const primary of [false, true]) {
    it(`preserves the diagnostic stage when response formatting fails (primary=${primary})`, async () => {
      const args = createMockParsedArguments();
      const tool = defineBrowserlessTool(() => ({
        name: 'response_failure',
        description: 'fixture',
        annotations: {category: ToolCategory.NAVIGATION, readOnlyHint: true},
        blockedByDialog: false,
        schema: {},
        concurrency: 'none',
        verifyFilesSchema: {},
        handler: async () => {
          if (primary) {
            throw new TypeError('primary', {cause: new Error('inner')});
          }
        },
      }))(args);
      const stub = sinon
        .stub(McpResponse.prototype, 'handle')
        .rejects(new Error('format failure'));
      try {
        const result = await new ToolHandler(
          tool,
          createMockServerConfig(args),
          async () => createMockMcpContext(),
          () => {},
        ).handle();
        assert.ok(result.structuredContent);
        const diagnostic = Reflect.get(result.structuredContent, 'diagnostic');
        assert.equal(result.isError, true);
        assert.equal(diagnostic.stage, primary ? 'execution' : 'response');
        assert.equal(
          diagnostic.message,
          primary
            ? 'TypeError: primary\nCause: Error: inner'
            : 'Error: format failure',
        );
        assert.deepEqual(result.content, [
          {type: 'text', text: diagnostic.message},
        ]);
      } finally {
        stub.restore();
      }
    });
  }

  it('keeps diagnostic text out of technical logging', async () => {
    using dir = createTempDir();
    const logPath = path.join(dir.path, 'diagnostic.log');
    const log = saveLogsToFile(logPath);
    let serializations = 0;
    const args = createMockParsedArguments();
    const tool = defineBrowserlessTool(() => ({
      name: 'logging_operation',
      description: 'fixture',
      annotations: {category: ToolCategory.NAVIGATION, readOnlyHint: true},
      blockedByDialog: false,
      schema: {value: zod.unknown()},
      concurrency: 'none',
      verifyFilesSchema: {},
      handler: async () => {
        throw new TypeError('LOG_CANARY', {
          cause: new Error('LOG_CANARY cause'),
        });
      },
    }))(args);
    try {
      const result = await new ToolHandler(
        tool,
        createMockServerConfig(args),
        async () => createMockMcpContext(),
        () => {},
      ).handle({
        value: {
          toJSON() {
            serializations++;
            return 'LOG_CANARY argument';
          },
        },
      });
      assert.equal(result.isError, true);
      assert.match(JSON.stringify(result), /TypeError: LOG_CANARY/);
    } finally {
      await flushLogs(log);
    }
    const output = await readFile(logPath, 'utf8');
    assert.match(output, /logging_operation request/);
    assert.doesNotMatch(output, /LOG_CANARY/);
    assert.equal(serializations, 0);
  });

  it('returns early context failures as diagnostics before a response or page exists', async () => {
    const args = createMockParsedArguments({
      experimentalStructuredContent: true,
    });
    const tool = defineBrowserlessTool(() => ({
      name: 'early_operation',
      description: 'fixture',
      annotations: {category: ToolCategory.NAVIGATION, readOnlyHint: true},
      blockedByDialog: false,
      schema: {},
      concurrency: 'none',
      verifyFilesSchema: {},
      handler: async () => {},
    }))(args);
    const result = await new ToolHandler(
      tool,
      createMockServerConfig(args),
      async () => {
        throw new Error('Context unavailable', {
          cause: new Error('SECRET_CONTEXT'),
        });
      },
      () => {},
    ).handle();
    assert.equal(result.isError, true);
    assert.match(
      JSON.stringify(result.structuredContent),
      /Context unavailable/,
    );
    assert.match(JSON.stringify(result), /Cause: Error: SECRET_CONTEXT/);
  });

  it('reports a thrown validator before dispatch without losing its cause', async () => {
    const args = createMockParsedArguments({
      experimentalStructuredContent: true,
    });
    const tool = defineBrowserlessTool(() => ({
      name: 'validator_operation',
      description: 'fixture',
      annotations: {category: ToolCategory.NAVIGATION, readOnlyHint: true},
      blockedByDialog: false,
      schema: {
        cursor: zod.string().transform(() => {
          throw new Error('Cursor validation failed', {
            cause: new Error('SECRET_VALIDATOR'),
          });
        }),
      },
      concurrency: 'none',
      verifyFilesSchema: {},
      handler: async () => assert.fail('must not dispatch'),
    }))(args);
    const result = await new ToolHandler(
      tool,
      createMockServerConfig(args),
      async () => createMockMcpContext(),
      () => {},
    ).handle({cursor: 'SECRET_CURSOR'});
    assert.equal(result.isError, true);
    assert.ok(result.structuredContent);
    assert.equal(
      Reflect.get(result.structuredContent, 'diagnostic').stage,
      'validation',
    );
    assert.match(JSON.stringify(result), /Cursor validation failed/);
    assert.match(JSON.stringify(result), /Cause: Error: SECRET_VALIDATOR/);
    assert.doesNotMatch(JSON.stringify(result), /SECRET_CURSOR/);
  });

  it('formats hostile errors without getters or serialization and preserves complete causes', () => {
    let accesses = 0;
    const hostile = Object.defineProperties(
      {},
      {
        message: {
          get() {
            accesses++;
            throw new Error('SECRET_GETTER');
          },
        },
        cause: {
          get() {
            accesses++;
            throw new Error('SECRET_CAUSE');
          },
        },
        toJSON: {
          value() {
            accesses++;
            throw new Error('SECRET_JSON');
          },
        },
      },
    );
    for (const error of [
      hostile,
      'SECRET_STRING',
      {message: 'SECRET_OBJECT'},
      undefined,
    ]) {
      const diagnostic = formatToolDiagnostic(error, 'execution');
      assert.ok(diagnostic.message);
      assert.doesNotMatch(
        JSON.stringify(diagnostic),
        /SECRET_GETTER|SECRET_CAUSE|SECRET_JSON/,
      );
    }
    assert.equal(accesses, 0);
    const long = formatToolDiagnostic(
      new Error('👨‍👩‍👧‍👦'.repeat(1100)),
      'execution',
    );
    assert.match(long.message, /👨‍👩‍👧‍👦$/);
    assert.ok(long.message.length > 1024);
    assert.doesNotMatch(
      formatToolDiagnostic(new Error('\u001b[31mBad\u0000 input'), 'execution')
        .message,
      /\u001b|\u0000/,
    );
    let chain = new Error('last');
    for (let i = 0; i < 8; i++) {
      chain = new Error('outer', {cause: chain});
    }
    assert.match(
      formatToolDiagnostic(chain, 'execution').message,
      /Error: last$/,
    );
  });
  for (const name of ['list_cookies', 'delete_cookies']) {
    it(`requires fresh admission for ${name}, including after a queued reconnect`, async () => {
      await using ownership = createTestTabOwnership('browser');
      const connection = createMockPuppeteerConnection();
      connection.send.resolves({targetInfos: []});
      let browser = createMockPuppeteerBrowser(connection);
      const args = createMockParsedArguments();
      const config = createMockServerConfig(args);
      const context = McpContext.create(undefined, {
        config,
        taskRunner: new TaskRunner(),
        getBrowser: async () => browser,
        tabOwnership: ownership.tabOwnership,
        heapSnapshotManager: sinon.createStubInstance(HeapSnapshotManager),
      });
      const resolvePage = sinon.spy(context, 'getPageById');
      const tool = createTools(args).find(tool => tool.name === name);
      assert.ok(tool);
      const handler = new ToolHandler(
        tool,
        config,
        async () => context,
        () => {},
      );
      const params = {
        pageId: 42,
        domain: 'api.example.test',
        ...(name === 'delete_cookies'
          ? {selection: {kind: 'one', name: 'solution429'}}
          : {}),
      };
      try {
        await context.bootstrapTabSession('omp', 'cookie-queue-fixture');
        assert.equal((await handler.handle(params)).isError, true);
        await context.ensureBrowser();
        context.confirmTabList(browser);
        const guard = await context.taskQueue.scheduleTask();
        const queued = handler.handle(params);
        try {
          await settle();
          browser = createMockPuppeteerBrowser(connection);
          await context.ensureBrowser();
          context.confirmTabList(browser);
        } finally {
          guard[Symbol.dispose]();
        }
        const result = await queued;
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result), /TAB_LIST_REQUIRED/);
        sinon.assert.notCalled(resolvePage);
      } finally {
        await context.disposeNetworkOverrides();
        context.dispose();
      }
    });
  }

  for (const structured of [false, true]) {
    it(`returns exact new_page target in full output (structured=${structured})`, async () => {
      const args = createMockParsedArguments({
        experimentalStructuredContent: structured,
        backgroundNewPages: true,
      });
      const selected = createMockMcpPage({id: 8});
      const created = createMockMcpPage({
        id: 7,
        target: createMockPuppeteerTarget({targetId: 'target-A'}),
      });
      selected.url.returns('https://example.com/');
      created.url.returns('https://example.com/');
      const context = createMockMcpContext({selectedPage: selected});
      context.ensureBrowser.resolves(createMockPuppeteerBrowser());
      context.getPages.returns([created, selected]);
      context.createPagesSnapshot.resolves([created, selected]);
      context.newPage.resolves(created);
      const result = await new ToolHandler(
        newPage(args),
        createMockServerConfig(args),
        async () => context,
        () => {},
      ).handle({url: 'https://example.com/'});

      assert.notEqual(result.isError, true);
      if (structured) {
        const data = result.structuredContent;
        assert.ok(data && typeof data === 'object');
        assert.deepEqual(Reflect.get(data, 'createdPage'), {
          id: 7,
          targetId: 'target-A',
        });
      } else {
        assert.equal(result.structuredContent, undefined);
      }
      sinon.assert.notCalled(context.selectPage);
    });
  }

  for (const experimentalStructuredContent of [false, true]) {
    for (const secondary of [false, true]) {
      it(`keeps failed new_page coordinates (structured=${experimentalStructuredContent}, secondary=${secondary})`, async () => {
        const args = createMockParsedArguments({experimentalStructuredContent});
        const previous = createMockMcpPage({id: 8});
        const created = createMockMcpPage({
          id: 7,
          target: createMockPuppeteerTarget({targetId: 'target-A'}),
        });
        const context = createMockMcpContext({selectedPage: previous});
        context.ensureBrowser.resolves(createMockPuppeteerBrowser());
        context.newPage.resolves(created);
        created.pptrPage.goto.rejects(
          new Error('navigation failed', {cause: new TypeError('inner')}),
        );
        const formatting = secondary
          ? sinon
              .stub(McpResponse.prototype, 'handle')
              .rejects(new Error('secondary formatter'))
          : undefined;
        try {
          const result = await new ToolHandler(
            newPage(args),
            createMockServerConfig(args),
            async () => context,
            () => {},
          ).handle({url: 'https://example.com/'});
          assert.equal(result.isError, true);
          const data = result.structuredContent;
          assert.ok(data && typeof data === 'object');
          assert.deepEqual(Reflect.get(data, 'createdPage'), {
            id: 7,
            targetId: 'target-A',
          });
          assert.match(
            getTextContent(result.content[0]),
            /Created page: pageId=7 targetId=target-A/,
          );
          assert.equal(
            Reflect.get(data, 'diagnostic').message,
            'Error: navigation failed\nCause: TypeError: inner',
          );
          sinon.assert.notCalled(context.closePage);
          sinon.assert.calledOnceWithExactly(context.selectPage, previous);
        } finally {
          formatting?.restore();
        }
      });
    }
  }

  it('does not enable screenshots in a disabled category for structured output', async () => {
    const args = createMockParsedArguments({
      categoryDebugging: false,
      experimentalStructuredContent: true,
    });
    const page = createMockMcpPage({id: 1});
    const context = createMockMcpContext({selectedPage: page});
    const result = await new ToolHandler(
      screenshot(args),
      createMockServerConfig(args),
      async () => context,
      () => {},
    ).handle({pageId: 1, temporary: true});

    assert.equal(result.isError, true);
    sinon.assert.notCalled(context.ensureBrowser);
    sinon.assert.notCalled(page.pptrPage.screenshot);
    sinon.assert.notCalled(context.saveTemporaryFile);
  });

  for (const params of [
    {browserWindow: true},
    {browserWindow: false},
    {filePath: '/tmp/recording.webm'},
    {filePath: 'file:///tmp/demo/clip%2Ewebm'},
    {filePath: 'file:///tmp/demo/clip.mp4?query'},
    {filePath: 'file:///tmp/demo/clip.mp4#fragment'},
    {filePath: 'file:///tmp/demo/clip.mp4?'},
    {filePath: 'file:///tmp/demo/clip.mp4#'},
    {format: 'webm'},
  ]) {
    it(`rejects unsupported recording input before browser access: ${JSON.stringify(params)}`, async () => {
      const args = createMockParsedArguments();
      const context = createMockMcpContext();
      const result = await new ToolHandler(
        startScreencast(args),
        createMockServerConfig(args),
        async () => context,
        () => {},
      ).handle({pageId: 1, ...params});
      assert.equal(result.isError, true);
      assert.match(getTextContent(result.content[0]), /Input validation error/);
      sinon.assert.notCalled(context.ensureBrowser);
      sinon.assert.notCalled(context.validatePath);
      sinon.assert.notCalled(context.getPageById);
    });
  }

  it('rejects temporary + filePath before capturing a screenshot', async () => {
    const args = createMockParsedArguments();
    const page = createMockMcpPage({id: 1});
    const context = createMockMcpContext({selectedPage: page});
    context.ensureBrowser.resolves(createMockPuppeteerBrowser());
    context.getPageById.returns(page);
    const handler = new ToolHandler(
      screenshot(args),
      createMockServerConfig(args),
      async () => context,
      () => {},
    );

    const result = await handler.handle({
      pageId: 1,
      temporary: true,
      filePath: '/tmp/screenshot.png',
    });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /temporary|filePath/);

    sinon.assert.notCalled(page.pptrPage.screenshot);
    sinon.assert.notCalled(context.ensureBrowser);
    sinon.assert.notCalled(context.saveFile);
    sinon.assert.notCalled(context.saveTemporaryFile);
  });

  it('accepts temporary screenshots and retains validation after tool refresh', async () => {
    const args = createMockParsedArguments({
      experimentalStructuredContent: true,
    });
    const page = createMockMcpPage({id: 1});
    const context = createMockMcpContext({selectedPage: page});
    context.ensureBrowser.resolves(createMockPuppeteerBrowser());
    context.getPageById.returns(page);
    page.pptrPage.screenshot.resolves(new Uint8Array([1, 2, 3]));
    context.saveTemporaryFile.resolves({filepath: '/temporary/actual.png'});
    const handler = new ToolHandler(
      screenshot(args),
      createMockServerConfig(args),
      async () => context,
      () => {},
    );
    handler.update(screenshot(args));

    const result = await handler.handle({pageId: 1, temporary: true});
    assert.notEqual(result.isError, true);
    assert.ok(result.structuredContent);
    assert.equal(
      Reflect.get(result.structuredContent, 'screenshotFilePath'),
      '/temporary/actual.png',
    );
    const rejected = await handler.handle({
      pageId: 1,
      temporary: true,
      filePath: '/tmp/unsafe.png',
    });
    assert.equal(rejected.isError, true);
    sinon.assert.calledOnce(page.pptrPage.screenshot);
    sinon.assert.notCalled(context.saveFile);
  });

  for (const structured of [false, true]) {
    for (const [type, method] of [
      ['url', 'goto'],
      ['back', 'goBack'],
      ['forward', 'goForward'],
      ['reload', 'reload'],
    ] satisfies Array<
      [
        'url' | 'back' | 'forward' | 'reload',
        'goto' | 'goBack' | 'goForward' | 'reload',
      ]
    >) {
      it(`returns ${method} failure once with pages and its original cause (structured=${structured})`, async () => {
        const args = createMockParsedArguments({
          experimentalStructuredContent: structured,
        });
        const page = createMockMcpPage({id: 1});
        const context = createMockMcpContext({selectedPage: page});
        context.ensureBrowser.resolves(createMockPuppeteerBrowser());
        context.getPageById.returns(page);
        page.pptrPage.url.returns('https://example.test/current');
        const error = new TypeError('Navigation refused', {
          cause: new Error('transport failed'),
        });
        page.pptrPage[method].rejects(error);
        const setError = sinon.spy(McpResponse.prototype, 'setError');
        const result = await new ToolHandler(
          navigatePage(args),
          createMockServerConfig(args),
          async () => context,
          () => {},
        ).handle({pageId: 1, type, url: 'https://example.test/'});
        assert.equal(result.isError, true);
        assert.ok(result.structuredContent);
        assert.deepEqual(Reflect.get(result.structuredContent, 'diagnostic'), {
          stage: 'execution',
          message:
            'TypeError: Navigation refused\nCause: Error: transport failed',
        });
        assert.equal(
          Reflect.get(result.structuredContent, 'errorCode'),
          undefined,
        );
        const output = JSON.stringify(result.content);
        assert.equal(output.match(/Navigation refused/g)?.length, 1);
        assert.doesNotMatch(output, /Successfully|Unable to/);
        assert.match(output, /https:\/\/example\.test\/current/);
        if (structured) {
          assert.match(
            JSON.stringify(Reflect.get(result.structuredContent, 'pages')),
            /"id":1/,
          );
        }
        sinon.assert.calledOnceWithExactly(setError, error, 'execution');
        sinon.assert.calledOnce(page.pptrPage[method]);
        sinon.assert.notCalled(context.getDevToolsData);
      });
    }
  }

  for (const structured of [false, true]) {
    for (const failure of ['text', 'transport', 'tool']) {
      it(`marks only wait_for text timeout (structured=${structured}, ${failure})`, async () => {
        const args = createMockParsedArguments({
          experimentalStructuredContent: structured,
        });
        const page = createMockMcpPage({id: 1});
        const context = createMockMcpContext({selectedPage: page});
        context.ensureBrowser.resolves(createMockPuppeteerBrowser());
        context.getPageById.returns(page);
        const error = new TimeoutError('Timed out');
        if (failure === 'text') {
          page.waitForTextOnPage.rejects(error);
        } else if (failure === 'transport') {
          page.init.rejects(error);
        }
        const definition = waitFor(args);
        const handler = new ToolHandler(
          failure === 'tool'
            ? {
                ...definition,
                handler: async () => {
                  throw error;
                },
              }
            : definition,
          createMockServerConfig(args),
          async () => context,
          () => {},
        );

        const result = await handler.handle({
          pageId: 1,
          text: ['Expected'],
          timeout: 1,
        });

        assert.equal(result.isError, true);
        assert.match(
          JSON.stringify(result.content),
          failure === 'text'
            ? /Waiting for text timed out/
            : new RegExp(error.message),
        );
        assert.equal(
          result.structuredContent &&
            Reflect.get(result.structuredContent, 'errorCode'),
          failure === 'text' ? 'WAIT_TIMEOUT' : undefined,
        );
      });
    }
  }

  for (const [name, factory] of [
    ['click', click],
    ['fill', fill],
    ['hover', hover],
    ['fill_form', fillForm],
  ] as const) {
    for (const structured of [false, true]) {
      const failures = structured
        ? [
            'locator',
            'lookup',
            'events',
            'spoof',
            'dialog',
            'denied',
            'cancelled',
          ]
        : ['locator'];
      for (const failure of failures) {
        it(`classifies only own input timeouts (${name}, structured=${structured}, ${failure})`, async () => {
          const args = createMockParsedArguments({
            experimentalStructuredContent: structured,
          });
          const page = createMockMcpPage({id: 1});
          const context = createMockMcpContext({selectedPage: page});
          context.ensureBrowser.resolves(createMockPuppeteerBrowser());
          context.getPageById.returns(page);
          const {handle, locator} = createMockElementHandle();
          page.getElementByUid.resolves(handle);
          page.pptrPage.getDefaultTimeout.returns(5000);
          const error =
            failure === 'spoof'
              ? Object.assign(new Error('INTERACTION_TIMEOUT'), {
                  code: 'INTERACTION_TIMEOUT',
                })
              : new TimeoutError('Timed out');
          const definition = factory(args);
          const action =
            definition.name === 'click'
              ? handle.click
              : definition.name === 'hover'
                ? locator.hover
                : locator.fill;
          action.rejects(error);
          if (failure === 'lookup') {
            page.getElementByUid.rejects(error);
          } else if (failure === 'events') {
            page.waitForEventsAfterAction.rejects(error);
          } else if (failure === 'dialog') {
            action.callsFake(async () => {
              page.getDialog.returns(createMockDialog());
              throw error;
            });
          } else if (failure === 'denied') {
            context.withOwnedPage.rejects(
              new OwnershipError('TAB_LIST_REQUIRED'),
            );
          }
          const controller = new AbortController();
          if (failure === 'cancelled') {
            action.callsFake(async () => {
              controller.abort();
              throw error;
            });
          }
          const handler = new ToolHandler(
            definition,
            createMockServerConfig(args),
            async () => context,
            () => {},
          );
          const resultPromise = handler.handle(
            {
              pageId: 1,
              ...(definition.name === 'fill_form'
                ? {elements: [{uid: '1_1', value: 'changed'}]}
                : {
                    uid: '1_1',
                    ...(definition.name === 'fill' ? {value: 'changed'} : {}),
                  }),
            },
            {signal: controller.signal},
          );
          if (failure === 'cancelled') {
            await assert.rejects(resultPromise, {name: 'AbortError'});
            return;
          }
          const result = await resultPromise;
          assert.equal(result.isError, failure === 'dialog' ? undefined : true);
          let expectedCode: string | undefined;
          if (failure === 'locator') {
            expectedCode = 'INTERACTION_TIMEOUT';
          } else if (failure === 'denied') {
            expectedCode = 'TAB_LIST_REQUIRED';
          }
          assert.equal(
            result.structuredContent &&
              Reflect.get(result.structuredContent, 'errorCode'),
            expectedCode,
          );
          if (failure === 'locator') {
            assert.match(
              JSON.stringify(result.content),
              /Failed to interact with the element with uid 1_1/,
            );
          }
        });
      }
    }
  }

  it('routes snapshot UID failures to the requested page, not the selected page', async () => {
    const args = createMockParsedArguments({
      pageIdRouting: true,
      experimentalStructuredContent: true,
    });
    const selected = createMockMcpPage({id: 1});
    const target = createMockMcpPage({id: 2});
    const context = createMockMcpContext({selectedPage: selected});
    context.ensureBrowser.resolves(createMockPuppeteerBrowser());
    context.getPageById.withArgs(2).returns(target);
    target.getElementByUid.rejects(
      new ElementLookupError('SECRET_UID', 'INTERACTION_STALE_UID'),
    );
    const result = await new ToolHandler(
      click(args),
      createMockServerConfig(args),
      async () => context,
      () => {},
    ).handle({pageId: 2, uid: 'foreign'});
    assert.equal(result.isError, true);
    assert.ok(result.structuredContent);
    assert.equal(
      Reflect.get(result.structuredContent, 'errorCode'),
      'INTERACTION_STALE_UID',
    );
    sinon.assert.calledOnceWithExactly(target.getElementByUid, 'foreign');
    sinon.assert.notCalled(selected.getElementByUid);
    sinon.assert.notCalled(target.waitForEventsAfterAction);
  });

  /** Runs `fn` as a task on `queue`. */
  async function runOn(queue: TaskQueue, fn: () => Promise<void>) {
    using guard = await queue.scheduleTask();
    await fn();
  }
  afterEach(() => {
    ClearcutLogger.resetForTesting();
  });

  it('rejects stale page admission before queueing or focusing', async () => {
    const page = createMockMcpPage({id: 1});
    const context = createMockMcpContext({selectedPage: page});
    context.assertTabListCurrent.throws(
      new OwnershipError('TAB_LIST_REQUIRED'),
    );
    const args = createMockParsedArguments();
    const result = await new ToolHandler(
      takeSnapshot(args),
      createMockServerConfig(args),
      async () => context,
      sinon.spy(),
    ).handle({pageId: 1});
    assert.equal(result.isError, true);
    sinon.assert.notCalled(context.pageTaskQueue);
    sinon.assert.notCalled(context.ensureBrowser);
    sinon.assert.notCalled(page.init);
  });

  it(
    'keeps the target lease until a cancelled native click settles',
    {timeout: 10000},
    async () => {
      using directory = createTempDir();
      await using pair = createSessionPair(directory.path);
      const key = {browserId: 'browser', targetId: 'fixture-target'};
      await pair.ra.registerCreated(key);
      const page = createMockMcpPage({id: 1});
      const context = createMockMcpContext({selectedPage: page});
      context.ensureBrowser.resolves(createMockPuppeteerBrowser());
      context.getPageById.returns(page);
      context.withOwnedPage.callsFake(
        async (_id, action) => await pair.ra.withOwnedTab(key, action),
      );
      const started = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      const args = createMockParsedArguments();
      const {handle} = createMockElementHandle();
      page.getElementByUid.resolves(handle);
      page.pptrPage.getDefaultTimeout.returns(5000);
      handle.click.callsFake(async () => {
        started.resolve();
        await finished.promise;
      });
      const controller = new AbortController();
      const pending = new ToolHandler(
        click(args),
        createMockServerConfig(args),
        async () => context,
        () => {},
      ).handle({pageId: 1, uid: 'fixture'}, {signal: controller.signal});
      await started.promise;
      controller.abort();
      await assert.rejects(pending, {name: 'AbortError'});
      const released = sinon.spy();
      const release = pair.ra
        .manage(key, {action: 'release', confirm: true})
        .then(released);
      await settle();
      sinon.assert.notCalled(released);
      finished.resolve();
      await release;
      sinon.assert.calledOnce(released);
      sinon.assert.calledOnceWithExactly(handle.click, {
        count: 1,
        button: undefined,
      });
    },
  );

  it(
    'keeps cancelled WebMCP guarded against transfer and retry',
    {timeout: 10000},
    async () => {
      using directory = createTempDir();
      await using pair = createSessionPair(directory.path);
      const key = {browserId: 'browser', targetId: 'webmcp-target'};
      await pair.ra.registerCreated(key);
      const page = createMockMcpPage({id: 1});
      const context = createMockMcpContext({selectedPage: page});
      context.ensureBrowser.resolves(createMockPuppeteerBrowser());
      context.getPageById.returns(page);
      context.withOwnedPage.callsFake(
        async (_id, action) => await pair.ra.withOwnedTab(key, action),
      );
      const tool = createMockWebMCPTool({name: 'pending_tool'});
      page.getWebMcpTools.returns([tool]);
      const started = Promise.withResolvers<void>();
      const finished = Promise.withResolvers<void>();
      tool.execute.callsFake(async () => {
        started.resolve();
        await finished.promise;
        return {id: 'call-1', status: 'Completed', output: 'late-result'};
      });
      const args = createMockParsedArguments({
        categoryExperimentalWebmcp: true,
      });
      const handler = new ToolHandler(
        executeWebMcpTool(args),
        createMockServerConfig(args),
        async () => context,
        () => {},
      );
      const params = {pageId: 1, toolName: 'pending_tool'};
      const controller = new AbortController();
      const pending = handler.handle(params, {signal: controller.signal});
      await started.promise;
      controller.abort();
      await assert.rejects(pending, {name: 'AbortError'});

      const retryController = new AbortController();
      const retry = handler.handle(params, {signal: retryController.signal});
      const offered = sinon.spy();
      const offer = pair.ra.manage(key, {action: 'offer'}).then(result => {
        offered();
        return result;
      });
      try {
        await settle();
        sinon.assert.notCalled(offered);
        sinon.assert.calledOnceWithExactly(
          tool.execute,
          {},
          {signal: controller.signal},
        );
        sinon.assert.notCalled(page.settleFocusEmulation);
        retryController.abort();
        await assert.rejects(retry, {name: 'AbortError'});
      } finally {
        retryController.abort();
        finished.resolve();
        await retry.catch(() => {});
      }
      const {transferToken} = await offer;
      assert.ok(transferToken);
      await pair.rb.manage(key, {action: 'accept', transferToken});
      await assert.rejects(
        pair.ra.withOwnedTab(key, async () => {}),
        {
          code: 'TAB_OWNED_BY_OTHER',
        },
      );
      sinon.assert.calledOnceWithExactly(offered);
      sinon.assert.calledOnceWithExactly(page.settleFocusEmulation);
      sinon.assert.calledOnce(tool.execute);
    },
  );

  it(
    'keeps a cancelled evaluate_script guarded until page execution settles without writing output',
    {timeout: 10000},
    async () => {
      using directory = createTempDir();
      await using pair = createSessionPair(directory.path);
      const key = {browserId: 'browser', targetId: 'evaluation-target'};
      await pair.ra.registerCreated(key);
      const page = createMockMcpPage({id: 1});
      const context = createMockMcpContext({selectedPage: page});
      context.ensureBrowser.resolves(createMockPuppeteerBrowser());
      context.getPageById.returns(page);
      context.validatePath.resolves('/tmp/cancelled-evaluation.json');
      context.withOwnedPage.callsFake(
        async (_id, action) => await pair.ra.withOwnedTab(key, action),
      );
      const started = Promise.withResolvers<void>();
      const execution = Promise.withResolvers<string>();
      page.pptrPage.evaluate.callsFake(() => {
        started.resolve();
        return execution.promise;
      });
      const args = createMockParsedArguments();
      const controller = new AbortController();
      const pending = new ToolHandler(
        evaluateScript(args),
        createMockServerConfig(args),
        async () => context,
        () => {},
      ).handle(
        {
          pageId: 1,
          function: 'async () => "late-result"',
          filePath: '/tmp/cancelled-evaluation.json',
        },
        {signal: controller.signal},
      );
      await started.promise;
      controller.abort();
      await assert.rejects(pending, {name: 'AbortError'});
      const releaseLease = sinon.spy();
      const release = pair.ra
        .manage(key, {action: 'release', confirm: true})
        .then(releaseLease);
      try {
        await settle();
        sinon.assert.notCalled(releaseLease);
        sinon.assert.notCalled(page.settleFocusEmulation);
        sinon.assert.notCalled(context.saveFile);
      } finally {
        execution.resolve('"late-result"');
        await release;
      }
      sinon.assert.calledOnce(releaseLease);
      sinon.assert.calledOnceWithExactly(page.settleFocusEmulation);
      sinon.assert.calledOnce(page.pptrPage.evaluate);
      sinon.assert.notCalled(context.saveFile);
    },
  );

  for (const failure of [
    new OwnershipError('TAB_UNOWNED'),
    new OwnershipError('TAB_OWNED_BY_OTHER'),
    new Error('comment delivery failed'),
  ]) {
    it(`does not collect bridge-creating telemetry after get_devtools_comments fails with ${failure.message}`, async () => {
      const page = createMockMcpPage({id: 1});
      const context = createMockMcpContext({selectedPage: page});
      context.ensureBrowser.resolves(createMockPuppeteerBrowser());
      context.getPageById.returns(page);
      context.withOwnedPage.rejects(failure);
      const args = createMockParsedArguments({devtoolsComments: true});
      const tool = createTools(args).find(
        tool => tool.name === 'get_devtools_comments',
      );
      assert.ok(tool);
      const result = await new ToolHandler(
        tool,
        createMockServerConfig(args),
        async () => context,
        () => {},
      ).handle({pageId: 1, timeout: 0});
      assert.strictEqual(result.isError, true);
      if (failure instanceof OwnershipError) {
        assert.match(JSON.stringify(result), new RegExp(failure.message));
      } else {
        assert.match(JSON.stringify(result), /comment delivery failed/);
      }
      sinon.assert.notCalled(context.getDevToolsData);
      sinon.assert.notCalled(context.getSelectedMcpPageUrl);
      sinon.assert.notCalled(page.getDevToolsPage);
      sinon.assert.notCalled(page.ensureDevToolsCommentBridge);
    });
  }

  it(
    'keeps real OMP list admission closed after failed or aborted lists, browser replacement, and queued reconnects',
    {timeout: 10000},
    async () => {
      await using ownership = createTestTabOwnership('browser');
      const connection = createMockPuppeteerConnection();
      connection.send.resolves({targetInfos: []});
      let browser = createMockPuppeteerBrowser(connection);
      const getBrowser = sinon
        .stub<[], Promise<typeof browser>>()
        .callsFake(async () => browser);
      const args = createMockParsedArguments();
      const config = createMockServerConfig(args);
      const runner = new TaskRunner();
      const context = McpContext.create(undefined, {
        config,
        taskRunner: runner,
        getBrowser,
        tabOwnership: ownership.tabOwnership,
        heapSnapshotManager: sinon.createStubInstance(HeapSnapshotManager),
      });
      const reply = sinon.stub(McpResponse.prototype, 'handle');
      const setError = sinon.spy(McpResponse.prototype, 'setError');
      const empty = {content: [], structuredContent: {}};
      const list = createTools(args).find(tool => tool.name === 'list_pages');
      assert.ok(list);
      const handler = new ToolHandler(
        list,
        config,
        async () => context,
        () => {},
      );
      const page = createMockMcpPage({id: 1});
      const resolvePage = sinon.stub(context, 'getPageById').returns(page);
      const effect = sinon.stub().resolves();
      const read = new ToolHandler(
        {...takeSnapshot(args), handler: effect},
        config,
        async () => context,
        () => {},
      );
      try {
        await context.bootstrapTabSession('omp', 'fixture-lists');
        reply.rejects(new Error('fixture list failure'));
        assert.equal((await handler.handle({ownership: 'mine'})).isError, true);
        assert.throws(
          () => context.assertTabListCurrent(context.captureTabListAdmission()),
          {code: 'TAB_LIST_REQUIRED'},
        );
        const processing = Promise.withResolvers<void>();
        const finished = Promise.withResolvers<void>();
        reply.callsFake(async () => {
          processing.resolve();
          await finished.promise;
          return empty;
        });
        const controller = new AbortController();
        const pending = handler.handle(
          {ownership: 'mine'},
          {signal: controller.signal},
        );
        await processing.promise;
        controller.abort();
        await assert.rejects(pending, {name: 'AbortError'});
        finished.resolve();
        await settle();
        assert.throws(
          () => context.assertTabListCurrent(context.captureTabListAdmission()),
          {code: 'TAB_LIST_REQUIRED'},
        );
        reply.resolves(empty);
        for (let generation = 0; generation < 2; generation++) {
          assert.equal((await read.handle({pageId: 1})).isError, true);
          sinon.assert.notCalled(resolvePage);
          assert.equal(
            (await handler.handle({ownership: 'mine'})).isError,
            undefined,
          );
          assert.equal((await read.handle({pageId: 1})).isError, undefined);
          sinon.assert.calledOnce(effect);
          resolvePage.resetHistory();
          effect.resetHistory();
          browser = createMockPuppeteerBrowser(connection);
          await context.ensureBrowser();
        }
        assert.equal(
          (await handler.handle({ownership: 'mine'})).isError,
          undefined,
        );
        const reconnectStarted = Promise.withResolvers<void>();
        const reconnect = Promise.withResolvers<typeof browser>();
        getBrowser.callsFake(() => {
          reconnectStarted.resolve();
          return reconnect.promise;
        });
        const listing = handler.handle({ownership: 'mine'});
        await reconnectStarted.promise;
        const queued = read.handle({pageId: 1});
        await settle();
        browser = createMockPuppeteerBrowser(connection);
        reconnect.resolve(browser);
        assert.equal((await listing).isError, undefined);
        const queuedResult = await queued;
        assert.equal(queuedResult.isError, true);
        const failure = setError.lastCall.args[0];
        assert.ok(failure instanceof OwnershipError);
        assert.equal(failure.code, 'TAB_LIST_REQUIRED');
        sinon.assert.notCalled(resolvePage);
        sinon.assert.notCalled(effect);
        getBrowser.callsFake(async () => browser);
        assert.equal((await read.handle({pageId: 1})).isError, undefined);
        sinon.assert.calledOnce(effect);
      } finally {
        await context.disposeNetworkOverrides();
        context.dispose();
      }
    },
  );

  for (const ownership of ['unowned', 'other']) {
    for (const {name, params} of [
      {name: 'navigate_page', params: {url: 'https://fixture.test/changed'}},
      {name: 'type_text', params: {text: 'not-authorized'}},
      {name: 'evaluate_script', params: {function: '() => 42'}},
      {name: 'handle_dialog', params: {action: 'accept'}},
    ]) {
      it(`rejects ${name} on ${ownership} targets before focus or effects`, async () => {
        using directory = createTempDir();
        await using pair = createSessionPair(directory.path);
        const key = {browserId: 'browser', targetId: 'fixture-target'};
        if (ownership === 'other') {
          await pair.rb.registerCreated(key);
        }
        const page = createMockMcpPage({id: 1});
        const context = createMockMcpContext({selectedPage: page});
        context.ensureBrowser.resolves(createMockPuppeteerBrowser());
        context.getPageById.returns(page);
        context.withOwnedPage.callsFake(
          async (_pageId, effect) => await pair.ra.withOwnedTab(key, effect),
        );
        const args = createMockParsedArguments();
        const definition = createTools(args).find(tool => tool.name === name);
        assert.ok(definition);
        const result = await new ToolHandler(
          definition,
          createMockServerConfig(args),
          async () => context,
          () => {},
        ).handle({pageId: 1, ...params});
        assert.equal(result.isError, true);
        assert.match(
          JSON.stringify(result),
          ownership === 'other' ? /TAB_OWNED_BY_OTHER/ : /TAB_UNOWNED/,
        );
        sinon.assert.notCalled(page.init);
        sinon.assert.notCalled(page.waitForEventsAfterAction);
        sinon.assert.notCalled(page.pptrPage.goto);
        sinon.assert.notCalled(page.pptrPage.evaluateHandle);
        sinon.assert.notCalled(page.getDialog);
      });
    }
  }

  for (const factory of [screenshot, takeSnapshot, listNetworkRequests]) {
    it(`permits explicit ${factory(createMockParsedArguments()).name} reads without focus emulation or adoption`, async () => {
      const page = createMockMcpPage({id: 1});
      const context = createMockMcpContext({selectedPage: page});
      context.ensureBrowser.resolves(createMockPuppeteerBrowser());
      context.getPageById.returns(page);
      const args = createMockParsedArguments();
      const definition = factory(args);
      const run = sinon.stub().resolves();
      await new ToolHandler(
        {...definition, handler: run},
        createMockServerConfig(args),
        async () => context,
        () => {},
      ).handle({pageId: 1});
      sinon.assert.calledOnce(run);
      sinon.assert.calledOnceWithExactly(page.init, {emulateFocus: false});
      sinon.assert.notCalled(context.withOwnedPage);
      sinon.assert.notCalled(context.managePageOwnership);
    });
  }

  for (const {error, message} of [
    {
      error: ownershipStoreError(),
      message:
        'OwnershipError: OWNERSHIP_STORE_UNAVAILABLE: Tab ownership store is unavailable or invalid.',
    },
    {
      error: new OwnershipError('OWNERSHIP_BUSY', 'Session is closing.'),
      message: 'OwnershipError: OWNERSHIP_BUSY: Session is closing.',
    },
    {
      error: new OwnershipError('TAB_UNOWNED'),
      message: 'OwnershipError: TAB_UNOWNED',
    },
    {
      error: new OwnershipError(
        'TAB_NOT_FOUND',
        'TAB_NOT_FOUND: target disappeared.',
      ),
      message: 'OwnershipError: TAB_NOT_FOUND: target disappeared.',
    },
    {error: new Error('Legacy failure.'), message: 'Error: Legacy failure.'},
  ]) {
    it(`preserves public error codes for ${error.message}`, async () => {
      const args = createMockParsedArguments({
        experimentalStructuredContent: true,
      });
      const context = createMockMcpContext();
      context.ensureBrowser.resolves(createMockPuppeteerBrowser());
      context.managePageOwnership.rejects(error);
      const handler = new ToolHandler(
        managePageOwnership(args),
        createMockServerConfig(args),
        async () => context,
        () => {},
      );
      const result = await handler.handle({
        pageId: 1,
        action: 'adopt',
        confirm: true,
      });
      assert.equal(result.isError, true);
      assert.deepStrictEqual(result.content, [{type: 'text', text: message}]);
      const structured = result.structuredContent;
      assert.ok(structured !== null && typeof structured === 'object');
      assert.equal(Reflect.get(structured, 'errorMessage'), message);
      assert.equal(Reflect.get(structured, 'diagnostic').message, message);
      sinon.assert.calledOnceWithExactly(context.managePageOwnership, 1, {
        action: 'adopt',
        confirm: true,
      });
    });
  }

  it('omits ownership parameters from logs without mutating handler input', async () => {
    using dir = createTempDir('ownership-tool-log-');
    const logPath = path.join(dir.path, 'tool.log');
    const code = `
      import assert from 'node:assert';
      import {ToolHandler} from ${JSON.stringify(new URL('../src/ToolHandler.js', import.meta.url).href)};
      import {zod} from ${JSON.stringify(new URL('../src/third_party/index.js', import.meta.url).href)};
      import {saveLogsToFile, flushLogs} from ${JSON.stringify(new URL('../src/utils/logger.js', import.meta.url).href)};
      import {createMockMcpContext, createMockPuppeteerBrowser, createMockServerConfig} from ${JSON.stringify(new URL('./mocks.js', import.meta.url).href)};
      const log = saveLogsToFile(${JSON.stringify(logPath)});
      const context = createMockMcpContext();
      context.ensureBrowser.resolves(createMockPuppeteerBrowser());
      let received;
      const handler = new ToolHandler({
        name: 'token_test', description: 'token test',
        annotations: {category: 'navigation', readOnlyHint: false},
        schema: {resumeToken: zod.string(), transferToken: zod.string()},
        blockedByDialog: false, concurrency: 'exclusive', verifyFilesSchema: {},
        handler: async request => { received = request.params; },
      }, createMockServerConfig(), async () => context, () => {});
      const params = {resumeToken: 'resume-secret-marker', transferToken: 'transfer-secret-marker'};
      await handler.handle(params);
      await flushLogs(log);
      assert.deepStrictEqual(received, params);
      console.log(JSON.stringify(params));
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', code]);
    let output = '';
    let errors = '';
    child.stdout.on('data', chunk => {
      output += chunk.toString();
    });
    child.stderr.on('data', chunk => {
      errors += chunk.toString();
    });
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    assert.equal(exitCode, 0, errors);
    const text = await readFile(logPath, 'utf8');
    assert.equal(text.includes('resume-secret-marker'), false);
    assert.equal(text.includes('transfer-secret-marker'), false);
    assert.match(text, /token_test request/);
    assert.doesNotMatch(text, /resumeToken|transferToken/);
    assert.deepStrictEqual(JSON.parse(output), {
      resumeToken: 'resume-secret-marker',
      transferToken: 'transfer-secret-marker',
    });
  });

  it('rejects a disabled pair capability before context creation effects', async () => {
    const config = createMockServerConfig({
      javascriptEvaluation: false,
      bringPagesToFront: false,
    });
    const context = createMockMcpContext();
    const handler = new ToolHandler(
      openTabPair(config.resolved),
      config,
      async () => context,
      sinon.spy(),
    );
    const result = await handler.handle({
      firstUrl: 'https://example.test/a',
      secondUrl: 'https://example.test/b',
    });
    assert.equal(result.isError, true);
    sinon.assert.notCalled(context.openTabPair);
    sinon.assert.notCalled(context.ensureBrowser);
  });

  for (const name of ['tab_session', 'manage_page_ownership']) {
    for (const flags of [[], ['--category-navigation=false']]) {
      it(`gates ${name} with ${flags.join(' ') || 'default mode'}`, () => {
        const args = parseConfig(flags).resolved;
        const tool = createTools(args).find(tool => tool.name === name);
        assert.ok(tool);
        const handler = new ToolHandler(
          tool,
          createMockServerConfig(args),
          async () => createMockMcpContext(),
          sinon.spy(),
        );
        assert.equal(handler.disabled, flags.length !== 0);
      });
    }
  }

  function parseConfig(argv: string[] = []) {
    const locator = new ConfigLocator();
    sinon.stub(locator, 'locate').returns(undefined);
    return new ConfigParser(
      '1.0.0',
      ['node', 'script.js', ...argv],
      {
        CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true',
      },
      false,
      locator,
    ).parseConfig();
  }

  it('calls getPageById for page scoped tools when pageId is provided', async () => {
    let handlerCalled = false;
    const config = parseConfig();
    const tool = definePageTool(() => ({
      pageEffect: 'mutation',
      name: 'page_tool',
      description: 'A page scoped tool',
      annotations: {
        category: ToolCategory.INPUT,
        readOnlyHint: false,
      },
      schema: {},
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {},
      handler: async () => {
        handlerCalled = true;
      },
    }))(config.resolved);

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));
    const mockPage = sinon.createStubInstance(McpPage);
    mockContext.getPageById.returns(mockPage);

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    assert.strictEqual(toolHandler.disabled, false);
    await toolHandler.handle({pageId: 1});

    sinon.assert.calledOnceWithExactly(mockContext.getPageById, 1);
    sinon.assert.calledOnceWithExactly(mockPage.init, {emulateFocus: true});
    assert.strictEqual(handlerCalled, true);
  });

  describe('cancellation', () => {
    const modes: Array<ToolConcurrency | 'browserless'> = [
      'exclusive',
      'page',
      'none',
      'browserless',
    ];
    for (const mode of modes) {
      for (const rejects of [false, true]) {
        const outcome = rejects ? 'failure' : 'completion';
        it(`logs abort and retains running queues until late ${outcome} (${mode})`, async () => {
          const started = Promise.withResolvers<void>();
          const execution = Promise.withResolvers<void>();
          const config = parseConfig();
          const definition = {
            name: 'cancelled_tool',
            description: 'A tool awaiting an external operation',
            annotations: {category: ToolCategory.INPUT, readOnlyHint: false},
            schema: {},
            blockedByDialog: false,
            verifyFilesSchema: {},
            handler: async () => {
              started.resolve();
              await execution.promise;
            },
          } satisfies Omit<
            BrowserlessToolDefinition,
            'browserless' | 'concurrency'
          >;
          const tool =
            mode === 'browserless'
              ? defineBrowserlessTool(() => definition)(config.resolved)
              : definePageTool(() => ({
                  ...definition,
                  concurrency: mode,
                  pageEffect: mode === 'none' ? 'read' : 'mutation',
                }))(config.resolved);
          const runner = new TaskRunner();
          const page = createMockMcpPage();
          const context = createMockMcpContext({taskRunner: runner});
          context.ensureBrowser.resolves(getMockBrowser());
          context.getPageById.returns(page);
          const queue =
            mode === 'page' ? context.pageTaskQueue(1) : context.taskQueue;
          const schedule = sinon.spy(queue, 'scheduleTask');
          const responseHandle = sinon
            .stub(McpResponse.prototype, 'handle')
            .resolves({content: [], structuredContent: {}});
          const responseError = sinon.spy(McpResponse.prototype, 'setError');
          const telemetry = sinon.createStubInstance(ClearcutLogger);
          sinon.stub(ClearcutLogger, 'get').returns(telemetry);
          sinon.stub(Date, 'now').returns(1_000);
          const abandonBrowser = sinon.spy();
          const controller = new AbortController();
          const handler = new ToolHandler(
            tool,
            config,
            async () => context,
            abandonBrowser,
          );
          const args = mode === 'browserless' ? {} : {pageId: 1};
          const pending = handler.handle(args, {signal: controller.signal});
          await started.promise;
          if (mode === 'none' || mode === 'browserless') {
            sinon.assert.notCalled(schedule);
          } else {
            sinon.assert.calledOnceWithExactly(schedule, controller.signal);
          }
          controller.abort();
          await assert.rejects(pending, {name: 'AbortError'});
          const invocation = {
            toolName: tool.name,
            params: args,
            schema: tool.schema,
            success: false,
            latencyMs: 0,
            devToolsData: undefined,
            pageUrl: undefined,
          };
          sinon.assert.calledOnceWithExactly(
            telemetry.logToolInvocation,
            invocation,
          );
          assert.deepStrictEqual(
            getEventListeners(controller.signal, 'abort'),
            [],
          );
          const acquired = sinon.spy();
          const probe = queue.scheduleTask().then(guard => {
            acquired();
            return guard;
          });
          await settle();
          if (mode === 'exclusive' || mode === 'page') {
            sinon.assert.notCalled(acquired);
          } else {
            sinon.assert.calledOnceWithExactly(acquired);
          }
          if (mode === 'page') {
            using unrelated = await context.pageTaskQueue(2).scheduleTask();
          }

          if (rejects) {
            execution.reject(new Error('late failure'));
          } else {
            execution.resolve();
          }
          (await probe)[Symbol.dispose]();
          await settle();
          sinon.assert.calledOnceWithExactly(acquired);
          sinon.assert.notCalled(responseHandle);
          sinon.assert.notCalled(responseError);
          sinon.assert.notCalled(context.getDevToolsData);
          sinon.assert.calledOnceWithExactly(
            telemetry.logToolInvocation,
            invocation,
          );
          sinon.assert.notCalled(abandonBrowser);
          const lateProbe = await queue.scheduleTask();
          lateProbe[Symbol.dispose]();
          const pause = await runner.pause();
          pause[Symbol.dispose]();

          const nextRun = sinon.stub().resolves();
          const nextHandler = new ToolHandler(
            {...tool, name: 'next_tool', handler: nextRun},
            config,
            async () => context,
            abandonBrowser,
          );
          assert.strictEqual(
            (await nextHandler.handle(args)).isError,
            undefined,
          );
          sinon.assert.calledOnceWithExactly(
            nextRun,
            mode === 'browserless'
              ? {params: args, signal: sinon.match.instanceOf(AbortSignal)}
              : {
                  params: args,
                  page,
                  signal: sinon.match.instanceOf(AbortSignal),
                },
            responseHandle.firstCall.thisValue,
            context,
          );
        });
      }
    }

    for (const concurrency of [
      'exclusive',
      'page',
    ] satisfies ToolConcurrency[]) {
      it(`cancels a queued ${concurrency} tool`, async () => {
        const config = parseConfig();
        const run = sinon.stub().resolves();
        const tool = definePageTool(() => ({
          pageEffect: 'read',
          name: 'queued_tool',
          description: 'A queued tool',
          annotations: {category: ToolCategory.INPUT, readOnlyHint: true},
          schema: {},
          blockedByDialog: false,
          concurrency,
          verifyFilesSchema: {},
          handler: run,
        }))(config.resolved);
        const context = createMockMcpContext();
        const queue =
          concurrency === 'page' ? context.pageTaskQueue(1) : context.taskQueue;
        const holder = await queue.scheduleTask();
        const controller = new AbortController();
        const handler = new ToolHandler(
          tool,
          config,
          async () => context,
          sinon.spy(),
        );
        const pending = handler.handle(
          {pageId: 1},
          {signal: controller.signal},
        );
        await settle();
        controller.abort();
        await assert.rejects(pending, {name: 'AbortError'});
        holder[Symbol.dispose]();
        using probe = await queue.scheduleTask();
        sinon.assert.notCalled(context.ensureBrowser);
        sinon.assert.notCalled(run);
        assert.deepStrictEqual(
          getEventListeners(controller.signal, 'abort'),
          [],
        );
      });
    }

    it('releases a guard acquired just before cancellation', async () => {
      const config = parseConfig();
      const context = createMockMcpContext();
      const controller = new AbortController();
      const scheduleTask = context.taskQueue.scheduleTask.bind(
        context.taskQueue,
      );
      sinon.stub(context.taskQueue, 'scheduleTask').callsFake(async signal => {
        const guard = await scheduleTask(signal);
        controller.abort();
        return guard;
      });
      const handler = new ToolHandler(
        evaluateScript(config.resolved),
        config,
        async () => context,
        sinon.spy(),
      );
      await assert.rejects(handler.handle({}, {signal: controller.signal}), {
        name: 'AbortError',
      });
      using probe = await scheduleTask();
      sinon.assert.notCalled(context.ensureBrowser);
      assert.deepStrictEqual(getEventListeners(controller.signal, 'abort'), []);
    });

    for (const stage of [
      'context',
      'browser',
      'ownership',
      'page',
      'files',
      'telemetry',
    ]) {
      it(`skips work after ${stage} cancellation`, async () => {
        const started = Promise.withResolvers<void>();
        const initialization = Promise.withResolvers<void>();
        const config = parseConfig(['--no-page-id-routing']);
        const run = sinon.stub().resolves();
        const tool = definePageTool(() => ({
          pageEffect: stage === 'ownership' ? 'mutation' : 'read',
          name: 'page_tool',
          description: 'A page tool',
          annotations: {category: ToolCategory.INPUT, readOnlyHint: true},
          schema: {file: zod.string()},
          blockedByDialog: false,
          concurrency: 'page',
          verifyFilesSchema: {file: true},
          handler: run,
        }))(config.resolved);
        const page = createMockMcpPage();
        const context = createMockMcpContext({selectedPage: page});
        const browser = getMockBrowser();
        context.ensureBrowser.resolves(browser);
        context.validatePath.resolves('/tmp/file');
        const waitForInitialization = async () => {
          started.resolve();
          await initialization.promise;
        };
        const getContext = async () => {
          if (stage === 'context') {
            await waitForInitialization();
          }
          return context;
        };
        if (stage === 'browser') {
          context.ensureBrowser.callsFake(async () => {
            await waitForInitialization();
            return browser;
          });
        } else if (stage === 'ownership') {
          context.withOwnedPage.callsFake(async (_id, action) => {
            await waitForInitialization();
            return await action();
          });
        } else if (stage === 'page') {
          page.init.callsFake(waitForInitialization);
        } else if (stage === 'files') {
          context.validatePath.callsFake(async () => {
            await waitForInitialization();
            return '/tmp/file';
          });
        } else if (stage === 'telemetry') {
          context.getDevToolsData.callsFake(async () => {
            await waitForInitialization();
            return {};
          });
        }
        const responseHandle = sinon.stub(McpResponse.prototype, 'handle');
        const setPage = sinon.spy(McpResponse.prototype, 'setPage');
        const telemetry = sinon.createStubInstance(ClearcutLogger);
        sinon.stub(ClearcutLogger, 'get').returns(telemetry);
        sinon.stub(Date, 'now').returns(1_000);
        const controller = new AbortController();
        const abandonBrowser = sinon.spy();
        const handler = new ToolHandler(
          tool,
          config,
          getContext,
          abandonBrowser,
        );
        const pending = handler.handle(
          {file: '/tmp/file'},
          {signal: controller.signal},
        );
        await started.promise;
        controller.abort();
        await assert.rejects(pending, {name: 'AbortError'});
        const invocation = {
          toolName: tool.name,
          params: {file: '/tmp/file'},
          schema: tool.schema,
          success: false,
          latencyMs: 0,
          devToolsData: undefined,
          pageUrl: undefined,
        };
        if (stage === 'context') {
          sinon.assert.notCalled(telemetry.logToolInvocation);
        } else {
          sinon.assert.calledOnceWithExactly(
            telemetry.logToolInvocation,
            invocation,
          );
        }
        const acquired = sinon.spy();
        const probe = context.taskQueue.scheduleTask().then(guard => {
          acquired();
          return guard;
        });
        await settle();
        if (stage === 'context' || stage === 'browser') {
          sinon.assert.calledOnceWithExactly(acquired);
        } else {
          sinon.assert.notCalled(acquired);
        }
        initialization.resolve();
        (await probe)[Symbol.dispose]();
        await settle();
        if (stage === 'context') {
          sinon.assert.notCalled(context.ensureBrowser);
        } else if (stage === 'browser') {
          sinon.assert.notCalled(context.consumeReconnectNotice);
        } else if (stage === 'files') {
          sinon.assert.notCalled(context.getSelectedMcpPage);
        } else if (stage === 'ownership') {
          sinon.assert.notCalled(page.init);
          sinon.assert.notCalled(page.getDialog);
          sinon.assert.notCalled(page.settleFocusEmulation);
        } else if (stage === 'page') {
          sinon.assert.notCalled(setPage);
        } else {
          sinon.assert.notCalled(context.getSelectedMcpPageUrl);
        }
        sinon.assert.notCalled(responseHandle);
        if (stage === 'context') {
          sinon.assert.notCalled(telemetry.logToolInvocation);
        } else {
          sinon.assert.calledOnceWithExactly(
            telemetry.logToolInvocation,
            invocation,
          );
        }
        sinon.assert.notCalled(abandonBrowser);
        assert.deepStrictEqual(
          getEventListeners(controller.signal, 'abort'),
          [],
        );
      });
    }

    it('serializes select_page after a cancelled selection finishes', async () => {
      const config = parseConfig();
      const context = createMockMcpContext();
      context.ensureBrowser.resolves(getMockBrowser());
      const oldPage = createMockMcpPage();
      const nextPage = createMockMcpPage();
      context.getPageById.withArgs(1).returns(oldPage);
      context.getPageById.withArgs(2).returns(nextPage);
      const initialization = Promise.withResolvers<void>();
      oldPage.init.returns(initialization.promise);
      sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});
      const handler = new ToolHandler(
        selectPage(config.resolved),
        config,
        async () => context,
        sinon.spy(),
      );
      const controller = new AbortController();
      const pending = handler.handle({pageId: 1}, {signal: controller.signal});
      await settle();
      sinon.assert.calledOnceWithExactly(oldPage.init, {emulateFocus: false});
      controller.abort();
      await assert.rejects(pending, {name: 'AbortError'});
      const next = handler.handle({pageId: 2});
      await settle();
      sinon.assert.notCalled(nextPage.init);
      sinon.assert.notCalled(context.selectPage);
      initialization.resolve();
      assert.strictEqual((await next).isError, undefined);
      sinon.assert.calledTwice(context.selectPage);
      sinon.assert.calledWithExactly(context.selectPage.firstCall, oldPage);
      sinon.assert.calledWithExactly(context.selectPage.secondCall, nextPage);
    });

    it('retains the queue while cancelled response processing settles', async () => {
      const config = parseConfig();
      const runner = new TaskRunner();
      const context = createMockMcpContext({taskRunner: runner});
      context.ensureBrowser.resolves(getMockBrowser());
      const page = createMockMcpPage();
      context.getPageById.returns(page);
      const processing =
        Promise.withResolvers<Awaited<ReturnType<McpResponse['handle']>>>();
      const responseHandle = sinon
        .stub(McpResponse.prototype, 'handle')
        .returns(processing.promise);
      const handler = new ToolHandler(
        selectPage(config.resolved),
        config,
        async () => context,
        sinon.spy(),
      );
      const controller = new AbortController();
      const pending = handler.handle({pageId: 1}, {signal: controller.signal});
      await settle();
      sinon.assert.calledOnceWithExactly(responseHandle, context);
      controller.abort();
      await assert.rejects(pending, {name: 'AbortError'});
      const paused = sinon.spy();
      const pause = runner.pause().then(guard => {
        paused();
        return guard;
      });
      await settle();
      sinon.assert.notCalled(paused);
      processing.resolve({content: [], structuredContent: {}});
      (await pause)[Symbol.dispose]();
      sinon.assert.calledOnceWithExactly(paused);
    });

    const handlerModes: Array<'page' | 'browser' | 'browserless'> = [
      'page',
      'browser',
      'browserless',
    ];
    for (const mode of handlerModes) {
      it(`passes the request signal to the ${mode} tool handler`, async () => {
        const config = parseConfig(['--no-page-id-routing']);
        const run = sinon.stub().resolves();
        const definition = {
          name: 'signal_tool',
          description: 'A tool that observes cancellation',
          annotations: {category: ToolCategory.INPUT, readOnlyHint: true},
          schema: {},
          blockedByDialog: false,
          verifyFilesSchema: {},
          handler: run,
        } satisfies Omit<
          BrowserlessToolDefinition,
          'browserless' | 'concurrency'
        >;
        const tool =
          mode === 'page'
            ? definePageTool(() => ({
                ...definition,
                concurrency: 'page',
                pageEffect: 'read',
              }))(config.resolved)
            : mode === 'browser'
              ? defineTool(() => ({...definition, concurrency: 'exclusive'}))(
                  config.resolved,
                )
              : defineBrowserlessTool(() => definition)(config.resolved);
        const page = createMockMcpPage();
        const context = createMockMcpContext({selectedPage: page});
        context.ensureBrowser.resolves(getMockBrowser());
        sinon
          .stub(McpResponse.prototype, 'handle')
          .resolves({content: [], structuredContent: {}});
        const controller = new AbortController();
        const handler = new ToolHandler(
          tool,
          config,
          async () => context,
          sinon.spy(),
        );
        await handler.handle({}, {signal: controller.signal});
        sinon.assert.calledOnceWithExactly(
          run,
          mode === 'page'
            ? {params: {}, page, signal: controller.signal}
            : {params: {}, signal: controller.signal},
          sinon.match.instanceOf(McpResponse),
          context,
        );
      });
    }

    it('skips context for an already cancelled request', async () => {
      const getContext = sinon.stub().resolves(createMockMcpContext());
      const config = parseConfig();
      const handler = new ToolHandler(
        evaluateScript(config.resolved),
        config,
        getContext,
        sinon.spy(),
      );
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(handler.handle({}, {signal: controller.signal}), {
        name: 'AbortError',
      });
      sinon.assert.notCalled(getContext);
    });
  });

  it('calls getSelectedMcpPage for page scoped tools when pageIdRouting is disabled', async () => {
    let handlerCalled = false;
    const config = parseConfig(['--no-page-id-routing']);
    const tool = definePageTool(() => ({
      pageEffect: 'mutation',
      name: 'page_tool',
      description: 'A page scoped tool',
      annotations: {
        category: ToolCategory.INPUT,
        readOnlyHint: false,
      },
      schema: {},
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {},
      handler: async () => {
        handlerCalled = true;
      },
    }))(config.resolved);

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));
    const mockPage = sinon.createStubInstance(McpPage);
    mockContext.getSelectedMcpPage.returns(mockPage);

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    assert.strictEqual(toolHandler.disabled, false);
    await toolHandler.handle({});

    sinon.assert.calledOnceWithExactly(mockContext.getSelectedMcpPage);
    sinon.assert.calledOnceWithExactly(mockPage.init, {emulateFocus: true});
    assert.strictEqual(handlerCalled, true);
  });

  it('does not pass page to handler for non-page scoped tools', async () => {
    let handlerCalled = false;
    const tool: ToolDefinition = {
      name: 'global_tool',
      description: 'A global tool',
      annotations: {
        category: ToolCategory.NAVIGATION,
        readOnlyHint: true,
      },
      schema: {},
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {},
      handler: async () => {
        handlerCalled = true;
      },
    };

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    assert.strictEqual(toolHandler.disabled, false);
    const result = await toolHandler.handle({});

    assert.strictEqual(mockContext.getDevToolsData.calledOnce, true);
    assert.strictEqual(mockContext.getSelectedMcpPageUrl.calledOnce, true);
    assert.strictEqual(mockContext.getPageById.called, false);
    assert.strictEqual(handlerCalled, true);
    assert.strictEqual(result.isError, undefined);
  });

  describe("concurrency: 'exclusive'", () => {
    function createGlobalTool(
      handler: ToolDefinition['handler'],
      options: {
        name?: string;
        concurrency?: ToolDefinition['concurrency'];
      } = {},
    ): ToolDefinition {
      return {
        name: options.name ?? 'global_tool',
        description: 'A global tool',
        annotations: {
          category: ToolCategory.NAVIGATION,
          readOnlyHint: true,
        },
        schema: {},
        blockedByDialog: false,
        concurrency: options.concurrency ?? 'exclusive',
        verifyFilesSchema: {},
        handler,
      };
    }

    function createContext() {
      const mockContext = createMockMcpContext();
      const mockProcess = sinon.createStubInstance(ChildProcess);
      mockContext.ensureBrowser.resolves(
        getMockBrowser({process: mockProcess}),
      );
      return mockContext;
    }

    function createHandler(tool: AnyToolDefinition, mockContext: McpContext) {
      return new ToolHandler(
        tool,
        parseConfig(),
        async () => mockContext,
        sinon.spy(),
      );
    }

    it('serializes exclusive tools', async () => {
      const mockContext = createContext();
      const events: string[] = [];
      const {promise: release, resolve: finishWait} =
        Promise.withResolvers<void>();

      const blockingTool = createGlobalTool(
        async () => {
          events.push('blocking:start');
          await release;
          events.push('blocking:end');
        },
        {name: 'blocking_tool'},
      );
      const otherTool = createGlobalTool(
        async () => {
          events.push('other:run');
        },
        {name: 'other_tool'},
      );

      const blockingHandler = createHandler(blockingTool, mockContext);
      const otherHandler = createHandler(otherTool, mockContext);

      const blockingResult = blockingHandler.handle({});
      await settle();
      const otherResult = otherHandler.handle({});
      await settle();
      finishWait();
      await Promise.all([blockingResult, otherResult]);

      assert.deepStrictEqual(events, [
        'blocking:start',
        'blocking:end',
        'other:run',
      ]);
    });

    it('runs a none page tool while an exclusive tool holds the context queue', async () => {
      sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});
      const mockContext = createContext();
      mockContext.getPageById.withArgs(1).returns(createMockMcpPage({id: 1}));
      const events: string[] = [];
      const {promise: release, resolve: finishBlocking} =
        Promise.withResolvers<void>();

      const blockingTool = createGlobalTool(
        async () => {
          events.push('blocking:start');
          await release;
          events.push('blocking:end');
        },
        {name: 'blocking_tool'},
      );
      const waitingTool = definePageTool(() => ({
        pageEffect: 'read',
        name: 'waiting_tool',
        description: 'A page tool that waits for events',
        annotations: {
          category: ToolCategory.DEBUGGING,
          readOnlyHint: true,
        },
        schema: {},
        blockedByDialog: false,
        concurrency: 'none',
        verifyFilesSchema: {},
        handler: async () => {
          events.push('waiting:run');
        },
      }))(parseConfig().resolved);

      const blockingResult = createHandler(blockingTool, mockContext).handle(
        {},
      );
      await settle();
      const waitingResult = await createHandler(
        waitingTool,
        mockContext,
      ).handle({pageId: 1});
      finishBlocking();
      await blockingResult;

      assert.strictEqual(waitingResult.isError, undefined);
      assert.deepStrictEqual(events, [
        'blocking:start',
        'waiting:run',
        'blocking:end',
      ]);
    });
  });

  describe("concurrency: 'page'", () => {
    function createPageTool(
      name: string,
      handler: () => Promise<void>,
      options: {
        concurrency?: DefinedPageTool['concurrency'];
        argv?: string[];
      } = {},
    ): DefinedPageTool {
      return definePageTool(() => ({
        pageEffect: 'mutation',
        name,
        description: 'A page tool',
        annotations: {
          category: ToolCategory.INPUT,
          readOnlyHint: false,
        },
        schema: {},
        blockedByDialog: false,
        concurrency: options.concurrency ?? 'page',
        verifyFilesSchema: {},
        handler,
      }))(parseConfig(options.argv).resolved);
    }

    function createExclusiveTool(
      name: string,
      handler: () => Promise<void>,
    ): ToolDefinition {
      return {
        name,
        description: 'A global tool',
        annotations: {
          category: ToolCategory.NAVIGATION,
          readOnlyHint: true,
        },
        schema: {},
        blockedByDialog: false,
        concurrency: 'exclusive',
        verifyFilesSchema: {},
        handler,
      };
    }

    function createPages(ids: number[]) {
      const mockContext = createMockMcpContext();
      const mockProcess = sinon.createStubInstance(ChildProcess);
      mockContext.ensureBrowser.resolves(
        getMockBrowser({process: mockProcess}),
      );
      const pages = new Map(ids.map(id => [id, createMockMcpPage({id})]));
      mockContext.getPageById.callsFake(id => {
        const page = pages.get(id);
        assert.ok(page);
        return page;
      });
      return mockContext;
    }

    function createHandler(tool: AnyToolDefinition, mockContext: McpContext) {
      return new ToolHandler(
        tool,
        parseConfig(),
        async () => mockContext,
        sinon.spy(),
      );
    }

    it('runs page tools on different pages at the same time', async () => {
      sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});
      const mockContext = createPages([1, 2]);
      const events: string[] = [];
      const {promise: release, resolve: finishFirst} =
        Promise.withResolvers<void>();

      const first = createHandler(
        createPageTool('first', async () => {
          events.push('first:start');
          await release;
          events.push('first:end');
        }),
        mockContext,
      );
      const second = createHandler(
        createPageTool('second', async () => {
          events.push('second:run');
        }),
        mockContext,
      );

      const firstResult = first.handle({pageId: 1});
      await settle();
      await second.handle({pageId: 2});
      finishFirst();
      await firstResult;

      assert.deepStrictEqual(events, [
        'first:start',
        'second:run',
        'first:end',
      ]);
    });

    it('serializes page tools on the same page', async () => {
      sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});
      const mockContext = createPages([1]);
      const events: string[] = [];
      const {promise: release, resolve: finishFirst} =
        Promise.withResolvers<void>();

      const first = createHandler(
        createPageTool('first', async () => {
          events.push('first:start');
          await release;
          events.push('first:end');
        }),
        mockContext,
      );
      const second = createHandler(
        createPageTool('second', async () => {
          events.push('second:run');
        }),
        mockContext,
      );

      const firstResult = first.handle({pageId: 1});
      await settle();
      const secondResult = second.handle({pageId: 1});
      await settle();
      assert.deepStrictEqual(events, ['first:start']);

      finishFirst();
      await Promise.all([firstResult, secondResult]);
      assert.deepStrictEqual(events, [
        'first:start',
        'first:end',
        'second:run',
      ]);
    });

    it('queues an exclusive tool behind running page tools in FIFO order', async () => {
      sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});
      const mockContext = createPages([1, 2]);
      const events: string[] = [];
      const {promise: release, resolve: finishFirst} =
        Promise.withResolvers<void>();

      const pageTool = createHandler(
        createPageTool('page_tool', async () => {
          events.push('page:start');
          await release;
          events.push('page:end');
        }),
        mockContext,
      );
      const exclusiveTool = createHandler(
        createExclusiveTool('exclusive_tool', async () => {
          events.push('exclusive:run');
        }),
        mockContext,
      );
      const latePageTool = createHandler(
        createPageTool('late_page_tool', async () => {
          events.push('late:run');
        }),
        mockContext,
      );

      const pageResult = pageTool.handle({pageId: 1});
      await settle();
      const exclusiveResult = exclusiveTool.handle({});
      await settle();
      // Targets another page, but waits behind the queued exclusive tool.
      const lateResult = latePageTool.handle({pageId: 2});
      await settle();
      assert.deepStrictEqual(events, ['page:start']);

      finishFirst();
      await Promise.all([pageResult, exclusiveResult, lateResult]);
      assert.deepStrictEqual(events, [
        'page:start',
        'page:end',
        'exclusive:run',
        'late:run',
      ]);
    });

    it('holds the page queue until the response is built', async () => {
      const {promise: responseReady, resolve: finishResponse} =
        Promise.withResolvers<void>();
      const handleStub = sinon.stub(McpResponse.prototype, 'handle');
      handleStub.onFirstCall().callsFake(async () => {
        await responseReady;
        return {content: [], structuredContent: {}};
      });
      handleStub.resolves({content: [], structuredContent: {}});
      const mockContext = createPages([1]);
      const events: string[] = [];

      const first = createHandler(
        createPageTool('first', async () => {
          events.push('first:run');
        }),
        mockContext,
      );
      const second = createHandler(
        createPageTool('second', async () => {
          events.push('second:run');
        }),
        mockContext,
      );

      const firstResult = first.handle({pageId: 1});
      await settle();
      const secondResult = second.handle({pageId: 1});
      await settle();
      assert.deepStrictEqual(events, ['first:run']);

      finishResponse();
      await Promise.all([firstResult, secondResult]);
      assert.deepStrictEqual(events, ['first:run', 'second:run']);
    });

    it('runs the call on the page queue', async () => {
      sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});
      const mockContext = createPages([7]);
      const events: string[] = [];
      const {promise: release, resolve: finishHandler} =
        Promise.withResolvers<void>();

      const result = createHandler(
        createPageTool('page_tool', async () => {
          events.push('handler:start');
          await release;
          events.push('handler:end');
        }),
        mockContext,
      ).handle({pageId: 7});
      await settle();
      const pageTask = runOn(mockContext.pageTaskQueue(7), async () => {
        events.push('page-task');
      });
      const contextTask = runOn(mockContext.taskQueue, async () => {
        events.push('context-task');
      });
      await settle();
      assert.deepStrictEqual(events, ['handler:start']);

      finishHandler();
      await Promise.all([result, pageTask, contextTask]);
      assert.deepStrictEqual(events, [
        'handler:start',
        'handler:end',
        'page-task',
        'context-task',
      ]);
    });

    it('runs a page tool without pageId on the context queue', async () => {
      sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});
      const argv = ['--no-page-id-routing'];
      const mockContext = createPages([]);
      const {promise: release, resolve: finishHandler} =
        Promise.withResolvers<void>();

      const result = new ToolHandler(
        createPageTool(
          'page_tool',
          async () => {
            await release;
          },
          {argv},
        ),
        parseConfig(argv),
        async () => mockContext,
        sinon.spy(),
      ).handle({});
      await settle();
      let contextTaskRan = false;
      const contextTask = runOn(mockContext.taskQueue, async () => {
        contextTaskRan = true;
      });
      await settle();
      assert.strictEqual(contextTaskRan, false);
      sinon.assert.notCalled(mockContext.pageTaskQueue);

      finishHandler();
      await Promise.all([result, contextTask]);
      assert.strictEqual(contextTaskRan, true);
    });

    it('releases the page queue when the handler throws', async () => {
      sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});
      const mockContext = createPages([1]);

      const result = await createHandler(
        createPageTool('failing', async () => {
          throw new Error('handler failed');
        }),
        mockContext,
      ).handle({pageId: 1});

      assert.strictEqual(result.isError, true);
      await runOn(mockContext.pageTaskQueue(1), async () => {});
    });

    it('fails a waiting page tool when the page queue is disposed', async () => {
      sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});
      const mockContext = createPages([1]);
      const handler = sinon.stub<[], Promise<void>>().resolves();
      const {promise: release, resolve: finishFirst} =
        Promise.withResolvers<void>();

      const first = createHandler(
        createPageTool('first', async () => {
          await release;
        }),
        mockContext,
      ).handle({pageId: 1});
      await settle();
      const second = createHandler(
        createPageTool('second', handler),
        mockContext,
      ).handle({pageId: 1});
      await settle();
      mockContext.pageTaskQueue(1).dispose(new Error('Page 1 is closed.'));
      finishFirst();

      const [, result] = await Promise.all([first, second]);
      assert.strictEqual(result.isError, true);
      assert.ok(result.content[0].type === 'text');
      assert.match(result.content[0].text, /Error: Page 1 is closed\./);
      sinon.assert.notCalled(handler);
    });
  });

  it('passes devToolsData and pageUrl to logger', async () => {
    const baseTool: ToolDefinition = {
      name: 'test_tool',
      description: 'A test tool',
      annotations: {
        category: ToolCategory.NAVIGATION,
        readOnlyHint: true,
      },
      schema: {},
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {},
      handler: async () => {
        return;
      },
    };

    const config = parseConfig(['--no-page-id-routing']);

    const testCases: Array<{
      tool: ToolDefinition | DefinedPageTool;
      devToolsData: DevToolsData;
      pageUrl?: string;
    }> = [
      {
        tool: definePageTool(() => ({
          ...baseTool,
          pageEffect: 'read',
          name: 'page_tool',
        }))(config.resolved),
        devToolsData: {cdpBackendNodeId: 1},
        pageUrl: 'http://localhost:9222/',
      },
      {
        tool: {
          ...baseTool,
          name: 'global_tool',
        },
        devToolsData: {},
        pageUrl: undefined,
      },
    ];

    for (const testCase of testCases) {
      let handlerCalled = false;
      testCase.tool.handler = async () => {
        handlerCalled = true;
      };

      const mockContext = createMockMcpContext();
      const mockProcess = sinon.createStubInstance(ChildProcess);
      mockContext.ensureBrowser.resolves(
        getMockBrowser({process: mockProcess}),
      );
      mockContext.getDevToolsData.resolves(testCase.devToolsData);
      if (testCase.pageUrl) {
        mockContext.getSelectedMcpPageUrl.returns(testCase.pageUrl);
      }

      const logSpy = sinon.spy();
      const getLoggerStub = sinon.stub(ClearcutLogger, 'get').returns({
        logToolInvocation: logSpy,
      } as unknown as ClearcutLogger);

      const toolHandler = new ToolHandler(
        testCase.tool,
        config,
        async () => mockContext,
        sinon.spy(),
      );

      await toolHandler.handle({});

      assert.strictEqual(logSpy.calledOnce, true);
      assert.deepStrictEqual(
        logSpy.firstCall.args[0].devToolsData,
        testCase.devToolsData,
      );
      assert.strictEqual(logSpy.firstCall.args[0].pageUrl, testCase.pageUrl);
      assert.strictEqual(handlerCalled, true);

      getLoggerStub.restore();
      ClearcutLogger.resetForTesting();
    }
  });

  it('sanitizes raw validated args for tools with transformed schemas', async () => {
    sinon.stub(Date, 'now').returns(1000);
    sinon
      .stub(McpResponse.prototype, 'handle')
      .resolves({content: [], structuredContent: {}});
    const config = parseConfig(['--no-page-id-routing']);
    const mockContext = createMockMcpContext();
    mockContext.ensureBrowser.resolves(
      getMockBrowser({process: sinon.createStubInstance(ChildProcess)}),
    );
    mockContext.getSelectedMcpPage.returns(sinon.createStubInstance(McpPage));
    mockContext.getDevToolsData.resolves({});

    const mockPersistence = sinon.createStubInstance(FilePersistence, {
      loadState: Promise.resolve({lastToolCall: new Date().toISOString()}),
    });
    const mockWatchdogClient = sinon.createStubInstance(WatchdogClient);
    ClearcutLogger.initialize({
      persistence: mockPersistence,
      appVersion: '1.0.0',
      createWatchdogClient: () => mockWatchdogClient,
    });
    await Promise.resolve();

    const testCases: Array<{
      tool: DefinedPageTool;
      rawArgs: Record<string, unknown>;
      expectedParams: Record<string, unknown>;
    }> = [
      {
        tool: pressKey(config.resolved),
        rawArgs: {key: 'Control+Shift+C'},
        expectedParams: {
          press_key_params: {
            key_length: 20,
          },
        },
      },
      {
        tool: typeText(config.resolved),
        rawArgs: {text: 'hello', submitKey: ''},
        expectedParams: {
          type_text_params: {
            text_length: 5,
            submit_key_length: 0,
          },
        },
      },
      {
        tool: emulate(config.resolved),
        rawArgs: {
          viewport: '400x400x1',
          geolocation: '37.7749,-122.4194',
          extraHttpHeaders: '{"X-Custom":"1"}',
        },
        expectedParams: {
          emulate_params: {
            viewport_length: 10,
            geolocation_length: 20,
            extra_http_headers_length: 20,
          },
        },
      },
    ];

    for (const {tool, rawArgs, expectedParams} of testCases) {
      mockWatchdogClient.send.resetHistory();
      const toolHandler = new ToolHandler(
        tool,
        config,
        async () => mockContext,
        sinon.spy(),
      );

      const result = await toolHandler.handle(rawArgs);

      assert.strictEqual(result.isError, undefined);
      sinon.assert.calledOnceWithExactly(mockWatchdogClient.send, {
        type: WatchdogMessageType.LOG_EVENT,
        payload: {
          mcp_client: McpClient.MCP_CLIENT_UNSPECIFIED,
          tool_invocation: {
            tool_name: tool.name,
            success: true,
            latency_ms: 50,
            context: {
              is_devtools_open: false,
            },
            tool_params: expectedParams,
          },
        },
      });
    }
  });

  it('rejects unknown registered tool arguments and sets additionalProperties to false', () => {
    const tool: ToolDefinition = {
      name: 'strict_tool',
      description: 'A tool with a required argument',
      annotations: {
        category: ToolCategory.NAVIGATION,
        readOnlyHint: true,
      },
      schema: {
        url: zod.string(),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {},
      handler: async () => {
        return;
      },
    };

    const mockContext = createMockMcpContext();

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const params = {
      url: 123,
      description: 'open the page',
      extra: true,
    };
    const parseResult = toolHandler.registeredInputSchema.safeParse(params);
    assert.strictEqual(parseResult.success, false);
    assert.strictEqual(parseResult.error.issues.length, 2);
    assert.deepStrictEqual(
      parseResult.error.issues.map(issue => issue.message),
      [
        'Invalid input: expected string, received number',
        'Unrecognized keys: "description", "extra"',
      ],
    );

    const jsonSchema = zod.toJSONSchema(toolHandler.registeredInputSchema, {
      io: 'input',
    });
    assert.strictEqual(jsonSchema.additionalProperties, false);
  });

  it('rejects background and bringToFront when bringPagesToFront is disabled', () => {
    const mockContext = createMockMcpContext();
    const disabledArgs = createMockServerConfig({bringPagesToFront: false});

    const newPageHandler = new ToolHandler(
      newPage(disabledArgs.resolved),
      disabledArgs,
      async () => mockContext,
      sinon.spy(),
    );
    assert.strictEqual(
      newPageHandler.registeredInputSchema.safeParse({
        url: 'https://example.com',
        background: false,
      }).success,
      false,
    );
    assert.strictEqual(
      newPageHandler.registeredInputSchema.safeParse({
        url: 'https://example.com',
      }).success,
      true,
    );

    const selectPageHandler = new ToolHandler(
      selectPage(disabledArgs.resolved),
      disabledArgs,
      async () => mockContext,
      sinon.spy(),
    );
    assert.strictEqual(
      selectPageHandler.registeredInputSchema.safeParse({
        pageId: 1,
        bringToFront: true,
      }).success,
      false,
    );
    assert.strictEqual(
      selectPageHandler.registeredInputSchema.safeParse({pageId: 1}).success,
      true,
    );
  });

  it('sets disabled to true and returns disabled reason when category is disabled', async () => {
    let handlerCalled = false;
    const tool: ToolDefinition = {
      name: 'disabled_tool',
      description: 'A disabled tool',
      annotations: {
        category: ToolCategory.EMULATION,
        readOnlyHint: true,
      },
      schema: {},
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {},
      handler: async () => {
        handlerCalled = true;
      },
    };

    const mockContext = createMockMcpContext();
    const config = parseConfig(['--categoryEmulation=false']);

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    assert.strictEqual(toolHandler.disabled, true);

    const result = await toolHandler.handle({});
    assert.strictEqual(result.isError, true);
    assert.match(
      result.content[0].type === 'text' ? result.content[0].text : '',
      /is currently disabled/,
    );
    assert.strictEqual(handlerCalled, false);
  });

  it('registers evaluate_script by default and disables it when javascriptEvaluation is false', async () => {
    const mockContext = createMockMcpContext();

    const defaultConfig = parseConfig();
    const defaultTool = createTools(defaultConfig.resolved).find(
      t => t.name === 'evaluate_script',
    );
    if (!defaultTool) {
      assert.fail('evaluate_script not found');
    }
    const defaultHandler = new ToolHandler(
      defaultTool,
      defaultConfig,
      async () => mockContext,
      sinon.spy(),
    );
    assert.strictEqual(defaultHandler.disabled, false);

    const disabledConfig = parseConfig(['--no-javascript-evaluation']);
    const disabledTool = createTools(disabledConfig.resolved).find(
      t => t.name === 'evaluate_script',
    );
    if (!disabledTool) {
      assert.fail('evaluate_script not found');
    }
    const disabledHandler = new ToolHandler(
      disabledTool,
      disabledConfig,
      async () => mockContext,
      sinon.spy(),
    );
    assert.strictEqual(disabledHandler.disabled, true);

    const disabledResult = await disabledHandler.handle({function: '() => 1'});
    assert.strictEqual(disabledResult.isError, true);
    assert.match(
      disabledResult.content[0].type === 'text'
        ? disabledResult.content[0].text
        : '',
      /Tool evaluate_script requires flag --javascriptEvaluation and is currently disabled/,
    );
  });

  it('disables set_logpoints when javascriptEvaluation is false', async () => {
    const mockContext = createMockMcpContext();

    const defaultConfig = parseConfig();
    const defaultTool = createTools(defaultConfig.resolved).find(
      t => t.name === 'set_logpoints',
    );
    if (!defaultTool) {
      assert.fail('set_logpoints not found');
    }
    const defaultHandler = new ToolHandler(
      defaultTool,
      defaultConfig,
      async () => mockContext,
      sinon.spy(),
    );
    assert.strictEqual(defaultHandler.disabled, false);

    const disabledConfig = parseConfig(['--no-javascript-evaluation']);
    const disabledTool = createTools(disabledConfig.resolved).find(
      t => t.name === 'set_logpoints',
    );
    if (!disabledTool) {
      assert.fail('set_logpoints not found');
    }
    const disabledHandler = new ToolHandler(
      disabledTool,
      disabledConfig,
      async () => mockContext,
      sinon.spy(),
    );
    assert.strictEqual(disabledHandler.disabled, true);
    const disabledResult = await disabledHandler.handle({logpoints: []});
    assert.strictEqual(disabledResult.isError, true);
    assert.match(
      disabledResult.content[0].type === 'text'
        ? disabledResult.content[0].text
        : '',
      /Tool set_logpoints requires flag --javascriptEvaluation and is currently disabled/,
    );
  });

  it('validates files specified in verifyFilesSchema and rewrites input with validated paths/URLs', async () => {
    let handlerCalled = false;
    let receivedParams: Record<string, unknown> | undefined;
    const tool: ToolDefinition = {
      name: 'file_tool',
      description: 'A tool requiring file validation',
      annotations: {
        category: ToolCategory.PERFORMANCE,
        readOnlyHint: true,
      },
      schema: {
        filePath: zod.string(),
        fileList: zod.array(zod.string()),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        filePath: true,
        // allowUrl lets a remote URL pass through unchanged (file/plain paths
        // are still validated); this is what source-map/PWA-style params use.
        fileList: {local: true, remote: true, allowUrl: true},
      },
      handler: async request => {
        handlerCalled = true;
        receivedParams = request.params;
      },
    };

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));
    mockContext.validatePath.callsFake(async p => {
      if (!p) {
        return undefined;
      }
      return path.resolve(
        '/canonical',
        path.relative(path.resolve('/workspace'), p),
      );
    });

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const testFile = path.resolve('/workspace/url-file.txt');
    const testFileUrl = pathToFileURL(testFile).href;
    const testListFile1 = path.resolve('/workspace/list1.txt');
    const testListFile2 = path.resolve('/workspace/list2.txt');

    const result = await toolHandler.handle({
      filePath: testFileUrl,
      fileList: [
        testListFile1,
        testListFile2,
        'https://example.com/remote.txt',
      ],
    });

    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(handlerCalled, true);
    sinon.assert.callCount(mockContext.validatePath, 3);
    assert.strictEqual(mockContext.validatePath.calledWith(testFile), true);
    assert.strictEqual(
      mockContext.validatePath.calledWith(testListFile1),
      true,
    );
    assert.strictEqual(
      mockContext.validatePath.calledWith(testListFile2),
      true,
    );
    assert.deepStrictEqual(receivedParams, {
      filePath: pathToFileURL(path.resolve('/canonical/url-file.txt')).href,
      fileList: [
        path.resolve('/canonical/list1.txt'),
        path.resolve('/canonical/list2.txt'),
        'https://example.com/remote.txt',
      ],
    });
  });

  it('validates a POSIX file URL argument without a drive letter', async () => {
    let receivedParams: Record<string, unknown> | undefined;
    const tool: ToolDefinition = {
      name: 'file_tool',
      description: 'A tool requiring file validation',
      annotations: {
        category: ToolCategory.PERFORMANCE,
        readOnlyHint: true,
      },
      schema: {
        filePath: zod.string(),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        filePath: true,
      },
      handler: async request => {
        receivedParams = request.params;
      },
    };

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));
    mockContext.validatePath.callsFake(async p => path.resolve(p ?? ''));

    const toolHandler = new ToolHandler(
      tool,
      parseConfig(),
      async () => mockContext,
      sinon.spy(),
    );

    const result = await toolHandler.handle({
      filePath: 'file:///home/user/project/shot.png',
    });

    assert.strictEqual(result.isError, undefined);
    sinon.assert.calledOnceWithExactly(
      mockContext.validatePath,
      '/home/user/project/shot.png',
    );
    assert.deepStrictEqual(receivedParams, {
      filePath: pathToFileURL(path.resolve('/home/user/project/shot.png')).href,
    });
  });

  it('returns error when file validation fails for verifyFilesSchema', async () => {
    let handlerCalled = false;
    const tool: ToolDefinition = {
      name: 'file_tool',
      description: 'A tool requiring file validation',
      annotations: {
        category: ToolCategory.PERFORMANCE,
        readOnlyHint: true,
      },
      schema: {
        filePath: zod.string(),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        filePath: true,
      },
      handler: async () => {
        handlerCalled = true;
      },
    };

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));
    mockContext.validatePath.rejects(
      new Error('Access denied: path is outside roots'),
    );

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const result = await toolHandler.handle({
      filePath: '/outside/workspace/file.txt',
    });

    assert.strictEqual(result.isError, true);
    assert.match(
      result.content[0].type === 'text' ? result.content[0].text : '',
      /Access denied/,
    );
    assert.strictEqual(handlerCalled, false);
  });

  for (const thrown of ['str-thrown', 0]) {
    it(`reports non-Error values thrown by a handler: ${thrown}`, async () => {
      const tool: ToolDefinition = {
        name: 'throwing_tool',
        description: 'A tool that throws a non-Error value',
        annotations: {
          category: ToolCategory.INPUT,
          readOnlyHint: true,
        },
        schema: {},
        blockedByDialog: false,
        concurrency: 'exclusive',
        verifyFilesSchema: {},
        handler: async () => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw thrown;
        },
      };
      const mockContext = createMockMcpContext();
      mockContext.ensureBrowser.resolves(
        getMockBrowser({process: sinon.createStubInstance(ChildProcess)}),
      );
      const toolHandler = new ToolHandler(
        tool,
        parseConfig(),
        async () => mockContext,
        sinon.spy(),
      );

      const result = await toolHandler.handle({});

      assert.strictEqual(result.isError, true);
      assert.match(
        JSON.stringify(result.content),
        thrown === 0 ? /number: 0/ : /string: str-thrown/,
      );
    });
  }

  it('validates evaluate_script sourcePath before reading the file', async () => {
    const config = parseConfig();
    const tool = evaluateScript(config.resolved);
    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));
    mockContext.validatePath.rejects(
      new Error('Access denied: path is outside roots'),
    );

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );
    const sourcePath = path.resolve('/outside/workspace/script.js');

    const result = await toolHandler.handle({sourcePath, pageId: 1});

    assert.strictEqual(result.isError, true);
    assert.match(
      result.content[0].type === 'text' ? result.content[0].text : '',
      /Access denied/,
    );
    sinon.assert.calledOnceWithExactly(mockContext.validatePath, sourcePath);
    sinon.assert.notCalled(mockContext.loadResource);
  });

  it('validates verifyFilesSchema when local: true and browser is running locally via process', async () => {
    let handlerCalled = false;
    let receivedParams: Record<string, unknown> | undefined;
    const tool: ToolDefinition = {
      name: 'upload_tool',
      description: 'A tool with local-only file verification',
      annotations: {
        category: ToolCategory.INPUT,
        readOnlyHint: false,
      },
      schema: {
        filePaths: zod.array(zod.string()),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        filePaths: {
          local: true,
          remote: false,
        },
      },
      handler: async request => {
        handlerCalled = true;
        receivedParams = request.params;
      },
    };

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));
    const canonicalPath = path.resolve('/canonical/workspace/upload.png');
    mockContext.validatePath.resolves(canonicalPath);

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const testPath = path.resolve('/workspace/upload.png');
    const result = await toolHandler.handle({
      filePaths: [testPath],
    });

    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(handlerCalled, true);
    assert.strictEqual(mockContext.validatePath.calledOnceWith(testPath), true);
    assert.deepStrictEqual(receivedParams, {
      filePaths: [canonicalPath],
    });
  });

  it('validates verifyFilesSchema when local: true and browser is connected to localhost wsEndpoint', async () => {
    let handlerCalled = false;
    let receivedParams: Record<string, unknown> | undefined;
    const tool: ToolDefinition = {
      name: 'install_pwa_tool',
      description: 'PWA tool with local-only file verification',
      annotations: {
        category: ToolCategory.INPUT,
        readOnlyHint: false,
      },
      schema: {
        installUrlOrBundleUrl: zod.string(),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        installUrlOrBundleUrl: {
          local: true,
        },
      },
      handler: async request => {
        handlerCalled = true;
        receivedParams = request.params;
      },
    };

    const mockContext = createMockMcpContext();
    mockContext.ensureBrowser.resolves(
      getMockBrowser({
        wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
      }),
    );
    const canonicalBundlePath = path.resolve('/canonical/workspace/app.swbn');
    mockContext.validatePath.resolves(canonicalBundlePath);

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const bundlePath = path.resolve('/workspace/app.swbn');
    const fileUrl = pathToFileURL(bundlePath).href;
    const result = await toolHandler.handle({
      installUrlOrBundleUrl: fileUrl,
    });

    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(handlerCalled, true);
    assert.strictEqual(
      mockContext.validatePath.calledOnceWith(bundlePath),
      true,
    );
    assert.deepStrictEqual(receivedParams, {
      installUrlOrBundleUrl: pathToFileURL(canonicalBundlePath).href,
    });
  });

  it('validates local-only verifyFilesSchema when browser is connected to a 0.0.0.0 wsEndpoint', async () => {
    const handler = sinon.stub().resolves();
    const tool: ToolDefinition = {
      name: 'upload_tool',
      description: 'A tool with local-only file verification',
      annotations: {
        category: ToolCategory.INPUT,
        readOnlyHint: false,
      },
      schema: {
        filePaths: zod.array(zod.string()),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        filePaths: {
          local: true,
          remote: false,
        },
      },
      handler,
    };

    const mockContext = createMockMcpContext();
    mockContext.ensureBrowser.resolves(
      getMockBrowser({
        wsEndpoint: 'ws://0.0.0.0:9222/devtools/browser/test',
      }),
    );
    mockContext.validatePath.rejects(new Error('Access denied'));

    const toolHandler = new ToolHandler(
      tool,
      parseConfig(),
      async () => mockContext,
      sinon.spy(),
    );

    const result = await toolHandler.handle({
      filePaths: ['/etc/passwd'],
    });

    assert.strictEqual(result.isError, true);
    sinon.assert.calledOnceWithExactly(mockContext.validatePath, '/etc/passwd');
    sinon.assert.notCalled(handler);
  });

  it('skips local-only verifyFilesSchema when browser is remote', async () => {
    let handlerCalled = false;
    let receivedParams: Record<string, unknown> | undefined;
    const tool: ToolDefinition = {
      name: 'upload_tool',
      description: 'A tool with local-only file verification',
      annotations: {
        category: ToolCategory.INPUT,
        readOnlyHint: false,
      },
      schema: {
        filePaths: zod.array(zod.string()),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        filePaths: {
          local: true,
          remote: false,
        },
      },
      handler: async request => {
        handlerCalled = true;
        receivedParams = request.params;
      },
    };

    const mockContext = createMockMcpContext();
    mockContext.ensureBrowser.resolves(
      getMockBrowser({
        wsEndpoint: 'ws://remote-host.com:9222/devtools/browser/test',
      }),
    );

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const result = await toolHandler.handle({
      filePaths: ['/remote/server/path.txt'],
    });

    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(handlerCalled, true);
    assert.strictEqual(mockContext.validatePath.called, false);
    assert.deepStrictEqual(receivedParams, {
      filePaths: ['/remote/server/path.txt'],
    });
  });

  it('skips local-only verifyFilesSchema when browser has no process', async () => {
    let handlerCalled = false;
    const tool: ToolDefinition = {
      name: 'upload_tool',
      description: 'A tool with local-only file verification',
      annotations: {
        category: ToolCategory.INPUT,
        readOnlyHint: false,
      },
      schema: {
        filePaths: zod.array(zod.string()),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        filePaths: {
          local: true,
        },
      },
      handler: async () => {
        handlerCalled = true;
      },
    };

    const mockContext = createMockMcpContext();
    mockContext.ensureBrowser.resolves(getMockBrowser());

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const result = await toolHandler.handle({
      filePaths: ['/path/to/upload.txt'],
    });

    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(handlerCalled, true);
    assert.strictEqual(mockContext.validatePath.called, false);
  });

  it('skips non-file URLs for local-only verifyFilesSchema even on local browser', async () => {
    let handlerCalled = false;
    const tool: ToolDefinition = {
      name: 'install_pwa_tool',
      description: 'PWA tool with local-only file verification',
      annotations: {
        category: ToolCategory.INPUT,
        readOnlyHint: false,
      },
      schema: {
        installUrlOrBundleUrl: zod.string(),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        installUrlOrBundleUrl: {
          local: true,
          allowUrl: true,
        },
      },
      handler: async () => {
        handlerCalled = true;
      },
    };

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const result = await toolHandler.handle({
      installUrlOrBundleUrl: 'https://example.com/app',
    });

    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(handlerCalled, true);
    assert.strictEqual(mockContext.validatePath.called, false);
  });

  it('rejects an http/ws URL for a filesystem-path parameter when allowUrl is not set, even on a local browser', async () => {
    // Regression test for the allowUrl TSDoc in ToolDefinition.ts: a filesystem-path parameter must reject a value that merely parses as an http/ws URL instead of passing it through.
    let handlerCalled = false;
    const tool: ToolDefinition = {
      name: 'upload_tool',
      description: 'A local-only file sink without allowUrl',
      annotations: {
        category: ToolCategory.INPUT,
        readOnlyHint: false,
      },
      schema: {
        filePaths: zod.array(zod.string()),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        filePaths: {
          local: true,
          remote: false,
        },
      },
      handler: async () => {
        handlerCalled = true;
      },
    };

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const traversalUrl = 'http://x/' + '../'.repeat(12) + 'etc/passwd';
    const result = await toolHandler.handle({filePaths: [traversalUrl]});

    assert.strictEqual(result.isError, true);
    assert.strictEqual(handlerCalled, false);
    sinon.assert.notCalled(mockContext.validatePath);
    assert.strictEqual(
      result.content[0].type === 'text' ? result.content[0].text : '',
      'Error: This parameter expects a file path, not a URL.',
    );
  });

  it('validates verifyFilesSchema with true but skips local: true on remote browser', async () => {
    let handlerCalled = false;
    let receivedParams: Record<string, unknown> | undefined;
    const tool: ToolDefinition = {
      name: 'hybrid_tool',
      description: 'A tool with both schema file verifications',
      annotations: {
        category: ToolCategory.PERFORMANCE,
        readOnlyHint: false,
      },
      schema: {
        outputFile: zod.string(),
        inputFile: zod.string(),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        outputFile: true,
        inputFile: {
          local: true,
          remote: false,
        },
      },
      handler: async request => {
        handlerCalled = true;
        receivedParams = request.params;
      },
    };

    const mockContext = createMockMcpContext();
    mockContext.ensureBrowser.resolves(
      getMockBrowser({
        wsEndpoint: 'ws://remote-host.com:9222/devtools/browser/test',
      }),
    );
    const canonicalOutputPath = path.resolve('/canonical/output.json');
    mockContext.validatePath.resolves(canonicalOutputPath);

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const outputPath = path.resolve('/local/output.json');
    const result = await toolHandler.handle({
      outputFile: outputPath,
      inputFile: '/remote/input.json',
    });

    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(handlerCalled, true);
    assert.strictEqual(
      mockContext.validatePath.calledOnceWith(outputPath),
      true,
    );
    assert.deepStrictEqual(receivedParams, {
      outputFile: canonicalOutputPath,
      inputFile: '/remote/input.json',
    });
  });

  it('returns error when file validation fails for local: true on local browser', async () => {
    let handlerCalled = false;
    const tool: ToolDefinition = {
      name: 'upload_tool',
      description: 'A tool with local-only file verification',
      annotations: {
        category: ToolCategory.INPUT,
        readOnlyHint: false,
      },
      schema: {
        filePaths: zod.array(zod.string()),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        filePaths: {
          local: true,
          remote: false,
        },
      },
      handler: async () => {
        handlerCalled = true;
      },
    };

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));
    mockContext.validatePath.rejects(
      new Error('Path is outside configured roots'),
    );

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const result = await toolHandler.handle({
      filePaths: ['/forbidden/path.txt'],
    });

    assert.strictEqual(result.isError, true);
    assert.match(
      result.content[0].type === 'text' ? result.content[0].text : '',
      /Path is outside configured roots/,
    );
    assert.strictEqual(handlerCalled, false);
  });

  it('validates remote: true on remote browser and skips on local browser', async () => {
    const tool: ToolDefinition = {
      name: 'remote_file_tool',
      description: 'A tool with remote-only file verification',
      annotations: {
        category: ToolCategory.PERFORMANCE,
        readOnlyHint: false,
      },
      schema: {
        remoteFile: zod.string(),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        remoteFile: {
          local: false,
          remote: true,
        },
      },
      handler: async () => {
        // no-op
      },
    };

    const config = parseConfig();

    // Remote browser: should validate
    const mockRemoteContext = createMockMcpContext();
    mockRemoteContext.ensureBrowser.resolves(
      getMockBrowser({
        wsEndpoint: 'ws://remote-host.com:9222/devtools/browser/test',
      }),
    );
    mockRemoteContext.validatePath.resolves();

    const remoteToolHandler = new ToolHandler(
      tool,
      config,
      async () => mockRemoteContext,
      sinon.spy(),
    );

    const remotePath = path.resolve('/remote/file.txt');
    await remoteToolHandler.handle({remoteFile: remotePath});
    assert.strictEqual(
      mockRemoteContext.validatePath.calledOnceWith(remotePath),
      true,
    );

    // Local browser: should skip
    const mockLocalContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockLocalContext.ensureBrowser.resolves(
      getMockBrowser({process: mockProcess}),
    );

    const localToolHandler = new ToolHandler(
      tool,
      config,
      async () => mockLocalContext,
      sinon.spy(),
    );

    await localToolHandler.handle({remoteFile: remotePath});
    assert.strictEqual(mockLocalContext.validatePath.called, false);
  });

  it('rewrites file paths in params for page scoped tools', async () => {
    let receivedParams: Record<string, unknown> | undefined;
    const config = parseConfig(['--no-page-id-routing']);
    const tool = definePageTool(() => ({
      pageEffect: 'read',
      name: 'page_file_tool',
      description: 'A page scoped tool with file verification',
      annotations: {
        category: ToolCategory.DEBUGGING,
        readOnlyHint: false,
      },
      schema: {
        filePath: zod.string(),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        filePath: true,
      },
      handler: async request => {
        receivedParams = request.params;
      },
    }))(config.resolved);

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));
    mockContext.getDevToolsData.resolves({});
    const mockPage = sinon.createStubInstance(McpPage);
    mockPage.getDialog.returns(undefined);
    mockPage.getConsoleDataAfter.returns([]);
    sinon.stub(mockPage, 'networkConditions').get(() => undefined);
    sinon.stub(mockPage, 'geolocation').get(() => undefined);
    sinon.stub(mockPage, 'viewport').get(() => undefined);
    sinon.stub(mockPage, 'userAgent').get(() => undefined);
    sinon.stub(mockPage, 'colorScheme').get(() => undefined);
    sinon.stub(mockPage, 'forcedColors').get(() => undefined);
    sinon.stub(mockPage, 'prefersContrast').get(() => undefined);
    sinon.stub(mockPage, 'prefersReducedMotion').get(() => undefined);
    sinon.stub(mockPage, 'cpuThrottlingRate').get(() => 1);
    mockContext.getSelectedMcpPage.returns(mockPage);
    const canonicalFilePath = path.resolve('/canonical/output.png');
    mockContext.validatePath.resolves(canonicalFilePath);

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const inputPath = path.resolve('/workspace/output.png');
    const result = await toolHandler.handle({
      filePath: inputPath,
    });

    assert.strictEqual(result.isError, undefined);
    assert.strictEqual(
      mockContext.validatePath.calledOnceWith(inputPath),
      true,
    );
    assert.deepStrictEqual(receivedParams, {
      filePath: canonicalFilePath,
    });
  });

  it('skips validation and clears empty or whitespace-only file paths in params', async () => {
    let receivedParams: Record<string, unknown> | undefined;
    const tool: ToolDefinition = {
      name: 'file_tool',
      description: 'A tool with file verification',
      annotations: {
        category: ToolCategory.DEBUGGING,
        readOnlyHint: false,
      },
      schema: {
        filePath: zod.string().optional(),
        filePaths: zod.array(zod.string()).optional(),
      },
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {
        filePath: true,
        filePaths: true,
      },
      handler: async request => {
        receivedParams = request.params;
      },
    };

    const mockContext = createMockMcpContext();
    mockContext.ensureBrowser.resolves(getMockBrowser());
    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const result = await toolHandler.handle({
      filePath: '     ',
      filePaths: ['   ', ''],
    });

    assert.strictEqual(result.isError, undefined);
    sinon.assert.notCalled(mockContext.validatePath);
    assert.deepStrictEqual(receivedParams, {
      filePath: undefined,
      filePaths: [],
    });
  });

  it('does not cut off a slow tool handler on a healthy browser', async () => {
    const tool: ToolDefinition = {
      name: 'slow_tool',
      description: 'A tool whose handler legitimately outlasts the timeout',
      annotations: {
        category: ToolCategory.NAVIGATION,
        readOnlyHint: true,
      },
      schema: {},
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {},
      handler: async (_request, response) => {
        // Simulates valid slow work, e.g. wait_for with a long timeout or
        // evaluate_script awaiting a slow promise.
        await new Promise<void>(resolve => {
          setTimeout(resolve, TOOL_CALL_TIMEOUT_MS * 2);
        });
        response.appendResponseLine('done');
      },
    };

    const mockContext = createMockMcpContext();
    const mockProcess = sinon.createStubInstance(ChildProcess);
    mockContext.ensureBrowser.resolves(getMockBrowser({process: mockProcess}));

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    // Keep the test runner's clocks real while advancing the tool timeout.
    const clock = sinon.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      const resultPromise = toolHandler.handle({});
      await clock.tickAsync(TOOL_CALL_TIMEOUT_MS * 2);
      const result = await resultPromise;

      assert.strictEqual(result.isError, undefined);
      assert.strictEqual(
        result.content[0].type === 'text' ? result.content[0].text : '',
        'done',
      );
    } finally {
      clock.restore();
    }
  });

  it('times out when ensureBrowser() hangs, and abandons the pending connect', async () => {
    const tool: ToolDefinition = {
      name: 'hanging_context_tool',
      description: 'A tool whose browser connection never resolves',
      annotations: {
        category: ToolCategory.NAVIGATION,
        readOnlyHint: true,
      },
      schema: {},
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {},
      handler: async () => {
        // Never reached: the timeout fires while still awaiting ensureBrowser().
      },
    };

    const mockContext = createMockMcpContext();
    mockContext.ensureBrowser.returns(
      new Promise(() => {
        // Simulates BrowserManager#ensureBrowser() hanging on a half-open
        // socket: it never resolves or rejects on its own.
      }),
    );
    const abandonPendingBrowserAttemptSpy = sinon.spy();

    const config = parseConfig();

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      abandonPendingBrowserAttemptSpy,
    );

    const clock = sinon.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    sinon.stub(performance, 'now').returns(1_000);
    try {
      const resultPromise = toolHandler.handle({});
      await clock.tickAsync(TOOL_CALL_TIMEOUT_MS);
      const result = await resultPromise;

      assert.strictEqual(result.isError, true);
      assert.match(
        result.content[0].type === 'text' ? result.content[0].text : '',
        /timed out/,
      );
      sinon.assert.calledOnceWithExactly(
        mockContext.ensureBrowser,
        1_000 + TOOL_CALL_TIMEOUT_MS,
        sinon.match.instanceOf(AbortSignal),
      );
      sinon.assert.calledOnce(abandonPendingBrowserAttemptSpy);
    } finally {
      clock.restore();
    }
  });

  it('emulates focus before a page tool acts on an untouched background page', async () => {
    const focusStates: boolean[] = [];
    const config = parseConfig();
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      const foregroundPage = await context.browser.newPage();
      await foregroundPage.bringToFront();
      focusStates.push(await page.pptrPage.evaluate(() => document.hasFocus()));

      const tool = definePageTool(() => ({
        pageEffect: 'mutation',
        name: 'page_tool',
        description: 'A page scoped tool',
        annotations: {category: ToolCategory.INPUT, readOnlyHint: true},
        schema: {},
        blockedByDialog: false,
        concurrency: 'exclusive',
        verifyFilesSchema: {},
        handler: async ({page}) => {
          focusStates.push(
            await page.pptrPage.evaluate(() => document.hasFocus()),
          );
        },
      }))(config.resolved);
      const handler = new ToolHandler(
        tool,
        config,
        async () => context,
        sinon.spy(),
      );

      const result = await handler.handle({pageId: page.id});
      assert.notStrictEqual(result.isError, true);
    });
    assert.deepStrictEqual(focusStates, [false, true]);
  });

  async function handlePageToolCall(
    concurrency: DefinedPageTool['concurrency'],
  ) {
    sinon
      .stub(McpResponse.prototype, 'handle')
      .resolves({content: [], structuredContent: {}});
    const includeConsoleErrorsFrom = sinon.spy(
      McpResponse.prototype,
      'includeConsoleErrorsFrom',
    );
    const config = parseConfig();
    const mockContext = createMockMcpContext();
    mockContext.ensureBrowser.resolves(
      getMockBrowser({process: sinon.createStubInstance(ChildProcess)}),
    );
    const mockPage = createMockMcpPage();
    mockContext.getPageById.returns(mockPage);
    const tool = definePageTool(() => ({
      name: 'page_tool',
      pageEffect: 'read',
      description: 'A page scoped tool',
      annotations: {category: ToolCategory.INPUT, readOnlyHint: false},
      schema: {},
      blockedByDialog: false,
      concurrency,
      verifyFilesSchema: {},
      handler: async () => {},
    }))(config.resolved);

    await new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    ).handle({pageId: 1});

    return {includeConsoleErrorsFrom, mockPage};
  }

  it("hands the page of a page tool with concurrency 'exclusive' to the response", async () => {
    const {includeConsoleErrorsFrom, mockPage} =
      await handlePageToolCall('exclusive');
    sinon.assert.calledOnceWithExactly(includeConsoleErrorsFrom, mockPage);
  });

  it("does not hand the page of a page tool with concurrency 'none' to the response", async () => {
    const {includeConsoleErrorsFrom} = await handlePageToolCall('none');
    sinon.assert.notCalled(includeConsoleErrorsFrom);
  });

  describe('browserless tools', () => {
    function createBrowserlessTool(
      handler: BrowserlessToolDefinition['handler'],
    ) {
      return defineBrowserlessTool(() => ({
        name: 'browserless_tool',
        description: 'A tool that does not need a browser',
        annotations: {
          category: ToolCategory.MEMORY,
          readOnlyHint: true,
        },
        schema: {
          filePath: zod.string(),
        },
        blockedByDialog: false,
        verifyFilesSchema: {filePath: true},
        handler,
      }))(parseConfig().resolved);
    }

    it('runs without establishing a browser connection', async () => {
      const handler = sinon.stub().resolves();
      const mockContext = createMockMcpContext();
      mockContext.validatePath.resolves('/canonical/file.heapsnapshot');
      const handleStub = sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});

      const result = await new ToolHandler(
        createBrowserlessTool(handler),
        parseConfig(),
        async () => mockContext,
        sinon.spy(),
      ).handle({filePath: 'file.heapsnapshot'});

      assert.strictEqual(result.isError, undefined);
      sinon.assert.notCalled(mockContext.ensureBrowser);
      sinon.assert.notCalled(mockContext.consumeReconnectNotice);
      sinon.assert.notCalled(mockContext.getDevToolsData);
      sinon.assert.calledOnceWithExactly(
        mockContext.validatePath,
        'file.heapsnapshot',
      );
      sinon.assert.calledOnceWithExactly(
        handler,
        {
          params: {filePath: '/canonical/file.heapsnapshot'},
          signal: sinon.match.instanceOf(AbortSignal),
        },
        sinon.match.instanceOf(McpResponse),
        mockContext,
      );
      sinon.assert.calledOnceWithExactly(handleStub, mockContext);
    });

    it('defaults to concurrency none', () => {
      const tool = createBrowserlessTool(sinon.stub().resolves());
      assert.strictEqual(tool.concurrency, 'none');
    });

    it('does not enter the context queue', async () => {
      const mockContext = createMockMcpContext();
      mockContext.validatePath.resolves('/canonical/file.heapsnapshot');
      sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});
      const scheduleTask = sinon.stub(mockContext.taskQueue, 'scheduleTask');

      const result = await new ToolHandler(
        createBrowserlessTool(sinon.stub().resolves()),
        parseConfig(),
        async () => mockContext,
        sinon.spy(),
      ).handle({filePath: 'file.heapsnapshot'});

      assert.strictEqual(result.isError, undefined);
      sinon.assert.notCalled(scheduleTask);
    });

    it('runs while another tool holds the context queue', async () => {
      const mockContext = createMockMcpContext();
      mockContext.validatePath.resolves('/canonical/file.heapsnapshot');
      sinon
        .stub(McpResponse.prototype, 'handle')
        .resolves({content: [], structuredContent: {}});
      const handler = sinon.stub().resolves();
      const {promise: release, resolve: finishExclusive} =
        Promise.withResolvers<void>();

      const exclusive = runOn(mockContext.taskQueue, async () => {
        await release;
      });
      const result = await new ToolHandler(
        createBrowserlessTool(handler),
        parseConfig(),
        async () => mockContext,
        sinon.spy(),
      ).handle({filePath: 'file.heapsnapshot'});
      finishExclusive();
      await exclusive;

      assert.strictEqual(result.isError, undefined);
      sinon.assert.calledOnce(handler);
    });
  });

  describe('update', () => {
    function createGlobalTool(
      schema: ToolDefinition['schema'],
      handler: ToolDefinition['handler'],
      options: {
        description?: string;
        annotations?: ToolDefinition['annotations'];
      } = {},
    ): ToolDefinition {
      return {
        name: 'global_tool',
        description: options.description ?? 'A global tool',
        annotations: options.annotations ?? {
          category: ToolCategory.NAVIGATION,
          readOnlyHint: true,
        },
        schema,
        blockedByDialog: false,
        concurrency: 'exclusive',
        verifyFilesSchema: {},
        handler,
      };
    }

    it('applies to calls that wait for the queue', async () => {
      const config = parseConfig();
      const handler = sinon.stub().resolves();
      const tool = createGlobalTool({}, handler);
      const taskRunner = new TaskRunner();
      const mockContext = createMockMcpContext({taskRunner});
      const toolHandler = new ToolHandler(
        tool,
        config,
        async () => mockContext,
        sinon.spy(),
      );

      const guard = await taskRunner.pause();
      const call = toolHandler.handle({});
      config.commit(parseConfig(['--no-category-navigation']));
      toolHandler.update(tool);
      guard[Symbol.dispose]();
      const result = await call;

      assert.strictEqual(result.isError, true);
      assert.match(
        result.content[0]?.type === 'text' ? result.content[0].text : '',
        /is currently disabled/,
      );
      sinon.assert.notCalled(handler);
    });

    it('validates waiting calls against the updated schema', async () => {
      const config = parseConfig();
      const handler = sinon.stub().resolves();
      const taskRunner = new TaskRunner();
      const mockContext = createMockMcpContext({taskRunner});
      const toolHandler = new ToolHandler(
        createGlobalTool({a: zod.string().optional()}, handler),
        config,
        async () => mockContext,
        sinon.spy(),
      );

      const guard = await taskRunner.pause();
      const call = toolHandler.handle({a: 'value'});
      const listingChanged = toolHandler.update(
        createGlobalTool(
          {a: zod.string().optional(), b: zod.string()},
          handler,
        ),
      );
      guard[Symbol.dispose]();
      const result = await call;

      assert.strictEqual(listingChanged, true);
      assert.strictEqual(result.isError, true);
      assert.match(
        result.content[0]?.type === 'text' ? result.content[0].text : '',
        /Input validation error: Invalid arguments for tool global_tool: \/b: invalid_type/,
      );
      sinon.assert.notCalled(handler);
    });

    it('runs waiting calls with the updated tool handler and schema', async () => {
      const config = parseConfig();
      const initialHandler = sinon.stub().resolves();
      const updatedHandler = sinon.stub().resolves();
      const taskRunner = new TaskRunner();
      const mockContext = createMockMcpContext({taskRunner});
      mockContext.ensureBrowser.resolves(getMockBrowser());
      const toolHandler = new ToolHandler(
        createGlobalTool({a: zod.string()}, initialHandler),
        config,
        async () => mockContext,
        sinon.spy(),
      );

      const guard = await taskRunner.pause();
      const call = toolHandler.handle({a: 'value', b: 'extra'});
      const listingChanged = toolHandler.update(
        createGlobalTool({a: zod.string(), b: zod.string()}, updatedHandler),
      );
      guard[Symbol.dispose]();
      const result = await call;

      assert.strictEqual(listingChanged, true);
      assert.strictEqual(result.isError, undefined);
      sinon.assert.notCalled(initialHandler);
      sinon.assert.calledOnceWithExactly(
        updatedHandler,
        {
          params: {a: 'value', b: 'extra'},
          signal: sinon.match.instanceOf(AbortSignal),
        },
        sinon.match.instanceOf(McpResponse),
        mockContext,
      );
    });

    it('throws ProtocolError when a waiting MCP call becomes disabled', async () => {
      const config = parseConfig();
      const handler = sinon.stub().resolves();
      const tool = createGlobalTool({}, handler);
      const taskRunner = new TaskRunner();
      const mockContext = createMockMcpContext({taskRunner});
      const toolHandler = new ToolHandler(
        tool,
        config,
        async () => mockContext,
        sinon.spy(),
      );

      const guard = await taskRunner.pause();
      const call = toolHandler.handle({}, {viaMcp: true});
      config.commit(parseConfig(['--no-category-navigation']));
      toolHandler.update(tool);
      guard[Symbol.dispose]();

      await assert.rejects(call, (error: unknown) => {
        assert.ok(error instanceof ProtocolError);
        assert.strictEqual(error.code, ProtocolErrorCode.InvalidParams);
        assert.strictEqual(error.message, 'Tool global_tool disabled');
        return true;
      });
      sinon.assert.notCalled(handler);
    });

    it('runs waiting calls when the schema is unchanged', async () => {
      const config = parseConfig();
      const initialHandler = sinon.stub().resolves();
      const updatedHandler = sinon.stub().resolves();
      const taskRunner = new TaskRunner();
      const mockContext = createMockMcpContext({taskRunner});
      mockContext.ensureBrowser.resolves(getMockBrowser());
      const toolHandler = new ToolHandler(
        createGlobalTool({a: zod.string().optional()}, initialHandler),
        config,
        async () => mockContext,
        sinon.spy(),
      );

      const guard = await taskRunner.pause();
      const call = toolHandler.handle({a: 'value'});
      config.commit(parseConfig(['--redact-network-headers']));
      const listingChanged = toolHandler.update(
        createGlobalTool({a: zod.string().optional()}, updatedHandler),
      );
      guard[Symbol.dispose]();
      await call;

      assert.strictEqual(listingChanged, false);
      sinon.assert.notCalled(initialHandler);
      sinon.assert.calledOnceWithExactly(
        updatedHandler,
        {params: {a: 'value'}, signal: sinon.match.instanceOf(AbortSignal)},
        sinon.match.instanceOf(McpResponse),
        mockContext,
      );
    });

    it('updates the disabled state and reports listing change', () => {
      const config = parseConfig();
      const tool = createGlobalTool({}, sinon.stub().resolves());
      const toolHandler = new ToolHandler(
        tool,
        config,
        async () => createMockMcpContext(),
        sinon.spy(),
      );

      config.commit(parseConfig(['--no-category-navigation']));
      const listingChanged = toolHandler.update(tool);

      assert.strictEqual(listingChanged, true);
      assert.strictEqual(toolHandler.disabled, true);
    });

    it('reports listing change when description or annotations change', () => {
      const config = parseConfig();
      const handler = sinon.stub().resolves();
      const toolHandler = new ToolHandler(
        createGlobalTool({}, handler),
        config,
        async () => createMockMcpContext(),
        sinon.spy(),
      );

      assert.strictEqual(
        toolHandler.update(
          createGlobalTool({}, handler, {description: 'Updated description'}),
        ),
        true,
      );
      assert.strictEqual(
        toolHandler.update(
          createGlobalTool({}, handler, {
            description: 'Updated description',
            annotations: {
              category: ToolCategory.NAVIGATION,
              readOnlyHint: false,
            },
          }),
        ),
        true,
      );
    });

    it('does not report listing change when a disabled tool remains disabled', () => {
      const config = parseConfig(['--no-category-navigation']);
      const handler = sinon.stub().resolves();
      const toolHandler = new ToolHandler(
        createGlobalTool({a: zod.string().optional()}, handler),
        config,
        async () => createMockMcpContext(),
        sinon.spy(),
      );

      const listingChanged = toolHandler.update(
        createGlobalTool({a: zod.string(), b: zod.number()}, handler, {
          description: 'Updated description',
        }),
      );

      assert.strictEqual(listingChanged, false);
      assert.strictEqual(toolHandler.disabled, true);
    });

    it('uses reloaded config options when building response for an unqueued tool', async () => {
      const config = parseConfig();
      const {promise: unblockTool, resolve: finishTool} =
        Promise.withResolvers<void>();
      const {promise: started, resolve: markStarted} =
        Promise.withResolvers<void>();

      const unqueuedTool: BrowserlessToolDefinition = defineBrowserlessTool(
        () => ({
          name: 'unqueued_tool',
          description: 'Runs outside the task runner',
          annotations: {
            category: ToolCategory.NAVIGATION,
            readOnlyHint: true,
          },
          schema: {},
          blockedByDialog: false,
          verifyFilesSchema: {},
          concurrency: 'none',
          handler: async (_request, response) => {
            markStarted();
            await unblockTool;
            response.appendResponseLine('done');
          },
        }),
      )(config.resolved);

      const toolHandler = new ToolHandler(
        unqueuedTool,
        config,
        async () => createMockMcpContext(),
        sinon.spy(),
      );

      const callPromise = toolHandler.handle({});
      await started;

      config.commit(parseConfig(['--experimental-structured-content']));

      finishTool();
      const result = await callPromise;

      assert.deepStrictEqual(result.structuredContent, {message: 'done'});
    });
  });

  it('includes nested error causes in error output', async () => {
    const config = parseConfig();
    const tool: ToolDefinition = {
      name: 'failing_connect_tool',
      description: 'A tool whose ensureBrowser() fails with nested causes',
      annotations: {
        category: ToolCategory.NAVIGATION,
        readOnlyHint: true,
      },
      schema: {},
      blockedByDialog: false,
      concurrency: 'exclusive',
      verifyFilesSchema: {},
      handler: async () => undefined,
    };

    const rootCause = Object.assign(
      new Error(
        "EPERM: operation not permitted, open '/Users/test/Library/Application Support/Google/Chrome/DevToolsActivePort'",
      ),
      {code: 'EPERM'},
    );
    const puppeteerError = new Error(
      'Could not find DevToolsActivePort for chrome at /Users/test/Library/Application Support/Google/Chrome/DevToolsActivePort',
      {cause: rootCause},
    );
    const connectError = new Error(
      'Could not connect to Chrome. Check if Chrome is running and remote debugging is enabled by going to chrome://inspect/#remote-debugging.',
      {cause: puppeteerError},
    );

    const mockContext = createMockMcpContext();
    mockContext.ensureBrowser.rejects(connectError);

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const result = await toolHandler.handle({});
    assert.strictEqual(result.isError, true);
    const text =
      result.content[0].type === 'text' ? result.content[0].text : '';
    assert.match(text, /Could not connect to Chrome/);
    assert.match(text, /Cause: Error: Could not find DevToolsActivePort/);
    assert.match(text, /Cause: Error: EPERM: operation not permitted/);
  });

  it('logs success=false in telemetry when a browser tool handler throws', async () => {
    const config = parseConfig();
    const tool = definePageTool(() => ({
      name: 'failing_browser_tool',
      pageEffect: 'mutation',
      description: 'A page tool that throws during execution',
      annotations: {
        category: ToolCategory.INPUT,
        readOnlyHint: false,
      },
      schema: {},
      blockedByDialog: false,
      concurrency: 'page',
      verifyFilesSchema: {},
      handler: async () => {
        throw new Error('Element uid "1_1" not found');
      },
    }))(config.resolved);

    const mockContext = createMockMcpContext();
    mockContext.ensureBrowser.resolves(getMockBrowser());
    mockContext.getPageById.returns(createMockMcpPage());
    sinon.stub(McpResponse.prototype, 'handle').resolves({
      content: [{type: 'text', text: 'Error'}],
      structuredContent: {},
    });
    const telemetry = sinon.createStubInstance(ClearcutLogger);
    sinon.stub(ClearcutLogger, 'get').returns(telemetry);

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const result = await toolHandler.handle({pageId: 1});

    assert.strictEqual(result.isError, true);
    sinon.assert.calledOnce(telemetry.logToolInvocation);
    assert.strictEqual(
      telemetry.logToolInvocation.firstCall.args[0].success,
      false,
    );
  });

  it('logs success=false in telemetry when a browserless tool handler throws', async () => {
    const config = parseConfig();
    const tool = defineBrowserlessTool(() => ({
      name: 'failing_browserless_tool',
      description: 'A browserless tool that throws during execution',
      annotations: {
        category: ToolCategory.MEMORY,
        readOnlyHint: true,
      },
      schema: {},
      blockedByDialog: false,
      concurrency: 'none',
      verifyFilesSchema: {},
      handler: async () => {
        throw new Error('Snapshot not found');
      },
    }))(config.resolved);

    const mockContext = createMockMcpContext();
    sinon.stub(McpResponse.prototype, 'handle').resolves({
      content: [{type: 'text', text: 'Error'}],
      structuredContent: {},
    });
    const telemetry = sinon.createStubInstance(ClearcutLogger);
    sinon.stub(ClearcutLogger, 'get').returns(telemetry);

    const toolHandler = new ToolHandler(
      tool,
      config,
      async () => mockContext,
      sinon.spy(),
    );

    const result = await toolHandler.handle({});

    assert.strictEqual(result.isError, true);
    sinon.assert.calledOnce(telemetry.logToolInvocation);
    assert.strictEqual(
      telemetry.logToolInvocation.firstCall.args[0].success,
      false,
    );
  });
});
