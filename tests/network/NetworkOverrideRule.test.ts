/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  buildFulfillResponse,
  matchesNetworkOverride,
  NetworkOverrideCleanupError,
  networkOverrideSchema,
  normalizeNetworkOverride,
  type NetworkOverrideInput,
} from '../../src/network/NetworkOverrideRule.js';
import type {Protocol} from '../../src/third_party/browser.js';

const input: NetworkOverrideInput = {
  match: {url: 'https://api.test/items'},
  action: {type: 'fulfill'},
};
const request: Protocol.Fetch.RequestPausedEvent = {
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
};

describe('NetworkOverrideRule', () => {
  it('normalizes defaults and serializes WHATWG URLs', () => {
    assert.deepStrictEqual(
      normalizeNetworkOverride({
        ...input,
        match: {url: 'HTTPS://API.TEST:443/items'},
      }),
      {
        match: {
          url: 'https://api.test/items',
          urlMatch: 'exact',
          resourceType: 'both',
        },
        action: {
          type: 'fulfill',
          status: 200,
          headers: {},
          body: '',
          bodyEncoding: 'utf8',
        },
        priority: 0,
        delayMs: 0,
      },
    );
  });

  it('normalizes HTTP method and header names without changing values', () => {
    const rule = normalizeNetworkOverride({
      ...input,
      match: {...input.match, method: 'custom!token'},
      action: {
        type: 'fulfill',
        headers: {'X-Test': ' Keep Case ', 'Content-Type': 'text/plain'},
      },
    });
    assert.strictEqual(rule.match.method, 'CUSTOM!TOKEN');
    assert.deepStrictEqual(rule.action, {
      type: 'fulfill',
      status: 200,
      body: '',
      bodyEncoding: 'utf8',
      headers: {'x-test': ' Keep Case ', 'content-type': 'text/plain'},
    });
    assert.deepStrictEqual(
      networkOverrideSchema.parse(input),
      normalizeNetworkOverride(input),
    );
  });

  interface InvalidCase {
    name: string;
    value: NetworkOverrideInput;
  }
  const invalidInputs: InvalidCase[] = [
    {
      name: 'top-level extra key',
      value: Object.assign({}, input, {extra: true}),
    },
    {
      name: 'match extra key',
      value: {...input, match: Object.assign({}, input.match, {extra: true})},
    },
    ...[199, 600, 200.5].map<InvalidCase>(status => ({
      name: `status ${status}`,
      value: {...input, action: {type: 'fulfill', status}},
    })),
    ...[-1, 60001, 0.5].map(delayMs => ({
      name: `delay ${delayMs}`,
      value: {...input, delayMs},
    })),
    ...[-1001, 1001, 0.5].map(priority => ({
      name: `priority ${priority}`,
      value: {...input, priority},
    })),
    ...[
      'https://user:pass@api.test/items',
      'ftp://api.test/items',
      'file:///items',
      'https://api.test/items#fragment',
      'https://api.test/items#',
      'https://*.test/items',
      'https://api.test/*',
      '/items',
      '^https://api.test/items$',
      'https://api.test/items/(.*)',
    ].map(url => ({name: `URL ${url}`, value: {...input, match: {url}}})),
    ...['GET POST', '', 'GET\r\n', 'GET\n', 'méthod'].map(method => ({
      name: `method ${JSON.stringify(method)}`,
      value: {...input, match: {...input.match, method}},
    })),
    ...[
      'a',
      'YQ',
      'YQ=',
      'YQ===',
      'YQ==\n',
      'Y Q==',
      'YR==',
      '_w==',
      '!!!!',
    ].map<InvalidCase>(body => ({
      name: `base64 ${JSON.stringify(body)}`,
      value: {
        ...input,
        action: {type: 'fulfill', bodyEncoding: 'base64', body},
      },
    })),
    {
      name: 'oversized utf8 body',
      value: {...input, action: {type: 'fulfill', body: 'a'.repeat(1048577)}},
    },
    {
      name: 'oversized decoded base64 body',
      value: {
        ...input,
        action: {
          type: 'fulfill',
          bodyEncoding: 'base64',
          body: Buffer.alloc(1048577).toString('base64'),
        },
      },
    },
    {
      name: 'HEAD with body',
      value: {
        ...input,
        match: {...input.match, method: 'head'},
        action: {type: 'fulfill', body: 'x'},
      },
    },
    ...[204, 205, 304].map<InvalidCase>(status => ({
      name: `status ${status} with body`,
      value: {...input, action: {type: 'fulfill', status, body: 'x'}},
    })),
    ...[
      'set-cookie',
      'set-cookie2',
      'cookie',
      'content-length',
      'content-encoding',
      'transfer-encoding',
      'connection',
      'keep-alive',
      'trailer',
      'upgrade',
    ].map<InvalidCase>(header => ({
      name: `forbidden header ${header}`,
      value: {
        ...input,
        action: {type: 'fulfill', headers: {[header.toUpperCase()]: 'x'}},
      },
    })),
    ...[
      'bad name',
      'bad\rname',
      'bad\nname',
      'bad\0name',
      'bad\n',
      '',
    ].map<InvalidCase>(header => ({
      name: `header name ${JSON.stringify(header)}`,
      value: {...input, action: {type: 'fulfill', headers: {[header]: 'x'}}},
    })),
    ...['bad\rvalue', 'bad\nvalue', 'bad\0value', 'bad\n'].map<InvalidCase>(
      value => ({
        name: `header value ${JSON.stringify(value)}`,
        value: {
          ...input,
          action: {type: 'fulfill', headers: {'x-test': value}},
        },
      }),
    ),
    {
      name: 'case duplicate headers',
      value: {
        ...input,
        action: {type: 'fulfill', headers: {'X-Test': '1', 'x-test': '2'}},
      },
    },
    {
      name: 'prefix without explicit path',
      value: {...input, match: {url: 'https://api.test', urlMatch: 'prefix'}},
    },
  ];
  const actions: Array<NetworkOverrideInput['action']> = [
    {type: 'fulfill'},
    {type: 'fail'},
    {type: 'continue'},
  ];
  for (const action of actions) {
    invalidInputs.push({
      name: `${action.type} extra key`,
      value: {...input, action: Object.assign({}, action, {extra: true})},
    });
  }
  for (const {name, value} of invalidInputs) {
    it(`rejects ${name} at the core boundary`, () => {
      assert.throws(() => normalizeNetworkOverride(value));
    });
  }

  const matches: Array<{
    name: string;
    match?: NetworkOverrideInput['match'];
    url?: string;
    method?: string;
    resourceType?: Protocol.Network.ResourceType;
    expected: boolean;
  }> = [
    {name: 'exact URL', expected: true},
    {
      name: 'exact path extension',
      url: 'https://api.test/itemsExtra',
      expected: false,
    },
    {
      name: 'prefix path extension',
      match: {...input.match, urlMatch: 'prefix'},
      url: 'https://api.test/itemsExtra',
      expected: true,
    },
    {
      name: 'prefix subpath',
      match: {...input.match, urlMatch: 'prefix'},
      url: 'https://api.test/items/1',
      expected: true,
    },
    {
      name: 'prefix origin boundary',
      match: {...input.match, urlMatch: 'prefix'},
      url: 'https://api.test.evil/items',
      expected: false,
    },
    {
      name: 'prefix scheme boundary',
      match: {...input.match, urlMatch: 'prefix'},
      url: 'http://api.test/items',
      expected: false,
    },
    {
      name: 'prefix port boundary',
      match: {...input.match, urlMatch: 'prefix'},
      url: 'https://api.test:8443/items',
      expected: false,
    },
    {
      name: 'query order',
      match: {url: 'https://api.test/items?a=1&b=2'},
      url: 'https://api.test/items?b=2&a=1',
      expected: false,
    },
    {
      name: 'request fragment',
      url: 'https://api.test/items#ignored',
      expected: true,
    },
    {
      name: 'encoded slash is not decoded',
      match: {url: 'https://api.test/items%2F1'},
      url: 'https://api.test/items/1',
      expected: false,
    },
    {
      name: 'percent encoding is preserved',
      match: {url: 'https://api.test/items%252F1'},
      url: 'https://api.test/items%252F1',
      expected: true,
    },
    {name: 'non-http request', url: 'data:text/plain,items', expected: false},
    {name: 'malformed request URL', url: 'invalid', expected: false},
    {name: 'document request', resourceType: 'Document', expected: false},
    {name: 'XHR default', resourceType: 'XHR', expected: true},
    {
      name: 'fetch restriction',
      match: {...input.match, resourceType: 'fetch'},
      resourceType: 'XHR',
      expected: false,
    },
    {
      name: 'fetch match',
      match: {...input.match, resourceType: 'fetch'},
      expected: true,
    },
    {
      name: 'xhr restriction',
      match: {...input.match, resourceType: 'xhr'},
      expected: false,
    },
    {
      name: 'xhr match',
      match: {...input.match, resourceType: 'xhr'},
      resourceType: 'XHR',
      expected: true,
    },
    {
      name: 'method mismatch',
      match: {...input.match, method: 'post'},
      expected: false,
    },
    {
      name: 'method match',
      match: {...input.match, method: 'post'},
      method: 'POST',
      expected: true,
    },
  ];
  for (const {name, match, url, method, resourceType, expected} of matches) {
    it(`matches ${name} using AND conditions`, () => {
      const rule = normalizeNetworkOverride({
        ...input,
        match: match ?? input.match,
      });
      assert.strictEqual(
        matchesNetworkOverride(rule, {
          ...request,
          resourceType: resourceType ?? request.resourceType,
          request: {
            ...request.request,
            url: url ?? request.request.url,
            method: method ?? request.request.method,
          },
        }),
        expected,
      );
    });
  }

  it('accepts inclusive body, delay, priority and status boundaries', () => {
    for (const priority of [-1000, 1000]) {
      for (const bodyEncoding of ['utf8', 'base64']) {
        const action: NetworkOverrideInput['action'] =
          bodyEncoding === 'utf8'
            ? {type: 'fulfill', status: 599, body: 'a'.repeat(1048576)}
            : {
                type: 'fulfill',
                status: 200,
                bodyEncoding: 'base64',
                body: Buffer.alloc(1048576).toString('base64'),
              };
        const rule = normalizeNetworkOverride({
          ...input,
          priority,
          delayMs: 60000,
          action,
        });
        assert.strictEqual(rule.priority, priority);
        assert.strictEqual(rule.delayMs, 60000);
        const payload = buildFulfillResponse(rule, 'GET');
        assert.strictEqual(
          Buffer.from(payload.body ?? '', 'base64').length,
          1048576,
        );
      }
    }
  });

  it('defaults fail reason and accepts every supported network error', () => {
    assert.deepStrictEqual(
      normalizeNetworkOverride({...input, action: {type: 'fail'}}).action,
      {type: 'fail', errorReason: 'Failed'},
    );
    const reasons: Array<
      | 'Failed'
      | 'Aborted'
      | 'TimedOut'
      | 'ConnectionRefused'
      | 'InternetDisconnected'
    > = [
      'Failed',
      'Aborted',
      'TimedOut',
      'ConnectionRefused',
      'InternetDisconnected',
    ];
    for (const errorReason of reasons) {
      assert.deepStrictEqual(
        normalizeNetworkOverride({
          ...input,
          action: {type: 'fail', errorReason},
        }).action,
        {type: 'fail', errorReason},
      );
    }
  });

  it('builds the exact 503 response with custom headers and JSON body', () => {
    const rule = normalizeNetworkOverride({
      ...input,
      action: {
        type: 'fulfill',
        status: 503,
        headers: {
          'X-Test': 'Custom',
          'Content-Type': 'application/problem+json',
          'Cache-Control': 'max-age=60',
        },
        body: '{"error":"test"}',
      },
    });
    assert.deepStrictEqual(buildFulfillResponse(rule, 'GET'), {
      responseCode: 503,
      responseHeaders: [
        {name: 'x-test', value: 'Custom'},
        {name: 'content-type', value: 'application/problem+json'},
        {name: 'cache-control', value: 'max-age=60'},
        {name: 'content-length', value: '16'},
      ],
      body: 'eyJlcnJvciI6InRlc3QifQ==',
    });
  });

  it('encodes UTF-8 bytes and calculates their byte length', () => {
    const rule = normalizeNetworkOverride({
      ...input,
      action: {type: 'fulfill', body: 'я'},
    });
    const payload = buildFulfillResponse(rule, 'GET');
    assert.strictEqual(payload.body, Buffer.from('я').toString('base64'));
    assert.deepStrictEqual(payload.responseHeaders, [
      {name: 'content-type', value: 'application/json; charset=utf-8'},
      {name: 'cache-control', value: 'no-store'},
      {name: 'content-length', value: '2'},
    ]);
  });

  for (const body of ['', 'AP+A']) {
    it(`preserves canonical binary base64 ${JSON.stringify(body)}`, () => {
      const rule = normalizeNetworkOverride({
        ...input,
        action: {type: 'fulfill', bodyEncoding: 'base64', body},
      });
      assert.deepStrictEqual(buildFulfillResponse(rule, 'GET'), {
        responseCode: 200,
        responseHeaders: [
          {name: 'content-type', value: 'application/json; charset=utf-8'},
          {name: 'cache-control', value: 'no-store'},
          {name: 'content-length', value: body === '' ? '0' : '3'},
        ],
        body,
      });
    });
  }

  for (const status of [204, 205, 304]) {
    it(`omits wire body and content length for status ${status}`, () => {
      const rule = normalizeNetworkOverride({
        ...input,
        action: {type: 'fulfill', status},
      });
      assert.deepStrictEqual(buildFulfillResponse(rule, 'GET'), {
        responseCode: status,
        responseHeaders: [
          {name: 'content-type', value: 'application/json; charset=utf-8'},
          {name: 'cache-control', value: 'no-store'},
        ],
      });
    });
  }

  it('omits wire body and content length for actual HEAD with unspecified matcher method', () => {
    const rule = normalizeNetworkOverride({
      ...input,
      action: {type: 'fulfill', body: 'omitted'},
    });
    assert.deepStrictEqual(buildFulfillResponse(rule, 'HEAD'), {
      responseCode: 200,
      responseHeaders: [
        {name: 'content-type', value: 'application/json; charset=utf-8'},
        {name: 'cache-control', value: 'no-store'},
      ],
    });
  });

  it('accepts an empty body for an explicit HEAD matcher', () => {
    const rule = normalizeNetworkOverride({
      ...input,
      match: {...input.match, method: 'HEAD'},
    });
    assert.strictEqual(
      matchesNetworkOverride(rule, {
        ...request,
        request: {...request.request, method: 'HEAD'},
      }),
      true,
    );
    assert.strictEqual(buildFulfillResponse(rule, 'HEAD').body, undefined);
  });

  for (const action of actions.filter(action => action.type !== 'fulfill')) {
    it(`refuses to build a fulfill payload for ${action.type}`, () => {
      assert.throws(() =>
        buildFulfillResponse(
          normalizeNetworkOverride({...input, action}),
          'GET',
        ),
      );
    });
  }

  it('preserves cleanup diagnostics in the existing error message renderer', () => {
    const error = new NetworkOverrideCleanupError(
      'Could not cancel requests',
      'cleanup_failed',
      2,
    );
    assert.strictEqual(error.interceptionState, 'cleanup_failed');
    assert.strictEqual(error.uncertainRequestCount, 2);
    assert.match(error.message, /Could not cancel requests/);
    assert.match(error.message, /cleanup_failed/);
    assert.match(error.message, /uncertainRequestCount: 2/);
  });
});
