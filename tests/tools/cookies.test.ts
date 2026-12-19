/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import sinon from 'sinon';

import type {
  CookieDeletion,
  CookieDeleteInput,
} from '../../src/network/Cookies.js';
import {zod} from '../../src/third_party/index.js';
import {listCookies, deleteCookies} from '../../src/tools/cookies.js';
import {createHandlerMocks} from '../mocks.js';

const input = {pageId: 42, domain: 'api.example.test'};

describe('cookie tools', () => {
  it('uses explicit owned page even with routing off', async () => {
    const {args, context, response} = createHandlerMocks({
      pageIdRouting: false,
    });
    const signal = new AbortController().signal;
    const listing = {domain: input.domain, count: 0, cookies: []};
    const deletion: CookieDeletion = {status: 'not_found', matched: 0};
    context.listCookies.resolves(listing);
    context.deleteCookies.resolves(deletion);
    const params: CookieDeleteInput = {
      ...input,
      selection: {kind: 'one', name: 'solution429'},
    };
    await listCookies(args).handler({params: input}, response, context);
    await deleteCookies(args).handler({params, signal}, response, context);
    sinon.assert.calledOnceWithExactly(context.listCookies, input);
    sinon.assert.calledOnceWithExactly(context.deleteCookies, params, signal);
    assert.deepEqual(response.appendResponseLine.args, [
      [JSON.stringify(listing)],
      [JSON.stringify(deletion)],
    ]);
    sinon.assert.notCalled(context.getSelectedMcpPage);
    for (const tool of [listCookies(args), deleteCookies(args)]) {
      assert.equal(tool.blockedByDialog, false);
      assert.equal(tool.concurrency, 'exclusive');
    }
  });

  it('preserves strict nested validation and all confirmation after shape extraction', () => {
    const {args} = createHandlerMocks();
    const tool = deleteCookies(args);
    const base = zod.object(tool.schema).strict();
    const schema = tool.refineSchema ? tool.refineSchema(base) : base;
    for (const selection of [
      {kind: 'all', confirmDomain: '.api.example.test'},
      {kind: 'all', confirmDomain: input.domain, name: 'x'},
      {
        kind: 'one',
        name: 'x',
        partitionKey: {sourceOrigin: 'https://example.test'},
      },
      {kind: 'one', name: 'x', extra: 'secret'},
    ]) {
      assert.equal(schema.safeParse({...input, selection}).success, false);
    }
    assert.equal(
      schema.safeParse({
        ...input,
        selection: {kind: 'all', confirmDomain: input.domain},
      }).success,
      true,
    );
  });

  const failures: Array<CookieDeletion['status']> = [
    'ambiguous',
    'unsupported',
    'remaining',
    'uncertain',
  ];
  for (const status of failures) {
    it(`reports ${status} as an error with safe counters`, async () => {
      const {args, context, response} = createHandlerMocks();
      context.deleteCookies.resolves({status, matched: 2, remaining: 1});
      await assert.rejects(
        deleteCookies(args).handler(
          {params: {...input, selection: {kind: 'one', name: 'x'}}},
          response,
          context,
        ),
        new RegExp(status),
      );
      const line = response.appendResponseLine.firstCall.args[0];
      assert.deepEqual(JSON.parse(line), {status, matched: 2, remaining: 1});
    });
  }
});
