/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {SlimMcpResponse} from '../src/SlimMcpResponse.js';
import {markToolError} from '../src/utils/errorHandling.js';

import {
  createMockMcpContext,
  createMockMcpPage,
  createMockPuppeteerTarget,
  createMockServerConfig,
} from './mocks.js';

describe('SlimMcpResponse', () => {
  it('keeps createdPage metadata alongside the existing structured text', async () => {
    const response = new SlimMcpResponse(createMockServerConfig());
    response.appendResponseLine('Navigation complete');
    response.setCreatedPage(
      createMockMcpPage({
        id: 7,
        target: createMockPuppeteerTarget({targetId: 'target-A'}),
      }),
    );

    const {content, structuredContent} = await response.handle(
      createMockMcpContext(),
    );

    assert.deepEqual(content, [{type: 'text', text: 'Navigation complete'}]);
    assert.deepEqual(structuredContent, {
      type: 'text',
      text: 'Navigation complete',
      createdPage: {id: 7, targetId: 'target-A'},
    });
  });

  it('preserves response lines when there is no error', async () => {
    const response = new SlimMcpResponse(createMockServerConfig());
    response.appendResponseLine('Navigation complete');

    const {content} = await response.handle(createMockMcpContext());

    assert.strictEqual(content[0].type, 'text');
    assert.strictEqual(content[0].text, 'Navigation complete');
  });

  it('preserves the original type and confirmed code without repeated prefixes', async () => {
    const response = new SlimMcpResponse(createMockServerConfig());
    response.setError(
      markToolError(
        new TypeError('outer', {cause: new Error('inner')}),
        'WAIT_TIMEOUT',
      ),
    );
    const {content, structuredContent} = await response.handle(
      createMockMcpContext(),
    );
    assert.deepEqual(content, [
      {type: 'text', text: 'TypeError: outer\nCause: Error: inner'},
    ]);
    assert.equal(Reflect.get(structuredContent, 'errorCode'), 'WAIT_TIMEOUT');
    assert.equal(
      Reflect.get(structuredContent, 'errorMessage'),
      'TypeError: outer\nCause: Error: inner',
    );
  });

  it('includes stored errors in the response text', async () => {
    const response = new SlimMcpResponse(createMockServerConfig());
    response.appendResponseLine('Navigation started');
    response.setError(new Error('Navigation failed'));

    const {content} = await response.handle(createMockMcpContext());

    assert.strictEqual(content[0].type, 'text');
    assert.strictEqual(
      content[0].text,
      'Navigation started\nError: Navigation failed',
    );
  });
});
