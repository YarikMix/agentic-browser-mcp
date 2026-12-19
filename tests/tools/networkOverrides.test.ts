/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import sinon from 'sinon';

import type {OverrideRuleSummary} from '../../src/network/NetworkOverrideRule.js';
import {zod} from '../../src/third_party/index.js';
import {
  addNetworkOverride,
  listNetworkOverrides,
  removeNetworkOverride,
  clearNetworkOverrides,
} from '../../src/tools/networkOverrides.js';
import {createHandlerMocks} from '../mocks.js';

const ruleId = 'e7bcad83-eebd-461a-8d0b-91f034228712';
const rule: OverrideRuleSummary = {
  ruleId,
  match: {
    url: 'https://example.test/api/items',
    urlMatch: 'exact',
    resourceType: 'both',
  },
  action: {
    type: 'fulfill',
    status: 200,
    headers: {},
    bodyEncoding: 'utf8',
    bodyByteLength: 2,
  },
  priority: 0,
  delayMs: 0,
  matchedCount: 0,
  completedCount: 0,
  cancelledCount: 0,
  pendingCount: 0,
};

describe('network override tools', () => {
  it('delegates normalized add parameters without pageId and returns exactly one JSON line', async () => {
    const {args, context, response} = createHandlerMocks();
    const tool = addNetworkOverride(args);
    const params = zod
      .object(tool.schema)
      .strict()
      .parse({
        pageId: 42,
        match: {url: 'https://example.test/api/items', method: 'get'},
        action: {type: 'fulfill', body: '[]'},
      });
    const result = {
      pageId: 42,
      ruleId,
      rule,
      interceptionState: 'active',
    } satisfies Awaited<ReturnType<typeof context.addNetworkOverride>>;
    context.addNetworkOverride.resolves(result);

    await tool.handler({params}, response, context);

    sinon.assert.calledOnceWithExactly(context.addNetworkOverride, 42, {
      match: {
        url: 'https://example.test/api/items',
        method: 'GET',
        urlMatch: 'exact',
        resourceType: 'both',
      },
      action: {
        type: 'fulfill',
        status: 200,
        headers: {},
        body: '[]',
        bodyEncoding: 'utf8',
      },
      priority: 0,
      delayMs: 0,
    });
    sinon.assert.calledOnceWithExactly(
      response.appendResponseLine,
      JSON.stringify(result),
    );
    sinon.assert.notCalled(context.getSelectedMcpPage);
    sinon.assert.notCalled(context.getPageById);
  });

  it('delegates list to the explicit page and preserves diagnostics in JSON', async () => {
    const {args, context, response} = createHandlerMocks();
    const tool = listNetworkOverrides(args);
    const result = {
      pageId: 42,
      interceptionState: 'cleanup_failed',
      rules: [rule],
      pendingCount: 2,
      lastError: {message: 'disable failed', uncertainRequestCount: 2},
    } satisfies Awaited<ReturnType<typeof context.listNetworkOverrides>>;
    context.listNetworkOverrides.resolves(result);

    await tool.handler({params: {pageId: 42}}, response, context);

    sinon.assert.calledOnceWithExactly(context.listNetworkOverrides, 42);
    sinon.assert.calledOnceWithExactly(
      response.appendResponseLine,
      JSON.stringify(result),
    );
    sinon.assert.notCalled(context.getSelectedMcpPage);
  });

  it('delegates remove with the exact rule ID and returns an idempotent result', async () => {
    const {args, context, response} = createHandlerMocks();
    const tool = removeNetworkOverride(args);
    const result = {
      pageId: 42,
      removed: false,
      cancelledRequestCount: 0,
      interceptionState: 'inactive',
    } satisfies Awaited<ReturnType<typeof context.removeNetworkOverride>>;
    context.removeNetworkOverride.resolves(result);

    await tool.handler({params: {pageId: 42, ruleId}}, response, context);

    sinon.assert.calledOnceWithExactly(
      context.removeNetworkOverride,
      42,
      ruleId,
    );
    sinon.assert.calledOnceWithExactly(
      response.appendResponseLine,
      JSON.stringify(result),
    );
    sinon.assert.notCalled(context.getSelectedMcpPage);
  });

  it('delegates clear and preserves cleanup counts in JSON', async () => {
    const {args, context, response} = createHandlerMocks();
    const tool = clearNetworkOverrides(args);
    const result = {
      pageId: 42,
      removedRuleCount: 3,
      cancelledRequestCount: 2,
      interceptionState: 'inactive',
    } satisfies Awaited<ReturnType<typeof context.clearNetworkOverrides>>;
    context.clearNetworkOverrides.resolves(result);

    await tool.handler({params: {pageId: 42}}, response, context);

    sinon.assert.calledOnceWithExactly(context.clearNetworkOverrides, 42);
    sinon.assert.calledOnceWithExactly(
      response.appendResponseLine,
      JSON.stringify(result),
    );
    sinon.assert.notCalled(context.getSelectedMcpPage);
  });

  for (const pageIdRouting of [false, true]) {
    describe(`schemas with pageIdRouting=${pageIdRouting}`, () => {
      const {args} = createHandlerMocks({pageIdRouting});
      for (const tool of [
        addNetworkOverride(args),
        listNetworkOverrides(args),
        removeNetworkOverride(args),
        clearNetworkOverrides(args),
      ]) {
        const valid = {
          pageId: 42,
          ...(tool.name === 'add_network_override'
            ? {
                match: {url: 'https://example.test/api/items'},
                action: {type: 'continue'},
              }
            : {}),
          ...(tool.name === 'remove_network_override' ? {ruleId} : {}),
        };
        it(`${tool.name} requires a positive integer pageId and rejects extra keys`, () => {
          const schema = zod.object(tool.schema).strict();
          assert.equal(schema.safeParse(valid).success, true);
          for (const pageId of [undefined, -1, 0, 1.5]) {
            assert.equal(schema.safeParse({...valid, pageId}).success, false);
          }
          assert.equal(
            schema.safeParse({...valid, extra: true}).success,
            false,
          );
        });
      }
      it('rejects invalid action unions and nested extra keys', () => {
        const schema = zod.object(addNetworkOverride(args).schema).strict();
        const valid = {
          pageId: 42,
          match: {url: 'https://example.test/api/items'},
        };
        for (const action of [
          '{"type":"continue"}',
          {type: 'unknown'},
          {type: 'fail', body: '[]'},
          {type: 'continue', status: 200},
        ]) {
          assert.equal(schema.safeParse({...valid, action}).success, false);
        }
        assert.equal(
          schema.safeParse({
            ...valid,
            match: {...valid.match, extra: true},
            action: {type: 'continue'},
          }).success,
          false,
        );
      });
    });
  }

  it('rejects a non-UUID ruleId', () => {
    const {args} = createHandlerMocks();
    assert.equal(
      zod
        .object(removeNetworkOverride(args).schema)
        .strict()
        .safeParse({pageId: 42, ruleId: 'unknown'}).success,
      false,
    );
  });

  it('propagates core errors to the response pipeline without a success line', async () => {
    const {args, context, response} = createHandlerMocks();
    const error = new Error('Page is not owned by this MCP context');
    context.clearNetworkOverrides.rejects(error);

    await assert.rejects(
      clearNetworkOverrides(args).handler(
        {params: {pageId: 42}},
        response,
        context,
      ),
      error,
    );

    sinon.assert.notCalled(response.appendResponseLine);
  });
});
