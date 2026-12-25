/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {describe, it} from 'node:test';
import type {Browser, Page} from 'puppeteer';

import {OwnershipStore} from '../src/ownership/OwnershipStore.js';
import {loadState, resolveClientKey} from '../src/ownership/session-state.mjs';
import {zod} from '../src/third_party/index.js';
import {VERSION} from '../src/version.js';

import {
  withOwnershipBrowser,
  type OwnershipClient,
} from './ownership/harness.js';
import {createTempDir} from './utils.js';

const sharedUrl = 'data:text/html,<title>Same title</title>Same content';
const pageSchema = zod.object({
  id: zod.number(),
  targetId: zod.string(),
  title: zod.string(),
  url: zod.string(),
  selected: zod.boolean(),
  ownership: zod.object({
    state: zod.enum(['self', 'other', 'unowned', 'unknown']),
    ownerSessionId: zod.string().optional(),
    canClose: zod.boolean(),
  }),
});
const resultSchema = zod.looseObject({
  isError: zod.boolean().optional(),
  structuredContent: zod
    .looseObject({
      message: zod.string().optional(),
      pages: zod.array(pageSchema).optional(),
    })
    .optional(),
});
const sessionSchema = zod.object({sessionId: zod.string()}).strict();
const offerSchema = zod.object({transferToken: zod.string()});

async function call(
  handle: OwnershipClient,
  name: string,
  args: Record<string, unknown> = {},
) {
  return resultSchema.parse(
    await handle.client.callTool({name, arguments: args}),
  );
}

type Result = Awaited<ReturnType<typeof call>>;
type ListedPage = zod.infer<typeof pageSchema>;

function success(result: Result, diagnostics = '') {
  assert.notEqual(result.isError, true, JSON.stringify(result) + diagnostics);
  return result;
}

function message(result: Result): unknown {
  const text = success(result).structuredContent?.message;
  assert.ok(text);
  return JSON.parse(text);
}

function error(result: Result, code: string) {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.ok(JSON.stringify(result).includes(code), JSON.stringify(result));
}

async function pages(handle: OwnershipClient, ownership = 'all') {
  const result = success(await call(handle, 'list_pages', {ownership}));
  assert.ok(result.structuredContent?.pages);
  return result.structuredContent.pages;
}

function findPage(list: ListedPage[], targetId: string) {
  const page = list.find(page => page.targetId === targetId);
  assert.ok(page, `Missing target ${targetId}`);
  return page;
}

async function createPage(handle: OwnershipClient) {
  const before = new Set((await pages(handle)).map(page => page.targetId));
  const created = success(await call(handle, 'new_page', {url: sharedUrl}));
  const page = created.structuredContent?.pages?.find(
    page => !before.has(page.targetId),
  );
  assert.ok(page);
  assert.equal(page.ownership.state, 'self');
  return page;
}

async function targetId(page: Page) {
  const session = await page.createCDPSession();
  try {
    return (await session.send('Target.getTargetInfo')).targetInfo.targetId;
  } finally {
    await session.detach();
  }
}

async function browserPage(browser: Browser, id: string) {
  for (const page of await browser.pages()) {
    if ((await targetId(page)) === id) {
      return page;
    }
  }
  throw new Error(`Missing browser page ${id}`);
}

describe('session tab ownership across independent MCP clients', () => {
  it('bootstraps and resumes through real stdio without connecting to Chrome', async () => {
    using directory = createTempDir('session-tabs-browserless-');
    let browserConnections = 0;
    const endpoint = http.createServer((_request, response) => {
      browserConnections++;
      response.writeHead(503).end();
    });
    const listening = once(endpoint, 'listening');
    endpoint.listen(0, '127.0.0.1');
    await listening;
    const address = endpoint.address();
    assert.ok(address && typeof address !== 'string');
    const browserUrl = `http://127.0.0.1:${address.port}`;
    const clients: Client[] = [];
    async function startClient() {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          path.resolve(
            import.meta.dirname,
            '../src/bin/chrome-devtools-mcp.js',
          ),
          '--browserUrl',
          browserUrl,
          '--tabOwnershipDir',
          path.join(directory.path, 'ownership'),
          '--usageStatistics=false',
          '--experimentalStructuredContent',
        ],
        env: {
          ...process.env,
          HOME: directory.path,
          CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true',
          CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: 'true',
          CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: 'true',
        },
        stderr: 'pipe',
      });
      const client = new Client({
        name: 'browserless-session-test',
        version: '1',
      });
      clients.push(client);
      await client.connect(transport);
      return client;
    }
    const params = {
      action: 'bootstrap',
      client: 'omp',
      conversationId: 'fixture-browserless',
    };
    async function bootstrap(client: Client) {
      return message(
        resultSchema.parse(
          await client.callTool({name: 'tab_session', arguments: params}),
        ),
      );
    }
    try {
      const actor = await startClient();
      const version = await actor.callTool({
        name: 'get_server_version',
        arguments: {},
      });
      assert.notEqual(version.isError, true);
      assert.ok(version.structuredContent);
      const identity = zod
        .object({
          upstreamVersion: zod.literal(VERSION),
          pid: zod.number().int().positive(),
        })
        .parse(version.structuredContent);
      assert.notEqual(identity.pid, process.pid);
      const created = zod
        .object({
          status: zod.literal('created'),
          sessionId: zod.string(),
        })
        .strict()
        .parse(await bootstrap(actor));
      assert.deepEqual(await bootstrap(actor), {
        status: 'existing',
        sessionId: created.sessionId,
      });
      const duplicate = await startClient();
      error(
        resultSchema.parse(
          await duplicate.callTool({
            name: 'tab_session',
            arguments: params,
          }),
        ),
        'SESSION_IN_USE',
      );
      await duplicate.close();
      await actor.close();
      const resumed = await startClient();
      assert.deepEqual(await bootstrap(resumed), {
        status: 'resumed',
        sessionId: created.sessionId,
      });
      assert.equal(browserConnections, 0);
    } finally {
      await Promise.all(clients.map(client => client.close()));
      const closed = Promise.withResolvers<void>();
      endpoint.close(error =>
        error ? closed.reject(error) : closed.resolve(),
      );
      await closed.promise;
    }
  });

  it('creates and navigates an owned tab without adopting the existing tab', async () => {
    await withOwnershipBrowser(async ({startClient, browser, humanTab}) => {
      await humanTab.goto(sharedUrl);
      const actor = await startClient();
      const human = findPage(await pages(actor), await targetId(humanTab));
      error(
        await call(actor, 'navigate_page', {
          pageId: human.id,
          url: 'data:text/html,not-owned',
        }),
        'TAB_UNOWNED',
      );
      assert.equal(humanTab.url(), sharedUrl);
      const owned = await createPage(actor);
      let ownPage: Page | undefined;
      for (const page of await browser.pages()) {
        if ((await targetId(page)) === owned.targetId) {
          ownPage = page;
          break;
        }
      }
      assert.ok(ownPage);
      assert.equal(await targetId(ownPage), owned.targetId);
      success(
        await call(actor, 'navigate_page', {
          pageId: owned.id,
          url: 'data:text/html,<title>Own navigation</title>',
        }),
      );
      assert.equal(await ownPage.title(), 'Own navigation');
      const evaluated = success(
        await call(actor, 'evaluate_script', {
          pageId: owned.id,
          function:
            '() => { document.title = "Own evaluation"; return document.title; }',
        }),
      );
      assert.match(JSON.stringify(evaluated), /Own evaluation/);
      assert.equal(await ownPage.title(), 'Own evaluation');
      assert.equal(humanTab.url(), sharedUrl);
    });
  });

  it('bootstraps and restores the exact OMP target without exposing credentials', async () => {
    await withOwnershipBrowser(async ({startClient, stateDir}) => {
      const params = {
        action: 'bootstrap',
        client: 'omp',
        conversationId: 'fixture-root',
      };
      const location = {
        ...resolveClientKey({
          client: 'omp',
          conversationId: 'fixture-root',
        }),
        stateDir,
      };
      const a = await startClient();
      const initial = success(await call(a, 'tab_session', params));
      const created = zod
        .object({
          status: zod.literal('created'),
          sessionId: zod.string(),
        })
        .parse(message(initial));
      const saved = await loadState(location);
      assert.ok(saved.record);
      assert.equal(saved.record.sessionId, created.sessionId);
      assert.equal(
        JSON.stringify(initial).includes(saved.record.resumeToken),
        false,
      );

      const originalBytes = await fs.readFile(saved.path);
      for (const bytes of [
        '{',
        JSON.stringify({...saved.record, resumeToken: 'B'.repeat(43)}),
      ]) {
        await fs.writeFile(saved.path, bytes);
        const rejected = await call(a, 'tab_session', params);
        error(
          rejected,
          bytes === '{' ? 'STATE_CORRUPT' : 'SESSION_RESUME_INVALID',
        );
        assert.equal(await fs.readFile(saved.path, 'utf8'), bytes);
        assert.equal(
          sessionSchema.parse(
            message(await call(a, 'tab_session', {action: 'info'})),
          ).sessionId,
          created.sessionId,
        );
      }
      await fs.writeFile(saved.path, originalBytes);
      const tab = await createPage(a);
      assert.deepEqual(message(await call(a, 'tab_session', params)), {
        status: 'existing',
        sessionId: created.sessionId,
      });
      error(
        await call(a, 'tab_session', {
          ...params,
          conversationId: 'fixture-other',
        }),
        'SESSION_CLIENT_MISMATCH',
      );
      const duplicate = await startClient();
      error(await call(duplicate, 'tab_session', params), 'SESSION_IN_USE');
      await duplicate.close();
      await a.close();

      const resumed = await startClient();
      assert.deepEqual(message(await call(resumed, 'tab_session', params)), {
        status: 'resumed',
        sessionId: created.sessionId,
      });
      error(
        await call(resumed, 'evaluate_script', {
          pageId: tab.id,
          function: '() => 42',
        }),
        'TAB_LIST_REQUIRED',
      );
      const fresh = findPage(await pages(resumed, 'mine'), tab.targetId);
      assert.equal(fresh.ownership.state, 'self');
      success(
        await call(resumed, 'evaluate_script', {
          pageId: fresh.id,
          function: '() => 42',
        }),
      );
      assert.equal(resumed.stderr().includes(saved.record.resumeToken), false);
    });
  });

  it('closes OMP target admission for switch_tab on each CDP reconnect until a successful fresh list', async () => {
    await withOwnershipBrowser(
      async ({browser, humanTab, startClient, relay}) => {
        const observer = await browser.target().createCDPSession();
        const targetIds = async () =>
          (await observer.send('Target.getTargets')).targetInfos
            .map(target => target.targetId)
            .sort();
        const documentState = (page: Page) =>
          page.evaluate(() => ({
            timeOrigin: performance.timeOrigin,
            url: location.href,
            html: document.documentElement.outerHTML,
          }));
        try {
          const actor = await startClient(true);
          success(
            await call(actor, 'tab_session', {
              action: 'bootstrap',
              client: 'omp',
              conversationId: 'fixture-reconnect',
            }),
          );
          const initialTargets = await targetIds();
          const initialDocument = await documentState(humanTab);
          const withoutAdmission = await call(actor, 'switch_tab', {
            fromPageId: 1,
            pageId: 2,
          });
          error(withoutAdmission, 'TAB_LIST_REQUIRED');
          assert.equal(
            withoutAdmission.structuredContent?.errorCode,
            'TAB_LIST_REQUIRED',
          );
          assert.equal(
            withoutAdmission.structuredContent?.tabSwitch,
            undefined,
          );
          assert.equal(withoutAdmission.structuredContent?.pages, undefined);
          assert.deepEqual(await targetIds(), initialTargets);
          assert.deepEqual(await documentState(humanTab), initialDocument);
          const tab = await createPage(actor);
          const second = await createPage(actor);
          const owner = sessionSchema.parse(
            message(await call(actor, 'tab_session', {action: 'info'})),
          );
          const livePage = await browserPage(browser, tab.targetId);
          const secondPage = await browserPage(browser, second.targetId);
          const firstDocument = await documentState(livePage);
          const secondDocument = await documentState(secondPage);
          let current = tab;
          let destination = second;
          for (let generation = 0; generation < 2; generation++) {
            const oldArgs = {
              pageId: current.id,
              function:
                '() => { document.title = "stale-reference-ran"; return "not-replayed"; }',
            };
            assert.ok(relay.disconnect() >= 2);
            assert.equal(
              (await call(actor, 'evaluate_script', oldArgs)).isError,
              true,
            );
            relay.passthrough();
            error(
              await call(actor, 'evaluate_script', oldArgs),
              'TAB_LIST_REQUIRED',
            );
            error(
              await call(actor, 'select_page', {pageId: current.id}),
              'TAB_LIST_REQUIRED',
            );
            const targetsBeforeSwitch = await targetIds();
            const staleSwitch = await call(actor, 'switch_tab', {
              fromPageId: current.id,
              pageId: destination.id,
            });
            error(staleSwitch, 'TAB_LIST_REQUIRED');
            assert.equal(
              staleSwitch.structuredContent?.errorCode,
              'TAB_LIST_REQUIRED',
            );
            assert.equal(staleSwitch.structuredContent?.tabSwitch, undefined);
            assert.equal(staleSwitch.structuredContent?.pages, undefined);
            assert.deepEqual(await targetIds(), targetsBeforeSwitch);
            assert.deepEqual(await documentState(livePage), firstDocument);
            assert.deepEqual(await documentState(secondPage), secondDocument);
            assert.equal(await livePage.title(), 'Same title');
            const fresh = await pages(actor, 'mine');
            current = findPage(fresh, tab.targetId);
            destination = findPage(fresh, second.targetId);
            assert.equal(current.ownership.state, 'self');
            assert.equal(current.ownership.ownerSessionId, owner.sessionId);
            success(
              await call(actor, 'evaluate_script', {
                pageId: current.id,
                function: '() => "fresh-reference"',
              }),
            );
          }
        } finally {
          await observer.detach();
        }
      },
    );
  });

  it('preserves ownership through CDP reconnect and MCP resume, then transfers it', async () => {
    await withOwnershipBrowser(async harness => {
      const {browser, humanTab, startClient, relay, endpoint} = harness;
      await humanTab.goto(sharedUrl);
      const disposableTab = await browser.newPage();
      await humanTab.bringToFront();
      const humanId = await targetId(humanTab);
      const a = await startClient(true);
      const bootstrapA = {
        action: 'bootstrap',
        client: 'omp',
        conversationId: 'fixture-owner-a',
      };
      success(await call(a, 'tab_session', bootstrapA));
      const sessionA = sessionSchema.parse(
        message(await call(a, 'tab_session', {action: 'info'})),
      );
      const schemas = (await a.client.listTools()).tools;
      const newSchema = schemas.find(tool => tool.name === 'new_page');
      const selectSchema = schemas.find(tool => tool.name === 'select_page');
      assert.ok(newSchema && selectSchema);
      assert.equal(
        'background' in (newSchema.inputSchema.properties ?? {}),
        false,
      );
      assert.equal(
        'bringToFront' in (selectSchema.inputSchema.properties ?? {}),
        false,
      );
      const tabA = await createPage(a);
      assert.equal(
        await humanTab.evaluate(() => document.visibilityState),
        'visible',
      );
      await disposableTab.close();
      const b = await startClient();
      assert.notEqual(a.pid, b.pid);
      success(
        await call(b, 'tab_session', {
          action: 'bootstrap',
          client: 'omp',
          conversationId: 'fixture-owner-b',
        }),
      );
      const sessionB = sessionSchema.parse(
        message(await call(b, 'tab_session', {action: 'info'})),
      );
      assert.notEqual(sessionA.sessionId, sessionB.sessionId);
      const tabB = await createPage(b);
      assert.equal(tabA.id, tabB.id);
      assert.notEqual(tabA.targetId, tabB.targetId);
      const pptrA = await browserPage(browser, tabA.targetId);
      const pptrB = await browserPage(browser, tabB.targetId);
      for (const page of await pages(b)) {
        assert.equal(page.url, sharedUrl);
        assert.equal(page.title, 'Same title');
      }
      const aFromB = findPage(await pages(b), tabA.targetId);
      assert.equal(aFromB.ownership.state, 'other');
      assert.equal(aFromB.ownership.ownerSessionId, sessionA.sessionId);
      error(
        await call(b, 'close_page', {pageId: aFromB.id}),
        'TAB_OWNED_BY_OTHER',
      );
      error(
        await call(b, 'close_page', {
          pageId: findPage(await pages(b), humanId).id,
        }),
        'TAB_UNOWNED',
      );
      assert.equal(humanTab.isClosed(), false);
      assert.equal(pptrA.isClosed(), false);
      assert.deepEqual(
        (await pages(a, 'mine')).map(page => page.targetId),
        [tabA.targetId],
      );
      assert.deepEqual(
        (await pages(b, 'mine')).map(page => page.targetId),
        [tabB.targetId],
      );

      const duplicate = await startClient();
      const duplicateInfo = message(
        await call(duplicate, 'tab_session', {action: 'info'}),
      );
      for (const params of [
        {action: 'resume', resumeToken: 'REJECTED_MANUAL_SECRET'},
        {action: 'info', includeResumeToken: true},
        {action: 'info', includeResumeToken: false},
      ]) {
        const rejected = await call(duplicate, 'tab_session', params);
        assert.equal(rejected.isError, true);
        assert.doesNotMatch(JSON.stringify(rejected), /REJECTED_MANUAL_SECRET/);
        assert.deepEqual(
          message(await call(duplicate, 'tab_session', {action: 'info'})),
          duplicateInfo,
        );
      }
      error(await call(duplicate, 'tab_session', bootstrapA), 'SESSION_IN_USE');
      await duplicate.close();

      const roundtrip = {
        pageId: tabA.id,
        function: '() => "ownership-transport-ready"',
      };
      assert.match(
        JSON.stringify(success(await call(a, 'evaluate_script', roundtrip))),
        /ownership-transport-ready/,
      );
      assert.ok(
        relay.disconnect() >= 2,
        'A has an actual CDP connection through the relay',
      );
      // A cached list can succeed before A processes the socket close event.
      // A CDP roundtrip must fail while the relay refuses every connection.
      const disconnected = await call(a, 'evaluate_script', roundtrip);
      assert.equal(disconnected.isError, true, JSON.stringify(disconnected));
      assert.equal(pptrA.isClosed(), false);
      assert.equal(humanTab.isClosed(), false);
      assert.equal(pptrB.isClosed(), false);
      assert.equal(
        findPage(await pages(b), tabA.targetId).ownership.ownerSessionId,
        sessionA.sessionId,
      );
      relay.passthrough();
      const reconnected = findPage(await pages(a), tabA.targetId);
      assert.notEqual(reconnected.id, tabA.id);
      assert.equal(reconnected.ownership.state, 'self');
      assert.equal(reconnected.ownership.ownerSessionId, sessionA.sessionId);
      assert.equal(browser.wsEndpoint(), endpoint);
      error(await call(a, 'select_page', {pageId: tabA.id}), 'No page found');
      await a.close();
      assert.equal(humanTab.isClosed(), false);
      assert.equal(pptrB.isClosed(), false);
      assert.equal(pptrA.isClosed(), false);

      const a2 = await startClient(true);
      const beforeResume = findPage(await pages(a2), tabA.targetId);
      assert.equal(beforeResume.ownership.state, 'other');
      error(
        await call(a2, 'close_page', {pageId: beforeResume.id}),
        'TAB_OWNED_BY_OTHER',
      );
      const resumed = zod
        .object({status: zod.literal('resumed'), sessionId: zod.string()})
        .strict()
        .parse(message(await call(a2, 'tab_session', bootstrapA)));
      assert.equal(resumed.sessionId, sessionA.sessionId);
      const afterResume = findPage(await pages(a2), tabA.targetId);
      assert.equal(afterResume.ownership.state, 'self');
      assert.equal(afterResume.ownership.ownerSessionId, sessionA.sessionId);
      const selectedB = (await pages(b)).find(page => page.selected)?.targetId;
      const offer = offerSchema.parse(
        message(
          await call(a2, 'manage_page_ownership', {
            pageId: afterResume.id,
            action: 'offer',
          }),
        ),
      );
      const bPage = findPage(await pages(b), tabA.targetId);
      success(
        await call(b, 'manage_page_ownership', {
          pageId: bPage.id,
          action: 'accept',
          transferToken: offer.transferToken,
        }),
      );
      assert.equal(
        (await pages(b)).find(page => page.selected)?.targetId,
        selectedB,
      );
      assert.equal(
        findPage(await pages(a2), tabA.targetId).ownership.ownerSessionId,
        sessionB.sessionId,
      );
      error(
        await call(a2, 'close_page', {pageId: afterResume.id}),
        'TAB_OWNED_BY_OTHER',
      );
      error(
        await call(b, 'manage_page_ownership', {
          pageId: bPage.id,
          action: 'accept',
          transferToken: offer.transferToken,
        }),
        'TRANSFER_INVALID',
      );
      const listing = JSON.stringify(await call(b, 'list_pages'));
      for (const secret of [offer.transferToken, 'REJECTED_MANUAL_SECRET']) {
        assert.equal(listing.includes(secret), false);
        assert.equal(
          (a.stderr() + a2.stderr() + b.stderr() + duplicate.stderr()).includes(
            secret,
          ),
          false,
        );
      }
      const closeResult = await call(b, 'close_page', {pageId: bPage.id});
      success(closeResult, b.stderr());
      assert.equal(pptrA.isClosed(), true);
      assert.equal(humanTab.isClosed(), false);
      assert.equal(pptrB.isClosed(), false);
    });
  });

  it('keeps navigation owned and popup/select/list unowned, and reconciles human closure', async () => {
    await withOwnershipBrowser(
      async ({browser, humanTab, endpoint, ownershipDir, startClient}) => {
        await humanTab.goto(sharedUrl);
        const a = await startClient();
        const b = await startClient();
        const own = await createPage(a);
        const pptrPage = await browserPage(browser, own.targetId);
        success(
          await call(a, 'navigate_page', {type: 'reload', pageId: own.id}),
        );
        assert.equal(
          findPage(await pages(a), own.targetId).ownership.state,
          'self',
        );
        success(
          await call(a, 'navigate_page', {
            type: 'url',
            url: 'about:blank',
            pageId: own.id,
          }),
        );
        assert.equal(
          findPage(await pages(a), own.targetId).ownership.state,
          'self',
        );
        const popupEvent = new Promise<Page | null>(resolve =>
          pptrPage.once('popup', resolve),
        );
        await pptrPage.evaluate(() => {
          window.open('about:blank');
        });
        const popup = await popupEvent;
        assert.ok(popup);
        const popupId = await targetId(popup);
        const listedPopup = findPage(await pages(a), popupId);
        assert.equal(listedPopup.ownership.state, 'unowned');
        success(await call(a, 'select_page', {pageId: listedPopup.id}));
        assert.equal(
          findPage(await pages(a), popupId).ownership.state,
          'unowned',
        );
        error(
          await call(a, 'close_page', {pageId: listedPopup.id}),
          'TAB_UNOWNED',
        );
        success(
          await call(a, 'manage_page_ownership', {
            pageId: listedPopup.id,
            action: 'adopt',
            confirm: true,
          }),
        );
        const firstOffer = offerSchema.parse(
          message(
            await call(a, 'manage_page_ownership', {
              pageId: listedPopup.id,
              action: 'offer',
            }),
          ),
        );
        success(
          await call(a, 'manage_page_ownership', {
            pageId: listedPopup.id,
            action: 'cancel',
          }),
        );
        const popupB = findPage(await pages(b), popupId);
        error(
          await call(b, 'manage_page_ownership', {
            pageId: popupB.id,
            action: 'accept',
            transferToken: firstOffer.transferToken,
          }),
          'TRANSFER_INVALID',
        );
        success(
          await call(a, 'manage_page_ownership', {
            pageId: listedPopup.id,
            action: 'release',
            confirm: true,
          }),
        );
        assert.equal(popup.isClosed(), false);
        assert.equal(
          findPage(await pages(b), popupId).ownership.state,
          'unowned',
        );
        success(
          await call(b, 'manage_page_ownership', {
            pageId: popupB.id,
            action: 'adopt',
            confirm: true,
          }),
        );
        await popup.close();
        assert.equal(
          (await pages(b)).some(page => page.targetId === popupId),
          false,
        );
        const browserId = new URL(endpoint).pathname.split('/').at(-1);
        assert.ok(browserId);
        assert.equal(
          await new OwnershipStore(ownershipDir).readTab({
            browserId,
            targetId: popupId,
          }),
          undefined,
        );
        assert.equal(humanTab.isClosed(), false);
        assert.equal(pptrPage.isClosed(), false);
      },
    );
  });

  it('has one concurrent adopter and closes exactly one of the last two owned tabs', async () => {
    await withOwnershipBrowser(async ({browser, humanTab, startClient}) => {
      const a = await startClient();
      const b = await startClient();
      const humanId = await targetId(humanTab);
      const humanA = findPage(await pages(a), humanId);
      const humanB = findPage(await pages(b), humanId);
      const adoption = await Promise.all([
        call(a, 'manage_page_ownership', {
          pageId: humanA.id,
          action: 'adopt',
          confirm: true,
        }),
        call(b, 'manage_page_ownership', {
          pageId: humanB.id,
          action: 'adopt',
          confirm: true,
        }),
      ]);
      assert.equal(
        adoption.filter(result => result.isError !== true).length,
        1,
      );
      const rejected = adoption.find(result => result.isError === true);
      assert.ok(rejected);
      error(rejected, 'TAB_OWNED_BY_OTHER');
      const tabA = await createPage(a);
      const tabB = await createPage(b);
      const pptrA = await browserPage(browser, tabA.targetId);
      const pptrB = await browserPage(browser, tabB.targetId);
      await humanTab.close();
      assert.equal((await browser.pages()).length, 2);
      const closeA = findPage(await pages(a), tabA.targetId);
      const closeB = findPage(await pages(b), tabB.targetId);
      const closing = await Promise.all([
        call(a, 'close_page', {pageId: closeA.id}),
        call(b, 'close_page', {pageId: closeB.id}),
      ]);
      for (const result of closing) {
        success(result);
      }
      assert.equal([pptrA, pptrB].filter(page => page.isClosed()).length, 1);
      assert.equal((await browser.pages()).length, 1);
      assert.equal(
        closing.filter(result =>
          JSON.stringify(result).includes(
            'The last open page cannot be closed',
          ),
        ).length,
        1,
      );
    });
  });

  it('does not reuse ownership when Chrome restarts on the same host and port', async () => {
    await withOwnershipBrowser(
      async ({browser, endpoint, ownershipDir, startClient, stateDir}) => {
        const a = await startClient();
        const bootstrap = {
          action: 'bootstrap',
          client: 'omp',
          conversationId: 'fixture-browser-restart',
        };
        success(await call(a, 'tab_session', bootstrap));
        const info = sessionSchema.parse(
          message(await call(a, 'tab_session', {action: 'info'})),
        );
        const oldTab = await createPage(a);
        const oldUrl = new URL(endpoint);
        await a.close();
        await browser.close();
        await withOwnershipBrowser(
          async fresh => {
            const newUrl = new URL(fresh.endpoint);
            assert.equal(newUrl.host, oldUrl.host);
            assert.notEqual(newUrl.pathname, oldUrl.pathname);
            await fresh.humanTab.goto(sharedUrl);
            const a2 = await fresh.startClient();
            assert.equal(
              zod
                .object({
                  sessionId: zod.string(),
                  status: zod.literal('resumed'),
                })
                .strict()
                .parse(message(await call(a2, 'tab_session', bootstrap)))
                .sessionId,
              info.sessionId,
            );
            const visible = await pages(a2);
            assert.equal(visible.length, 1);
            assert.equal(visible[0].ownership.state, 'unowned');
            assert.notEqual(visible[0].targetId, oldTab.targetId);
            const mine = success(
              await call(a2, 'list_pages', {ownership: 'mine'}),
            );
            assert.equal(mine.structuredContent?.pages, undefined);
            assert.equal(JSON.stringify(mine).includes('owner=self'), false);
            error(
              await call(a2, 'close_page', {pageId: visible[0].id}),
              'TAB_UNOWNED',
            );
            assert.equal(fresh.humanTab.isClosed(), false);
          },
          {ownershipDir, stateDir, port: Number(oldUrl.port)},
        );
      },
    );
  });
});
