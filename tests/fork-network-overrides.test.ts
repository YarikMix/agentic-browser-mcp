/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import {setTimeout} from 'node:timers/promises';

import {McpResponse} from '../src/McpResponse.js';
import {PageNetworkOverrides} from '../src/network/PageNetworkOverrides.js';
import {zod} from '../src/third_party/index.js';
import {getNetworkRequest, listNetworkRequests} from '../src/tools/network.js';

import {serverHooks} from './server.js';
import {withMcpContext} from './utils.js';
import {
  fetchResult,
  pageAt,
  until,
  withOverrideBrowser,
  type OverrideClient,
} from './network/overrideTestHarness.js';

describe('network overrides observation gate', () => {
  const server = serverHooks();

  it('observes synthetic responses, unchanged originals and failures through the existing network tools', async () => {
    const hits: string[] = [];
    server.addHtmlRoute('/page', '<html><body>Network overrides</body></html>');
    for (const path of ['/mock', '/original', '/fail']) {
      server.addRoute(path, (req, res) => {
        hits.push(req.url ?? '');
        res.writeHead(200, {
          'content-type': 'text/plain',
          'cache-control': 'no-store',
        });
        res.end('original');
      });
    }
    await withMcpContext(async (_response, context, args) => {
      const page = await context.newPage();
      await page.pptrPage.goto(server.getRoute('/page'));
      const controller = new PageNetworkOverrides(page, {
        assertCanOverride: () => {},
        withOwnedPage: action => context.withOwnedPage(page.id, action),
      });
      try {
        await controller.add({
          match: {url: server.getRoute('/mock')},
          action: {
            type: 'fulfill',
            status: 503,
            headers: {'x-override': 'synthetic'},
            body: 'synthetic-body',
          },
        });
        await controller.add({
          match: {url: server.getRoute('/fail')},
          action: {type: 'fail', errorReason: 'ConnectionRefused'},
        });
        const finished = page.pptrPage
          .waitForResponse(server.getRoute('/mock'))
          .then(response => response.text());
        const mock = await page.pptrPage.evaluate(async url => {
          const response = await fetch(url, {cache: 'no-store'});
          return {
            status: response.status,
            header: response.headers.get('x-override'),
            body: await response.text(),
          };
        }, server.getRoute('/mock'));
        assert.deepEqual(mock, {
          status: 503,
          header: 'synthetic',
          body: 'synthetic-body',
        });
        assert.equal(await finished, 'synthetic-body');
        assert.deepEqual(hits, []);
        assert.equal(
          await page.pptrPage.evaluate(
            async url => await (await fetch(url, {cache: 'no-store'})).text(),
            server.getRoute('/original'),
          ),
          'original',
        );
        assert.deepEqual(hits, ['/original']);
        const failed = new Promise<void>(resolve => {
          page.pptrPage.once('requestfailed', () => resolve());
        });
        assert.equal(
          await page.pptrPage.evaluate(async url => {
            try {
              await fetch(url, {cache: 'no-store'});
              return 'unexpected success';
            } catch {
              return 'failed';
            }
          }, server.getRoute('/fail')),
          'failed',
        );
        await failed;
        assert.deepEqual(hits, ['/original']);

        const listingResponse = new McpResponse({resolved: args});
        listingResponse.setPage(page);
        await listNetworkRequests(args).handler(
          {params: {resourceTypes: ['fetch']}, page},
          listingResponse,
          context,
        );
        const listing = zod
          .object({
            networkRequests: zod.array(
              zod.object({
                requestId: zod.number(),
                url: zod.string(),
                status: zod.string(),
              }),
            ),
          })
          .parse((await listingResponse.handle(context)).structuredContent);
        assert.deepEqual(
          listing.networkRequests.map(request => request.url),
          ['/mock', '/original', '/fail'].map(path => server.getRoute(path)),
        );
        for (const request of listing.networkRequests) {
          const detailResponse = new McpResponse({
            resolved: {...args, redactNetworkHeaders: false},
          });
          detailResponse.setPage(page);
          await getNetworkRequest(args).handler(
            {params: {reqid: request.requestId}, page},
            detailResponse,
            context,
          );
          const detail = zod
            .object({
              networkRequest: zod.object({
                status: zod.string(),
                responseHeaders: zod
                  .record(zod.string(), zod.string())
                  .optional(),
                responseBody: zod.string().optional(),
                failure: zod.string().optional(),
              }),
            })
            .parse(
              (await detailResponse.handle(context)).structuredContent,
            ).networkRequest;
          if (request.url.endsWith('/mock')) {
            assert.equal(detail.status, '503');
            assert.equal(detail.responseHeaders?.['x-override'], 'synthetic');
            assert.equal(detail.responseHeaders?.['cache-control'], 'no-store');
            assert.equal(detail.responseBody, 'synthetic-body');
          } else if (request.url.endsWith('/original')) {
            assert.equal(detail.status, '200');
            assert.equal(detail.responseBody, 'original');
          } else {
            assert.match(detail.failure ?? '', /ERR_CONNECTION_REFUSED/);
          }
        }
      } finally {
        await controller.dispose();
      }
    });
  });

  it('recognizes browser cancellation of a delayed fetch without replaying it', async () => {
    let hits = 0;
    server.addHtmlRoute(
      '/cancel-page',
      '<html><body>Cancellation</body></html>',
    );
    server.addRoute('/cancel', (_req, res) => {
      hits++;
      res.end('original');
    });
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage();
      await page.pptrPage.goto(server.getRoute('/cancel-page'));
      const controller = new PageNetworkOverrides(page, {
        assertCanOverride: () => {},
        withOwnedPage: action => context.withOwnedPage(page.id, action),
      });
      try {
        await controller.add({
          match: {url: server.getRoute('/cancel')},
          action: {type: 'fulfill', body: 'mock'},
          delayMs: 250,
        });
        assert.equal(
          await page.pptrPage.evaluate(async url => {
            try {
              await fetch(url, {
                cache: 'no-store',
                signal: AbortSignal.timeout(50),
              });
              return 'unexpected success';
            } catch {
              return 'cancelled';
            }
          }, server.getRoute('/cancel')),
          'cancelled',
        );
        const deadline = Date.now() + 5000;
        while (controller.list().pendingCount > 0 && Date.now() < deadline) {
          await setTimeout(20);
        }
        const listing = controller.list();
        assert.equal(listing.pendingCount, 0);
        assert.equal(listing.rules[0]?.matchedCount, 1);
        assert.equal(listing.rules[0]?.completedCount, 0);
        assert.equal(listing.lastError, undefined);
        assert.equal(listing.interceptionState, 'active');
        assert.equal(hits, 0);
        await controller.clear();
        assert.equal(
          await page.pptrPage.evaluate(
            async url => await (await fetch(url, {cache: 'no-store'})).text(),
            server.getRoute('/cancel'),
          ),
          'original',
        );
        assert.equal(hits, 1);
      } finally {
        await controller.dispose();
      }
    });
  });

  it('retains rules after a cancelled delayed request ages out of navigation history', async () => {
    let hits = 0;
    for (let index = 0; index < 6; index++) {
      server.addHtmlRoute(
        `/history-${index}`,
        `<html><body>${index}</body></html>`,
      );
    }
    server.addRoute('/history-api', (_req, res) => {
      hits++;
      res.end('original');
    });
    await withMcpContext(async (_response, context) => {
      const page = await context.newPage();
      await page.pptrPage.goto(server.getRoute('/history-0'));
      const controller = new PageNetworkOverrides(page, {
        assertCanOverride: () => {},
        withOwnedPage: action => context.withOwnedPage(page.id, action),
      });
      try {
        await controller.add({
          match: {url: server.getRoute('/history-api')},
          action: {type: 'fulfill', body: 'mock'},
          delayMs: 1000,
        });
        const url = server.getRoute('/history-api');
        const pending = page.pptrPage.waitForRequest(url, {timeout: 5000});
        await using abort = await page.pptrPage.evaluateHandle(url => {
          const controller = new AbortController();
          void fetch(url, {signal: controller.signal}).catch(() => {});
          return controller;
        }, url);
        const request = await pending;
        await until(
          () => controller.list().pendingCount === 1,
          'navigation pending request',
        );
        await abort.evaluate(controller => controller.abort());
        await until(() => request.failure() !== null, 'browser cancellation');
        for (let index = 1; index < 6; index++) {
          await page.pptrPage.goto(server.getRoute(`/history-${index}`));
        }
        assert.equal(controller.list().pendingCount, 1);
        await until(
          () => controller.list().pendingCount === 0,
          'cancelled request settles after history pruning',
        );
        assert.equal(controller.list().rules[0]?.completedCount, 0);
        assert.equal(controller.list().lastError, undefined);
        assert.equal(controller.list().interceptionState, 'active');
        assert.equal(controller.list().rules.length, 1);
        assert.equal(hits, 0);
        assert.equal(
          (await fetchResult(page.pptrPage, server.getRoute('/history-api')))
            .body,
          'mock',
        );
        assert.equal(hits, 0);
      } finally {
        await controller.dispose();
      }
    });
  });
});

const listingSchema = zod.object({
  interceptionState: zod.string(),
  pendingCount: zod.number(),
  rules: zod.array(
    zod.object({ruleId: zod.string(), matchedCount: zod.number()}),
  ),
});

async function listing(client: OverrideClient, pageId: number) {
  return listingSchema.parse(
    await client.override('list_network_overrides', {pageId}),
  );
}

function fetchSource(url: string, tag: string) {
  return `async () => {
    try {
      const response = await fetch(${JSON.stringify(url)}, {headers: {'x-test-client': ${JSON.stringify(tag)}}});
      return {status: response.status, body: await response.text(), header: response.headers.get('x-override')};
    } catch { return {error: true}; }
  }`;
}

describe('network overrides independent MCP processes', () => {
  const server = serverHooks();

  function routes() {
    for (const name of ['a', 'a2', 'b', 'c', 'next']) {
      server.addHtmlRoute(`/${name}`, `<html><body>${name}</body></html>`);
    }
    const hits: string[] = [];
    server.addRoute('/api', (req, res) => {
      hits.push(`${req.method}:${req.headers['x-test-client'] ?? 'untagged'}`);
      res.writeHead(200, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
      });
      res.end('{"source":"api"}');
    });
    return {hits, url: server.getRoute('/api')};
  }

  for (const routing of [true, false]) {
    it(
      `isolates concurrent A/B/C and explicit ownership with pageIdRouting=${routing}`,
      {timeout: 60000},
      async t => {
        const {hits, url} = routes();
        await withOverrideBrowser(
          server.getRoute('/c'),
          async ({browser, control, a, b}) => {
            const aId = await a.newPage(server.getRoute('/a'));
            const bId = await b.newPage(server.getRoute('/b'));
            const a2Id = await a.newPage(server.getRoute('/a2'));
            const aPage = await pageAt(
              await browser.pages(),
              server.getRoute('/a'),
            );
            const targetSession = await aPage.createCDPSession();
            const targetId = (await targetSession.send('Target.getTargetInfo'))
              .targetInfo.targetId;
            await targetSession.detach();
            t.diagnostic(
              `routing=${routing}; separate MCP pids A=${a.transport.pid}, B=${b.transport.pid}; A=${aId}, B=${bId}; target A=${targetId}`,
            );

            for (const [client, urls] of [
              [a, [server.getRoute('/b'), server.getRoute('/c')]],
              [b, [server.getRoute('/a')]],
            ] satisfies Array<[OverrideClient, string[]]>) {
              for (const foreignUrl of urls) {
                const pageId = await client.pageId(foreignUrl);
                await client.call('select_page', {pageId});
                for (const [name, args] of [
                  [
                    'add_network_override',
                    {
                      pageId,
                      match: {url},
                      action: {type: 'fulfill', body: 'foreign'},
                    },
                  ],
                  ['list_network_overrides', {pageId}],
                  [
                    'remove_network_override',
                    {pageId, ruleId: '00000000-0000-4000-8000-000000000000'},
                  ],
                  ['clear_network_overrides', {pageId}],
                ] satisfies Array<[string, Record<string, unknown>]>) {
                  const result = await client.client.callTool({
                    name,
                    arguments: args,
                  });
                  assert.equal(result.isError, true, JSON.stringify(result));
                  assert.match(
                    JSON.stringify(result),
                    /TAB_UNOWNED|TAB_OWNED_BY_OTHER/,
                  );
                }
              }
            }
            assert.deepEqual(a.overrideTargets(), []);
            assert.deepEqual(b.overrideTargets(), []);
            for (const name of [
              'add_network_override',
              'list_network_overrides',
              'remove_network_override',
              'clear_network_overrides',
            ]) {
              const result = await a.client.callTool({
                name,
                arguments:
                  name === 'add_network_override'
                    ? {match: {url}, action: {type: 'continue'}}
                    : name === 'remove_network_override'
                      ? {ruleId: '00000000-0000-4000-8000-000000000000'}
                      : {},
              });
              assert.equal(result.isError, true);
            }
            await a.override('add_network_override', {
              pageId: aId,
              match: {url, method: 'GET'},
              action: {type: 'fulfill', body: '[]'},
            });
            const concurrent = async () =>
              await Promise.all([
                a.evaluate(aId, fetchSource(url, 'A')),
                b.evaluate(bId, fetchSource(url, 'B')),
                fetchResult(control, url, 'C'),
              ]);
            const firstRound = await concurrent();
            assert.deepEqual(firstRound, [
              {status: 200, body: '[]', header: null},
              {status: 200, body: '{"source":"api"}', header: null},
              {status: 200, body: '{"source":"api"}', header: null},
            ]);
            assert.equal(hits.length, 2);
            assert.deepEqual([...hits].sort(), ['GET:B', 'GET:C']);
            await a.override('add_network_override', {
              pageId: aId,
              match: {url},
              action: {
                type: 'fulfill',
                status: 503,
                headers: {'x-override': 'test'},
                body: '{"error":"test"}',
              },
            });
            assert.deepEqual(await concurrent(), [
              {status: 503, body: '{"error":"test"}', header: 'test'},
              {status: 200, body: '{"source":"api"}', header: null},
              {status: 200, body: '{"source":"api"}', header: null},
            ]);
            assert.equal(hits.length, 4);
            await a.override('add_network_override', {
              pageId: aId,
              match: {url},
              action: {type: 'fail', errorReason: 'TimedOut'},
            });
            assert.deepEqual(await a.evaluate(aId, fetchSource(url, 'A')), {
              error: true,
            });
            assert.equal(hits.length, 4);

            if (!routing) {
              await a.call('select_page', {pageId: aId});
            }
            const requests = zod
              .object({
                networkRequests: zod.array(
                  zod.object({requestId: zod.number(), url: zod.string()}),
                ),
              })
              .parse(
                (
                  await a.call('list_network_requests', {
                    ...(routing ? {pageId: aId} : {}),
                    resourceTypes: ['fetch', 'xhr'],
                  })
                ).structuredContent,
              ).networkRequests;
            assert.equal(requests.length, 3);
            assert.equal(
              new Set(requests.map(request => request.requestId)).size,
              3,
            );
            assert.deepEqual(
              requests.map(request => request.url),
              [url, url, url],
            );
            for (const [index, request] of requests.entries()) {
              const detail = zod
                .object({
                  networkRequest: zod.object({
                    status: zod.string(),
                    responseBody: zod.string().optional(),
                    responseHeaders: zod
                      .record(zod.string(), zod.string())
                      .optional(),
                    failure: zod.string().optional(),
                  }),
                })
                .parse(
                  (
                    await a.call('get_network_request', {
                      ...(routing ? {pageId: aId} : {}),
                      reqid: request.requestId,
                    })
                  ).structuredContent,
                ).networkRequest;
              if (index < 2) {
                assert.equal(detail.status, index === 0 ? '200' : '503');
                assert.equal(
                  detail.responseBody,
                  index === 0 ? '[]' : '{"error":"test"}',
                );
                assert.equal(
                  detail.responseHeaders?.['content-type'],
                  'application/json; charset=utf-8',
                );
                assert.equal(
                  detail.responseHeaders?.['cache-control'],
                  'no-store',
                );
                if (index === 1) {
                  assert.equal(detail.responseHeaders?.['x-override'], 'test');
                }
              } else {
                assert.match(detail.failure ?? '', /ERR_TIMED_OUT/);
              }
            }
            assert.deepEqual(await a.evaluate(a2Id, fetchSource(url, 'A2')), {
              status: 200,
              body: '{"source":"api"}',
              header: null,
            });
            assert.equal(
              (await listing(a, a2Id)).interceptionState,
              'inactive',
            );
            const wire = a.protocol();
            const paused = wire.filter(
              message => message.method === 'Fetch.requestPaused',
            );
            assert.equal(paused.length, 3);
            for (const event of paused) {
              assert.ok(event.params?.networkId);
              assert.ok(
                wire.some(
                  message =>
                    message.method === 'Network.requestWillBeSent' &&
                    message.params?.requestId === event.params?.networkId,
                ),
              );
            }
            assert.deepEqual(a.overrideTargets(), [targetId]);
            a.assertScopedCommands();
            t.diagnostic(
              `Concurrent rounds: hits=2 then 4; A hits=0; observed requests=${requests.length}; Fetch/Network correlations=${paused.length}; foreign enables=0`,
            );
          },
          routing,
        );
      },
    );
  }

  it(
    'delays continuation and aborts pending POST on remove/clear while navigation retains scope',
    {timeout: 60000},
    async t => {
      const {hits, url} = routes();
      await withOverrideBrowser(server.getRoute('/c'), async ({browser, a}) => {
        const pageId = await a.newPage(server.getRoute('/a'));
        const page = await pageAt(await browser.pages(), server.getRoute('/a'));
        const delayed = zod.object({ruleId: zod.string()}).parse(
          await a.override('add_network_override', {
            pageId,
            match: {url},
            action: {type: 'continue'},
            delayMs: 1500,
          }),
        );
        const start = Date.now();
        const response = fetchResult(page, url, 'delay');
        await until(
          async () => (await listing(a, pageId)).pendingCount === 1,
          'delayed continuation paused',
        );
        assert.equal(hits.length, 0);
        assert.deepEqual(await response, {
          status: 200,
          body: '{"source":"api"}',
          header: null,
        });
        const elapsed = Date.now() - start;
        assert.ok(elapsed >= 1400, `${elapsed}ms < 1400ms`);
        assert.deepEqual(hits, ['GET:delay']);
        await a.override('remove_network_override', {
          pageId,
          ruleId: delayed.ruleId,
        });

        for (const operation of [
          'remove_network_override',
          'clear_network_overrides',
        ]) {
          const pending = zod.object({ruleId: zod.string()}).parse(
            await a.override('add_network_override', {
              pageId,
              match: {url, method: 'POST'},
              action: {type: 'fulfill', body: 'mock'},
              delayMs: 60000,
            }),
          );
          await a.evaluate(
            pageId,
            `() => { globalThis.pendingOverride = fetch(${JSON.stringify(url)}, {method: 'POST', headers: {'x-test-client': 'pending'}}).then(() => 'unexpected', () => 'aborted'); return 'started'; }`,
          );
          await until(
            async () => (await listing(a, pageId)).pendingCount === 1,
            'pending POST',
          );
          const cleanupStart = Date.now();
          const cleared = zod
            .object({
              cancelledRequestCount: zod.number(),
              interceptionState: zod.string(),
            })
            .parse(
              await a.override(operation, {
                pageId,
                ...(operation === 'remove_network_override'
                  ? {ruleId: pending.ruleId}
                  : {}),
              }),
            );
          assert.equal(cleared.cancelledRequestCount, 1);
          assert.equal(cleared.interceptionState, 'inactive');
          assert.ok(
            Date.now() - cleanupStart < 10000,
            'Cleanup must not await the 60000ms delay',
          );
          assert.equal(
            await a.evaluate(
              pageId,
              'async () => await globalThis.pendingOverride',
            ),
            'aborted',
          );
          assert.deepEqual(hits, ['GET:delay']);
        }
        assert.deepEqual(await fetchResult(page, url), {
          status: 200,
          body: '{"source":"api"}',
          header: null,
        });

        await a.override('add_network_override', {
          pageId,
          match: {url: server.baseUrl + '/', urlMatch: 'prefix'},
          action: {type: 'fulfill', body: 'navigation-mock'},
        });
        await page.reload();
        await page.evaluate(() => {
          location.hash = 'same-document';
        });
        assert.equal((await fetchResult(page, url)).body, 'navigation-mock');
        await page.goto(server.getRoute('/next'));
        assert.equal(
          await page.$eval('body', body => body.textContent),
          'next',
        );
        assert.equal((await fetchResult(page, url)).body, 'navigation-mock');
        const second = await a.newPage(server.getRoute('/a2'));
        await a.call('select_page', {pageId: second});
        assert.equal((await fetchResult(page, url)).body, 'navigation-mock');
        assert.deepEqual(await a.evaluate(second, fetchSource(url, 'A2')), {
          status: 200,
          body: '{"source":"api"}',
          header: null,
        });
        a.assertScopedCommands();
        t.diagnostic(
          `continue elapsed=${elapsed}ms (floor 1400ms); pending POST remove+clear: cancelled=2, backend POST hits=0; navigation document original`,
        );
      });
    },
  );

  it(
    'removes active overrides before transfer and lets the accepting owner add its own rule',
    {timeout: 60000},
    async () => {
      const {url} = routes();
      await withOverrideBrowser(
        server.getRoute('/c'),
        async ({browser, control, a, b}) => {
          const aId = await a.newPage(server.getRoute('/a'));
          const page = await pageAt(
            await browser.pages(),
            server.getRoute('/a'),
          );
          await a.override('add_network_override', {
            pageId: aId,
            match: {url},
            action: {type: 'fulfill', body: 'A'},
          });
          assert.equal((await fetchResult(page, url)).body, 'A');
          const offer = zod.object({transferToken: zod.string()}).parse(
            await a.override('manage_page_ownership', {
              pageId: aId,
              action: 'offer',
            }),
          );
          assert.equal((await fetchResult(page, url)).body, '{"source":"api"}');
          const bId = await b.pageId(server.getRoute('/a'));
          await b.call('manage_page_ownership', {
            pageId: bId,
            action: 'accept',
            transferToken: offer.transferToken,
          });
          assert.deepEqual((await listing(b, bId)).rules, []);
          assert.equal((await fetchResult(page, url)).body, '{"source":"api"}');
          await b.override('add_network_override', {
            pageId: bId,
            match: {url},
            action: {type: 'fulfill', body: 'B'},
          });
          assert.equal((await fetchResult(page, url)).body, 'B');
          const denied = await a.client.callTool({
            name: 'add_network_override',
            arguments: {
              pageId: aId,
              match: {url},
              action: {type: 'fulfill', body: 'stale A'},
            },
          });
          assert.equal(denied.isError, true);
          assert.match(JSON.stringify(denied), /TAB_OWNED_BY_OTHER/);
          assert.equal(
            (await fetchResult(control, url)).body,
            '{"source":"api"}',
          );
          await b.override('clear_network_overrides', {pageId: bId});
          assert.equal((await fetchResult(page, url)).body, '{"source":"api"}');
        },
      );
    },
  );

  for (const resume of [false, true]) {
    it(
      `keeps pending transfer overrides blocked across ${resume ? 'process resume' : 'CDP reconnect'}`,
      {timeout: 60000},
      async () => {
        const {url} = routes();
        await withOverrideBrowser(
          server.getRoute('/c'),
          async ({browser, control, a, b, disconnectA, createClient}) => {
            const aId = await a.newPage(server.getRoute('/a'));
            const page = await pageAt(
              await browser.pages(),
              server.getRoute('/a'),
            );
            const info = zod.object({resumeToken: zod.string()}).parse(
              await a.override('tab_session', {
                action: 'info',
                includeResumeToken: true,
              }),
            );
            await a.override('add_network_override', {
              pageId: aId,
              match: {url},
              action: {type: 'fulfill', body: 'A'},
            });
            assert.equal((await fetchResult(page, url)).body, 'A');
            const offer = zod.object({transferToken: zod.string()}).parse(
              await a.override('manage_page_ownership', {
                pageId: aId,
                action: 'offer',
              }),
            );
            const oldEffects = () =>
              a
                .protocol()
                .filter(
                  event =>
                    event.direction === 'send' &&
                    /^Fetch\.(fulfillRequest|failRequest|continueRequest)$/.test(
                      event.method ?? '',
                    ),
                ).length;
            const afterOfferEffects = oldEffects();
            let current = a;
            if (resume) {
              await a.client.close();
              current = await createClient();
              await current.call('tab_session', {
                action: 'resume',
                resumeToken: info.resumeToken,
              });
            } else {
              disconnectA();
              await until(async () => {
                try {
                  return (
                    zod
                      .object({reconnected: zod.boolean().optional()})
                      .parse((await a.call('list_pages')).structuredContent)
                      .reconnected === true
                  );
                } catch {
                  return false;
                }
              }, 'reconnect after offer');
            }
            const id = await current.pageId(server.getRoute('/a'));
            const enabledBefore = current.overrideTargets().length;
            for (const name of [
              'add_network_override',
              'list_network_overrides',
            ]) {
              const denied = await current.client.callTool({
                name,
                arguments: {
                  pageId: id,
                  ...(name === 'add_network_override'
                    ? {match: {url}, action: {type: 'fulfill', body: 'stale'}}
                    : {}),
                },
              });
              assert.equal(denied.isError, true);
              assert.match(JSON.stringify(denied), /OWNERSHIP_BUSY/);
              assert.match(JSON.stringify(denied), /pending transfer.*cancel/i);
            }
            assert.equal(current.overrideTargets().length, enabledBefore);
            const bId = await b.pageId(server.getRoute('/a'));
            await b.call('manage_page_ownership', {
              pageId: bId,
              action: 'accept',
              transferToken: offer.transferToken,
            });
            assert.deepEqual((await listing(b, bId)).rules, []);
            assert.equal(
              (await fetchResult(page, url)).body,
              '{"source":"api"}',
            );
            await b.override('add_network_override', {
              pageId: bId,
              match: {url},
              action: {type: 'fulfill', body: 'B'},
            });
            assert.equal((await fetchResult(page, url)).body, 'B');
            await b.override('clear_network_overrides', {pageId: bId});
            assert.equal(
              (await fetchResult(page, url)).body,
              '{"source":"api"}',
            );
            assert.equal(
              (await fetchResult(control, url)).body,
              '{"source":"api"}',
            );
            assert.equal(current.overrideTargets().length, enabledBefore);
            assert.equal(oldEffects(), afterOfferEffects);
            if (resume) {
              assert.equal(
                current
                  .protocol()
                  .filter(
                    event =>
                      event.direction === 'send' &&
                      /^Fetch\.(fulfillRequest|failRequest|continueRequest)$/.test(
                        event.method ?? '',
                      ),
                  ).length,
                0,
              );
            }
          },
        );
      },
    );
  }

  it(
    'cleans up on EOF and reconnect while preserving ownership without restoring rules',
    {timeout: 60000},
    async t => {
      const {hits, url} = routes();
      await withOverrideBrowser(
        server.getRoute('/c'),
        async ({browser, control, a, b, disconnectA}) => {
          let pageId = await a.newPage(server.getRoute('/a'));
          const bId = await b.newPage(server.getRoute('/b'));
          const page = await pageAt(
            await browser.pages(),
            server.getRoute('/a'),
          );
          await b.override('add_network_override', {
            pageId: bId,
            match: {url},
            action: {type: 'fulfill', body: 'B'},
          });
          await a.override('add_network_override', {
            pageId,
            match: {url},
            action: {type: 'fulfill', body: 'A'},
          });
          assert.equal((await fetchResult(page, url)).body, 'A');
          await a.override('clear_network_overrides', {pageId});
          assert.deepEqual(await b.evaluate(bId, fetchSource(url, 'B')), {
            status: 200,
            body: 'B',
            header: null,
          });
          await a.override('add_network_override', {
            pageId,
            match: {url},
            action: {type: 'fulfill', body: 'A'},
          });
          disconnectA();
          // A reconnect creates a new context when the next tool acquires the browser.
          await until(async () => {
            try {
              const result = await a.call('list_pages');
              return (
                zod
                  .object({reconnected: zod.boolean().optional()})
                  .parse(result.structuredContent).reconnected === true
              );
            } catch {
              return false;
            }
          }, 'A reconnect');
          pageId = await a.pageId(server.getRoute('/a'));
          assert.deepEqual((await listing(a, pageId)).rules, []);
          await a.override('add_network_override', {
            pageId,
            match: {url},
            action: {type: 'fulfill', body: 'fresh'},
          });
          assert.equal((await fetchResult(page, url)).body, 'fresh');
          await a.override('clear_network_overrides', {pageId});
          assert.equal((await fetchResult(page, url)).body, '{"source":"api"}');
          assert.deepEqual(await b.evaluate(bId, fetchSource(url, 'B')), {
            status: 200,
            body: 'B',
            header: null,
          });
          const a2Id = await a.newPage(server.getRoute('/a2'));
          const a2 = await pageAt(
            await browser.pages(),
            server.getRoute('/a2'),
          );
          await a.override('add_network_override', {
            pageId: a2Id,
            match: {url},
            action: {type: 'fulfill', body: 'pending'},
            delayMs: 60000,
          });
          await a.evaluate(
            a2Id,
            `() => { globalThis.pendingOverride = fetch(${JSON.stringify(url)}, {method: 'POST', headers: {'x-test-client': 'EOF'}}).then(() => 'unexpected', () => 'aborted'); return 'started'; }`,
          );
          await until(
            async () => (await listing(a, a2Id)).pendingCount === 1,
            'EOF pending POST',
          );
          const beforeClose = Date.now();
          await a.client.close();
          assert.ok(Date.now() - beforeClose < 10000);
          assert.equal(
            await a2.evaluate('globalThis.pendingOverride'),
            'aborted',
          );
          assert.equal(hits.filter(hit => hit.startsWith('POST:')).length, 0);
          assert.equal((await fetchResult(a2, url)).body, '{"source":"api"}');
          assert.equal(
            (await fetchResult(control, url)).body,
            '{"source":"api"}',
          );
          assert.deepEqual(await b.evaluate(bId, fetchSource(url, 'B')), {
            status: 200,
            body: 'B',
            header: null,
          });
          assert.equal(browser.connected, true);
          await b.call('close_page', {pageId: bId});
          const closed = await b.client.callTool({
            name: 'list_network_overrides',
            arguments: {pageId: bId},
          });
          assert.equal(closed.isError, true);
          assert.equal(
            (await browser.pages()).some(
              page => page.url() === server.getRoute('/b'),
            ),
            false,
          );
          a.assertScopedCommands();
          b.assertScopedCommands();
          t.diagnostic(
            'A CDP reconnect: ownership retained, old rules absent, fresh add/clear succeeds, original restored; EOF: pending POST aborted, hits=0; B rule survives A cleanup; B close removes target',
          );
        },
      );
    },
  );

  it(
    'reports actual warm-cache and service-worker coverage without changing their settings',
    {timeout: 60000},
    async t => {
      routes();
      let cacheHits = 0;
      let swHits = 0;
      server.addRoute('/cached-api', (_req, res) => {
        cacheHits++;
        res.writeHead(200, {
          'content-type': 'text/plain',
          'cache-control': 'public, max-age=3600',
        });
        res.end('cached-original');
      });
      server.addRoute('/sw-api', (_req, res) => {
        swHits++;
        res.end('network-original');
      });
      server.addRoute('/sw.js', (_req, res) => {
        res.writeHead(200, {
          'content-type': 'application/javascript',
          'cache-control': 'no-store',
        });
        res.end(`self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
        self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
        self.addEventListener('fetch', event => {
          if (new URL(event.request.url).pathname === '/sw-api') {
            event.respondWith(new Response('service-worker-original'));
          }
        });`);
      });
      await withOverrideBrowser(server.getRoute('/c'), async ({browser, a}) => {
        const pageId = await a.newPage(server.getRoute('/a'));
        const page = await pageAt(await browser.pages(), server.getRoute('/a'));
        const cacheUrl = server.getRoute('/cached-api');
        assert.equal(
          (await fetchResult(page, cacheUrl)).body,
          'cached-original',
        );
        assert.equal(
          (await fetchResult(page, cacheUrl)).body,
          'cached-original',
        );
        assert.equal(cacheHits, 1, 'Fixture must have a warm browser cache');
        await a.override('add_network_override', {
          pageId,
          match: {url: cacheUrl},
          action: {type: 'fulfill', body: 'cache-mock'},
        });
        const cached = await fetchResult(page, cacheUrl);
        const cacheMatches = (await listing(a, pageId)).rules[0]?.matchedCount;
        assert.ok(cacheMatches !== undefined);
        assert.equal(
          cached.body,
          cacheMatches === 0 ? 'cached-original' : 'cache-mock',
        );
        assert.ok(cacheMatches === 0 || cacheMatches === 1);
        await a.override('clear_network_overrides', {pageId});
        assert.equal(
          (await fetchResult(page, cacheUrl)).body,
          'cached-original',
        );
        assert.equal(
          cacheHits,
          1,
          'Clearing overrides must preserve the warm cache',
        );

        await page.evaluate(async () => {
          await navigator.serviceWorker.register('/sw.js');
          await navigator.serviceWorker.ready;
          if (!navigator.serviceWorker.controller) {
            await new Promise<void>(resolve =>
              navigator.serviceWorker.addEventListener(
                'controllerchange',
                () => resolve(),
                {once: true},
              ),
            );
          }
        });
        const swUrl = server.getRoute('/sw-api');
        assert.equal(
          (await fetchResult(page, swUrl)).body,
          'service-worker-original',
        );
        assert.equal(swHits, 0);
        await a.override('add_network_override', {
          pageId,
          match: {url: swUrl},
          action: {type: 'fulfill', body: 'sw-mock'},
        });
        const sw = await fetchResult(page, swUrl);
        const swMatches = (await listing(a, pageId)).rules[0]?.matchedCount;
        assert.ok(swMatches !== undefined);
        assert.equal(
          sw.body,
          swMatches === 0 ? 'service-worker-original' : 'sw-mock',
        );
        assert.ok(swMatches === 0 || swMatches === 1);
        assert.equal(swHits, 0);
        await a.override('clear_network_overrides', {pageId});
        assert.equal(
          (await fetchResult(page, swUrl)).body,
          'service-worker-original',
        );
        assert.equal(
          await page.evaluate(
            async () =>
              (await navigator.serviceWorker.getRegistrations()).length,
          ),
          1,
        );
        a.assertScopedCommands();
        t.diagnostic(
          `Chrome=${await browser.version()}; warm cache hits=1, matched=${cacheMatches}, body=${cached.body}; SW API hits=${swHits}, matched=${swMatches}, body=${sw.body}; registration remains=1; forbidden commands=0`,
        );
      });
    },
  );

  it(
    'limits Fetch enable to the page target across workers, same-target frames and OOPIF',
    {timeout: 60000},
    async t => {
      routes();
      let hits = 0;
      server.addRoute('/frame-api', (_req, res) => {
        hits++;
        res.writeHead(200, {
          'access-control-allow-origin': '*',
          'cache-control': 'no-store',
        });
        res.end('frame-original');
      });
      for (const path of ['/same-frame', '/cross-frame']) {
        server.addHtmlRoute(path, '<html><body>frame</body></html>');
      }
      const apiUrl = server.getRoute('/frame-api');
      server.addRoute('/worker.js', (_req, res) => {
        res.writeHead(200, {'content-type': 'application/javascript'});
        res.end(
          `self.onmessage = async () => self.postMessage(await (await fetch(${JSON.stringify(apiUrl)})).text());`,
        );
      });
      await withOverrideBrowser(server.getRoute('/c'), async ({browser, a}) => {
        const pageId = await a.newPage(server.getRoute('/a'));
        const page = await pageAt(await browser.pages(), server.getRoute('/a'));
        const session = await page.createCDPSession();
        try {
          const pageTarget = (await session.send('Target.getTargetInfo'))
            .targetInfo.targetId;
          await a.override('add_network_override', {
            pageId,
            match: {url: apiUrl},
            action: {
              type: 'fulfill',
              body: 'frame-mock',
              headers: {'access-control-allow-origin': '*'},
            },
          });
          const workerResult = await page.evaluate(async () => {
            const worker = new Worker('/worker.js');
            try {
              const result = new Promise<string>((resolve, reject) => {
                worker.onmessage = event => resolve(event.data);
                worker.onerror = reject;
              });
              worker.postMessage('fetch');
              return await result;
            } finally {
              worker.terminate();
            }
          });
          const workerMatches = (await listing(a, pageId)).rules[0]
            ?.matchedCount;
          assert.ok(workerMatches === 0 || workerMatches === 1);
          assert.equal(
            workerResult,
            workerMatches === 0 ? 'frame-original' : 'frame-mock',
          );
          assert.equal(hits, workerMatches === 0 ? 1 : 0);
          const crossUrl = server
            .getRoute('/cross-frame')
            .replace('127.0.0.1', 'localhost');
          await page.evaluate(async crossUrl => {
            await Promise.all(
              ['/same-frame', crossUrl].map(
                url =>
                  new Promise<void>(resolve => {
                    const frame = document.createElement('iframe');
                    frame.onload = () => resolve();
                    frame.src = url;
                    document.body.append(frame);
                  }),
              ),
            );
          }, crossUrl);
          const same = page
            .frames()
            .find(frame => frame.url() === server.getRoute('/same-frame'));
          const cross = page.frames().find(frame => frame.url() === crossUrl);
          assert.ok(same);
          assert.ok(cross);
          assert.equal(
            await same.evaluate(
              async url => await (await fetch(url)).text(),
              apiUrl,
            ),
            'frame-mock',
          );
          assert.equal(
            (await listing(a, pageId)).rules[0]?.matchedCount,
            workerMatches + 1,
          );
          const before = hits;
          const crossBody = await cross.evaluate(
            async url => await (await fetch(url)).text(),
            apiUrl,
          );
          const afterMatches = (await listing(a, pageId)).rules[0]
            ?.matchedCount;
          assert.ok(afterMatches !== undefined);
          const crossMatches = afterMatches - workerMatches - 1;
          assert.ok(crossMatches === 0 || crossMatches === 1);
          assert.equal(
            crossBody,
            crossMatches === 0 ? 'frame-original' : 'frame-mock',
          );
          assert.equal(hits - before, crossMatches === 0 ? 1 : 0);
          const targets = (await session.send('Target.getTargets')).targetInfos;
          const oopif = targets.find(
            target => target.type === 'iframe' && target.url === crossUrl,
          );
          assert.ok(
            oopif,
            'Cross-site fixture must create a real OOPIF target',
          );
          assert.deepEqual(a.overrideTargets(), [pageTarget]);
          const workerTarget = a
            .protocol()
            .find(message => message.params?.targetInfo?.type === 'worker')
            ?.params?.targetInfo;
          assert.ok(
            workerTarget,
            'Diagnostics must capture the dedicated worker target',
          );
          a.assertScopedCommands();
          t.diagnostic(
            `worker target=${workerTarget.targetId}, type=${workerTarget.type}, body=${workerResult}, matched=${workerMatches}; same-target frame mock; OOPIF target=${oopif.targetId}, type=${oopif.type}, body=${crossBody}, matched delta=${crossMatches}; Fetch targets=${a.overrideTargets().join(',')}`,
          );
        } finally {
          await session.detach();
        }
      });
    },
  );

  it(
    'preserves browser CORS enforcement for synthetic responses',
    {timeout: 60000},
    async t => {
      routes();
      let hits = 0;
      server.addRoute('/cors-api', (_req, res) => {
        hits++;
        res.end('original');
      });
      const crossUrl = server
        .getRoute('/cors-api')
        .replace('127.0.0.1', 'localhost');
      await withOverrideBrowser(server.getRoute('/c'), async ({browser, a}) => {
        const pageId = await a.newPage(server.getRoute('/a'));
        const page = await pageAt(await browser.pages(), server.getRoute('/a'));
        const fetchCors = async () =>
          await page.evaluate(async url => {
            try {
              return await (await fetch(url)).text();
            } catch {
              return 'cors-error';
            }
          }, crossUrl);
        await a.override('add_network_override', {
          pageId,
          match: {url: crossUrl},
          action: {type: 'fulfill', body: 'mock'},
        });
        assert.equal(await fetchCors(), 'cors-error');
        await a.override('add_network_override', {
          pageId,
          match: {url: crossUrl},
          action: {
            type: 'fulfill',
            body: 'mock',
            headers: {'access-control-allow-origin': server.baseUrl},
          },
        });
        assert.equal(await fetchCors(), 'mock');
        assert.equal(hits, 0);
        assert.deepEqual(
          (await listing(a, pageId)).rules.map(rule => rule.matchedCount),
          [1, 1],
        );
        a.assertScopedCommands();
        t.diagnostic(
          'CORS: missing allow-origin => rejected fetch; correct allow-origin => mock; backend hits=0',
        );
      });
    },
  );
});
