/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {on} from 'node:events';
import {createInterface} from 'node:readline';
import {PassThrough} from 'node:stream';
import {describe, it} from 'node:test';

import sinon from 'sinon';

import {BUILD_INFO, type BuildInfo} from '../src/buildInfo.js';
import {McpServer} from '../src/index.js';
import {
  createServerRuntimeInfo,
  registerServerVersionTool,
} from '../src/serverInfo.js';
import {
  McpServer as SdkMcpServer,
  StdioServerTransport,
} from '../src/third_party/index.js';

import {createMockBrowserManager, createMockServerConfig} from './mocks.js';

async function connect(server: SdkMcpServer) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = createInterface({input: output});
  await server.connect(new StdioServerTransport(input, output));
  async function request(id: number, method: string, params: object) {
    const messages = on(lines, 'line');
    try {
      input.write(`${JSON.stringify({jsonrpc: '2.0', id, method, params})}\n`);
      for await (const [line] of messages) {
        const message = JSON.parse(line);
        if (message.id === id) {
          return message;
        }
      }
      throw new Error('MCP connection closed before response');
    } finally {
      await messages.return?.();
    }
  }
  const initialize = await request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: {name: 'server-info-test', version: '1'},
  });
  input.write(
    `${JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}\n`,
  );
  return {request, initialize};
}

describe('server identity', () => {
  for (const mode of ['regular', 'slim', 'categories disabled']) {
    it(`exposes immutable version without a browser in ${mode} mode`, async () => {
      const browserManager = createMockBrowserManager();
      await using server = await McpServer.from(
        createMockServerConfig({
          usageStatistics: false,
          allowUnrestrictedPaths: true,
          slim: mode === 'slim',
          ...(mode === 'categories disabled'
            ? {
                categoryInput: false,
                categoryNavigation: false,
                categoryEmulation: false,
                categoryPerformance: false,
                categoryNetwork: false,
                categoryDebugging: false,
                categoryMemory: false,
                categoryExtensions: false,
                categoryExperimentalThirdParty: false,
                categoryExperimentalWebmcp: false,
                categoryPwa: false,
              }
            : {}),
        }),
        {browserManager},
      );
      const {request, initialize} = await connect(server.server);
      assert.equal(
        initialize.result.serverInfo.version,
        BUILD_INFO.pluginVersion ?? BUILD_INFO.upstreamVersion,
      );
      const list = await request(2, 'tools/list', {});
      const tool = list.result.tools.find(
        (tool: {name: string}) => tool.name === 'get_server_version',
      );
      assert.ok(tool, 'get_server_version must always be registered');
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.deepStrictEqual(tool.inputSchema.properties, {});
      assert.equal(tool.inputSchema.additionalProperties, false);
      const first = await request(3, 'tools/call', {
        name: 'get_server_version',
        arguments: {},
      });
      assert.equal(first.result.isError, undefined);
      const info = first.result.structuredContent;
      assert.deepStrictEqual(JSON.parse(first.result.content[0].text), info);
      assert.deepStrictEqual(Object.keys(info).sort(), [
        'buildKind',
        'nodeVersion',
        'pid',
        'pluginVersion',
        'sourceCommit',
        'startedAt',
        'upstreamVersion',
      ]);
      assert.deepStrictEqual(info, {
        ...BUILD_INFO,
        pid: process.pid,
        startedAt: info.startedAt,
        nodeVersion: process.version,
      });
      assert.equal(new Date(info.startedAt).toISOString(), info.startedAt);
      const second = await request(4, 'tools/call', {
        name: 'get_server_version',
        arguments: {},
      });
      assert.deepStrictEqual(second.result, first.result);
      const invalid = await request(5, 'tools/call', {
        name: 'get_server_version',
        arguments: {unexpected: true},
      });
      assert.ok(invalid.error || invalid.result?.isError);
      sinon.assert.notCalled(browserManager.ensureBrowser);
    });
  }

  it('copies and freezes release identity before later source changes', async () => {
    const build: BuildInfo = {
      upstreamVersion: '1.11.0',
      pluginVersion: '1.11.0-y.abcdef0',
      sourceCommit: 'abcdef0123456789abcdef0123456789abcdef01',
      buildKind: 'release',
    };
    const info = createServerRuntimeInfo(build);
    assert.ok(Object.isFrozen(info));
    build.pluginVersion = 'changed';
    build.sourceCommit = null;
    const server = new SdkMcpServer({
      name: 'release-test',
      version: info.pluginVersion ?? info.upstreamVersion,
    });
    try {
      registerServerVersionTool(server, info);
      const {request, initialize} = await connect(server);
      assert.equal(initialize.result.serverInfo.version, '1.11.0-y.abcdef0');
      const result = await request(2, 'tools/call', {
        name: 'get_server_version',
        arguments: {},
      });
      assert.equal(
        result.result.structuredContent.pluginVersion,
        '1.11.0-y.abcdef0',
      );
      assert.equal(
        result.result.structuredContent.sourceCommit,
        'abcdef0123456789abcdef0123456789abcdef01',
      );
      assert.deepStrictEqual(JSON.parse(result.result.content[0].text), info);
    } finally {
      await server.close();
    }
  });
});
