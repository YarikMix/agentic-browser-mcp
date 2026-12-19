/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import '../setupDevTools.js';
import assert from 'node:assert/strict';
import {afterEach, describe, it, mock} from 'node:test';
import util from 'node:util';
import sinon from 'sinon';

import {
  cookieListSchema,
  cookieDeleteSchema,
  listCookies,
  deleteCookies,
} from '../../src/network/Cookies.js';
import {BrowserContext, type Cookie} from '../../src/third_party/browser.js';

const ordinary: Cookie = {
  name: 'solution429',
  value: 'SYNTHETIC_SECRET',
  domain: 'api.example.test',
  path: '/',
  expires: -1,
  size: 16,
  secure: true,
  httpOnly: true,
  session: true,
  sameSite: 'Lax',
};
const chips: Cookie = {
  ...ordinary,
  partitionKey: {
    sourceOrigin: 'https://example.test',
    hasCrossSiteAncestor: false,
  },
};
const input = {
  pageId: 1,
  domain: 'api.example.test',
  selection: {kind: 'one', name: 'solution429'},
};
function storeWith(cookies: Cookie[]) {
  const store = Object.assign(sinon.createStubInstance(BrowserContext), {
    cookies: sinon.stub<[], Promise<Cookie[]>>(),
  });
  store.cookies.onFirstCall().resolves(cookies);
  store.cookies.resolves([]);
  store.deleteCookie.resolves();
  return store;
}
function parse(selection: unknown) {
  return cookieDeleteSchema.parse({...input, selection});
}

describe('cookies', () => {
  afterEach(() => mock.restoreAll());
  it('rejects noncanonical domain and invalid selection', () => {
    for (const domain of [
      '',
      'https://example.test',
      'example.test:80',
      'a@example.test',
      '*.test',
      ' example.test',
      '..example.test',
      'EXAMPLE.test',
      'é.test',
      'xn--.test',
      'example.test\n',
      '127.1',
      '[0:0:0:0:0:0:0:1]',
    ]) {
      assert.equal(
        cookieDeleteSchema.safeParse({...input, domain}).success,
        false,
        domain,
      );
    }
    for (const domain of [
      'localhost',
      '127.0.0.1',
      '[::1]',
      'xn--e1afmkfd.xn--p1ai',
      '.example.test',
    ]) {
      assert.equal(
        cookieListSchema.safeParse({pageId: 1, domain}).success,
        true,
        domain,
      );
    }
    for (const selection of [
      {kind: 'one'},
      {kind: 'one', name: 'x', path: 'x'},
      {
        kind: 'one',
        name: 'x',
        partitionKey: {sourceOrigin: 'https://example.test'},
      },
      {kind: 'one', name: 'x', extra: 1},
      {kind: 'all', confirmDomain: '.api.example.test'},
      {kind: 'all', confirmDomain: input.domain, name: 'x'},
    ]) {
      assert.equal(
        cookieDeleteSchema.safeParse({...input, selection}).success,
        false,
      );
    }
    assert.equal(
      cookieDeleteSchema.safeParse({...input, extra: true}).success,
      false,
    );
    assert.equal(
      cookieListSchema.safeParse({pageId: 0, domain: input.domain}).success,
      false,
    );
    assert.equal(
      cookieDeleteSchema.safeParse({
        ...input,
        selection: {kind: 'one', name: ''},
      }).success,
      true,
    );
  });
  it('projects metadata only', async () => {
    const store = storeWith([
      ordinary,
      chips,
      {...ordinary, domain: '.api.example.test'},
      {...ordinary, name: 'other'},
    ]);
    const result = await listCookies(store, {
      pageId: 1,
      domain: input.domain,
      name: ordinary.name,
    });
    assert.equal(result.count, 2);
    assert.deepEqual(
      Object.keys(result.cookies[0]).sort(),
      [
        'name',
        'path',
        'httpOnly',
        'secure',
        'sameSite',
        'session',
        'expires',
        'partitionKey',
      ].sort(),
    );
    assert.equal(result.cookies[0].partitionKey, null);
    assert.deepEqual(result.cookies[1].partitionKey, chips.partitionKey);
    assert.ok(!JSON.stringify(result).includes('SYNTHETIC_SECRET'));
  });
  it('marks opaque and incomplete partition keys unsupported', async () => {
    const store = storeWith([
      {...ordinary, partitionKeyOpaque: true},
      {...chips, partitionKey: {sourceOrigin: 'https://example.test'}},
    ]);
    const result = await listCookies(store, {pageId: 1, domain: input.domain});
    assert.deepEqual(
      result.cookies.map(row => row.partitionKey),
      ['unsupported', 'unsupported'],
    );
  });
  it('rejects ambiguous paths or partitions without writing', async () => {
    for (const other of [chips, {...ordinary, path: '/other'}]) {
      const store = storeWith([ordinary, other]);
      assert.deepEqual(
        await deleteCookies(store, cookieDeleteSchema.parse(input)),
        {status: 'ambiguous', matched: 2},
      );
      sinon.assert.notCalled(store.deleteCookie);
    }
  });
  it('selects null and exact CHIPS keys without touching siblings', async () => {
    const crossSite = {
      ...chips,
      partitionKey: {
        sourceOrigin: 'https://example.test',
        hasCrossSiteAncestor: true,
      },
    };
    for (const selected of [ordinary, chips, crossSite]) {
      const store = storeWith([
        ordinary,
        chips,
        crossSite,
        {...ordinary, path: '/other'},
        {...ordinary, name: 'Solution429'},
        {...ordinary, domain: '.api.example.test'},
      ]);
      assert.deepEqual(
        await deleteCookies(
          store,
          parse({
            kind: 'one',
            name: ordinary.name,
            path: '/',
            partitionKey: selected.partitionKey ?? null,
          }),
        ),
        {status: 'deleted', matched: 1, remaining: 0},
      );
      sinon.assert.calledOnceWithExactly(store.deleteCookie, selected);
    }
  });
  it('rejects opaque or duplicate keys in all without any write', async () => {
    for (const cookies of [
      [ordinary, {...chips, partitionKeyOpaque: true}],
      [ordinary, {...ordinary, value: 'OTHER_SECRET'}],
      [{...ordinary, partitionKey: 'opaque'}],
    ]) {
      const store = storeWith(cookies);
      assert.equal(
        (
          await deleteCookies(
            store,
            parse({kind: 'all', confirmDomain: input.domain}),
          )
        ).status,
        'unsupported',
      );
      sinon.assert.notCalled(store.deleteCookie);
    }
  });
  it('deletes all exact-domain records only', async () => {
    const store = storeWith([
      ordinary,
      chips,
      {...ordinary, domain: '.api.example.test'},
      {...ordinary, domain: 'example.test'},
    ]);
    assert.deepEqual(
      await deleteCookies(
        store,
        parse({kind: 'all', confirmDomain: input.domain}),
      ),
      {status: 'deleted', matched: 2, remaining: 0},
    );
    sinon.assert.calledOnceWithExactly(store.deleteCookie, ordinary, chips);
  });
  it('returns not_found without writing', async () => {
    const store = storeWith([]);
    assert.deepEqual(
      await deleteCookies(store, cookieDeleteSchema.parse(input)),
      {status: 'not_found', matched: 0},
    );
    sinon.assert.notCalled(store.deleteCookie);
  });
  it('reports recreated cookies using the original selection', async () => {
    const store = storeWith([ordinary]);
    store.cookies.onSecondCall().resolves([ordinary, chips]);
    assert.deepEqual(
      await deleteCookies(
        store,
        parse({kind: 'one', name: ordinary.name, partitionKey: null}),
      ),
      {status: 'remaining', matched: 1, remaining: 1},
    );
  });
  it('never reports success after partial write failure', async () => {
    for (const remaining of [[], [ordinary]]) {
      const store = storeWith([ordinary]);
      store.cookies.onSecondCall().resolves(remaining);
      store.deleteCookie.rejects(new Error('SYNTHETIC_SECRET'));
      assert.deepEqual(
        await deleteCookies(store, cookieDeleteSchema.parse(input)),
        {status: 'uncertain', matched: 1, remaining: remaining.length},
      );
      sinon.assert.calledOnce(store.deleteCookie);
    }
  });
  it('sanitizes read failures before and after mutation', async () => {
    for (const operation of [listCookies, deleteCookies]) {
      const store = storeWith([]);
      store.cookies.onFirstCall().rejects(new Error('SYNTHETIC_SECRET'));
      await assert.rejects(
        operation(store, cookieDeleteSchema.parse(input)),
        error =>
          error instanceof Error &&
          error.message === 'COOKIE_READ_FAILED' &&
          error.cause === undefined,
      );
    }
    const store = storeWith([ordinary]);
    store.cookies.onSecondCall().rejects(new Error('SYNTHETIC_SECRET'));
    assert.deepEqual(
      await deleteCookies(store, cookieDeleteSchema.parse(input)),
      {status: 'uncertain', matched: 1},
    );
  });
  it('checks target after selection and abort immediately before writing', async () => {
    const store = storeWith([ordinary]);
    const controller = new AbortController();
    const beforeWrite = sinon.stub().callsFake(async () => {
      controller.abort();
    });
    await assert.rejects(
      deleteCookies(
        store,
        cookieDeleteSchema.parse(input),
        controller.signal,
        beforeWrite,
      ),
    );
    sinon.assert.calledOnce(beforeWrite);
    sinon.assert.notCalled(store.deleteCookie);
    const other = storeWith([ordinary]);
    await assert.rejects(
      deleteCookies(
        other,
        cookieDeleteSchema.parse(input),
        undefined,
        async () => {
          throw new Error('TARGET_CHANGED');
        },
      ),
      /TARGET_CHANGED/,
    );
    sinon.assert.notCalled(other.deleteCookie);
  });
  it('does not write when cancellation arrives during the initial read', async () => {
    const store = storeWith([ordinary]);
    const controller = new AbortController();
    store.cookies.onFirstCall().callsFake(async () => {
      controller.abort();
      return [ordinary];
    });
    await assert.rejects(
      deleteCookies(store, cookieDeleteSchema.parse(input), controller.signal),
    );
    sinon.assert.notCalled(store.deleteCookie);
  });
  it('rechecks protocol logging after an asynchronous target check', async () => {
    const store = storeWith([ordinary]);
    await assert.rejects(
      deleteCookies(
        store,
        cookieDeleteSchema.parse(input),
        undefined,
        async () => {
          mock.method(util, 'debuglog', () =>
            Object.assign(() => undefined, {enabled: true}),
          );
        },
      ),
      /COOKIE_PROTOCOL_LOGGING_ENABLED/,
    );
    sinon.assert.notCalled(store.deleteCookie);
  });
  it('selects an empty name and an explicit path literally', async () => {
    const selected = {...ordinary, name: '', path: '/selected'};
    const store = storeWith([
      ordinary,
      selected,
      {...selected, path: '/other'},
    ]);
    assert.deepEqual(
      await deleteCookies(
        store,
        parse({kind: 'one', name: '', path: '/selected'}),
      ),
      {status: 'deleted', matched: 1, remaining: 0},
    );
    sinon.assert.calledOnceWithExactly(store.deleteCookie, selected);
  });
  it('blocks SEND and RECV logging before reading and allows MCP logging', async () => {
    for (const enabled of [
      'puppeteer:protocol:SEND ►',
      'puppeteer:protocol:RECV ◀',
      'mcp:log',
    ]) {
      mock.method(util, 'debuglog', (prefix: string) =>
        Object.assign(() => {}, {enabled: prefix === enabled}),
      );
      for (const operation of [listCookies, deleteCookies]) {
        const store = storeWith([]);
        if (enabled === 'mcp:log') {
          await operation(store, cookieDeleteSchema.parse(input));
          sinon.assert.calledOnce(store.cookies);
        } else {
          await assert.rejects(
            operation(store, cookieDeleteSchema.parse(input)),
            /COOKIE_PROTOCOL_LOGGING_ENABLED/,
          );
          sinon.assert.notCalled(store.cookies);
        }
      }
      mock.restoreAll();
    }
  });
});
