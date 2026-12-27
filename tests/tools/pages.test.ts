/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import assert from 'node:assert';
import path from 'node:path';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {McpResponse} from '../../src/McpResponse.js';
import {NavigationObservation} from '../../src/NavigationDiagnostic.js';
import type {OwnershipCommand} from '../../src/ownership/types.js';
import type {Dialog} from '../../src/third_party/browser.js';
import {zod} from '../../src/third_party/index.js';
import {listConsoleMessages} from '../../src/tools/console.js';
import {listNetworkRequests} from '../../src/tools/network.js';
import {
  listPages,
  newPage,
  openTabPair,
  switchTab,
  closePage,
  selectPage,
  navigatePage,
  resizePage,
  handleDialog,
  getTabId,
} from '../../src/tools/pages.js';
import type {
  TabSwitchReceipt,
  ToolDefinition,
} from '../../src/tools/ToolDefinition.js';
import {createTools} from '../../src/tools/tools.js';
import {formatToolDiagnostic} from '../../src/utils/errorHandling.js';
import {
  createHandlerMocks,
  createMockDialog,
  createMockMcpPage,
  createMockParsedArguments,
  createMockServerConfig,
} from '../mocks.js';
import {serverHooks} from '../server.js';
import {
  assertNoServiceWorkerReported,
  getTextContent,
  html,
  withMcpContext,
  stabilizeResponseOutput,
  stabilizeStructuredContent,
  getMockResponse,
} from '../utils.js';

const EXTENSION_SW_PATH = path.resolve('tests/tools/fixtures/extension-sw');
const EXTENSION_PATH = path.resolve('tests/tools/fixtures/extension');
const EXTENSION_SIDE_PANEL_PATH = path.resolve(
  'tests/tools/fixtures/extension-side-panel',
);

function argsWithoutBringPagesToFront() {
  return createMockParsedArguments({bringPagesToFront: false});
}

describe('pages', () => {
  it('requests click late evidence only for an explicitly owned page list', async () => {
    const {context, response, args} = createHandlerMocks();
    await listPages(args).handler({params: {}}, response, context);
    await listPages(args).handler(
      {params: {ownership: 'all'}},
      response,
      context,
    );
    sinon.assert.notCalled(response.setIncludeLateClickDiagnostics);
    await listPages(args).handler(
      {params: {ownership: 'mine'}},
      response,
      context,
    );
    sinon.assert.calledOnceWithExactly(response.setIncludeLateClickDiagnostics);
  });

  describe('native tab pair commands', () => {
    const args = () =>
      createMockParsedArguments({
        channel: 'beta',
        bringPagesToFront: false,
        pageIdRouting: true,
        javascriptEvaluation: true,
      });

    for (const secondUrl of [
      'invalid',
      'https://user:password@example.test/',
      'javascript:alert(1)',
      'file:///tmp/page',
    ]) {
      it(`rejects second URL before pair creation: ${secondUrl}`, async () => {
        const {context, response} = createHandlerMocks();
        await assert.rejects(
          openTabPair(args()).handler(
            {
              params: {firstUrl: 'https://example.test/', secondUrl},
            },
            response,
            context,
          ),
        );
        sinon.assert.notCalled(context.openTabPair);
      });
    }

    for (const params of [
      {fromPageId: 1, pageId: 1},
      {fromPageId: 1, pageId: 1.5},
      {fromPageId: 0, pageId: 2},
      {fromPageId: -1, pageId: 2},
      {fromPageId: Number.MAX_SAFE_INTEGER + 1, pageId: 2},
      {pageId: 2},
      {fromPageId: '1', pageId: 2},
    ]) {
      it(`rejects invalid explicit pair IDs ${JSON.stringify(params)}`, async () => {
        const {context, response} = createHandlerMocks();
        await assert.rejects(
          switchTab(args()).handler({params}, response, context),
        );
        sinon.assert.notCalled(context.switchTab);
      });
    }

    it('passes exact pair coordinates and cancellation signal', async () => {
      const {context, response} = createHandlerMocks();
      const signal = new AbortController().signal;
      const pair = {
        first: {id: 1, targetId: 'a'},
        second: {id: 2, targetId: 'b'},
        activePageId: 1,
      };
      context.openTabPair.resolves(pair);
      const params = {
        firstUrl: 'https://example.test/',
        secondUrl: 'https://example.test/',
      };
      await openTabPair(args()).handler({params, signal}, response, context);
      sinon.assert.calledOnceWithExactly(context.openTabPair, params, signal);
      sinon.assert.calledOnceWithExactly(response.setTabPair, pair);
      sinon.assert.notCalled(response.setCreatedPage);
      sinon.assert.notCalled(response.setIncludePages);
    });

    it('returns a confirmed switch without listing unrelated pages', async () => {
      const {context, response} = createHandlerMocks();
      const signal = new AbortController().signal;
      const receipt: TabSwitchReceipt = {
        fromPageId: 1,
        activePageId: 2,
        visibility: 'confirmed',
      };
      context.switchTab.resolves(receipt);
      const params = {fromPageId: 1, pageId: 2};
      await switchTab(args()).handler({params, signal}, response, context);
      sinon.assert.calledOnceWithExactly(context.switchTab, params, signal);
      sinon.assert.calledOnceWithExactly(response.setTabSwitch, receipt);
      sinon.assert.notCalled(response.setCreatedPage);
      sinon.assert.notCalled(response.setIncludePages);
    });
  });
  describe('session ownership API', () => {
    function tool(name: string) {
      const found = createTools(createMockParsedArguments()).find(
        (tool): tool is ToolDefinition =>
          tool.name === name && !('pageScoped' in tool),
      );
      assert.ok(found, `${name} is available`);
      return found;
    }

    it('accepts host bootstrap without a model token or state path', () => {
      const schema = zod.object(tool('tab_session').schema).strict();
      const params = {
        action: 'bootstrap',
        client: 'omp',
        conversationId: 'fixture-root',
      };
      assert.deepStrictEqual(schema.parse(params), params);
      for (const extra of [
        {stateDir: '/not-a-tool-argument'},
        {unknown: true},
      ]) {
        assert.equal(schema.safeParse({...params, ...extra}).success, false);
      }
    });

    for (const params of [
      {action: 'bootstrap'},
      {action: 'bootstrap', client: 'omp'},
      {
        action: 'bootstrap',
        client: 'omp',
        conversationId: 'fixture-root',
        resumeToken: 'secret-not-accepted',
      },
      {
        action: 'bootstrap',
        client: 'omp',
        conversationId: 'fixture-root',
        includeResumeToken: false,
      },
      {action: 'info', client: 'omp', conversationId: 'fixture-root'},
    ]) {
      it(`rejects mixed bootstrap arguments ${JSON.stringify(params)}`, async () => {
        const {context, response} = createHandlerMocks();
        await assert.rejects(
          tool('tab_session').handler({params}, response, context),
        );
        sinon.assert.notCalled(context.bootstrapTabSession);
        sinon.assert.notCalled(context.getTabSessionInfo);
        sinon.assert.notCalled(response.appendResponseLine);
      });
    }

    it('accepts the list ownership filter and defaults to all', async () => {
      const definition = tool('list_pages');
      assert.deepStrictEqual(
        zod.object(definition.schema).strict().parse({ownership: 'mine'}),
        {ownership: 'mine'},
      );
      assert.throws(() =>
        zod.object(definition.schema).strict().parse({ownership: 'invalid'}),
      );
      const {context, response} = createHandlerMocks();
      await definition.handler({params: {}}, response, context);
      sinon.assert.calledOnceWithExactly(
        response.setPagesOwnershipFilter,
        'all',
      );
      response.setPagesOwnershipFilter.resetHistory();
      await definition.handler(
        {params: {ownership: 'mine'}},
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(
        response.setPagesOwnershipFilter,
        'mine',
      );
      sinon.assert.notCalled(context.managePageOwnership);
    });

    it('returns session info without adding a page list', async () => {
      const {context, response} = createHandlerMocks();
      context.getTabSessionInfo.resolves({sessionId: 'session-a'});
      await tool('tab_session').handler(
        {params: {action: 'info'}},
        response,
        context,
      );
      sinon.assert.calledOnceWithExactly(context.getTabSessionInfo);
      sinon.assert.calledOnceWithExactly(
        response.appendResponseLine,
        '{"sessionId":"session-a"}',
      );
      sinon.assert.notCalled(response.setIncludePages);
    });

    for (const params of [
      {},
      {action: 'invalid'},
      {action: 'resume'},
      {action: 'resume', resumeToken: 'resume-secret'},
      {action: 'info', resumeToken: 'resume-secret'},
      {action: 'info', includeResumeToken: true},
      {action: 'info', includeResumeToken: false},
      {action: 'bootstrap', client: 'other', conversationId: 'fixture-root'},
    ]) {
      it(`rejects retired or invalid session arguments ${JSON.stringify(params)} before mutation`, async () => {
        const {context, response} = createHandlerMocks();
        await assert.rejects(
          tool('tab_session').handler({params}, response, context),
          error => {
            assert.ok(error instanceof Error);
            assert.equal(error.message.includes('resume-secret'), false);
            return true;
          },
        );
        sinon.assert.notCalled(context.bootstrapTabSession);
        sinon.assert.notCalled(context.getTabSessionInfo);
        sinon.assert.notCalled(response.appendResponseLine);
      });
    }

    const commands: OwnershipCommand[] = [
      {action: 'adopt', confirm: true},
      {action: 'release', confirm: true},
      {action: 'offer'},
      {action: 'cancel'},
      {action: 'accept', transferToken: 'transfer-secret'},
    ];
    for (const command of commands) {
      it(`forwards ${command.action} with exact arguments`, async () => {
        const {context, response} = createHandlerMocks();
        context.managePageOwnership.resolves({ownership: {state: 'unowned'}});
        await tool('manage_page_ownership').handler(
          {params: {pageId: 2, ...command}},
          response,
          context,
        );
        sinon.assert.calledOnceWithExactly(
          context.managePageOwnership,
          2,
          command,
        );
        sinon.assert.calledOnceWithExactly(response.setIncludePages, true);
        sinon.assert.calledOnceWithExactly(
          response.appendResponseLine,
          '{"ownership":{"state":"unowned"}}',
        );
      });
    }

    for (const params of [
      {pageId: 2},
      {pageId: 2, action: 'invalid'},
      {action: 'offer'},
      {pageId: 2, action: 'adopt'},
      {pageId: 2, action: 'release', confirm: false},
      {pageId: 2, action: 'accept'},
      {pageId: 2, action: 'accept', transferToken: ''},
      {pageId: 2, action: 'offer', transferToken: 'transfer-secret'},
      {
        pageId: 2,
        action: 'adopt',
        confirm: true,
        transferToken: 'transfer-secret',
      },
    ]) {
      it(`rejects invalid ownership arguments ${JSON.stringify(params)} before mutation`, async () => {
        const {context, response} = createHandlerMocks();
        await assert.rejects(
          tool('manage_page_ownership').handler({params}, response, context),
          error => {
            assert.ok(error instanceof Error);
            assert.equal(error.message.includes('transfer-secret'), false);
            return true;
          },
        );
        sinon.assert.notCalled(context.managePageOwnership);
      });
    }
  });

  describe('list_pages', () => {
    it('list pages', async () => {
      const {context, response, args} = createHandlerMocks();

      await listPages(args).handler({params: {}}, response, context);

      sinon.assert.calledOnceWithExactly(response.setIncludePages, true);
      sinon.assert.calledOnceWithExactly(
        response.setListThirdPartyDeveloperTools,
      );
      sinon.assert.calledOnceWithExactly(response.setListWebMcpTools);
    });
    it('list pages after selected page is closed', async () => {
      await withMcpContext(async (response, context, args) => {
        // Create a second page and select it.
        const page2 = await context.newPage();
        assert.strictEqual(context.getSelectedMcpPage(), page2);

        // Close the selected page via puppeteer (simulating external close).
        await page2.pptrPage.close();

        // list_pages should still work even though the selected page is gone.
        await listPages(args).handler({params: {}}, response, context);
        assert.ok(response.includePages);
      });
    });
    it(`list pages for extension pages with --category-extensions`, async t => {
      await withMcpContext(
        async (response, context, args) => {
          const extensionId = await context.installExtension(EXTENSION_PATH);

          assert.ok(extensionId);

          await context.triggerExtensionAction(extensionId);

          await context.browser.waitForTarget(
            t => t.type() === 'page' && t.url().includes('chrome-extension://'),
          );

          response.resetResponseLineForTesting();
          const listPageDef = listPages(args);
          await listPageDef.handler({params: {}}, response, context);

          const result = await response.handle(context);
          const textContent = result.content.find(c => c.type === 'text') as {
            type: 'text';
            text: string;
          };
          assert.ok(textContent);

          const text = textContent.text.replaceAll(
            extensionId,
            '<extension-id>',
          );
          t.assert.snapshot(stabilizeResponseOutput(text));
          await context.uninstallExtension(extensionId);
        },
        {initialPageOwnership: 'unowned'},
        {
          categoryExtensions: true,
        },
      );
    });

    for (const categoryExtensions of [true, false]) {
      it(`list pages for extension service workers ${categoryExtensions ? 'with' : 'without'} --category-extensions`, async t => {
        await withMcpContext(
          async (response, context, args) => {
            const extensionId =
              await context.installExtension(EXTENSION_SW_PATH);
            assert.ok(extensionId);

            const swTarget = await context.browser.waitForTarget(
              target =>
                target.type() === 'service_worker' &&
                target.url().includes('chrome-extension://'),
            );
            const swUrl = swTarget.url();

            const listPageDef = listPages(args);
            await listPageDef.handler({params: {}}, response, context);

            const result = await response.handle(context);
            const textContent = result.content.find(c => c.type === 'text') as {
              type: 'text';
              text: string;
            };
            assert.ok(textContent);

            if (categoryExtensions) {
              const structured = result.structuredContent as {
                extensionServiceWorkers: Array<{url: string}>;
              };
              assert.deepStrictEqual(
                structured.extensionServiceWorkers.map(sw => sw.url),
                [swUrl],
              );
            }

            const text = textContent.text.replaceAll(
              extensionId,
              '<extension-id>',
            );
            t.assert.snapshot(stabilizeResponseOutput(text));
            await context.uninstallExtension(extensionId);
            const targets = context.browser.targets();
            assertNoServiceWorkerReported(targets, extensionId);
          },
          {initialPageOwnership: 'unowned'},
          {
            categoryExtensions,
          },
        );
      });
    }

    it('list pages for side panels with --category-extensions', async t => {
      await withMcpContext(
        async (response, context, args) => {
          const extensionId = await context.installExtension(
            EXTENSION_SIDE_PANEL_PATH,
          );

          assert.ok(extensionId);

          const sidePanelPage = await context.newPage();
          await sidePanelPage.pptrPage.goto(
            `chrome-extension://${extensionId}/sidepanel.html`,
          );

          await context.getSelectedMcpPage().waitForTextOnPage(['Side Panel']);

          // Wait for service worker used in the snapshot.
          await context.browser.waitForTarget(
            target => target.type() === 'service_worker',
          );

          const listPageDef = listPages(args);
          await listPageDef.handler({params: {}}, response, context);

          const result = await response.handle(context);
          const textContent = result.content.find(c => c.type === 'text') as {
            type: 'text';
            text: string;
          };
          assert.ok(textContent);

          const text = textContent.text.replaceAll(
            extensionId,
            '<extension-id>',
          );
          t.assert.snapshot(stabilizeResponseOutput(text));
          await context.uninstallExtension(extensionId);
          const targets = context.browser.targets();
          assertNoServiceWorkerReported(targets, extensionId);
        },
        {initialPageOwnership: 'unowned'},
        {
          categoryExtensions: true,
        },
      );
    });

    it('when dialog is open', async t => {
      await withMcpContext(
        async (response, context, args) => {
          const page = context.getSelectedMcpPage().pptrPage;

          const dialogPromise = new Promise<Dialog>(resolve => {
            page.on('dialog', dialog => {
              resolve(dialog);
            });
          });

          const evalPromise = page.evaluate(() => {
            alert('test dialog');
          });
          const dialog = await dialogPromise;

          const result = await listPages(args)
            .handler({params: {}}, response, context)
            .then(() => response.handle(context))
            .finally(async () => {
              await dialog.dismiss();
              await evalPromise;
            });
          t.assert.snapshot(stabilizeStructuredContent(result));
        },
        {initialPageOwnership: 'unowned'},
      );
    });
  });
  describe('new_page', () => {
    const server = serverHooks();

    it(
      'retains original network and console records after a load timeout',
      {timeout: 15000},
      async () => {
        let loads = 0;
        let resources = 0;
        let releaseResource = () => {};
        server.addRoute('/retained-resource', (_request, resource) => {
          resources++;
          releaseResource = () => resource.end('released');
        });
        server.addRoute('/retained-page', (_request, document) => {
          loads++;
          document.setHeader('Content-Type', 'text/html');
          document.end(
            '<script>console.error("retained-console-marker")</script>' +
              '<img src="/retained-resource">',
          );
        });
        await withMcpContext(async (response, context, args) => {
          const previous = context.getSelectedMcpPage();
          try {
            await assert.rejects(
              newPage(args).handler(
                {
                  params: {
                    url: server.getRoute('/retained-page'),
                    timeout: 1000,
                  },
                },
                response,
                context,
              ),
              /timeout/i,
            );
            assert.strictEqual(context.getSelectedMcpPage(), previous);
            const coordinates = response.createdPage;
            assert.ok(coordinates);
            const retained = context.getPageById(coordinates.id);
            assert.equal(retained.targetId, coordinates.targetId);
            const listing = new McpResponse(createMockServerConfig());
            await listPages(args).handler(
              {params: {ownership: 'mine'}},
              listing,
              context,
            );
            const listed = await listing.handle(context);
            const pages = Reflect.get(
              listed.structuredContent,
              'pages',
            ) as Array<{
              id: number;
              targetId: string;
            }>;
            assert.ok(
              pages.some(
                page =>
                  page.id === coordinates.id &&
                  page.targetId === coordinates.targetId,
              ),
            );
            const network = new McpResponse(createMockServerConfig());
            network.setPage(retained);
            await listNetworkRequests(args).handler(
              {params: {}, page: retained},
              network,
              context,
            );
            assert.match(
              JSON.stringify((await network.handle(context)).structuredContent),
              /retained-resource/,
            );
            const console = new McpResponse(createMockServerConfig());
            console.setPage(retained);
            await listConsoleMessages(args).handler(
              {params: {}, page: retained},
              console,
              context,
            );
            assert.match(
              JSON.stringify((await console.handle(context)).structuredContent),
              /retained-console-marker/,
            );
            const d = response.navigationDiagnostic;
            assert.ok(d);
            assert.equal(d.httpStatus, 200);
            assert.equal(d.netError, undefined);
            assert.equal(loads, 1);
            assert.equal(resources, 1);
            await closePage(args).handler(
              {params: {pageId: retained.id}},
              new McpResponse(createMockServerConfig()),
              context,
            );
            await context.createPagesSnapshot();
            assert.ok(
              !context
                .getPages()
                .some(page => page.targetId === coordinates.targetId),
            );
          } finally {
            releaseResource();
          }
        });
      },
    );

    it(
      'retains a new target on HTTP 204 navigation failure',
      {timeout: 15000},
      async () => {
        server.addRoute('/no-document', (_request, response) => {
          response.writeHead(204);
          response.end();
        });
        await withMcpContext(async (response, context, args) => {
          const previous = context.getSelectedMcpPage();
          await assert.rejects(
            newPage(args).handler(
              {params: {url: server.getRoute('/no-document')}},
              response,
              context,
            ),
            /net::ERR_ABORTED/,
          );
          assert.strictEqual(context.getSelectedMcpPage(), previous);
          const coordinates = response.createdPage;
          assert.ok(coordinates);
          assert.equal(
            context.getPageById(coordinates.id).targetId,
            coordinates.targetId,
          );
          await closePage(args).handler(
            {params: {pageId: coordinates.id}},
            new McpResponse(createMockServerConfig()),
            context,
          );
        });
      },
    );

    for (const previous of ['missing', 'closed']) {
      it(`keeps the failed tab selected when previous selection is ${previous}`, async () => {
        const {page, context, response, args} = createHandlerMocks();
        context.newPage.resolves(page);
        if (previous === 'missing') {
          context.getSelectedMcpPage.throws(new Error('No selection'));
        } else {
          const old = createMockMcpPage();
          old.isClosed.returns(true);
          context.getSelectedMcpPage.returns(old);
        }
        const error = new Error('Navigation timeout');
        page.pptrPage.goto.rejects(error);
        await assert.rejects(
          newPage(args).handler(
            {params: {url: 'https://example.com/'}},
            response,
            context,
          ),
          actual => {
            assert.equal(actual, error);
            return true;
          },
        );
        sinon.assert.notCalled(context.selectPage);
        sinon.assert.notCalled(context.closePage);
        sinon.assert.calledOnceWithExactly(response.setCreatedPage, page);
      });
    }

    it('does not report a destroyed target and restores the previous selection', async () => {
      const {page: previous, context, response, args} = createHandlerMocks();
      const page = createMockMcpPage();
      page.isClosed.returns(true);
      context.newPage.resolves(page);
      const error = new Error('Target closed');
      page.pptrPage.goto.rejects(error);
      await assert.rejects(
        newPage(args).handler(
          {params: {url: 'https://example.com/'}},
          response,
          context,
        ),
        actual => {
          assert.equal(actual, error);
          return true;
        },
      );
      sinon.assert.calledOnceWithExactly(context.selectPage, previous);
      sinon.assert.notCalled(context.closePage);
      sinon.assert.notCalled(response.setCreatedPage);
    });

    it('new_page returns original navigation error', async () => {
      const {page, context, response, args} = createHandlerMocks();
      context.newPage.resolves(page);
      const error = new Error('net::ERR_CONNECTION_REFUSED', {
        cause: new TypeError('navigation transport failed'),
      });
      page.pptrPage.goto.rejects(error);
      await assert.rejects(
        newPage(args).handler(
          {params: {url: 'https://example.com'}},
          response,
          context,
        ),
        actual => {
          assert.equal(actual, error);
          assert.match(
            formatToolDiagnostic(actual, 'execution').message,
            /Error: net::ERR_CONNECTION_REFUSED\nCause: TypeError: navigation transport failed/,
          );
          return true;
        },
      );
      sinon.assert.calledOnce(page.pptrPage.goto);
      sinon.assert.notCalled(context.closePage);
      sinon.assert.calledOnceWithExactly(response.setCreatedPage, page);
    });
    it('sets the selected page and response flags', async () => {
      const {page, context, response, args} = createHandlerMocks();
      context.newPage.resolves(page);

      await newPage(args).handler(
        {params: {url: 'https://example.com'}},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(context.newPage, undefined, undefined);
      sinon.assert.calledOnceWithExactly(response.setCreatedPage, page);
      sinon.assert.calledOnceWithExactly(
        page.pptrPage.goto,
        'https://example.com',
        {
          timeout: undefined,
        },
      );
      sinon.assert.calledOnceWithExactly(response.setIncludePages, true);
      sinon.assert.calledOnceWithExactly(
        response.setListThirdPartyDeveloperTools,
      );
      sinon.assert.calledOnceWithExactly(
        response.includeConsoleErrorsFrom,
        page,
      );
      sinon.assert.callOrder(
        response.includeConsoleErrorsFrom,
        page.pptrPage.goto,
      );
    });
    it('opens pages in the background when backgroundNewPages is set', async () => {
      const {page, context, response, args} = createHandlerMocks({
        backgroundNewPages: true,
      });
      context.newPage.resolves(page);

      await newPage(args).handler(
        {params: {url: 'https://example.com'}},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(context.newPage, true, undefined);
    });
    it('keeps the isolated context when backgroundNewPages is set', async () => {
      const {page, context, response, args} = createHandlerMocks({
        backgroundNewPages: true,
      });
      context.newPage.resolves(page);

      await newPage(args).handler(
        {params: {url: 'https://example.com', isolatedContext: 'ctx'}},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(context.newPage, true, 'ctx');
    });
    it('drops the background param from the schema when backgroundNewPages is set', () => {
      const {args} = createHandlerMocks({backgroundNewPages: true});
      const tool = newPage(args);
      assert.ok(!('background' in tool.schema));
      assert.match(tool.description, /background/);
      const {args: defaultArgs} = createHandlerMocks();
      assert.ok('background' in newPage(defaultArgs).schema);
    });
    it('passes background false through when backgroundNewPages is off', async () => {
      const {page, context, response, args} = createHandlerMocks();
      context.newPage.resolves(page);

      await newPage(args).handler(
        {params: {url: 'https://example.com', background: false}},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(context.newPage, false, undefined);
    });
    it('keeps the new tab and restores the selection when navigation fails', async () => {
      const {
        page: previousPage,
        context,
        response,
        args,
      } = createHandlerMocks();
      const page = createMockMcpPage();
      Object.defineProperty(page, 'id', {value: 2});
      context.newPage.resolves(page);
      const error = new Error('Navigation timeout of 1000 ms exceeded');
      page.pptrPage.goto.rejects(error);

      await assert.rejects(
        newPage(args).handler(
          {params: {url: 'https://example.com'}},
          response,
          context,
        ),
        actual => {
          assert.equal(actual, error);
          return true;
        },
      );

      sinon.assert.calledOnceWithExactly(context.selectPage, previousPage);
      sinon.assert.notCalled(context.closePage);
      sinon.assert.calledOnceWithExactly(response.setCreatedPage, page);
      sinon.assert.notCalled(response.setIncludePages);
    });
    it('rethrows the navigation error when restoring selection fails', async () => {
      const {
        page: previousPage,
        context,
        response,
        args,
      } = createHandlerMocks();
      const page = createMockMcpPage();
      Object.defineProperty(page, 'id', {value: 2});
      context.newPage.resolves(page);
      const error = new Error('net::ERR_CONNECTION_REFUSED');
      page.pptrPage.goto.rejects(error);
      context.selectPage.throws(new Error('No page found'));

      await assert.rejects(
        newPage(args).handler(
          {params: {url: 'https://example.com'}},
          response,
          context,
        ),
        actual => {
          assert.equal(actual, error);
          return true;
        },
      );

      sinon.assert.calledOnceWithExactly(context.selectPage, previousPage);
      sinon.assert.notCalled(context.closePage);
      sinon.assert.calledOnceWithExactly(response.setCreatedPage, page);
    });
    it('keeps a dialog-blocked tab open and lists pages', async () => {
      const {context, response, args} = createHandlerMocks();
      const page = createMockMcpPage();
      context.newPage.resolves(page);
      const error = new Error('Navigation timeout of 1000 ms exceeded');
      page.pptrPage.goto.rejects(error);
      page.getDialog.returns(createMockDialog({message: 'blocked'}));

      await assert.rejects(
        newPage(args).handler(
          {params: {url: 'https://example.com', timeout: 1000}},
          response,
          context,
        ),
        actual => {
          assert.equal(actual, error);
          return true;
        },
      );

      sinon.assert.notCalled(context.selectPage);
      sinon.assert.notCalled(context.closePage);
      sinon.assert.calledOnceWithExactly(response.setCreatedPage, page);
      sinon.assert.calledOnceWithExactly(response.setIncludePages, true);
    });
    it('create a page', async () => {
      await withMcpContext(async (response, context, args) => {
        assert.strictEqual(
          context.getPageById(1),
          context.getSelectedMcpPage(),
        );
        await newPage(args).handler(
          {params: {url: 'data:text/html,<html></html>'}},
          response,
          context,
        );
        assert.strictEqual(
          context.getPageById(2),
          context.getSelectedMcpPage(),
        );
        assert.ok(response.includePages);
      });
    });
    it('lists the errors the page raises while it loads', async () => {
      await withMcpContext(async (response, context, args) => {
        await newPage(args).handler(
          {
            params: {
              url: 'data:text/html,<script>console.error("on load")</script>',
            },
          },
          response,
          context,
        );
        const {content} = await response.handle(context);
        // The page list shows the URL, so match the message line.
        assert.ok(getTextContent(content[0]).includes('[error] on load'));
      });
    });
    it('throws when navigating to a javascript URL and javascriptEvaluation is false', async () => {
      const {context, response, args} = createHandlerMocks({
        javascriptEvaluation: false,
      });
      const tool = newPage(args);
      await assert.rejects(
        async () => {
          await tool.handler(
            {params: {url: 'javascript:alert(1)'}},
            response,
            context,
          );
        },
        {
          message:
            'Navigating to javascript: URLs is not allowed when JavaScript evaluation is disabled.',
        },
      );
      await assert.rejects(
        async () => {
          await tool.handler(
            {params: {url: 'data:text/html,<div>test</div>'}},
            response,
            context,
          );
        },
        {
          message:
            'Navigating to data: URLs is not allowed when JavaScript evaluation is disabled.',
        },
      );
      await assert.rejects(
        async () => {
          await tool.handler(
            {params: {url: 'vbscript:msgbox(1)'}},
            response,
            context,
          );
        },
        {
          message:
            'Navigating to vbscript: URLs is not allowed when JavaScript evaluation is disabled.',
        },
      );

      sinon.assert.notCalled(context.newPage);
    });
    it('throws when navigating to a file URL and fileNavigations is false', async () => {
      const {context, response, args} = createHandlerMocks({
        fileNavigations: false,
      });
      const tool = newPage(args);
      await assert.rejects(
        async () => {
          await tool.handler(
            {params: {url: 'file:///etc/passwd'}},
            response,
            context,
          );
        },
        {
          message:
            'Navigating to file: URLs is not allowed when --file-navigations is disabled.',
        },
      );
      await assert.rejects(
        async () => {
          await tool.handler(
            {params: {url: 'view-source:file:///etc/passwd'}},
            response,
            context,
          );
        },
        {
          message:
            'Navigating to file: URLs is not allowed when --file-navigations is disabled.',
        },
      );

      sinon.assert.notCalled(context.newPage);
    });
    it('throws when URL does not parse with new URL', async () => {
      const {context, response, args} = createHandlerMocks();
      const tool = newPage(args);
      await assert.rejects(
        async () => {
          await tool.handler(
            {params: {url: 'not a valid url'}},
            response,
            context,
          );
        },
        {
          message:
            'Invalid URL: "not a valid url". URLs must be valid according to the URL standard.',
        },
      );

      sinon.assert.notCalled(context.newPage);
    });
    it('rejects chrome: and chrome-untrusted: URLs', async () => {
      const {context, response, args} = createHandlerMocks();
      const tool = newPage(args);
      await assert.rejects(
        async () => {
          await tool.handler(
            {params: {url: 'chrome://settings'}},
            response,
            context,
          );
        },
        {
          message: 'Navigating to chrome: URLs is not allowed.',
        },
      );
      await assert.rejects(
        async () => {
          await tool.handler(
            {params: {url: 'chrome-untrusted://terminal'}},
            response,
            context,
          );
        },
        {
          message: 'Navigating to chrome-untrusted: URLs is not allowed.',
        },
      );

      sinon.assert.notCalled(context.newPage);
    });
    it('rejects chrome-extension: URLs unless categoryExtensions is enabled', async () => {
      const {context, response, args} = createHandlerMocks();
      const tool = newPage(args);
      await assert.rejects(
        async () => {
          await tool.handler(
            {params: {url: 'chrome-extension://abcdef/popup.html'}},
            response,
            context,
          );
        },
        {
          message:
            'Navigating to chrome-extension: URLs is not allowed without --categoryExtensions.',
        },
      );

      sinon.assert.notCalled(context.newPage);
    });
    it('allows chrome://newtab/', async () => {
      await withMcpContext(async (response, context, args) => {
        const tool = newPage(args);
        await tool.handler(
          {params: {url: 'chrome://newtab/'}},
          response,
          context,
        );
        assert.ok(
          context
            .getSelectedMcpPage()
            .pptrPage.url()
            .startsWith('chrome://new'),
        );
      });
    });
    it('create a page in the background', async () => {
      await withMcpContext(async (response, context, args) => {
        const originalPage = context.getPageById(1);
        assert.strictEqual(originalPage, context.getSelectedMcpPage());
        // Ensure original page has focus
        await originalPage.pptrPage.bringToFront();
        assert.strictEqual(
          await originalPage.pptrPage.evaluate(() => document.hasFocus()),
          true,
        );
        await newPage(args).handler(
          {params: {url: 'data:text/html,<html></html>', background: true}},
          response,
          context,
        );
        // New page should be selected but original should retain focus
        assert.strictEqual(
          context.getPageById(2),
          context.getSelectedMcpPage(),
        );
        assert.strictEqual(
          await originalPage.pptrPage.evaluate(() => document.hasFocus()),
          true,
        );
        assert.ok(response.includePages);
      });
    });
    it('omits background from the new_page schema when disabled', () => {
      const defaultTool = newPage(createMockParsedArguments());
      assert.strictEqual('background' in defaultTool.schema, true);

      const disabledTool = newPage(argsWithoutBringPagesToFront());
      assert.strictEqual('background' in disabledTool.schema, false);
    });
    it('opens new pages in the background when disabled', async () => {
      const {page, context, response, args} = createHandlerMocks({
        bringPagesToFront: false,
      });
      context.newPage.resolves(page);

      await newPage(args).handler(
        {params: {url: 'https://example.com'}},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(context.newPage, true, undefined);
    });
    it('keeps the isolated context when opening pages in the background', async () => {
      const {page, context, response, args} = createHandlerMocks({
        bringPagesToFront: false,
      });
      context.newPage.resolves(page);

      await newPage(args).handler(
        {params: {url: 'https://example.com', isolatedContext: 'ctx'}},
        response,
        context,
      );

      sinon.assert.calledOnceWithExactly(context.newPage, true, 'ctx');
    });
  });
  describe('new_page with isolatedContext', () => {
    it('creates a page in an isolated context', async () => {
      await withMcpContext(async (response, context, args) => {
        await newPage(args).handler(
          {
            params: {
              url: 'data:text/html,<html></html>',
              isolatedContext: 'session-a',
            },
          },
          response,
          context,
        );
        const mcpPage = context.getSelectedMcpPage();
        assert.strictEqual(mcpPage.isolatedContextName, 'session-a');
        assert.ok(response.includePages);
      });
    });

    it('keeps focus when background is true with isolatedContext', async () => {
      await withMcpContext(async (response, context, args) => {
        const originalPage = context.getPageById(1);
        assert.strictEqual(originalPage, context.getSelectedMcpPage());
        // Ensure original page has focus
        await originalPage.pptrPage.bringToFront();
        assert.strictEqual(
          await originalPage.pptrPage.evaluate(() => document.hasFocus()),
          true,
        );
        await newPage(args).handler(
          {
            params: {
              url: 'data:text/html,<html></html>',
              background: true,
              isolatedContext: 'session-a',
            },
          },
          response,
          context,
        );
        // New page should be selected but original should retain focus
        const mcpPage = context.getSelectedMcpPage();
        assert.strictEqual(mcpPage.isolatedContextName, 'session-a');
        assert.strictEqual(
          await originalPage.pptrPage.evaluate(() => document.hasFocus()),
          true,
        );
        assert.ok(response.includePages);
      });
    });

    it('reuses the same context for the same isolatedContext name', async () => {
      await withMcpContext(async (response, context, args) => {
        await newPage(args).handler(
          {
            params: {
              url: 'data:text/html,<html></html>',
              isolatedContext: 'session-a',
            },
          },
          response,
          context,
        );
        const mcpPage1 = context.getSelectedMcpPage();
        const page1 = mcpPage1.pptrPage;
        await newPage(args).handler(
          {
            params: {
              url: 'data:text/html,<html></html>',
              isolatedContext: 'session-a',
            },
          },
          response,
          context,
        );
        const mcpPage2 = context.getSelectedMcpPage();
        const page2 = mcpPage2.pptrPage;
        assert.notStrictEqual(page1, page2);
        assert.strictEqual(mcpPage1.isolatedContextName, 'session-a');
        assert.strictEqual(mcpPage2.isolatedContextName, 'session-a');
        assert.strictEqual(page1.browserContext(), page2.browserContext());
      });
    });

    it('creates separate contexts for different isolatedContext names', async () => {
      await withMcpContext(async (response, context, args) => {
        await newPage(args).handler(
          {
            params: {
              url: 'data:text/html,<html></html>',
              isolatedContext: 'session-a',
            },
          },
          response,
          context,
        );
        const mcpPageA = context.getSelectedMcpPage();
        const pageA = mcpPageA.pptrPage;
        await newPage(args).handler(
          {
            params: {
              url: 'data:text/html,<html></html>',
              isolatedContext: 'session-b',
            },
          },
          response,
          context,
        );
        const mcpPageB = context.getSelectedMcpPage();
        const pageB = mcpPageB.pptrPage;
        assert.strictEqual(mcpPageA.isolatedContextName, 'session-a');
        assert.strictEqual(mcpPageB.isolatedContextName, 'session-b');
        assert.notStrictEqual(pageA.browserContext(), pageB.browserContext());
      });
    });

    it('includes isolatedContext in page listing', async () => {
      await withMcpContext(async (response, context, args) => {
        await newPage(args).handler(
          {
            params: {
              url: 'data:text/html,<html></html>',
              isolatedContext: 'session-a',
            },
          },
          response,
          context,
        );
        const result = await response.handle(context);
        const pages = (
          result.structuredContent as {pages: Array<{isolatedContext?: string}>}
        ).pages;
        const isolatedPage = pages.find(p => p.isolatedContext === 'session-a');
        assert.ok(isolatedPage);
      });
    });

    it('does not set isolatedContext for pages in the default context', async () => {
      await withMcpContext(async (response, context, args) => {
        const mcpPage = context.getSelectedMcpPage();
        assert.strictEqual(mcpPage.isolatedContextName, undefined);
        await newPage(args).handler(
          {params: {url: 'data:text/html,<html></html>'}},
          response,
          context,
        );
        assert.strictEqual(
          context.getSelectedMcpPage().isolatedContextName,
          undefined,
        );
      });
    });

    it('closes an isolated page without errors', async () => {
      await withMcpContext(async (response, context, args) => {
        await newPage(args).handler(
          {
            params: {
              url: 'data:text/html,<html></html>',
              isolatedContext: 'session-a',
            },
          },
          response,
          context,
        );
        const page = context.getSelectedMcpPage().pptrPage;
        const pageId = context.getSelectedMcpPage().id;
        assert.ok(!page.isClosed());
        await closePage(args).handler({params: {pageId}}, response, context);
        assert.ok(page.isClosed());
      });
    });

    it('when dialog is open', async t => {
      await withMcpContext(
        async (response, context, args) => {
          const page = context.getSelectedMcpPage().pptrPage;

          const dialogPromise = new Promise<Dialog>(resolve => {
            page.on('dialog', dialog => {
              resolve(dialog);
            });
          });

          const evalPromise = page.evaluate(() => {
            alert('test dialog');
          });
          const dialog = await dialogPromise;

          const result = await newPage(args)
            .handler(
              {params: {url: 'data:text/html,<html></html>'}},
              response,
              context,
            )
            .then(() => response.handle(context))
            .finally(async () => {
              await dialog.dismiss();
              await evalPromise;
            });
          t.assert.snapshot(stabilizeStructuredContent(result));
        },
        {initialPageOwnership: 'unowned'},
      );
    });
  });

  it('navigate_page targets the pageId page, not the global selection', async () => {
    await withMcpContext(async (response, context, args) => {
      await newPage(args).handler(
        {
          params: {
            url: 'data:text/html,<h1>Initial</h1>',
            isolatedContext: 'nav-ctx',
          },
        },
        response,
        context,
      );
      const isolatedPage = context.getSelectedMcpPage();

      // Switch global selection back to the default page.
      await selectPage(args).handler({params: {pageId: 1}}, response, context);
      assert.notStrictEqual(context.getSelectedMcpPage(), isolatedPage);

      // Navigate using page; should target the isolated page.
      await navigatePage(args).handler(
        {
          params: {
            url: 'data:text/html,<h1>Navigated</h1>',
          },
          page: isolatedPage,
        },
        response,
        context,
      );

      // Verify the isolated page was navigated.
      const content = await isolatedPage.pptrPage.evaluate(
        () => document.querySelector('h1')?.textContent,
      );
      assert.strictEqual(content, 'Navigated');

      // Verify the default page was NOT affected.
      const defaultContent = await context
        .getSelectedMcpPage()
        .pptrPage.evaluate(() => document.querySelector('h1')?.textContent);
      assert.notStrictEqual(defaultContent, 'Navigated');
    });
  });

  describe('close_page', () => {
    it('closes a page', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = await context.newPage();
        assert.strictEqual(
          context.getPageById(2),
          context.getSelectedMcpPage(),
        );
        assert.strictEqual(context.getPageById(2), page);
        await closePage(args).handler({params: {pageId: 2}}, response, context);
        assert.ok(page.pptrPage.isClosed());
        assert.ok(response.includePages);
      });
    });
    it('cannot close the last page', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await closePage(args).handler({params: {pageId: 1}}, response, context);
        assert.deepStrictEqual(
          response.responseLines[0],
          `The last open page cannot be closed. It is fine to keep it open.`,
        );
        assert.ok(response.includePages);
        assert.ok(!page.isClosed());
      });
    });

    it('when dialog is open', async () => {
      await withMcpContext(async (response, context, args) => {
        const original = context.getSelectedMcpPage().pptrPage;
        const page = await context.newPage();
        assert.strictEqual(
          context.getPageById(2),
          context.getSelectedMcpPage(),
        );
        assert.strictEqual(context.getPageById(2), page);

        const dialogPromise = new Promise<void>(resolve => {
          page.pptrPage.on('dialog', () => resolve());
        });

        page.pptrPage
          .evaluate(() => {
            alert('test dialog');
          })
          .catch(() => {
            // Ignore TargetCloseError when page is closed with open dialog
          });
        await dialogPromise;

        await closePage(args).handler({params: {pageId: 2}}, response, context);

        const result = await response.handle(context);
        assert.equal(page.isClosed(), true);
        assert.equal(original.isClosed(), false);
        const text = result.content.find(item => item.type === 'text');
        assert.ok(text);
        assert.match(text.text, /previously selected page was closed/);
      });
    });
  });
  describe('select_page', () => {
    it('sets the selected page and response flags', async () => {
      const {page, context, response, args} = createHandlerMocks();
      context.getPageById.withArgs(1).returns(page);

      await selectPage(args).handler({params: {pageId: 1}}, response, context);

      sinon.assert.calledOnceWithExactly(page.init, {emulateFocus: false});
      sinon.assert.calledOnceWithExactly(context.selectPage, page);
      sinon.assert.calledOnceWithExactly(response.setIncludePages, true);
      sinon.assert.calledOnceWithExactly(
        response.setListThirdPartyDeveloperTools,
      );
      sinon.assert.calledOnceWithExactly(response.setListWebMcpTools);
    });
    it('selects a page', async () => {
      await withMcpContext(async (response, context, args) => {
        await context.newPage();
        assert.strictEqual(
          context.getPageById(2),
          context.getSelectedMcpPage(),
        );
        await selectPage(args).handler(
          {params: {pageId: 1}},
          response,
          context,
        );
        assert.strictEqual(
          context.getPageById(1),
          context.getSelectedMcpPage(),
        );
        assert.ok(response.includePages);
      });
    });
    it('selects a page and keeps it focused in the background', async () => {
      await withMcpContext(async (response, context, args) => {
        await context.getPageById(1).init();
        await context.newPage();
        assert.strictEqual(
          context.getPageById(2),
          context.getSelectedMcpPage(),
        );
        assert.strictEqual(
          await context
            .getPageById(1)
            .pptrPage.evaluate(() => document.hasFocus()),
          true,
        );
        await selectPage(args).handler(
          {params: {pageId: 1}},
          response,
          context,
        );
        assert.strictEqual(
          context.getPageById(1),
          context.getSelectedMcpPage(),
        );
        assert.strictEqual(
          await context
            .getPageById(1)
            .pptrPage.evaluate(() => document.hasFocus()),
          true,
        );
        assert.ok(response.includePages);
      });
    });
    it('preserves focus across different browser contexts', async () => {
      await withMcpContext(async (response, context, args) => {
        // Create pages in separate isolated contexts.
        await newPage(args).handler(
          {
            params: {
              url: 'data:text/html,<html></html>',
              isolatedContext: 'ctx-a',
            },
          },
          response,
          context,
        );
        const pageA = context.getSelectedMcpPage().pptrPage;
        const pageAId = context.getSelectedMcpPage().id;

        await newPage(args).handler(
          {
            params: {
              url: 'data:text/html,<html></html>',
              isolatedContext: 'ctx-b',
            },
          },
          response,
          context,
        );
        const pageB = context.getSelectedMcpPage().pptrPage;

        // Selecting pageB (ctx-b) should not defocus pageA (ctx-a).
        assert.strictEqual(
          await pageA.evaluate(() => document.hasFocus()),
          true,
        );
        assert.strictEqual(
          await pageB.evaluate(() => document.hasFocus()),
          true,
        );

        // Switching back to pageA should preserve pageB's focus.
        await selectPage(args).handler(
          {params: {pageId: pageAId}},
          response,
          context,
        );
        assert.strictEqual(
          await pageA.evaluate(() => document.hasFocus()),
          true,
        );
        assert.strictEqual(
          await pageB.evaluate(() => document.hasFocus()),
          true,
        );
      });
    });

    it('when dialog is open', async t => {
      await withMcpContext(
        async (response, context, args) => {
          const page = context.getSelectedMcpPage().pptrPage;

          const dialogPromise = new Promise<Dialog>(resolve => {
            page.on('dialog', dialog => {
              resolve(dialog);
            });
          });

          const evalPromise = page.evaluate(() => {
            alert('test dialog');
          });
          const dialog = await dialogPromise;

          const result = await selectPage(args)
            .handler({params: {pageId: 1}}, response, context)
            .then(() => response.handle(context))
            .finally(async () => {
              await dialog.dismiss();
              await evalPromise;
            });
          t.assert.snapshot(stabilizeStructuredContent(result));
        },
        {initialPageOwnership: 'unowned'},
      );
    });
    it('omits bringToFront from the select_page schema when disabled', () => {
      const defaultTool = selectPage(createMockParsedArguments());
      assert.strictEqual('bringToFront' in defaultTool.schema, true);

      const disabledTool = selectPage(argsWithoutBringPagesToFront());
      assert.strictEqual('bringToFront' in disabledTool.schema, false);
    });
  });
  describe('navigate_page', () => {
    for (const type of ['url', 'back', 'forward', 'reload'] as const) {
      it(`reports the returned HTTP 503 for ${type} without throwing`, async () => {
        const {page, context, args} = createHandlerMocks();
        const response = new McpResponse(createMockServerConfig());
        page.pptrPage.goto.resolves(getMockResponse({status: 503}));
        page.pptrPage.goBack.resolves(getMockResponse({status: 503}));
        page.pptrPage.goForward.resolves(getMockResponse({status: 503}));
        page.pptrPage.reload.resolves(getMockResponse({status: 503}));
        await navigatePage(args).handler(
          {params: {type, url: 'https://example.test/'}, page},
          response,
          context,
        );
        const d = response.navigationDiagnostic;
        assert.equal(d?.outcome, 'http-error');
        assert.equal(d?.httpStatus, 503);
        assert.equal(response.error, undefined);
        assert.equal(d?.mode, type);
      });
    }

    it('omits navigation evidence on ordinary success', async () => {
      const {page, context, args} = createHandlerMocks();
      const response = new McpResponse(createMockServerConfig());
      page.pptrPage.reload.resolves(getMockResponse());
      await navigatePage(args).handler(
        {params: {type: 'reload'}, page},
        response,
        context,
      );
      assert.equal(response.navigationDiagnostic, undefined);
    });

    it('does not claim success after a trusted failure during post-action waiting', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const observation = new NavigationObservation({
        operation: 'navigate_page',
        mode: 'reload',
      });
      page.beginNavigation.returns(observation);
      sinon.stub(observation, 'navigationFailed').get(() => true);
      await navigatePage(args).handler(
        {params: {type: 'reload'}, page},
        response,
        context,
      );
      sinon.assert.notCalled(response.appendResponseLine);
    });

    it('does not publish a successful line when post-action waiting fails', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const error = new Error('post action failed');
      page.waitForEventsAfterAction.callsFake(async action => {
        await action(new AbortController().signal);
        throw error;
      });
      await assert.rejects(
        navigatePage(args).handler(
          {params: {type: 'reload'}, page},
          response,
          context,
        ),
        actual => actual === error,
      );
      sinon.assert.notCalled(response.appendResponseLine);
    });

    it('reports cleanup-warning without changing navigation success or removing twice', async () => {
      const {page, context, args} = createHandlerMocks();
      const response = new McpResponse(createMockServerConfig());
      page.pptrPage.evaluateOnNewDocument.resolves({identifier: 'script'});
      page.pptrPage.removeScriptToEvaluateOnNewDocument.rejects(
        new Error('SECRET_SCRIPT'),
      );
      await navigatePage(args).handler(
        {params: {type: 'reload', initScript: 'DO_NOT_EMIT'}, page},
        response,
        context,
      );
      assert.equal(response.navigationDiagnostic?.outcome, 'cleanup-warning');
      assert.equal(response.navigationDiagnostic?.cleanupFailed, true);
      assert.equal(response.error, undefined);
      assert.doesNotMatch(
        JSON.stringify(response.navigationDiagnostic),
        /SECRET_SCRIPT|DO_NOT_EMIT/,
      );
      sinon.assert.calledOnceWithExactly(
        page.pptrPage.removeScriptToEvaluateOnNewDocument,
        'script',
      );
    });

    for (const type of ['back', 'forward'] as const) {
      it(`does not claim a document transition for unobserved null ${type}`, async () => {
        const {page, context, response, args} = createHandlerMocks();
        page.pptrPage.goBack.resolves(null);
        page.pptrPage.goForward.resolves(null);
        await navigatePage(args).handler(
          {params: {type}, page},
          response,
          context,
        );
        sinon.assert.calledOnceWithExactly(
          response.appendResponseLine,
          'No document transition was confirmed',
        );
      });
    }

    it('preserves an exception over HTTP and cleanup failures', async () => {
      const {page, context, args} = createHandlerMocks();
      const response = new McpResponse(createMockServerConfig());
      const observation = new NavigationObservation({
        operation: 'navigate_page',
        mode: 'reload',
      });
      page.beginNavigation.returns(observation);
      page.pptrPage.evaluateOnNewDocument.resolves({identifier: 'script'});
      page.pptrPage.removeScriptToEvaluateOnNewDocument.rejects(
        new Error('cleanup'),
      );
      const original = new Error('original', {cause: new Error('inner')});
      page.pptrPage.reload.callsFake(async () => {
        observation.response(getMockResponse({status: 503}));
        throw original;
      });
      await assert.rejects(
        navigatePage(args).handler(
          {params: {type: 'reload', initScript: '0'}, page},
          response,
          context,
        ),
        error => error === original,
      );
      assert.equal(response.navigationDiagnostic?.httpStatus, 503);
      assert.notEqual(response.navigationDiagnostic?.outcome, 'http-error');
      assert.equal(response.navigationDiagnostic?.cleanupFailed, true);
    });

    it('navigates to correct page', async () => {
      await withMcpContext(async (response, context, args) => {
        await navigatePage(args).handler(
          {
            params: {url: 'data:text/html,<div>Hello MCP</div>'},
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        const page = context.getSelectedMcpPage().pptrPage;
        assert.strictEqual(
          await page.evaluate(() => document.querySelector('div')?.textContent),
          'Hello MCP',
        );
        assert.ok(response.includePages);
      });
    });

    it('throws when navigating to a file URL and fileNavigations is false', async () => {
      const {page, context, response, args} = createHandlerMocks({
        fileNavigations: false,
      });
      await assert.rejects(
        async () => {
          await navigatePage(args).handler(
            {
              params: {
                url: 'file:///etc/passwd',
                initScript: 'window.initScript = "completed"',
              },
              page,
            },
            response,
            context,
          );
        },
        {
          message:
            'Navigating to file: URLs is not allowed when --file-navigations is disabled.',
        },
      );

      sinon.assert.notCalled(page.pptrPage.evaluateOnNewDocument);
      sinon.assert.notCalled(page.waitForEventsAfterAction);
    });

    it('throws an error if the page was closed not by the MCP server', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = await context.newPage();
        assert.strictEqual(
          context.getPageById(2),
          context.getSelectedMcpPage(),
        );
        assert.strictEqual(context.getPageById(2), page);

        await page.pptrPage.close();

        try {
          await navigatePage(args).handler(
            {
              params: {url: 'data:text/html,<div>Hello MCP</div>'},
              page: context.getSelectedMcpPage(),
            },
            response,
            context,
          );
          assert.fail('should not reach here');
        } catch (err) {
          assert.strictEqual(
            err.message,
            'The selected page has been closed. Call list_pages to see open pages.',
          );
        }
      });
    });

    it('respects the timeout parameter', async () => {
      await withMcpContext(async (response, context, args) => {
        const mcpPage = context.getSelectedMcpPage();
        const waitForEventsSpy = sinon.spy(mcpPage, 'waitForEventsAfterAction');
        const gotoSpy = sinon.spy(mcpPage.pptrPage, 'goto');

        try {
          await navigatePage(args).handler(
            {
              params: {
                url: 'data:text/html,<html></html>',
                timeout: 12345,
              },
              page: mcpPage,
            },
            response,
            context,
          );
        } finally {
          waitForEventsSpy.restore();
          gotoSpy.restore();
        }

        sinon.assert.calledOnceWithExactly(
          gotoSpy,
          'data:text/html,<html></html>',
          {timeout: 12345},
        );
        assert.strictEqual(
          waitForEventsSpy.firstCall.args[1]?.timeout,
          12345,
          'The timeout parameter should be passed to waitForEventsAfterAction',
        );
      });
    });
    it('go back', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.goto('data:text/html,<div>Hello MCP</div>');
        await navigatePage(args).handler(
          {params: {type: 'back'}, page: context.getSelectedMcpPage()},
          response,
          context,
        );

        assert.strictEqual(
          await page.evaluate(() => document.location.href),
          'about:blank',
        );
        assert.ok(response.includePages);
      });
    });
    it('go forward', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.goto('data:text/html,<div>Hello MCP</div>');
        await page.goBack();
        await navigatePage(args).handler(
          {params: {type: 'forward'}, page: context.getSelectedMcpPage()},
          response,
          context,
        );

        assert.strictEqual(
          await page.evaluate(() => document.querySelector('div')?.textContent),
          'Hello MCP',
        );
        assert.ok(response.includePages);
      });
    });
    it('reload', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.goto('data:text/html,<div>Hello MCP</div>');
        await navigatePage(args).handler(
          {params: {type: 'reload'}, page: context.getSelectedMcpPage()},
          response,
          context,
        );

        assert.strictEqual(
          await page.evaluate(() => document.location.href),
          'data:text/html,<div>Hello MCP</div>',
        );
        assert.ok(response.includePages);
      });
    });

    it('reload with accepting the beforeunload dialog', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html` <script>
            window.addEventListener('beforeunload', e => {
              e.preventDefault();
              e.returnValue = '';
            });
          </script>`,
        );
        // Grant user activation so Chrome permits the beforeunload dialog
        await page.mouse.click(10, 10);

        await navigatePage(args).handler(
          {params: {type: 'reload'}, page: context.getSelectedMcpPage()},
          response,
          context,
        );

        assert.strictEqual(context.getSelectedMcpPage().getDialog(), undefined);
        assert.ok(response.includePages);
        assert.strictEqual(
          response.responseLines.join('\n'),
          'Successfully reloaded the page.\nAccepted a beforeunload dialog.',
        );
      });
    });

    it('reload with declining the beforeunload dialog', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        await page.setContent(
          html` <script>
            window.addEventListener('beforeunload', e => {
              e.preventDefault();
              e.returnValue = '';
            });
          </script>`,
        );
        // Grant user activation so Chrome permits the beforeunload dialog
        await page.mouse.click(10, 10);

        await assert.rejects(
          navigatePage(args).handler(
            {
              params: {
                type: 'reload',
                handleBeforeUnload: 'dismiss',
                timeout: 500,
              },
              page: context.getSelectedMcpPage(),
            },
            response,
            context,
          ),
          {
            name: 'TimeoutError',
            message: 'Navigation timeout of 500 ms exceeded',
          },
        );

        assert.strictEqual(context.getSelectedMcpPage().getDialog(), undefined);
        assert.ok(response.includePages);
        assert.deepEqual(response.responseLines, [
          'Dismissed a beforeunload dialog.',
        ]);
      });
    });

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
      it(`preserves ${method} failure, handled dialog and pages while removing initScript`, async () => {
        const {page, context, response, args} = createHandlerMocks();
        const error = new TypeError('Navigation refused', {
          cause: new Error('transport failed'),
        });
        page.pptrPage[method].rejects(error);
        page.pptrPage.evaluateOnNewDocument.resolves({
          identifier: 'init-script',
        });
        page.pptrPage.removeScriptToEvaluateOnNewDocument.resolves();
        page.waitForEventsAfterAction.callsFake(async action => {
          await action(new AbortController().signal);
          return {dialogHandled: true};
        });
        await assert.rejects(
          navigatePage(args).handler(
            {
              params: {
                type,
                url: 'https://example.test/',
                initScript: 'window.ready = true',
              },
              page,
            },
            response,
            context,
          ),
          actual => {
            assert.equal(actual, error);
            return true;
          },
        );
        sinon.assert.calledOnce(page.pptrPage[method]);
        sinon.assert.calledOnceWithExactly(
          response.appendResponseLine,
          'Accepted a beforeunload dialog.',
        );
        sinon.assert.calledOnceWithExactly(response.setIncludePages, true);
        sinon.assert.calledOnce(page.clearDialog);
        sinon.assert.calledOnceWithExactly(
          page.pptrPage.removeScriptToEvaluateOnNewDocument,
          'init-script',
        );
      });
    }

    for (const action of ['accept', 'dismiss'] satisfies Array<
      'accept' | 'dismiss'
    >) {
      it(`does not fail merely because beforeunload was handled with ${action}`, async () => {
        const {page, context, response, args} = createHandlerMocks();
        page.waitForEventsAfterAction.callsFake(async callback => {
          await callback(new AbortController().signal);
          return {dialogHandled: true};
        });
        await navigatePage(args).handler(
          {params: {type: 'reload', handleBeforeUnload: action}, page},
          response,
          context,
        );
        sinon.assert.calledOnceWithExactly(page.pptrPage.reload, {
          timeout: undefined,
          ignoreCache: undefined,
        });
        sinon.assert.calledWithExactly(
          response.appendResponseLine.secondCall,
          `${action === 'dismiss' ? 'Dismissed' : 'Accepted'} a beforeunload dialog.`,
        );
        sinon.assert.calledOnceWithExactly(response.setIncludePages, true);
        sinon.assert.calledOnce(page.clearDialog);
      });
    }
    it('navigates to correct page with initScript', async () => {
      await withMcpContext(async (response, context, args) => {
        await navigatePage(args).handler(
          {
            params: {
              url: 'data:text/html,<div>Hello MCP</div>',
              initScript: 'window.initScript = "completed"',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        const page = context.getSelectedMcpPage().pptrPage;

        // wait for up to 1s for the global variable to set by the initScript to exist
        await page.waitForFunction("window.initScript==='completed'", {
          timeout: 1000,
        });

        assert.ok(response.includePages);
      });
    });

    it('omits initScript from schema when javascriptEvaluation is false', () => {
      const defaultTool = navigatePage(createMockParsedArguments());
      assert.strictEqual('initScript' in defaultTool.schema, true);

      const disabledArgs = createMockParsedArguments({
        javascriptEvaluation: false,
      });
      const disabledTool = navigatePage(disabledArgs);
      assert.strictEqual('initScript' in disabledTool.schema, false);
    });

    it('throws when navigating to a javascript, data, or vbscript URL and javascriptEvaluation is false', async () => {
      const {page, context, response, args} = createHandlerMocks({
        javascriptEvaluation: false,
      });
      const tool = navigatePage(args);
      await assert.rejects(
        async () => {
          await tool.handler(
            {
              params: {
                url: 'javascript:alert(1)',
              },
              page,
            },
            response,
            context,
          );
        },
        {
          message:
            'Navigating to javascript: URLs is not allowed when JavaScript evaluation is disabled.',
        },
      );
      await assert.rejects(
        async () => {
          await tool.handler(
            {
              params: {
                url: 'data:text/html,<div>test</div>',
              },
              page,
            },
            response,
            context,
          );
        },
        {
          message:
            'Navigating to data: URLs is not allowed when JavaScript evaluation is disabled.',
        },
      );
      await assert.rejects(
        async () => {
          await tool.handler(
            {
              params: {
                url: 'vbscript:msgbox(1)',
              },
              page,
            },
            response,
            context,
          );
        },
        {
          message:
            'Navigating to vbscript: URLs is not allowed when JavaScript evaluation is disabled.',
        },
      );

      sinon.assert.notCalled(page.waitForEventsAfterAction);
    });

    it('throws when URL does not parse with new URL', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const tool = navigatePage(args);
      await assert.rejects(
        async () => {
          await tool.handler(
            {
              params: {
                url: 'not a valid url',
              },
              page,
            },
            response,
            context,
          );
        },
        {
          message:
            'Invalid URL: "not a valid url". URLs must be valid according to the URL standard.',
        },
      );

      sinon.assert.notCalled(page.waitForEventsAfterAction);
    });

    it('rejects chrome: and chrome-untrusted: URLs', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const tool = navigatePage(args);
      await assert.rejects(
        async () => {
          await tool.handler(
            {
              params: {url: 'chrome://settings'},
              page,
            },
            response,
            context,
          );
        },
        {
          message: 'Navigating to chrome: URLs is not allowed.',
        },
      );
      await assert.rejects(
        async () => {
          await tool.handler(
            {
              params: {url: 'chrome-untrusted://terminal'},
              page,
            },
            response,
            context,
          );
        },
        {
          message: 'Navigating to chrome-untrusted: URLs is not allowed.',
        },
      );

      sinon.assert.notCalled(page.waitForEventsAfterAction);
    });

    it('rejects chrome-extension: URLs unless categoryExtensions is enabled', async () => {
      const {page, context, response, args} = createHandlerMocks();
      const tool = navigatePage(args);
      await assert.rejects(
        async () => {
          await tool.handler(
            {
              params: {url: 'chrome-extension://abcdef/popup.html'},
              page,
            },
            response,
            context,
          );
        },
        {
          message:
            'Navigating to chrome-extension: URLs is not allowed without --categoryExtensions.',
        },
      );

      sinon.assert.notCalled(page.waitForEventsAfterAction);
    });

    it('allows chrome://newtab/', async () => {
      await withMcpContext(async (response, context, args) => {
        const tool = navigatePage(args);
        await tool.handler(
          {
            params: {url: 'chrome://newtab/'},
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.ok(
          context
            .getSelectedMcpPage()
            .pptrPage.url()
            .startsWith('chrome://new'),
        );
      });
    });

    it('when dialog is open', async t => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        const dialogPromise = new Promise<void>(resolve => {
          page.on('dialog', () => resolve());
        });

        page
          .evaluate(() => {
            alert('test dialog');
          })
          .catch(() => {
            // Ignore error when navigation destroys the execution context
          });
        await dialogPromise;

        await navigatePage(args).handler(
          {
            params: {url: 'data:text/html,<div>Navigated</div>'},
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );

        const result = await response.handle(context);
        t.assert.snapshot(stabilizeStructuredContent(result));
      });
    });
  });
  describe('resize', () => {
    it('rejects non-positive and fractional dimensions', () => {
      const {args} = createHandlerMocks();
      const {width, height} = resizePage(args).schema;
      const schema = zod.object({width, height});
      assert.strictEqual(
        schema.safeParse({width: 800, height: 600}).success,
        true,
      );
      for (const params of [
        {width: 0, height: 600},
        {width: 800, height: -1},
        {width: Number.POSITIVE_INFINITY, height: 600},
        {width: 800.5, height: 600},
        {width: 800, height: Number.NaN},
      ]) {
        assert.strictEqual(
          schema.safeParse(params).success,
          false,
          JSON.stringify(params),
        );
      }
    });

    it('resize the page', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        const resizePromise = page.evaluate(() => {
          return new Promise(resolve => {
            window.addEventListener('resize', resolve, {once: true});
          });
        });
        await resizePage(args).handler(
          {
            params: {width: 700, height: 500},
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        await resizePromise;
        await page.waitForFunction(
          () => window.innerWidth === 700 && window.innerHeight === 500,
        );
        const dimensions = await page.evaluate(() => {
          return [window.innerWidth, window.innerHeight];
        });
        assert.deepStrictEqual(dimensions, [700, 500]);
      });
    });

    it('resize when window state is normal', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        const browser = page.browser();
        const windowId = await page.windowId();
        await browser.setWindowBounds(windowId, {windowState: 'normal'});

        const {windowState} = await browser.getWindowBounds(windowId);
        assert.strictEqual(windowState, 'normal');

        const resizePromise = page.evaluate(() => {
          return new Promise(resolve => {
            window.addEventListener('resize', resolve, {once: true});
          });
        });
        await resizePage(args).handler(
          {
            params: {width: 650, height: 450},
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        await resizePromise;
        await page.waitForFunction(
          () => window.innerWidth === 650 && window.innerHeight === 450,
        );
        const dimensions = await page.evaluate(() => {
          return [window.innerWidth, window.innerHeight];
        });
        assert.deepStrictEqual(dimensions, [650, 450]);
      });
    });

    it('resize when window state is minimized', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        const browser = page.browser();
        const windowId = await page.windowId();
        await browser.setWindowBounds(windowId, {windowState: 'minimized'});

        const {windowState} = await browser.getWindowBounds(windowId);
        assert.strictEqual(windowState, 'minimized');

        const resizePromise = page.evaluate(() => {
          return new Promise(resolve => {
            window.addEventListener('resize', resolve, {once: true});
          });
        });
        await resizePage(args).handler(
          {
            params: {width: 750, height: 550},
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        await resizePromise;
        await page.waitForFunction(
          () => window.innerWidth === 750 && window.innerHeight === 550,
        );
        const dimensions = await page.evaluate(() => {
          return [window.innerWidth, window.innerHeight];
        });
        assert.deepStrictEqual(dimensions, [750, 550]);
      });
    });

    it('resize when window state is maximized', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        const browser = page.browser();
        const windowId = await page.windowId();
        await browser.setWindowBounds(windowId, {windowState: 'maximized'});

        const {windowState} = await browser.getWindowBounds(windowId);
        assert.strictEqual(windowState, 'maximized');

        const resizePromise = page.evaluate(() => {
          return new Promise(resolve => {
            window.addEventListener('resize', resolve, {once: true});
          });
        });
        await resizePage(args).handler(
          {
            params: {width: 725, height: 525},
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        await resizePromise;
        await page.waitForFunction(
          () => window.innerWidth === 725 && window.innerHeight === 525,
        );
        const dimensions = await page.evaluate(() => {
          return [window.innerWidth, window.innerHeight];
        });
        assert.deepStrictEqual(dimensions, [725, 525]);
      });
    });

    /*
     * The following test fails after the release of chrome 152.
     * */
    it(
      'resize when window state is fullscreen',
      {skip: process.platform === 'darwin'},
      async () => {
        await withMcpContext(async (response, context, args) => {
          const page = context.getSelectedMcpPage().pptrPage;
          const browser = page.browser();
          const windowId = await page.windowId();
          await browser.setWindowBounds(windowId, {windowState: 'fullscreen'});

          const {windowState} = await browser.getWindowBounds(windowId);
          assert.strictEqual(windowState, 'fullscreen');

          const resizePromise = page.evaluate(() => {
            return new Promise(resolve => {
              window.addEventListener('resize', resolve, {once: true});
            });
          });
          await resizePage(args).handler(
            {
              params: {width: 850, height: 650},
              page: context.getSelectedMcpPage(),
            },
            response,
            context,
          );
          await resizePromise;
          await page.waitForFunction(
            () => window.innerWidth === 850 && window.innerHeight === 650,
          );
          const dimensions = await page.evaluate(() => {
            return [window.innerWidth, window.innerHeight];
          });
          assert.deepStrictEqual(dimensions, [850, 650]);
        });
      },
    );

    it('when dialog is open', async t => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        const dialogPromise = new Promise<Dialog>(resolve => {
          page.on('dialog', dialog => {
            resolve(dialog);
          });
        });

        const evalPromise = page.evaluate(() => {
          alert('test dialog');
        });
        const dialog = await dialogPromise;

        const result = await resizePage(args)
          .handler(
            {
              params: {width: 1600, height: 1400},
              page: context.getSelectedMcpPage(),
            },
            response,
            context,
          )
          .then(() => response.handle(context))
          .finally(async () => {
            await dialog.dismiss();
            await evalPromise;
          });
        t.assert.snapshot(stabilizeStructuredContent(result));
      });
    });
  });

  describe('dialogs', () => {
    it('can accept dialogs', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        const dialogPromise = new Promise<void>(resolve => {
          page.on('dialog', () => {
            resolve();
          });
        });
        const evalPromise = page.evaluate(() => {
          alert('test');
        });
        await dialogPromise;
        await handleDialog(args).handler(
          {
            params: {
              action: 'accept',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(context.getSelectedMcpPage().getDialog(), undefined);
        assert.strictEqual(
          response.responseLines[0],
          'Successfully accepted the dialog',
        );
        await evalPromise;
      });
    });
    it('can dismiss dialogs', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        const dialogPromise = new Promise<void>(resolve => {
          page.on('dialog', () => {
            resolve();
          });
        });
        const evalPromise = page.evaluate(() => {
          alert('test');
        });
        await dialogPromise;
        await handleDialog(args).handler(
          {
            params: {
              action: 'dismiss',
            },
            page: context.getSelectedMcpPage(),
          },
          response,
          context,
        );
        assert.strictEqual(context.getSelectedMcpPage().getDialog(), undefined);
        assert.strictEqual(
          response.responseLines[0],
          'Successfully dismissed the dialog',
        );
        await evalPromise;
      });
    });
    it('throws when the dialog was already dismissed', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        const dialogPromise = new Promise<Dialog>(resolve => {
          page.on('dialog', dialog => {
            resolve(dialog);
          });
        });
        const evalPromise = page.evaluate(() => {
          alert('test');
        });
        const dialog = await dialogPromise;
        await dialog.dismiss();
        assert.strictEqual(context.getSelectedMcpPage().getDialog(), undefined);
        await assert.rejects(
          handleDialog(args).handler(
            {
              params: {
                action: 'dismiss',
              },
              page: context.getSelectedMcpPage(),
            },
            response,
            context,
          ),
          {message: 'No open dialog found'},
        );
        await evalPromise;
      });
    });
    it('can handle a dialog on a non-selected page via pageId', async () => {
      await withMcpContext(async (response, context, args) => {
        const page1 = context.getSelectedMcpPage();
        await context.newPage(); // page2 is now selected

        const dialogPromise = new Promise<void>(resolve => {
          page1.pptrPage.once('dialog', () => {
            resolve();
          });
        });
        const evalPromise = page1.pptrPage.evaluate(() => {
          alert('test');
        });
        await dialogPromise;

        // page1 is not selected, but its dialog should be accessible via page.
        await handleDialog(args).handler(
          {
            params: {
              action: 'accept',
            },
            page: page1,
          },
          response,
          context,
        );
        assert.strictEqual(page1.getDialog(), undefined);
        assert.strictEqual(
          response.responseLines[0],
          'Successfully accepted the dialog',
        );
        await evalPromise;
      });
    });
    it('tracks dialogs independently per page', async () => {
      await withMcpContext(async (response, context, args) => {
        const page1 = context.getSelectedMcpPage();
        await context.newPage();
        const page2 = context.getSelectedMcpPage();

        // Trigger dialog on page1.
        const dialog1Promise = new Promise<void>(resolve => {
          page1.pptrPage.once('dialog', () => {
            resolve();
          });
        });
        const eval1Promise = page1.pptrPage.evaluate(() => {
          alert('dialog1');
        });
        await dialog1Promise;

        // Trigger dialog on page2.
        const dialog2Promise = new Promise<void>(resolve => {
          page2.pptrPage.once('dialog', () => {
            resolve();
          });
        });
        const eval2Promise = page2.pptrPage.evaluate(() => {
          alert('dialog2');
        });
        await dialog2Promise;

        // Both dialogs should be tracked.
        assert.ok(page1.getDialog());
        assert.ok(page2.getDialog());

        // Handle page1's dialog; page2's should remain.
        await handleDialog(args).handler(
          {params: {action: 'accept'}, page: page1},
          response,
          context,
        );
        assert.strictEqual(page1.getDialog(), undefined);
        assert.ok(page2.getDialog());

        // Handle page2's dialog.
        await handleDialog(args).handler(
          {params: {action: 'dismiss'}, page: page2},
          response,
          context,
        );
        assert.strictEqual(page2.getDialog(), undefined);

        await Promise.all([eval1Promise, eval2Promise]);
      });
    });
  });

  describe('get_tab_id', () => {
    it('returns the tab id', async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage().pptrPage;
        // @ts-expect-error _tabId is internal.
        assert.strictEqual(typeof page._tabId, 'string');
        // @ts-expect-error _tabId is internal.
        page._tabId = 'test-tab-id';
        await getTabId(args).handler(
          {params: {}, page: context.getSelectedMcpPage()},
          response,
          context,
        );
        const result = await response.handle(context);
        // @ts-expect-error _tabId is internal.
        assert.strictEqual(result.structuredContent.tabId, 'test-tab-id');
        assert.deepStrictEqual(response.responseLines, ['Tab ID: test-tab-id']);
      });
    });
  });
});
