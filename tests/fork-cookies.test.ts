/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {describe, it} from 'node:test';

import {McpResponse} from '../src/McpResponse.js';
import {cookieDeleteSchema} from '../src/network/Cookies.js';
import type {CookieDeleteInput} from '../src/network/Cookies.js';
import {listCookies, deleteCookies} from '../src/tools/cookies.js';
import {flushLogs, logger, saveLogsToFile} from '../src/utils/logger.js';

import {serverHooks} from './server.js';
import {createMockServerConfig} from './mocks.js';
import {createTempDir, withMcpContext} from './utils.js';

describe('isolated Chrome cookie acceptance', () => {
  const server = serverHooks();
  const marker = 'SYNTHETIC_COOKIE_VALUE_NOT_FOR_OUTPUT';

  it('deletes an API challenge from an owned different-host tab without navigation, focus or session loss', async () => {
    server.addHtmlRoute('/source', '<html><body>Source</body></html>');
    server.addHtmlRoute('/observer', '<html><body>Observer</body></html>');
    server.addRoute('/set', (_req, res) => {
      res.setHeader('Set-Cookie', [
        `solution429=${marker}; Path=/; HttpOnly; Secure; SameSite=None`,
        `session=${marker}; Path=/; HttpOnly; Secure; SameSite=None`,
      ]);
      res.end('set');
    });
    server.addRoute('/observe', (req, res) => {
      const names = (req.headers.cookie ?? '')
        .split(';')
        .map(part => part.trim().split('=')[0]);
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(
        JSON.stringify({
          challenge: names.includes('solution429'),
          session: names.includes('session'),
        }),
      );
    });
    await withMcpContext(
      async (_response, context, args) => {
        const source = await context.newPage();
        await source.pptrPage.goto(server.getRoute('/source'));
        const store = source.pptrPage.browserContext();
        const observer = await store.newPage();
        const browser = source.pptrPage.browser();
        const isolated = await browser.createBrowserContext();
        using directory = createTempDir('cookie-acceptance-');
        const logPath = path.join(directory.path, 'safe.log');
        try {
          const api = (route: string) =>
            server.getRoute(route).replace('127.0.0.1', 'localhost');
          await observer.goto(api('/set'));
          const other = await isolated.newPage();
          await other.goto(api('/set'));
          await observer.goto(api('/observer'));
          const observe = async () =>
            await observer.evaluate(
              async url => await (await fetch(url)).json(),
              api('/observe'),
            );
          assert.deepEqual(await observe(), {challenge: true, session: true});
          const initial = await context.listCookies({
            pageId: source.id,
            domain: 'localhost',
          });
          assert.equal(initial.count, 2);
          assert.ok(
            initial.cookies.every(cookie => cookie.httpOnly && cookie.secure),
          );
          assert.equal(JSON.stringify(initial).includes(marker), false);
          const urls = [source.pptrPage.url(), observer.url()];
          const focus = await Promise.all(
            [source.pptrPage, observer].map(page =>
              page.evaluate(() => document.hasFocus()),
            ),
          );
          const selected = context.getSelectedMcpPage().id;
          const log = saveLogsToFile(logPath);
          try {
            assert.ok(logger);
            logger('cookie acceptance active');
            for (let attempt = 0; attempt < 2; attempt++) {
              if (attempt) {
                await observer.goto(api('/set'));
                await observer.goto(api('/observer'));
                assert.deepEqual(await observe(), {
                  challenge: true,
                  session: true,
                });
              }
              const response = new McpResponse(createMockServerConfig(args));
              await deleteCookies(args).handler(
                {
                  params: {
                    pageId: source.id,
                    domain: 'localhost',
                    selection: {
                      kind: 'one',
                      name: 'solution429',
                      path: '/',
                      partitionKey: null,
                    },
                  },
                },
                response,
                context,
              );
              assert.deepEqual(JSON.parse(response.responseLines.join('')), {
                status: 'deleted',
                matched: 1,
                remaining: 0,
              });
              assert.deepEqual(await observe(), {
                challenge: false,
                session: true,
              });
              assert.equal(
                JSON.stringify(response.responseLines).includes(marker),
                false,
              );
            }
            assert.deepEqual(
              await other.evaluate(
                async url => await (await fetch(url)).json(),
                api('/observe'),
              ),
              {challenge: true, session: true},
            );
            assert.deepEqual([source.pptrPage.url(), observer.url()], urls);
            assert.equal(context.getSelectedMcpPage().id, selected);
            assert.deepEqual(
              await Promise.all(
                [source.pptrPage, observer].map(page =>
                  page.evaluate(() => document.hasFocus()),
                ),
              ),
              focus,
            );
            await context.managePageOwnership(source.id, {
              action: 'release',
              confirm: true,
            });
            await assert.rejects(
              context.deleteCookies({
                pageId: source.id,
                domain: 'localhost',
                selection: {kind: 'one', name: 'session'},
              }),
              /TAB_UNOWNED/,
            );
            await context.managePageOwnership(source.id, {
              action: 'adopt',
              confirm: true,
            });
            assert.deepEqual(await observe(), {
              challenge: false,
              session: true,
            });
          } finally {
            await flushLogs(log);
          }
          const logs = await readFile(logPath, 'utf8');
          assert.match(logs, /cookie acceptance active/);
          assert.equal(logs.includes(marker), false);
        } finally {
          await isolated.close();
          await observer.close();
        }
      },
      {},
      {bringPagesToFront: false, pageIdRouting: false, performanceCrux: false},
    );
  });

  it('preserves exact host-only, dotted, path and CHIPS identities in real Chrome', async () => {
    await withMcpContext(
      async (_response, context, args) => {
        const page = await context.newPage();
        const session = await page.pptrPage.createCDPSession();
        const domain = 'cookie.example.test';
        const partitionKey = {
          sourceOrigin: 'https://top.example',
          hasCrossSiteAncestor: false,
        };
        try {
          await session.send('Network.setCookies', {
            cookies: [
              {
                name: 'same',
                value: marker,
                url: `https://${domain}/`,
                path: '/',
                secure: true,
              },
              {
                name: 'same',
                value: marker,
                domain: `.${domain}`,
                path: '/',
                secure: true,
              },
              {
                name: 'same',
                value: marker,
                url: `https://${domain}/deep`,
                path: '/deep',
                secure: true,
              },
              {
                name: 'same',
                value: marker,
                url: `https://${domain}/`,
                path: '/',
                secure: true,
                partitionKey: {
                  topLevelSite: partitionKey.sourceOrigin,
                  hasCrossSiteAncestor: false,
                },
              },
              {
                name: 'same',
                value: marker,
                url: 'https://sibling.example.test/',
                path: '/',
                secure: true,
              },
            ],
          });
          const input = {pageId: page.id, domain};
          const before = await context.listCookies(input);
          assert.equal(before.count, 3);
          assert.deepEqual(
            before.cookies
              .map(cookie => [cookie.path, cookie.partitionKey])
              .sort(),
            [
              ['/', null],
              ['/deep', null],
              ['/', partitionKey],
            ].sort(),
          );
          assert.equal(
            (await context.listCookies({...input, domain: `.${domain}`})).count,
            1,
          );
          assert.equal(
            (
              await context.listCookies({
                ...input,
                domain: 'sibling.example.test',
              })
            ).count,
            1,
          );
          const remove = async (selection: CookieDeleteInput['selection']) => {
            const params = cookieDeleteSchema.parse({...input, selection});
            const response = new McpResponse(createMockServerConfig(args));
            await deleteCookies(args).handler({params}, response, context);
            assert.equal(
              JSON.stringify(response.responseLines).includes(marker),
              false,
            );
            return JSON.parse(response.responseLines.join(''));
          };
          assert.deepEqual(
            await context.deleteCookies({
              ...input,
              selection: {kind: 'one', name: 'same'},
            }),
            {status: 'ambiguous', matched: 3},
          );
          assert.equal((await context.listCookies(input)).count, 3);
          assert.deepEqual(
            await remove({
              kind: 'one',
              name: 'same',
              path: '/',
              partitionKey: null,
            }),
            {status: 'deleted', matched: 1, remaining: 0},
          );
          const afterOrdinary = await context.listCookies(input);
          assert.equal(afterOrdinary.count, 2);
          assert.ok(
            afterOrdinary.cookies.some(
              cookie =>
                cookie.path === '/' &&
                JSON.stringify(cookie.partitionKey) ===
                  JSON.stringify(partitionKey),
            ),
          );
          assert.equal(
            (await context.listCookies({...input, domain: `.${domain}`})).count,
            1,
          );
          assert.deepEqual(
            await remove({kind: 'one', name: 'same', path: '/', partitionKey}),
            {status: 'deleted', matched: 1, remaining: 0},
          );
          assert.deepEqual(
            (await context.listCookies(input)).cookies.map(
              cookie => cookie.path,
            ),
            ['/deep'],
          );
          await session.send('Network.setCookies', {
            cookies: [
              {
                name: 'same',
                value: marker,
                url: `https://${domain}/`,
                path: '/',
                secure: true,
              },
              {
                name: 'same',
                value: marker,
                url: `https://${domain}/`,
                path: '/',
                secure: true,
                partitionKey: {
                  topLevelSite: partitionKey.sourceOrigin,
                  hasCrossSiteAncestor: false,
                },
              },
            ],
          });
          assert.equal((await context.listCookies(input)).count, 3);
          assert.deepEqual(await remove({kind: 'all', confirmDomain: domain}), {
            status: 'deleted',
            matched: 3,
            remaining: 0,
          });
          const response = new McpResponse(createMockServerConfig(args));
          await listCookies(args).handler({params: input}, response, context);
          assert.deepEqual(JSON.parse(response.responseLines.join('')), {
            domain,
            count: 0,
            cookies: [],
          });
          assert.equal(
            (await context.listCookies({...input, domain: `.${domain}`})).count,
            1,
          );
          assert.equal(
            (
              await context.listCookies({
                ...input,
                domain: 'sibling.example.test',
              })
            ).count,
            1,
          );
        } finally {
          await session.detach();
        }
      },
      {},
      {bringPagesToFront: false, performanceCrux: false},
    );
  });
});
