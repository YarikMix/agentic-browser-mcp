// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {Client, InMemoryTransport} from '@modelcontextprotocol/client';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {afterEach, describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';
import sinon from 'sinon';

import {ensureAgentChrome} from '../src/agentChrome/startup.mjs';
import {BrowserManager} from '../src/BrowserManager.js';
import {getOffByDefaultCategories} from '../src/config/category-options.js';
import {ConfigLocator} from '../src/config/ConfigLocator.js';
import {ConfigParser} from '../src/config/ConfigParser.js';
import {ConfigWatcher} from '../src/config/ConfigWatcher.js';
import {mcpOptions, type ParsedArguments} from '../src/config/mcp-options.js';
import {getIssueDescription} from '../src/devtools/issueDescriptions.js';
import {McpServer} from '../src/index.js';
import {McpContext} from '../src/McpContext.js';
import type {CookieDeletion} from '../src/network/Cookies.js';
import {OwnershipStore} from '../src/ownership/OwnershipStore.js';
import {TabSession} from '../src/ownership/TabSession.js';
import {ClearcutLogger} from '../src/telemetry/ClearcutLogger.js';
import {
  CdpScreenRecording,
  puppeteer,
  type Protocol,
} from '../src/third_party/browser.js';
import {
  StdioServerTransport,
  McpServer as SdkMcpServer,
  zod,
} from '../src/third_party/index.js';
import {ToolHandler} from '../src/ToolHandler.js';
import {ToolCategory} from '../src/tools/categories.js';
import type {ToolDefinition} from '../src/tools/ToolDefinition.js';
import {formatValidationIssue} from '../src/utils/errorHandling.js';
import {saveLogsToFile} from '../src/utils/logger.js';
import {zodTransform} from '../src/utils/zod.js';

import {
  createMockDialog,
  createMockMcpPage,
  createMockMcpContext,
  createMockPuppeteerBrowser,
  createMockPuppeteerConnection,
  createMockPuppeteerPage,
  createMockPuppeteerTarget,
  createMockCDPSession,
  createMockServerConfig,
} from './mocks.js';
import {createTempFile, createTempDir, settle} from './utils.js';

describe('McpServer', () => {
  const servers: McpServer[] = [];
  const clients = new Map<McpServer, Client>();
  afterEach(async () => {
    await Promise.allSettled(servers.splice(0).map(server => server.close()));
    await Promise.allSettled(
      [...clients.values()].map(client => client.close()),
    );
    clients.clear();
    ClearcutLogger.resetForTesting();
  });

  function createConfigParser(argv: string[] = []) {
    const locator = new ConfigLocator();
    sinon.stub(locator, 'locate').returns(undefined);
    return new ConfigParser(
      '1.0.0',
      ['node', 'script.js', ...argv],
      {
        CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true',
      },
      false,
      locator,
    );
  }

  function parseConfig(argv: string[] = []) {
    return createConfigParser(argv).parseConfig();
  }

  async function createTestServer(
    extraArgs: string[] = [],
    {mockContext = true}: {mockContext?: boolean} = {},
  ) {
    const browserManager = sinon.createStubInstance(BrowserManager);
    const browser = createMockPuppeteerBrowser();
    browserManager.ensureBrowser.resolves(browser);
    browserManager.getTabOwnershipBrowserId.returns('browser');

    const context = createMockMcpContext();
    context.ensureBrowser.resolves(browser);
    context.getPages.returns([]);
    if (mockContext) {
      sinon.stub(McpContext, 'create').returns(context);
    }

    const configParser = createConfigParser(extraArgs);
    const config = configParser.parseConfig();
    const server = await McpServer.from(config, {browserManager});
    servers.push(server);
    return {server, browserManager, context, config, configParser};
  }

  async function connectClient(server: McpServer): Promise<Client> {
    const connected = clients.get(server);
    if (connected) {
      return connected;
    }
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({name: 'test', version: '1.0.0'});
    await client.connect(clientTransport);
    clients.set(server, client);
    return client;
  }

  async function listServerTools(server: McpServer) {
    const client = await connectClient(server);
    const {tools} = await client.listTools();
    return tools;
  }

  async function listServerToolNames(server: McpServer): Promise<string[]> {
    const tools = await listServerTools(server);
    return tools.map(tool => tool.name);
  }

  it('loads issue descriptions on the first tool call instead of startup', async () => {
    const {server} = await createTestServer();

    assert.strictEqual(
      getIssueDescription('bounceTrackingMitigations.md'),
      null,
    );

    await server.callTool('list_pages', {});

    assert.ok(getIssueDescription('bounceTrackingMitigations.md'));
    await server.close();
  });

  it('creates the context on the first tool call with the navigation limit', async () => {
    const context = createMockMcpContext();
    context.ensureBrowser.resolves(createMockPuppeteerBrowser());
    context.getPages.returns([]);
    const createContext = sinon.stub(McpContext, 'create').returns(context);
    const {server, browserManager, config} = await createTestServer(
      ['--maxNavigationSaved=5'],
      {mockContext: false},
    );

    sinon.assert.notCalled(createContext);
    await server.callTool('list_pages', {});

    sinon.assert.calledOnceWithExactly(
      createContext,
      sinon.match.any,
      sinon.match({config: sinon.match.same(config)}),
    );
    assert.strictEqual(config.resolved.maxNavigationSaved, 5);
    sinon.assert.notCalled(browserManager.ensureBrowser);
    await server.close();
  });

  it('applies roots updates and config reloads received while idle when the first tool call creates the context', async () => {
    const context = createMockMcpContext();
    context.ensureBrowser.resolves(createMockPuppeteerBrowser());
    context.getPages.returns([]);
    const createContext = sinon.stub(McpContext, 'create').returns(context);
    const {server, config} = await createTestServer([], {mockContext: false});

    const initialClientRoot = 'file:///tmp/initial-client-root';
    const updatedClientRoot = 'file:///tmp/updated-client-root';
    let currentClientRoot = initialClientRoot;
    const rootsListed = Promise.withResolvers<void>();
    let listCount = 0;

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client(
      {name: 'test', version: '1.0.0'},
      {capabilities: {roots: {listChanged: true}}},
    );
    client.setRequestHandler('roots/list', () => {
      listCount++;
      if (listCount === 2) {
        rootsListed.resolve();
      }
      return {roots: [{uri: currentClientRoot, name: 'client-root'}]};
    });
    await client.connect(clientTransport);

    try {
      currentClientRoot = updatedClientRoot;
      await client.notification({method: 'notifications/roots/list_changed'});
      await rootsListed.promise;

      const reloadedRootPath = path.resolve('/tmp/reloaded-workspace');
      await server.applyConfig(
        parseConfig([
          '--no-performance-crux',
          `--filesystemRoot=${reloadedRootPath}`,
        ]),
      );

      sinon.assert.notCalled(createContext);
      sinon.assert.notCalled(context.setRoots);
      sinon.assert.notCalled(context.onConfigChanged);

      const result = await server.callTool('list_pages', {});

      assert.strictEqual(result.isError, undefined);
      sinon.assert.calledOnceWithExactly(
        createContext,
        sinon.match.any,
        sinon.match({config: sinon.match.same(config)}),
      );
      assert.strictEqual(config.resolved.performanceCrux, false);
      sinon.assert.calledOnceWithExactly(context.setRoots, [
        {
          uri: pathToFileURL(reloadedRootPath).href,
          name: 'reloaded-workspace',
        },
        {
          uri: updatedClientRoot,
          name: 'client-root',
        },
      ]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('creates a single context when two tool calls start concurrently', async () => {
    const context = createMockMcpContext();
    context.ensureBrowser.resolves(createMockPuppeteerBrowser());
    context.getPages.returns([]);
    let contextsCreated = 0;
    const createContext = sinon.stub(McpContext, 'create').callsFake(() => {
      contextsCreated++;
      return context;
    });
    const {server, config} = await createTestServer([], {mockContext: false});

    const [firstResult, secondResult] = await Promise.all([
      server.callTool('list_pages', {}),
      server.callTool('list_pages', {}),
    ]);

    assert.strictEqual(firstResult.isError, undefined);
    assert.strictEqual(secondResult.isError, undefined);
    assert.equal(contextsCreated, 1);
    sinon.assert.calledOnceWithExactly(
      createContext,
      sinon.match.any,
      sinon.match({config: sinon.match.same(config)}),
    );
    await server.close();
  });

  it('closes without creating or disposing a context when no tool ran', async () => {
    const context = createMockMcpContext();
    const createContext = sinon.stub(McpContext, 'create').returns(context);
    const {server} = await createTestServer([], {mockContext: false});

    await server.close();

    sinon.assert.notCalled(createContext);
    sinon.assert.notCalled(context.dispose);
  });

  it('rejects tool calls after close without creating a context', async () => {
    const context = createMockMcpContext();
    const createContext = sinon.stub(McpContext, 'create').returns(context);
    const {server} = await createTestServer([], {mockContext: false});

    await server.close();

    const result = await server.callTool('list_pages', {});
    assert.equal(result.isError, true);
    assert.deepStrictEqual(result.content, [
      {type: 'text', text: 'Error: MCP server is closed'},
    ]);
    sinon.assert.notCalled(createContext);
    sinon.assert.notCalled(context.dispose);
  });

  it('disposes a context created while the server is closing and rejects the call', async () => {
    const context = createMockMcpContext();
    const createContext = sinon.stub(McpContext, 'create').returns(context);
    const {server, config} = await createTestServer([], {mockContext: false});

    const callPromise = server.callTool('list_pages', {});
    // Let #getContext() finish awaiting #initialRoots and start import().
    await Promise.resolve();
    const closePromise = server.close();

    const result = await callPromise;
    assert.equal(result.isError, true);
    assert.deepStrictEqual(result.content, [
      {type: 'text', text: 'Error: MCP server is closed'},
    ]);
    await closePromise;
    sinon.assert.calledOnceWithExactly(
      createContext,
      sinon.match.any,
      sinon.match({config: sinon.match.same(config)}),
    );
    sinon.assert.calledOnceWithExactly(context.dispose);
  });

  for (const forged of [false, true]) {
    it(`list_pages preserves only verified native startup diagnostics (forged=${forged})`, async () => {
      sinon.stub(os, 'platform').returns('darwin');
      const connect = sinon.stub(puppeteer, 'connect');
      const config = parseConfig(['--browserUrl=http://127.0.0.1:9333']);
      const manager = new BrowserManager(config, {
        nativeTransport: 'omp-stdio',
        ensureAgentChrome: async options => {
          if (forged) {
            throw new Error('AGENT_CHROME_TIMEOUT');
          }
          return await ensureAgentChrome({...options, deadline: 0});
        },
      });
      const context = createMockMcpContext();
      sinon.stub(McpContext, 'create').callsFake((_logger, options) => {
        context.ensureBrowser.callsFake(async (deadline, signal) => {
          return await options.getBrowser(deadline, signal);
        });
        return context;
      });
      const server = await McpServer.from(config, {browserManager: manager});
      servers.push(server);
      const result = await server.callTool('list_pages', {});
      assert.equal(result.isError, true);
      const text = JSON.stringify(result);
      assert.match(text, /connection/);
      if (forged) {
        assert.match(text, /Error: AGENT_CHROME_TIMEOUT/);
        assert.equal(
          Reflect.get(result.structuredContent ?? {}, 'errorCode'),
          undefined,
        );
      } else {
        assert.match(text, /Error: AGENT_CHROME_TIMEOUT/);
        assert.doesNotMatch(
          text,
          /PRIVATE|Users|devtools\/browser|untrusted message withheld/,
        );
      }
      sinon.assert.notCalled(connect);
    });
  }

  for (const phase of ['inspection', 'handshake']) {
    it(`cancels a pending reconnect during ${phase} before shutdown cleanup finishes`, async () => {
      sinon.stub(os, 'platform').returns('darwin');
      const inspected = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const cleaning = Promise.withResolvers<void>();
      const finishCleanup = Promise.withResolvers<void>();
      const browser = createMockPuppeteerBrowser();
      const lateBrowser = createMockPuppeteerBrowser();
      const connect = sinon.stub(puppeteer, 'connect').resolves(browser);
      let commands = 0;
      const config = parseConfig(['--browserUrl=http://127.0.0.1:9333']);
      const manager = new BrowserManager(config, {
        nativeTransport: 'omp-stdio',
        ensureAgentChrome: async ({isAborted}) => {
          if (connect.called) {
            if (phase === 'inspection') {
              inspected.resolve();
              await resume.promise;
            }
            if (isAborted?.()) {
              throw new Error('AGENT_CHROME_CANCELLED');
            }
            commands++;
          }
          return 'ws://127.0.0.1:9333/devtools/browser/PRIVATE_VERIFIED_WS';
        },
      });
      connect.onSecondCall().callsFake(async () => {
        inspected.resolve();
        await resume.promise;
        return lateBrowser;
      });
      const context = createMockMcpContext();
      context.getPages.returns([]);
      sinon.stub(McpContext, 'create').callsFake((_logger, options) => {
        context.ensureBrowser.callsFake(async (deadline, signal) => {
          return await options.getBrowser(deadline, signal);
        });
        return context;
      });
      context.releaseScreencasts.callsFake(async () => {
        cleaning.resolve();
        await finishCleanup.promise;
      });
      const server = await McpServer.from(config, {browserManager: manager});
      servers.push(server);
      await server.callTool('list_pages');
      browser.emit('disconnected', undefined);
      const controller = new AbortController();
      const pending = server.callTool(
        'list_pages',
        {},
        {signal: controller.signal},
      );
      await inspected.promise;
      const closing = server.close();
      try {
        await cleaning.promise;
        assert.equal(controller.signal.aborted, false);
        resume.resolve();
        assert.equal((await pending).isError, true);
        assert.equal(commands, phase === 'inspection' ? 0 : 1);
        assert.equal(connect.callCount, phase === 'inspection' ? 1 : 2);
        if (phase === 'handshake') {
          sinon.assert.calledOnce(lateBrowser.disconnect);
        }
      } finally {
        resume.resolve();
        finishCleanup.resolve();
        await pending;
        await closing;
      }
    });
  }

  it('keeps the cached live browser connected until shutdown cleanup finishes', async () => {
    const browser = createMockPuppeteerBrowser();
    sinon.stub(puppeteer, 'connect').resolves(browser);
    const config = parseConfig(['--browserUrl=http://127.0.0.1:9334']);
    const manager = new BrowserManager(config);
    const context = createMockMcpContext();
    const cleaning = Promise.withResolvers<void>();
    const finishCleanup = Promise.withResolvers<void>();
    context.getPages.returns([]);
    sinon.stub(McpContext, 'create').callsFake((_logger, options) => {
      context.ensureBrowser.callsFake(async (deadline, signal) => {
        return await options.getBrowser(deadline, signal);
      });
      return context;
    });
    context.releaseScreencasts.callsFake(async () => {
      cleaning.resolve();
      await finishCleanup.promise;
    });
    const server = await McpServer.from(config, {browserManager: manager});
    servers.push(server);
    await server.callTool('list_pages');
    const closing = server.close();
    try {
      await cleaning.promise;
      sinon.assert.notCalled(browser.disconnect);
      assert.equal(browser.connected, true);
    } finally {
      finishCleanup.resolve();
      await closing;
    }
    sinon.assert.calledOnce(browser.disconnect);
  });

  it('retries creating the context when a previous creation threw', async () => {
    const context = createMockMcpContext();
    context.ensureBrowser.resolves(createMockPuppeteerBrowser());
    context.getPages.returns([]);
    const createContext = sinon
      .stub(McpContext, 'create')
      .onFirstCall()
      .throws(new Error('context init failed'))
      .onSecondCall()
      .returns(context);
    const {server, config} = await createTestServer([], {mockContext: false});

    const failed = await server.callTool('list_pages', {});
    assert.equal(failed.isError, true);
    assert.deepStrictEqual(failed.content, [
      {type: 'text', text: 'Error: context init failed'},
    ]);
    const result = await server.callTool('list_pages', {});

    assert.strictEqual(result.isError, undefined);
    sinon.assert.calledTwice(createContext);
    sinon.assert.calledWithExactly(
      createContext.firstCall,
      sinon.match.any,
      sinon.match({config: sinon.match.same(config)}),
    );
    sinon.assert.calledWithExactly(
      createContext.secondCall,
      sinon.match.any,
      sinon.match({config: sinon.match.same(config)}),
    );
    await server.close();
  });

  describe('callTool', () => {
    it('forwards the MCP request signal through the dispatcher', async () => {
      const started = Promise.withResolvers<AbortSignal>();
      const aborted = Promise.withResolvers<void>();
      const handle = sinon
        .stub(ToolHandler.prototype, 'handle')
        .callsFake(async (_args, options) => {
          const signal = options?.signal;
          assert.ok(signal);
          signal.addEventListener('abort', () => aborted.resolve(), {
            once: true,
          });
          started.resolve(signal);
          await aborted.promise;
          signal.throwIfAborted();
          return {content: []};
        });
      const {server} = await createTestServer();
      const client = await connectClient(server);
      try {
        const controller = new AbortController();
        const pending = client.callTool(
          {name: 'list_pages', arguments: {}},
          {signal: controller.signal},
        );
        const signal = await started.promise;
        sinon.assert.calledOnceWithExactly(handle, {}, {viaMcp: true, signal});
        assert.strictEqual(signal.aborted, false);
        controller.abort();
        await assert.rejects(pending);
        await aborted.promise;
        assert.strictEqual(signal.aborted, true);
      } finally {
        await client.close();
        await server.close();
      }
    });

    it('forwards the signal of a direct call to the tool handler', async () => {
      const handle = sinon
        .stub(ToolHandler.prototype, 'handle')
        .resolves({content: []});
      const {server} = await createTestServer();
      const {signal} = new AbortController();

      await server.callTool('list_pages', {}, {signal});

      sinon.assert.calledOnceWithExactly(
        handle,
        {},
        sinon.match({signal: sinon.match.same(signal)}),
      );
      await server.close();
    });

    it('returns an error for unknown tool names', async () => {
      const {server, browserManager} = await createTestServer();

      const result = await server.callTool('unknown_tool');

      assert.strictEqual(result.isError, true);
      assert.deepStrictEqual(result.content, [
        {
          type: 'text',
          text: 'Tool unknown_tool not found',
        },
      ]);
      sinon.assert.notCalled(browserManager.ensureBrowser);
    });

    it('returns a validation error when arguments fail Zod schema validation', async () => {
      const {server, browserManager} = await createTestServer();

      const result = await server.callTool('navigate_page', {url: 123});

      assert.strictEqual(result.isError, true);
      assert.strictEqual(result.content.length, 1);
      const firstBlock = result.content[0];
      assert.strictEqual(firstBlock.type, 'text');
      assert.match(
        firstBlock.text,
        /^Error: Input validation error: Invalid arguments for tool navigate_page:/,
      );
      assert.ok(result.structuredContent);
      const navigationLine = JSON.stringify({
        navigationDiagnostic: Reflect.get(
          result.structuredContent,
          'navigationDiagnostic',
        ),
      });
      assert.equal(firstBlock.text.split(navigationLine).length, 2);
      sinon.assert.notCalled(browserManager.ensureBrowser);
    });

    it('keeps a validation refusal and minimal click evidence through the server', async () => {
      const {server, browserManager} = await createTestServer();
      const result = await server.callTool('click', {uid: 123});
      assert.equal(result.isError, true);
      assert.ok(result.structuredContent);
      assert.deepEqual(
        Reflect.get(result.structuredContent, 'clickDiagnostic'),
        {stage: 'validation', dispatch: 'not-sent', delivery: 'unknown'},
      );
      const first = result.content[0];
      assert.ok(first.type === 'text');
      assert.match(first.text, /^Error: Input validation error:/);
      assert.equal(first.text.split('{"clickDiagnostic":').length, 2);
      sinon.assert.notCalled(browserManager.ensureBrowser);
    });

    it('preserves each validation rule, path and own diagnostic without the parent error', () => {
      const cause = new TypeError('validation inner', {
        cause: new Error('last-cause'),
      });
      const input = zod.object({
        count: zod.number().positive(),
        note: zod.string().refine(() => false, {
          message: 'note rejected',
          params: {diagnostic: cause},
        }),
      });
      const schema = zod.object({
        value: zod
          .unknown()
          .transform(zodTransform(value => input.parse(value))),
      });
      const parsed = schema.safeParse({value: {count: 0, note: 'value'}});
      if (parsed.success) {
        assert.fail('Invalid input must fail validation');
      }
      const message = parsed.error.issues.map(formatValidationIssue).join('\n');
      assert.match(message, /\/value\/count: custom: too_small:/);
      assert.match(
        message,
        /\/value\/note: custom: note rejected\nCause: TypeError: validation inner\nCause: Error: last-cause/,
      );
      assert.doesNotMatch(message, /ZodError:|\[message unavailable\]/);
    });

    it('returns a validation error when transform validation fails', async () => {
      const {server, browserManager} = await createTestServer();
      const cases: Array<[Record<string, unknown>, RegExp]> = [
        [
          {pageId: 1, geolocation: '0x0'},
          /geolocation: custom: [\s\S]*Invalid geolocation "0x0"\. Expected '<latitude>,<longitude>'/,
        ],
        [
          {pageId: 1, geolocation: 'abc,11.5'},
          /geolocation[\s\S]*latitude[\s\S]*invalid_format: Expected a number/,
        ],
        [{pageId: 1, viewport: '0x0'}, /viewport[\s\S]*width[\s\S]*too_small/],
        [
          {pageId: 1, viewport: '1280.5x720'},
          /viewport[\s\S]*width[\s\S]*invalid_format: Expected an integer/,
        ],
        [
          {pageId: 1, viewport: '1280x720,bogus'},
          /viewport: custom: .*invalid_value/,
        ],
        [
          {pageId: 1, extraHttpHeaders: 'notjson'},
          /extraHttpHeaders: custom: [\s\S]*Invalid JSON for headers/,
        ],
      ];

      for (const [args, expectedPattern] of cases) {
        const result = await server.callTool('emulate', args);

        assert.strictEqual(result.isError, true);
        assert.strictEqual(result.content.length, 1);
        const firstBlock = result.content[0];
        assert.strictEqual(firstBlock.type, 'text');
        assert.match(
          firstBlock.text,
          /^Error: Input validation error: Invalid arguments for tool emulate:/,
        );
        assert.match(firstBlock.text, expectedPattern);
      }
      sinon.assert.notCalled(browserManager.ensureBrowser);
    });

    it('executes the tool handler when arguments are valid', async () => {
      const {server, context} = await createTestServer();

      const result = await server.callTool('list_pages', {});

      assert.strictEqual(result.isError, undefined);
      sinon.assert.calledOnce(context.ensureBrowser);
      sinon.assert.calledOnce(context.createPagesSnapshot);
    });

    it('does not launch or connect a browser for browserless tools', async () => {
      const {server, browserManager} = await createTestServer(
        [
          '--memoryDebugging',
          `--filesystemRoot=${path.resolve('tests/fixtures')}`,
        ],
        {mockContext: false},
      );

      const result = await server.callTool('get_heapsnapshot_summary', {
        filePath: path.resolve('tests/fixtures/heap-1.heapsnapshot'),
      });

      assert.strictEqual(result.isError, undefined);
      assert.strictEqual(result.content[0].type, 'text');
      assert.match(result.content[0].text, /## Heap Snapshot Data/);
      sinon.assert.notCalled(browserManager.ensureBrowser);
      await server.close();
    });
  });

  describe('cookie registration', () => {
    for (const pageIdRouting of [false, true]) {
      it(`registers strict cookie schemas with routing=${pageIdRouting}`, async () => {
        const register = sinon.spy(SdkMcpServer.prototype, 'registerTool');
        const {server, context} = await createTestServer([
          `--page-id-routing=${pageIdRouting}`,
        ]);
        context.listCookies.resolves({
          domain: 'api.example.test',
          count: 0,
          cookies: [],
        });
        context.deleteCookies.resolves({status: 'not_found', matched: 0});
        for (const name of ['list_cookies', 'delete_cookies']) {
          const call = register.getCalls().find(call => call.args[0] === name);
          assert.ok(call);
          assert.deepEqual(call.args[1].annotations, {
            category: ToolCategory.NETWORK,
            readOnlyHint: name === 'list_cookies',
          });
          const params = {
            pageId: 42,
            domain: 'api.example.test',
            ...(name === 'delete_cookies'
              ? {selection: {kind: 'all', confirmDomain: 'api.example.test'}}
              : {}),
          };
          assert.equal(
            (await server.callTool(name, {...params, pageId: undefined}))
              .isError,
            true,
          );
          assert.equal(
            (await server.callTool(name, params)).isError,
            undefined,
          );
        }
        sinon.assert.calledOnceWithExactly(context.listCookies, {
          pageId: 42,
          domain: 'api.example.test',
        });
        sinon.assert.notCalled(context.getSelectedMcpPage);
        sinon.assert.notCalled(context.getDevToolsData);
        await server.close();
      });
    }

    it('rejects invalid all before accessing cookie context', async () => {
      const {server, context} = await createTestServer();
      for (const selection of [
        {kind: 'all', confirmDomain: '.api.example.test'},
        {kind: 'all', confirmDomain: 'api.example.test', name: 'secret'},
        {
          kind: 'one',
          name: 'x',
          partitionKey: {
            sourceOrigin: 'https://example.test',
            hasCrossSiteAncestor: false,
            extra: 'secret',
          },
        },
      ]) {
        const result = await server.callTool('delete_cookies', {
          pageId: 42,
          domain: 'api.example.test',
          selection,
        });
        assert.equal(result.isError, true);
      }
      sinon.assert.notCalled(context.deleteCookies);
      await server.close();
    });

    it('omits cookie tools when the network category is disabled', async () => {
      const {server} = await createTestServer(['--category-network=false']);
      const client = await connectClient(server);
      const {tools} = await client.listTools();
      assert.ok(
        !tools.some(tool =>
          ['list_cookies', 'delete_cookies'].includes(tool.name),
        ),
      );
      await server.close();
    });

    for (const structured of [false, true]) {
      it(`hides cookie parameters and raw errors (structured=${structured})`, async () => {
        const {server, context} = await createTestServer([
          `--experimental-structured-content=${structured}`,
        ]);
        using log = createTempFile('', 'cookie-tools.log');
        saveLogsToFile(log.path);
        const telemetry = sinon.createStubInstance(ClearcutLogger);
        sinon.stub(ClearcutLogger, 'get').returns(telemetry);
        const raw = new Error('SYNTHETIC_COOKIE_ERROR', {
          cause: new Error('SYNTHETIC_COOKIE_CAUSE'),
        });
        context.listCookies.rejects(raw);
        context.deleteCookies.rejects(raw);
        for (const name of ['list_cookies', 'delete_cookies']) {
          const result = await server.callTool(name, {
            pageId: 42,
            domain: 'synthetic-private-domain.test',
            ...(name === 'list_cookies'
              ? {name: 'SYNTHETIC_PRIVATE_NAME'}
              : {
                  selection: {
                    kind: 'one',
                    name: 'SYNTHETIC_PRIVATE_NAME',
                    path: '/SYNTHETIC_PRIVATE_PATH',
                  },
                }),
          });
          assert.equal(result.isError, true);
          assert.doesNotMatch(
            JSON.stringify(result),
            /SYNTHETIC_COOKIE_(ERROR|CAUSE)/,
          );
          context.ensureBrowser.rejects(raw);
          const disconnected = await server.callTool(name, {
            pageId: 42,
            domain: 'synthetic-private-domain.test',
            ...(name === 'list_cookies'
              ? {}
              : {selection: {kind: 'one', name: 'SYNTHETIC_PRIVATE_NAME'}}),
          });
          assert.equal(disconnected.isError, true);
          assert.doesNotMatch(
            JSON.stringify(disconnected),
            /SYNTHETIC_COOKIE_(ERROR|CAUSE)/,
          );
          context.ensureBrowser.resolves(createMockPuppeteerBrowser());
          const invalid = await server.callTool(name, {
            pageId: 42,
            domain: 'api.example.test',
            SYNTHETIC_PRIVATE_FIELD: 'SYNTHETIC_PRIVATE_VALUE',
          });
          assert.equal(invalid.isError, true);
          assert.doesNotMatch(JSON.stringify(invalid), /SYNTHETIC_PRIVATE/);
        }
        await settle();
        const output = fs.readFileSync(log.path, 'utf8');
        assert.doesNotMatch(
          output,
          /synthetic-private-domain|SYNTHETIC_PRIVATE|SYNTHETIC_COOKIE_(ERROR|CAUSE)/,
        );
        assert.doesNotMatch(
          JSON.stringify(telemetry.logToolInvocation.args),
          /synthetic-private-domain|SYNTHETIC_PRIVATE|SYNTHETIC_COOKIE_(ERROR|CAUSE)/,
        );
        sinon.assert.notCalled(context.getDevToolsData);
        sinon.assert.notCalled(context.getSelectedMcpPage);
        await server.close();
      });
    }

    it('preserves JSON counters in text and structured error messages', async () => {
      const {server, context} = await createTestServer([
        '--experimental-structured-content=true',
      ]);
      const statuses: Array<CookieDeletion['status']> = [
        'deleted',
        'not_found',
        'ambiguous',
        'unsupported',
        'remaining',
        'uncertain',
      ];
      for (const status of statuses) {
        context.deleteCookies.resolves({status, matched: 2, remaining: 1});
        const result = await server.callTool('delete_cookies', {
          pageId: 42,
          domain: 'api.example.test',
          selection: {kind: 'one', name: 'solution429'},
        });
        assert.equal(
          result.isError,
          ['deleted', 'not_found'].includes(status) ? undefined : true,
        );
        assert.match(JSON.stringify(result.content), new RegExp(status));
        assert.match(
          JSON.stringify(result.structuredContent),
          new RegExp(status),
        );
        assert.match(JSON.stringify(result.structuredContent), /matched/);
      }
      await server.close();
    });
  });

  describe('network override registration', () => {
    const ruleId = 'e7bcad83-eebd-461a-8d0b-91f034228712';
    const inputs = [
      {
        name: 'add_network_override',
        params: {
          pageId: 42,
          match: {url: 'https://example.test/items'},
          action: {type: 'continue'},
        },
      },
      {name: 'list_network_overrides', params: {pageId: 42}},
      {name: 'remove_network_override', params: {pageId: 42, ruleId}},
      {name: 'clear_network_overrides', params: {pageId: 42}},
    ];

    for (const pageIdRouting of [false, true]) {
      it(`registers strict schemas and annotations with pageIdRouting=${pageIdRouting}`, async () => {
        const register = sinon.spy(SdkMcpServer.prototype, 'registerTool');
        const {server, browserManager} = await createTestServer([
          `--page-id-routing=${pageIdRouting}`,
        ]);
        for (const {name, params} of inputs) {
          const call = register.getCalls().find(call => call.args[0] === name);
          assert.ok(call, `${name} must be registered`);
          const config = call.args[1];
          assert.deepStrictEqual(config.annotations, {
            category: ToolCategory.NETWORK,
            readOnlyHint: name === 'list_network_overrides',
          });
          const schema = config.inputSchema;
          assert.ok(schema instanceof zod.ZodObject);
          assert.equal(schema.safeParse(params).success, true);
          for (const pageId of [undefined, -1, 0.5]) {
            assert.equal(schema.safeParse({...params, pageId}).success, false);
          }
          assert.equal(
            schema.safeParse({...params, extra: true}).success,
            false,
          );
          if (name === 'add_network_override') {
            assert.equal(
              schema.safeParse({...params, action: '{"type":"continue"}'})
                .success,
              false,
            );
            assert.equal(
              schema.safeParse({
                ...params,
                action: {type: 'continue', body: '[]'},
              }).success,
              false,
            );
          }
        }
        sinon.assert.notCalled(browserManager.ensureBrowser);
        await server.close();
      });

      it(`routes every override through the explicit page with pageIdRouting=${pageIdRouting}`, async () => {
        const {server, context} = await createTestServer([
          `--page-id-routing=${pageIdRouting}`,
        ]);
        context.addNetworkOverride.rejects(new Error('explicit page add'));
        context.listNetworkOverrides.resolves({
          pageId: 42,
          rules: [],
          interceptionState: 'inactive',
          pendingCount: 0,
        });
        context.removeNetworkOverride.resolves({
          pageId: 42,
          removed: false,
          cancelledRequestCount: 0,
          interceptionState: 'inactive',
        });
        context.clearNetworkOverrides.resolves({
          pageId: 42,
          removedRuleCount: 0,
          cancelledRequestCount: 0,
          interceptionState: 'inactive',
        });

        for (const {name, params} of inputs) {
          const invalid = await server.callTool(name, {
            ...params,
            pageId: undefined,
          });
          assert.equal(invalid.isError, true);
          const block = invalid.content[0];
          assert.strictEqual(block.type, 'text');
          assert.match(block.text, /^Error: Input validation error:/);
          await server.callTool(name, params);
        }

        sinon.assert.calledOnceWithExactly(context.addNetworkOverride, 42, {
          match: {
            url: 'https://example.test/items',
            urlMatch: 'exact',
            resourceType: 'both',
          },
          action: {type: 'continue'},
          priority: 0,
          delayMs: 0,
        });
        sinon.assert.calledOnceWithExactly(context.listNetworkOverrides, 42);
        sinon.assert.calledOnceWithExactly(
          context.removeNetworkOverride,
          42,
          ruleId,
        );
        sinon.assert.calledOnceWithExactly(context.clearNetworkOverrides, 42);
        sinon.assert.notCalled(context.getSelectedMcpPage);
        sinon.assert.notCalled(context.getPageById);
        await server.close();
      });

      it(`preserves existing network, focus and click schemas with pageIdRouting=${pageIdRouting}`, async () => {
        const register = sinon.spy(SdkMcpServer.prototype, 'registerTool');
        const {server} = await createTestServer([
          `--page-id-routing=${pageIdRouting}`,
        ]);
        const cases = [
          {
            name: 'list_network_requests',
            keys: [
              'includePreservedRequests',
              'pageIdx',
              'pageSize',
              'resourceTypes',
            ],
            valid: {},
          },
          {
            name: 'get_network_request',
            keys: ['reqid', 'requestFilePath', 'responseFilePath'],
            valid: {},
          },
          {
            name: 'select_page',
            keys: ['bringToFront', 'pageId'],
            valid: {pageId: 42},
          },
          {
            name: 'click',
            keys: [
              'backgroundPopupUrl',
              'button',
              'dblClick',
              'includeSnapshot',
              'uid',
            ],
            valid: {uid: '1_2'},
          },
          {
            name: 'click_at',
            keys: ['button', 'dblClick', 'includeSnapshot', 'x', 'y'],
            valid: {x: 1, y: 2},
          },
        ];
        for (const {name, keys, valid} of cases) {
          const call = register.getCalls().find(call => call.args[0] === name);
          assert.ok(call);
          const schema = call.args[1].inputSchema;
          assert.ok(schema instanceof zod.ZodObject);
          const expectedKeys = [...keys];
          if (pageIdRouting && name !== 'select_page') {
            expectedKeys.push('pageId');
          }
          assert.deepEqual(
            Object.keys(schema.shape).sort(),
            expectedKeys.sort(),
          );
          assert.equal(
            schema.safeParse(pageIdRouting ? {...valid, pageId: 42} : valid)
              .success,
            true,
          );
          if (name === 'click' || name === 'click_at') {
            const params = pageIdRouting ? {...valid, pageId: 42} : valid;
            assert.equal(
              schema.safeParse({...params, button: 'right'}).success,
              true,
            );
            assert.equal(
              schema.safeParse({...params, button: 'middle'}).success,
              false,
            );
          }
        }
        await server.close();
      });
    }

    it('allows list, remove and clear while a dialog is open', async () => {
      const {server, context} = await createTestServer();
      const page = createMockMcpPage();
      page.getDialog.returns(createMockDialog());
      page.throwIfDialogOpen.throws(new Error('dialog is open'));
      context.getSelectedMcpPage.returns(page);
      context.listNetworkOverrides.resolves({
        pageId: 42,
        rules: [],
        interceptionState: 'inactive',
        pendingCount: 0,
      });
      context.removeNetworkOverride.resolves({
        pageId: 42,
        removed: false,
        cancelledRequestCount: 0,
        interceptionState: 'inactive',
      });
      context.clearNetworkOverrides.resolves({
        pageId: 42,
        removedRuleCount: 0,
        cancelledRequestCount: 0,
        interceptionState: 'inactive',
      });

      for (const {name, params} of inputs.slice(1)) {
        assert.equal((await server.callTool(name, params)).isError, undefined);
      }
      sinon.assert.notCalled(page.throwIfDialogOpen);
      sinon.assert.notCalled(page.init);
      await server.close();
    });

    it('reports a core ownership rejection through the existing response pipeline', async () => {
      const {server, context} = await createTestServer();
      context.clearNetworkOverrides.rejects(
        new Error('Page is not owned by this MCP context'),
      );

      const result = await server.callTool('clear_network_overrides', {
        pageId: 42,
      });

      assert.equal(result.isError, true);
      assert.deepStrictEqual(result.content, [
        {type: 'text', text: 'Error: Page is not owned by this MCP context'},
      ]);
      sinon.assert.calledOnceWithExactly(context.clearNetworkOverrides, 42);
      await server.close();
    });

    it('keeps the existing focus flag behavior independent of override routing', async () => {
      const register = sinon.spy(SdkMcpServer.prototype, 'registerTool');
      const {server} = await createTestServer([
        '--bring-pages-to-front=false',
        '--page-id-routing=false',
      ]);
      for (const [name, removedKey] of [
        ['select_page', 'bringToFront'],
        ['new_page', 'background'],
      ]) {
        const call = register.getCalls().find(call => call.args[0] === name);
        assert.ok(call);
        const schema = call.args[1].inputSchema;
        assert.ok(schema instanceof zod.ZodObject);
        assert.equal(removedKey in schema.shape, false);
      }
      await server.close();
    });

    it('uses the existing network category flag to disable all four tools', async () => {
      const {server, browserManager} = await createTestServer([
        '--category-network=false',
      ]);
      for (const {name, params} of inputs) {
        const result = await server.callTool(name, params);
        assert.equal(result.isError, true);
        const block = result.content[0];
        assert.strictEqual(block.type, 'text');
        assert.match(block.text, /--categoryNetwork=true/);
      }
      sinon.assert.notCalled(browserManager.ensureBrowser);
      await server.close();
    });
  });

  describe('native tab pair availability', () => {
    for (const args of [
      ['--category-navigation=false'],
      ['--pageIdRouting=false'],
      ['--javascriptEvaluation=false'],
    ]) {
      it(`hides pair commands with ${args.join(' ')}`, async () => {
        const {server, browserManager} = await createTestServer(args);
        const names = await listServerToolNames(server);
        assert.equal(names.includes('open_tab_pair'), false);
        assert.equal(names.includes('switch_tab'), false);
        sinon.assert.notCalled(browserManager.ensureBrowser);
        await server.close();
      });
    }
    it('exposes explicit pair IDs under background policy without connecting', async () => {
      const {server, browserManager} = await createTestServer([
        '--bringPagesToFront=false',
      ]);
      const names = await listServerToolNames(server);
      assert.equal(names.includes('open_tab_pair'), true);
      assert.equal(names.includes('switch_tab'), true);
      sinon.assert.notCalled(browserManager.ensureBrowser);
      await server.close();
    });
  });

  describe('page recording availability', () => {
    it('omits disabled recording tools and refuses calls without browser access', async () => {
      const {server, browserManager} = await createTestServer([
        '--category-debugging=false',
      ]);
      const names = await listServerToolNames(server);
      for (const name of ['screencast_start', 'screencast_stop']) {
        assert.equal(names.includes(name), false);
        assert.equal((await server.callTool(name, {pageId: 1})).isError, true);
      }
      sinon.assert.notCalled(browserManager.ensureBrowser);
      await server.close();
    });

    it('does not register former compact tools', async () => {
      const {server, browserManager} = await createTestServer();
      const names = await listServerToolNames(server);
      for (const name of ['navigate', 'evaluate', 'screenshot']) {
        assert.equal(names.includes(name), false);
        assert.equal((await server.callTool(name, {})).isError, true);
      }
      sinon.assert.notCalled(browserManager.ensureBrowser);
      await server.close();
    });
  });

  describe('oninitialized', () => {
    const tempDirectoryWarning =
      '[chrome-devtools-mcp] The connecting client did not negotiate the MCP roots ' +
      'capability. Tools that read or write local files will be restricted to the OS temp directory. ' +
      'Configure explicit --filesystemRoot directories for additional file access.';

    async function warnOnInitialized(
      extraArgs: string[] = [],
      clientHasRoots = false,
    ) {
      const {server} = await createTestServer(extraArgs);
      const protocol = server.server.server;
      sinon
        .stub(protocol, 'getClientCapabilities')
        .returns(clientHasRoots ? {roots: {}} : {});
      sinon.stub(protocol, 'getClientVersion').returns(undefined);
      if (clientHasRoots) {
        sinon.stub(protocol, 'request').resolves({roots: []});
      }
      const warnStub = sinon.stub(console, 'warn');
      const oninitialized = protocol.oninitialized;
      assert.ok(oninitialized);
      oninitialized();
      await Promise.resolve();
      return warnStub;
    }

    it('warns when default flags meet a client without roots', async () => {
      const warnStub = await warnOnInitialized();

      sinon.assert.calledOnceWithExactly(warnStub, tempDirectoryWarning);
    });

    it('warns when filesystem roots are explicitly empty', async () => {
      using configFile = createTempFile(
        JSON.stringify({filesystemRoot: []}),
        'cd4a.test.config.empty-filesystem-root.json',
      );

      const warnStub = await warnOnInitialized(['--config', configFile.path]);

      sinon.assert.calledOnceWithExactly(warnStub, tempDirectoryWarning);
    });

    it('does not warn for an explicit filesystem root', async () => {
      const warnStub = await warnOnInitialized([
        '--filesystemRoot=/tmp/explicit-workspace',
      ]);

      sinon.assert.notCalled(warnStub);
    });

    it('does not warn when the client negotiates roots', async () => {
      const warnStub = await warnOnInitialized([], true);

      sinon.assert.notCalled(warnStub);
    });
  });

  describe('tool list', () => {
    async function listToolNames(extraArgs: string[] = []): Promise<string[]> {
      const {server} = await createTestServer(extraArgs);
      try {
        return (await listServerToolNames(server)).sort();
      } finally {
        await server.close();
      }
    }

    it('preserves the complete OMP profile catalog with page-only recording', async () => {
      const {server, browserManager} = await createTestServer([
        '--pageIdRouting',
        '--bringPagesToFront=false',
        '--usageStatistics=false',
        '--categoryExtensions=true',
      ]);
      try {
        const client = await connectClient(server);
        const {tools} = await client.listTools();
        assert.deepEqual(tools.map(tool => tool.name).sort(), [
          'add_network_override',
          'clear_network_overrides',
          'click',
          'close_page',
          'delete_cookies',
          'drag',
          'emulate',
          'evaluate_script',
          'fill',
          'fill_form',
          'get_console_message',
          'get_css_styles',
          'get_devtools_comments',
          'get_network_request',
          'get_server_version',
          'handle_dialog',
          'hover',
          'install_extension',
          'lighthouse_audit',
          'list_console_messages',
          'list_cookies',
          'list_extensions',
          'list_network_overrides',
          'list_network_requests',
          'list_pages',
          'manage_page_ownership',
          'navigate_page',
          'new_page',
          'open_devtools',
          'open_tab_pair',
          'performance_analyze_custom_track',
          'performance_analyze_insight',
          'performance_start_trace',
          'performance_stop_trace',
          'press_key',
          'reload_extension',
          'remove_network_override',
          'resize_page',
          'resolve_devtools_comment',
          'reveal_in_devtools',
          'screencast_start',
          'screencast_stop',
          'select_page',
          'set_logpoints',
          'switch_tab',
          'tab_session',
          'take_heapsnapshot',
          'take_screenshot',
          'take_snapshot',
          'trigger_extension_action',
          'type_text',
          'uninstall_extension',
          'upload_file',
          'wait_for',
        ]);
        const start = tools.find(tool => tool.name === 'screencast_start');
        assert.ok(start);
        assert.equal(start.inputSchema.additionalProperties, false);
        assert.deepEqual(
          Object.keys(start.inputSchema.properties ?? {}).sort(),
          ['filePath', 'pageId'],
        );
        assert.deepEqual(start.inputSchema.required, ['pageId']);
        sinon.assert.notCalled(browserManager.ensureBrowser);
      } finally {
        await server.close();
      }
    });

    it('has all tools with off by default categories', async () => {
      const exposedNames = await listToolNames(
        getOffByDefaultCategories().map(category => `--category-${category}`),
      );
      const definedNames = await getToolsWithFilteredCategories();
      assert.deepStrictEqual(exposedNames, definedNames.sort());
    });

    it('has all tools', async () => {
      const exposedNames = await listToolNames();
      const definedNames = await getToolsWithFilteredCategories(
        getOffByDefaultCategories(),
      );
      assert.deepStrictEqual(exposedNames, definedNames.sort());
    });

    it('rejects network mocks by default in the server', async () => {
      const {server, browserManager} = await createTestServer();
      const names = await listServerToolNames(server);
      assert.ok(names.includes('list_network_requests'));
      for (const name of [
        'add_network_override',
        'list_network_overrides',
        'remove_network_override',
        'clear_network_overrides',
      ]) {
        assert.ok(names.includes(name));
      }
      for (const name of ['mock_network', 'remove_network_mock']) {
        assert.strictEqual(names.includes(name), false);
        const result = await server.callTool(name, {pageId: 1});
        assert.strictEqual(result.isError, true);
        const content = result.content[0];
        assert.strictEqual(content.type, 'text');
        assert.match(content.text, /not found/);
      }
      sinon.assert.notCalled(browserManager.ensureBrowser);
      await server.close();
    });

    it('has experimental third-party developer tools', async () => {
      const names = await listToolNames([
        '--category-experimental-third-party',
      ]);
      assert.ok(names.includes('list_3p_developer_tools'));
    });

    it('has experimental extensions tools', async () => {
      const names = await listToolNames(['--category-extensions']);
      assert.ok(names.includes('install_extension'));
    });

    it('has experimental vision tools', async () => {
      const names = await listToolNames(['--experimental-vision']);
      assert.ok(names.includes('click_at'));
    });

    it('has experimental interop tools', async () => {
      const names = await listToolNames(['--experimental-interop-tools']);
      assert.ok(names.includes('get_tab_id'));
    });

    it('has experimental webmcp', async () => {
      const names = await listToolNames(['--categoryExperimentalWebmcp']);
      assert.ok(names.includes('list_webmcp_tools'));
      assert.ok(names.includes('execute_webmcp_tool'));
    });

    it('has memory debugging tools', async () => {
      const names = await listToolNames(['--memoryDebugging']);
      assert.ok(names.includes('get_heapsnapshot_summary'));
    });

    it('can disable javascript evaluation tools', async () => {
      const names = await listToolNames(['--no-javascript-evaluation']);
      assert.ok(!names.includes('evaluate_script'));
    });

    it('can disable devtools comments tools', async () => {
      const names = await listToolNames(['--no-devtools-comments']);
      assert.ok(!names.includes('open_devtools'));
      assert.ok(!names.includes('get_devtools_comments'));
    });
  });

  describe('applyConfig', () => {
    it('keeps maxNavigationSaved unchanged when configuration is reloaded', async () => {
      const {server, config, browserManager} = await createTestServer([
        '--maxNavigationSaved=5',
      ]);

      await server.applyConfig(parseConfig(['--maxNavigationSaved=10']));

      assert.strictEqual(config.resolved.maxNavigationSaved, 5);
      sinon.assert.notCalled(browserManager.ensureBrowser);
      await server.close();
    });

    it('enables tools that were disabled', async () => {
      const {server} = await createTestServer();
      assert.ok(
        !(await listServerToolNames(server)).includes(
          'get_heapsnapshot_summary',
        ),
      );

      await server.applyConfig(parseConfig(['--memoryDebugging']));

      assert.ok(
        (await listServerToolNames(server)).includes(
          'get_heapsnapshot_summary',
        ),
      );
    });

    it('disables tools that were enabled', async () => {
      const {server} = await createTestServer();

      await server.applyConfig(parseConfig(['--no-category-network']));

      assert.ok(
        !(await listServerToolNames(server)).includes('list_network_requests'),
      );
    });

    it('updates the listed tool schema when options change', async () => {
      const {server} = await createTestServer();

      await server.applyConfig(parseConfig(['--no-page-id-routing']));

      const tools = await listServerTools(server);
      const consoleTool = tools.find(
        tool => tool.name === 'list_console_messages',
      );
      assert.ok(consoleTool);
      assert.ok(!('pageId' in (consoleTool.inputSchema.properties ?? {})));
    });

    it('uses the new arguments for tool calls', async () => {
      const {server, browserManager} = await createTestServer();

      await server.applyConfig(parseConfig(['--no-javascript-evaluation']));
      const result = await server.callTool('evaluate_script', {
        function: '() => 1',
        pageId: 1,
      });

      assert.strictEqual(result.isError, true);
      const firstBlock = result.content[0];
      assert.strictEqual(firstBlock.type, 'text');
      assert.match(firstBlock.text, /requires flag --javascriptEvaluation/);
      sinon.assert.notCalled(browserManager.ensureBrowser);
    });

    it('validates MCP tool calls queued behind applyConfig against the updated config', async () => {
      const {server, context} = await createTestServer();
      const client = await connectClient(server);

      try {
        const {promise: firstBrowser, resolve: releaseFirstCall} =
          Promise.withResolvers<
            ReturnType<typeof createMockPuppeteerBrowser>
          >();
        const {promise: firstCallEntered, resolve: markFirstCallEntered} =
          Promise.withResolvers<void>();
        context.ensureBrowser.onFirstCall().callsFake(async () => {
          markFirstCallEntered();
          return await firstBrowser;
        });

        const firstCall = client.callTool({name: 'list_pages', arguments: {}});
        await firstCallEntered;

        const applyPromise = server.applyConfig(
          parseConfig(['--no-page-id-routing']),
        );
        const secondCall = client.callTool({
          name: 'list_console_messages',
          arguments: {pageId: 1},
        });

        releaseFirstCall(createMockPuppeteerBrowser());
        await firstCall;
        await applyPromise;
        const secondResult = await secondCall;

        assert.strictEqual(secondResult.isError, true);
        const content = secondResult.content;
        assert.ok(Array.isArray(content));
        const firstBlock = content[0];
        assert.strictEqual(firstBlock.type, 'text');
        assert.match(
          firstBlock.text,
          /^Error: Input validation error: Invalid arguments for tool list_console_messages: .*pageId/,
        );
      } finally {
        await client.close();
      }
    });

    it('commits the shared config, updates roots, and notifies the context with previous args', async () => {
      const {server, context, config} = await createTestServer([
        '--chromeArg=--foo',
      ]);
      await server.callTool('list_pages');
      const previousArgs = config.resolved;
      let cruxWhenNotified: boolean | undefined;
      context.onConfigChanged.callsFake(async () => {
        cruxWhenNotified = config.resolved.performanceCrux;
      });
      const rootPath = path.resolve('/tmp/reloaded-workspace');

      await server.applyConfig(
        parseConfig(['--no-performance-crux', `--filesystemRoot=${rootPath}`]),
      );

      sinon.assert.calledWithExactly(context.setRoots.secondCall, [
        {
          uri: pathToFileURL(rootPath).href,
          name: 'reloaded-workspace',
        },
      ]);
      sinon.assert.calledOnceWithExactly(context.onConfigChanged, previousArgs);
      assert.strictEqual(cruxWhenNotified, false);
      assert.deepStrictEqual(config.resolved.chromeArg, ['--foo']);
    });

    it('logs the CrUX disclaimer only when CrUX becomes active', async () => {
      const {server} = await createTestServer(['--no-performance-crux']);
      const defaultConfig = parseConfig();
      const errorStub = sinon.stub(console, 'error');

      await server.applyConfig(defaultConfig);

      sinon.assert.calledOnceWithExactly(
        errorStub,
        'Performance tools may send trace URLs to the Google CrUX API to fetch real-user experience data. To disable, run with --no-performance-crux.',
      );

      await server.applyConfig(defaultConfig);

      sinon.assert.calledOnce(errorStub);
    });

    it('keeps restart-required options the server was started with', async () => {
      const {server} = await createTestServer();

      await server.applyConfig(parseConfig(['--categoryExtensions']));

      assert.ok(
        !(await listServerToolNames(server)).includes('install_extension'),
      );
    });

    it('notifies the client only when a tool changed', async () => {
      const {server} = await createTestServer();
      const sendToolListChanged = sinon.spy(
        server.server,
        'sendToolListChanged',
      );

      await server.applyConfig(parseConfig());
      sinon.assert.notCalled(sendToolListChanged);

      await server.applyConfig(parseConfig(['--memoryDebugging']));
      sinon.assert.called(sendToolListChanged);
    });

    it('does not connect a browser when experimentalIncludeAllPages changes before a browser connects', async () => {
      const {server, browserManager} = await createTestServer([], {
        mockContext: false,
      });

      await server.applyConfig(parseConfig(['--experimentalIncludeAllPages']));

      sinon.assert.notCalled(browserManager.ensureBrowser);
      await server.close();
    });
  });

  describe('watchConfig', () => {
    async function watchTestServer(configPath: string) {
      const logStream = sinon.createStubInstance(fs.WriteStream);
      sinon.stub(fs, 'createWriteStream').returns(logStream);
      saveLogsToFile('test.log');
      let watchListener: fs.WatchListener<string> | undefined;
      const watchStub = sinon
        .stub(fs, 'watch')
        .callsFake(
          (
            filename: fs.PathLike,
            options?:
              | fs.WatchOptions
              | BufferEncoding
              | fs.WatchListener<string>
              | null,
            listener?: fs.WatchListener<string>,
          ) => {
            assert.ok(listener);
            watchListener = listener;
            return watchStub.wrappedMethod(filename, () => {}).unref();
          },
        );
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const {server, context, config} = await createTestServer([
        '--config',
        configPath,
      ]);
      server.watchConfig();
      logStream.write.resetHistory();

      async function updateConfigFile(content: string) {
        fs.writeFileSync(configPath, content);
        assert.ok(watchListener);
        watchListener('change', path.basename(configPath));
        await clock.tickAsync(200);
      }

      return {
        server,
        context,
        config,
        logStream,
        updateConfigFile,
        async [Symbol.asyncDispose]() {
          await server.close();
        },
      };
    }

    it('starts watching on connect only when watchConfig is enabled', async () => {
      using configFile = createTempFile('{}', 'cd4a.watch.connect.json');
      const watchConfigSpy = sinon.spy(McpServer.prototype, 'watchConfig');
      const startStub = sinon.stub(ConfigWatcher.prototype, 'start');
      sinon.stub(ConfigWatcher.prototype, 'dispose');

      const {server: disabledServer} = await createTestServer(
        ['--config', configFile.path],
        {mockContext: false},
      );
      const [, disabledTransport] = InMemoryTransport.createLinkedPair();
      await disabledServer.connect(disabledTransport);
      sinon.assert.notCalled(watchConfigSpy);
      sinon.assert.notCalled(startStub);
      await disabledServer.close();

      const {server: enabledServer} = await createTestServer(
        ['--config', configFile.path, '--watchConfig'],
        {mockContext: false},
      );
      const [, enabledTransport] = InMemoryTransport.createLinkedPair();
      await enabledServer.connect(enabledTransport);
      sinon.assert.calledOnceWithExactly(watchConfigSpy);
      sinon.assert.calledOnceWithExactly(startStub);
      await enabledServer.close();
    });

    it('does not start a watcher when no config file was resolved', async () => {
      const startStub = sinon.stub(ConfigWatcher.prototype, 'start');
      const {server} = await createTestServer();
      const consoleError = sinon.stub(console, 'error');

      server.watchConfig();

      sinon.assert.notCalled(startStub);
      sinon.assert.calledOnceWithExactly(
        consoleError,
        '--watchConfig has no effect because no config file was found.',
      );
    });

    it('logs an error and disposes the watcher when starting the watcher fails', async () => {
      using configFile = createTempFile('{}', 'cd4a.watch.error.json');
      sinon
        .stub(ConfigWatcher.prototype, 'start')
        .throws(new Error('watch limit reached'));
      const disposeStub = sinon.stub(ConfigWatcher.prototype, 'dispose');
      const {server} = await createTestServer(['--config', configFile.path]);
      const consoleError = sinon.stub(console, 'error');

      server.watchConfig();

      sinon.assert.calledOnceWithExactly(disposeStub);
      sinon.assert.calledOnceWithExactly(
        consoleError,
        `Failed to watch ${configFile.path}`,
      );
    });

    it('disposes the previous watcher when called again and on close', async () => {
      using configFile = createTempFile('{}', 'cd4a.watch.lifecycle.json');
      const startStub = sinon.stub(ConfigWatcher.prototype, 'start');
      const disposeStub = sinon.stub(ConfigWatcher.prototype, 'dispose');
      const {server} = await createTestServer(['--config', configFile.path]);

      server.watchConfig();
      sinon.assert.calledOnceWithExactly(startStub);
      sinon.assert.notCalled(disposeStub);

      server.watchConfig();
      sinon.assert.calledTwice(startStub);
      sinon.assert.calledOnceWithExactly(disposeStub);

      await server.close();
      sinon.assert.calledTwice(disposeStub);

      await server.close();
      sinon.assert.calledTwice(disposeStub);
    });

    it('applies reloadable config changes when the config file changes', async () => {
      using configFile = createTempFile(
        JSON.stringify({memoryDebugging: false}),
        'cd4a.watch.reloadable.json',
      );
      await using watched = await watchTestServer(configFile.path);
      const consoleError = sinon.stub(console, 'error');

      await watched.updateConfigFile(JSON.stringify({memoryDebugging: true}));

      assert.strictEqual(watched.config.resolved.memoryDebugging, true);
      assert.ok(
        (await listServerToolNames(watched.server)).includes(
          'get_heapsnapshot_summary',
        ),
      );
      sinon.assert.notCalled(consoleError);
    });

    it('does not apply a queued reload after the server is closed', async () => {
      using configFile = createTempFile(
        JSON.stringify({memoryDebugging: false}),
        'cd4a.watch.closed.json',
      );
      await using watched = await watchTestServer(configFile.path);
      const {promise: toolBrowser, resolve: releaseToolCall} =
        Promise.withResolvers<ReturnType<typeof createMockPuppeteerBrowser>>();
      const {promise: toolEntered, resolve: markToolEntered} =
        Promise.withResolvers<void>();
      watched.context.ensureBrowser.onFirstCall().callsFake(async () => {
        markToolEntered();
        return await toolBrowser;
      });

      const toolCall = watched.server.callTool('list_pages');
      await toolEntered;

      const reloadPromise = watched.updateConfigFile(
        JSON.stringify({memoryDebugging: true}),
      );
      await watched.server.close();
      releaseToolCall(createMockPuppeteerBrowser());
      await toolCall;
      await reloadPromise;

      assert.strictEqual(watched.config.resolved.memoryDebugging, false);
      sinon.assert.notCalled(watched.context.onConfigChanged);
    });

    it('logs a restart notice when restart-required options change', async () => {
      using configFile = createTempFile(
        JSON.stringify({
          headless: false,
          memoryDebugging: false,
        }),
        'cd4a.watch.restart.json',
      );
      await using watched = await watchTestServer(configFile.path);
      const consoleError = sinon.stub(console, 'error');

      await watched.updateConfigFile(
        JSON.stringify({
          headless: true,
          memoryDebugging: true,
          categoryExtensions: true,
        }),
      );

      assert.strictEqual(watched.config.resolved.memoryDebugging, true);
      assert.strictEqual(watched.config.resolved.headless, false);
      assert.strictEqual(watched.config.resolved.categoryExtensions, undefined);
      const expectedNotice = `Restart chrome-devtools-mcp to fully apply changes to --categoryExtensions, --headless from ${configFile.path}.`;
      sinon.assert.calledOnceWithExactly(consoleError, expectedNotice);
      sinon.assert.calledTwice(watched.logStream.write);
      sinon.assert.calledWithMatch(
        watched.logStream.write.firstCall,
        `Applied config changes from ${configFile.path}\n`,
      );
      sinon.assert.calledWithMatch(
        watched.logStream.write.secondCall,
        `${expectedNotice}\n`,
      );
    });

    it('keeps the previous configuration when reloading the config file fails', async () => {
      using configFile = createTempFile(
        JSON.stringify({memoryDebugging: true}),
        'cd4a.watch.invalid.json',
      );
      await using watched = await watchTestServer(configFile.path);
      const consoleError = sinon.stub(console, 'error');

      await watched.updateConfigFile('[]');

      assert.strictEqual(watched.config.resolved.memoryDebugging, true);
      sinon.assert.notCalled(watched.context.onConfigChanged);
      const expectedError = `Keeping the previous configuration, failed to reload ${configFile.path}`;
      sinon.assert.calledOnceWithExactly(consoleError, expectedError);
      sinon.assert.calledOnceWithMatch(
        watched.logStream.write,
        `${expectedError}\n`,
      );
    });

    it('keeps the previous configuration when reloaded options conflict with startup options', async () => {
      using configFile = createTempFile(
        JSON.stringify({browserUrl: 'http://127.0.0.1:9222'}),
        'cd4a.watch.conflict.json',
      );
      await using watched = await watchTestServer(configFile.path);
      const consoleError = sinon.stub(console, 'error');

      await watched.updateConfigFile(JSON.stringify({categoryPwa: true}));

      assert.strictEqual(watched.config.resolved.categoryPwa, undefined);
      sinon.assert.notCalled(watched.context.onConfigChanged);
      const expectedError = `Keeping the previous configuration, failed to reload ${configFile.path}`;
      sinon.assert.calledOnceWithExactly(consoleError, expectedError);
      sinon.assert.calledOnceWithMatch(
        watched.logStream.write,
        `${expectedError}\n`,
      );
    });

    it('does not log keeping the previous configuration when applying committed config fails', async () => {
      using configFile = createTempFile(
        JSON.stringify({memoryDebugging: false}),
        'cd4a.watch.apply-error.json',
      );
      await using watched = await watchTestServer(configFile.path);
      await watched.server.callTool('list_pages');
      watched.logStream.write.resetHistory();
      const applyError = new Error('failed to update pages');
      watched.context.onConfigChanged.rejects(applyError);
      const consoleError = sinon.stub(console, 'error');

      await watched.updateConfigFile(JSON.stringify({memoryDebugging: true}));

      assert.strictEqual(watched.config.resolved.memoryDebugging, true);
      sinon.assert.calledOnceWithExactly(
        consoleError,
        `Failed to apply ${configFile.path}:`,
        applyError,
      );
      sinon.assert.notCalled(watched.logStream.write);
    });
  });

  describe('idleTimeout', () => {
    it('closes the browser after idleTimeout elapses following a tool call', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const {server, browserManager, context} = await createTestServer([
        '--idleTimeout=1s',
      ]);

      await server.callTool('list_pages', {});
      await clock.tickAsync(999);
      sinon.assert.notCalled(context.onBrowserClosed);
      sinon.assert.notCalled(browserManager.close);

      await clock.tickAsync(1);
      sinon.assert.calledOnceWithExactly(
        context.releaseScreencasts,
        'the browser was idle',
      );
      sinon.assert.calledOnceWithExactly(
        context.releasePerformanceTrace,
        'the browser was idle',
      );
      sinon.assert.calledOnceWithExactly(context.onBrowserClosed);
      sinon.assert.calledOnceWithExactly(browserManager.close);
      sinon.assert.callOrder(
        context.releaseScreencasts,
        context.releasePerformanceTrace,
        context.onBrowserClosed,
        browserManager.close,
      );
      await server.close();
    });

    it('stops and saves an active screencast recording before closing the idle browser', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const pptrPage = createMockPuppeteerPage();
      const target = createMockPuppeteerTarget({page: pptrPage});
      const browser = createMockPuppeteerBrowser();
      browser.targets.returns([target]);
      const browserManager = sinon.createStubInstance(BrowserManager);
      browserManager.ensureBrowser.resolves(browser);
      browserManager.close.resolves();
      const createContextSpy = sinon.spy(McpContext, 'create');

      const server = await McpServer.from(parseConfig(['--idleTimeout=1s']), {
        browserManager,
      });
      await server.callTool('list_pages', {});
      const realContext = createContextSpy.firstCall.returnValue;
      const [mcpPage] = realContext.getPages();
      assert.ok(mcpPage);

      const {promise: recorderStopped, resolve: finishRecorderStop} =
        Promise.withResolvers<void>();
      const recorder = sinon.createStubInstance(CdpScreenRecording);
      recorder.stop.returns(recorderStopped);
      mcpPage.setScreenRecorder({recorder, filePath: '/tmp/idle-video.mp4'});

      await clock.tickAsync(1_000);
      sinon.assert.calledOnceWithExactly(recorder.stop);
      sinon.assert.notCalled(browserManager.close);

      const closed = server.close();
      await settle();
      sinon.assert.calledOnceWithExactly(recorder.stop);
      sinon.assert.notCalled(browserManager.close);
      finishRecorderStop();
      await clock.tickAsync(0);
      await closed;
      assert.strictEqual(mcpPage.getScreenRecorder(), null);
      sinon.assert.calledOnceWithExactly(recorder.stop);
      sinon.assert.called(browserManager.close);
    });

    it('stops a running performance trace before closing the idle browser', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const pptrPage = createMockPuppeteerPage();
      const target = createMockPuppeteerTarget({page: pptrPage});
      const browser = createMockPuppeteerBrowser();
      browser.targets.returns([target]);
      const browserManager = sinon.createStubInstance(BrowserManager);
      browserManager.ensureBrowser.resolves(browser);
      browserManager.close.resolves();
      const createContextSpy = sinon.spy(McpContext, 'create');

      const server = await McpServer.from(parseConfig(['--idleTimeout=1s']), {
        browserManager,
      });
      await server.callTool('list_pages', {});
      const realContext = createContextSpy.firstCall.returnValue;
      const [mcpPage] = realContext.getPages();
      assert.ok(mcpPage);

      const {promise: traceStopped, resolve: finishTraceStop} =
        Promise.withResolvers<Uint8Array<ArrayBuffer>>();
      pptrPage.tracing.stop.returns(traceStopped);
      mcpPage.setIsRunningPerformanceTrace(true);

      await clock.tickAsync(1_000);
      sinon.assert.calledOnceWithExactly(pptrPage.tracing.stop);
      sinon.assert.notCalled(browserManager.close);

      finishTraceStop(new Uint8Array());
      await clock.tickAsync(0);
      assert.strictEqual(realContext.isRunningPerformanceTrace(), false);
      sinon.assert.calledOnceWithExactly(browserManager.close);
      await server.close();
    });

    it('cancels a waiting idle pause when a new tool call starts so other page queues are not blocked', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const pptrPage1 = createMockPuppeteerPage();
      const pptrPage2 = createMockPuppeteerPage();
      const browser = createMockPuppeteerBrowser();
      browser.targets.returns([
        createMockPuppeteerTarget({page: pptrPage1}),
        createMockPuppeteerTarget({page: pptrPage2}),
      ]);
      const browserManager = sinon.createStubInstance(BrowserManager);
      browserManager.ensureBrowser.resolves(browser);
      browserManager.close.resolves();
      const createContextSpy = sinon.spy(McpContext, 'create');

      const server = await McpServer.from(parseConfig(['--idleTimeout=1s']), {
        browserManager,
      });
      const client = await connectClient(server);
      const {promise: stuckInit, resolve: releaseStuckPage1} =
        Promise.withResolvers<void>();
      try {
        await client.callTool({name: 'list_pages', arguments: {}});
        const realContext = createContextSpy.firstCall.returnValue;
        const [page1, page2] = realContext.getPages();
        assert.ok(page1);
        assert.ok(page2);

        const {promise: page1Entered, resolve: markPage1Entered} =
          Promise.withResolvers<void>();
        sinon.stub(page1, 'init').callsFake(async () => {
          markPage1Entered();
          await stuckInit;
        });

        const call1Controller = new AbortController();
        const call1 = client.callTool(
          {name: 'list_console_messages', arguments: {pageId: page1.id}},
          {signal: call1Controller.signal},
        );
        await page1Entered;
        call1Controller.abort();
        await assert.rejects(call1);

        // Let the idle timer fire while page1 still holds its page queue.
        await clock.tickAsync(1_000);

        const page2Result = await server.callTool('list_console_messages', {
          pageId: page2.id,
        });
        assert.strictEqual(page2Result.isError, undefined);
        sinon.assert.notCalled(browserManager.close);
      } finally {
        releaseStuckPage1();
        await clock.tickAsync(0);
        await client.close();
        await server.close();
      }
    });

    it('joins the active idle cleanup on shutdown after another idle countdown', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const {server, browserManager, context} = await createTestServer([
        '--idleTimeout=1s',
      ]);
      await server.callTool('list_pages');
      const stopped = Promise.withResolvers<void>();
      context.releaseScreencasts.returns(stopped.promise);
      await clock.tickAsync(1_000);
      const handle = sinon
        .stub(ToolHandler.prototype, 'handle')
        .resolves({content: []});
      await server.callTool('list_pages');
      await clock.tickAsync(1_000);
      const closed = server.close();
      try {
        await settle();
        sinon.assert.calledOnceWithExactly(
          context.releaseScreencasts,
          'the browser was idle',
        );
        sinon.assert.notCalled(context.dispose);
        sinon.assert.notCalled(browserManager.close);
      } finally {
        stopped.resolve();
        await clock.tickAsync(0);
        await closed;
        handle.restore();
      }
    });

    it('does not close while an MCP tool call is in flight and restarts the countdown when it finishes', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const {server, browserManager, context} = await createTestServer([
        '--idleTimeout=1s',
      ]);
      const client = await connectClient(server);
      try {
        const {promise: browserReady, resolve: finishBrowser} =
          Promise.withResolvers<
            ReturnType<typeof createMockPuppeteerBrowser>
          >();
        const {promise: entered, resolve: markEntered} =
          Promise.withResolvers<void>();
        context.ensureBrowser.callsFake(async () => {
          markEntered();
          return await browserReady;
        });

        const call = client.callTool({name: 'list_pages', arguments: {}});
        await entered;
        await clock.tickAsync(5_000);
        sinon.assert.notCalled(context.onBrowserClosed);
        sinon.assert.notCalled(browserManager.close);

        finishBrowser(createMockPuppeteerBrowser());
        await call;
        await clock.tickAsync(999);
        sinon.assert.notCalled(context.onBrowserClosed);
        sinon.assert.notCalled(browserManager.close);

        await clock.tickAsync(1);
        sinon.assert.calledOnceWithExactly(context.onBrowserClosed);
        sinon.assert.calledOnceWithExactly(browserManager.close);
      } finally {
        await client.close();
        await server.close();
      }
    });

    it('resets the countdown when another tool call runs before the timeout', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const {server, browserManager, context} = await createTestServer([
        '--idleTimeout=1s',
      ]);

      await server.callTool('list_pages', {});
      await clock.tickAsync(900);
      await server.callTool('list_pages', {});
      await clock.tickAsync(999);
      sinon.assert.notCalled(context.onBrowserClosed);
      sinon.assert.notCalled(browserManager.close);

      await clock.tickAsync(1);
      sinon.assert.calledOnceWithExactly(context.onBrowserClosed);
      sinon.assert.calledOnceWithExactly(browserManager.close);
      await server.close();
    });

    it('aborts closing when a new tool call arrives while waiting for the task runner', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const {server, browserManager, context} = await createTestServer([
        '--idleTimeout=1s',
      ]);

      await server.callTool('list_pages', {});

      const {promise: configDone, resolve: finishConfig} =
        Promise.withResolvers<void>();
      const {promise: configEntered, resolve: markConfigEntered} =
        Promise.withResolvers<void>();
      context.onConfigChanged.callsFake(async () => {
        markConfigEntered();
        await configDone;
      });

      const reload = server.applyConfig(parseConfig());
      await configEntered;

      await clock.tickAsync(1_000);
      const nextCall = server.callTool('list_pages', {});
      finishConfig();
      await reload;
      await nextCall;

      sinon.assert.notCalled(context.onBrowserClosed);
      sinon.assert.notCalled(browserManager.close);

      await clock.tickAsync(1_000);
      sinon.assert.calledOnceWithExactly(context.onBrowserClosed);
      sinon.assert.calledOnceWithExactly(browserManager.close);
      await server.close();
    });

    it('does not fire after server.close()', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const {server, browserManager, context} = await createTestServer([
        '--idleTimeout=1s',
      ]);

      await server.callTool('list_pages', {});
      await server.close();
      browserManager.close.resetHistory();

      await clock.tickAsync(5_000);
      sinon.assert.notCalled(context.onBrowserClosed);
      sinon.assert.notCalled(browserManager.close);
    });

    it('does not close the browser when idleTimeout is not configured', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const {server, browserManager, context} = await createTestServer();

      await server.callTool('list_pages', {});
      await clock.tickAsync(60_000);

      assert.strictEqual(clock.countTimers(), 0);
      sinon.assert.notCalled(context.onBrowserClosed);
      sinon.assert.notCalled(browserManager.close);
      await server.close();
    });
  });
});

async function getToolsWithFilteredCategories(
  filterOutCategories: ToolCategory[] = [],
): Promise<string[]> {
  const files = fs.readdirSync(
    path.resolve(import.meta.dirname, '../src/tools'),
  );
  const definedNames = ['get_server_version'];
  for (const file of files) {
    if (
      !file.endsWith('.js') ||
      file === 'ToolDefinition.js' ||
      file === 'tools.js' ||
      file === 'slim'
    ) {
      continue;
    }
    const fileTools = await import(`../src/tools/${file}`);

    for (const maybeTool of Object.values(fileTools)) {
      if (typeof maybeTool !== 'function') {
        continue;
      }
      const tool = maybeTool({});

      // Skipping all files that are not tool files
      if (tool === null || typeof tool !== 'object' || !('name' in tool)) {
        continue;
      }

      if (toolShouldBeSkipped(tool, filterOutCategories)) {
        continue;
      }
      definedNames.push(tool.name);
    }
  }
  return definedNames;
}

function toolShouldBeSkipped(
  tool: ToolDefinition,
  filteredOutCategories: ToolCategory[],
) {
  if (tool.annotations?.conditions) {
    for (const condition of tool.annotations.conditions) {
      const option = mcpOptions[condition as keyof typeof mcpOptions];
      if (!option || !('default' in option) || option.default !== true) {
        return true;
      }
    }
  }
  if (
    tool.annotations?.category &&
    filteredOutCategories.includes(tool.annotations?.category)
  ) {
    return true;
  }

  return false;
}

describe('server ownership lifecycle', () => {
  const servers: McpServer[] = [];
  type Directory = ReturnType<typeof createTempDir>;

  function ownershipTest(
    name: string,
    run: (dir: Directory) => Promise<void>,
    options = {},
  ): void {
    it(name, options, async () => {
      using dir = createTempDir('server-ownership-');
      sinon.stub(os, 'homedir').returns(dir.path);
      try {
        await run(dir);
      } finally {
        await Promise.allSettled(
          servers.splice(0).map(server => server.close()),
        );
      }
    });
  }

  async function fixture(
    directory: Directory,
    options: Partial<ParsedArguments> = {},
  ) {
    const config = createMockServerConfig({
      tabOwnershipDir: directory.path,
      usageStatistics: false,
      ...options,
    });
    const browserManager = sinon.createStubInstance(BrowserManager);
    const connection = createMockPuppeteerConnection();
    const browser = createMockPuppeteerBrowser(connection);
    browser.targets.returns([]);
    browserManager.ensureBrowser.resolves(browser);
    browserManager.getTabOwnershipBrowserId.returns('browser');
    const create = sinon.spy(McpContext, 'create');
    const server = await McpServer.from(config, {browserManager});
    servers.push(server);
    await server.callTool('list_pages');
    const context = create.returnValues[0];
    const adapter = create.firstCall.args[1].tabOwnership;
    return {
      server,
      browserManager,
      browser,
      connection,
      context,
      adapter,
      directory,
      config,
    };
  }

  const pausedOverride: Protocol.Fetch.RequestPausedEvent = {
    requestId: 'fetch-queued',
    frameId: 'frame-1',
    resourceType: 'Fetch',
    request: {
      url: 'https://fixture.test/items',
      method: 'GET',
      headers: {},
      initialPriority: 'High',
      referrerPolicy: 'no-referrer',
    },
  };

  async function ownedPageFixture(dir: Directory) {
    const f = await fixture(dir);
    await f.context.ensureBrowser();
    const target = createMockPuppeteerTarget({targetId: 'owned-target'});
    const page = createMockMcpPage({id: 42, target});
    const connection = f.connection;
    connection.send.withArgs('Target.getTargets').resolves({
      targetInfos: [
        target._getTargetInfo(),
        {...target._getTargetInfo(), targetId: 'other-visible'},
      ],
    });
    sinon.stub(f.context, 'getPageById').withArgs(42).returns(page);
    await f.adapter.registerCreated(page.targetId, async () => {});
    const session = createMockCDPSession();
    page.pptrPage.createCDPSession.resolves(session);
    return {...f, page, session, store: new OwnershipStore(f.directory.path)};
  }

  ownershipTest(
    'client abort retains the guarded effect and queue until settle',
    async dir => {
      const f = await ownedPageFixture(dir);
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      await f.server.connect(serverTransport);
      const client = new Client({name: 'guarded-abort-test', version: '1'});
      await client.connect(clientTransport);
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      f.page.close.callsFake(() => {
        started.resolve();
        return finish.promise;
      });
      const controller = new AbortController();
      const pending = client.callTool(
        {name: 'close_page', arguments: {pageId: 42}},
        {signal: controller.signal},
      );
      await started.promise;
      controller.abort();
      await assert.rejects(pending);
      let offered = false;
      const transfer = f.server
        .callTool('manage_page_ownership', {pageId: 42, action: 'offer'})
        .then(result => {
          offered = true;
          return result;
        });
      try {
        await settle();
        assert.strictEqual(offered, false);
        const record = await f.store.readTab({
          browserId: 'browser',
          targetId: f.page.targetId,
        });
        assert.ok(record);
        assert.strictEqual(record.transfer, undefined);
        await assert.rejects(f.adapter.bootstrap('omp', 'fixture-server'), {
          code: 'OWNERSHIP_BUSY',
        });
      } finally {
        finish.resolve();
        await transfer;
        await client.close();
      }
      sinon.assert.calledOnceWithExactly(f.page.close);
    },
  );

  ownershipTest(
    'publishes URL restrictions only after confirmed network cleanup',
    async dir => {
      const f = await ownedPageFixture(dir);
      const input = {
        pageId: 42,
        match: {url: 'https://fixture.test/items'},
        action: {type: 'continue'},
      };
      assert.strictEqual(
        (await f.server.callTool('add_network_override', input)).isError,
        undefined,
      );
      const disabled = Promise.withResolvers<object>();
      f.session.send.withArgs('Fetch.disable').returns(disabled.promise);
      const reload = f.server.applyConfig(
        createMockServerConfig({allowedUrlPattern: ['https://fixture.test/*']}),
      );
      try {
        await settle();
        sinon.assert.calledWithExactly(f.session.send, 'Fetch.disable');
        assert.strictEqual(f.config.resolved.allowedUrlPattern, undefined);
        sinon.assert.notCalled(f.browser.restrictNetwork);
      } finally {
        disabled.resolve({});
        await reload;
      }
      sinon.assert.calledOnceWithExactly(f.session.detach);
      assert.deepStrictEqual(f.config.resolved.allowedUrlPattern, [
        'https://fixture.test/*',
      ]);
      sinon.assert.calledOnceWithExactly(f.browser.restrictNetwork, {
        allowlist: ['https://fixture.test/*'],
        blocklist: undefined,
      });
      const record = await f.store.readTab({
        browserId: 'browser',
        targetId: f.page.targetId,
      });
      assert.strictEqual(
        record?.ownerSessionId,
        (await f.adapter.sessionInfo()).sessionId,
      );
      const restrictedCalls: Array<[string, Record<string, unknown>]> = [
        ['add_network_override', input],
        ['list_network_overrides', {pageId: 42}],
        [
          'remove_network_override',
          {pageId: 42, ruleId: 'e7bcad83-eebd-461a-8d0b-91f034228712'},
        ],
        ['clear_network_overrides', {pageId: 42}],
      ];
      for (const [name, args] of restrictedCalls) {
        const result = await f.server.callTool(name, args);
        assert.strictEqual(result.isError, true, name);
        assert.match(JSON.stringify(result), /allowlist|blocklist/);
      }
    },
  );

  ownershipTest(
    'rejects restrictions reload on cleanup failure while preserving policy and owner',
    async dir => {
      const f = await ownedPageFixture(dir);
      await f.context.addNetworkOverride(42, {
        match: {url: 'https://fixture.test/items'},
        action: {type: 'continue'},
      });
      f.session.send
        .withArgs('Fetch.disable')
        .rejects(new Error('disable rejected'));
      f.session.detach.rejects(new Error('detach rejected'));
      const before = await f.store.readTab({
        browserId: 'browser',
        targetId: f.page.targetId,
      });
      await assert.rejects(
        f.server.applyConfig(
          createMockServerConfig({
            blockedUrlPattern: ['https://blocked.test/*'],
          }),
        ),
        /cleanup/i,
      );
      assert.strictEqual(f.config.resolved.blockedUrlPattern, undefined);
      sinon.assert.notCalled(f.browser.restrictNetwork);
      assert.deepStrictEqual(
        await f.store.readTab({
          browserId: 'browser',
          targetId: f.page.targetId,
        }),
        before,
      );
      assert.deepStrictEqual(
        (await f.context.listNetworkOverrides(42)).rules,
        [],
      );
      await assert.rejects(
        f.context.managePageOwnership(42, {action: 'offer'}),
        /cleanup/i,
      );
      assert.deepStrictEqual(
        await f.store.readTab({
          browserId: 'browser',
          targetId: f.page.targetId,
        }),
        before,
      );
      f.session.send.withArgs('Fetch.disable').resolves({});
      f.session.detach.resolves();
    },
  );

  ownershipTest(
    'cleans a queued terminal action without waiting for its ownership lock',
    async dir => {
      const f = await ownedPageFixture(dir);
      await f.context.addNetworkOverride(42, {
        match: {url: 'https://fixture.test/items'},
        action: {type: 'fulfill', body: 'synthetic'},
      });
      const locked = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const holder = f.adapter.withOwnedTab(f.page.targetId, async () => {
        locked.resolve();
        await resume.promise;
      });
      await locked.promise;
      f.session.emit('Fetch.requestPaused', pausedOverride);
      await settle();
      try {
        await f.server.applyConfig(
          createMockServerConfig({
            allowedUrlPattern: ['https://fixture.test/*'],
          }),
        );
        sinon.assert.calledWithExactly(f.session.send, 'Fetch.failRequest', {
          requestId: 'fetch-queued',
          errorReason: 'Aborted',
        });
        sinon.assert.calledOnceWithExactly(f.session.detach);
        assert.deepStrictEqual(f.config.resolved.allowedUrlPattern, [
          'https://fixture.test/*',
        ]);
      } finally {
        resume.resolve();
        await holder;
        await settle();
      }
      assert.strictEqual(
        f.session.send
          .getCalls()
          .filter(call => call.args[0] === 'Fetch.fulfillRequest').length,
        0,
      );
      assert.strictEqual(
        f.session.send
          .getCalls()
          .filter(call => call.args[0] === 'Fetch.failRequest').length,
        1,
      );
    },
    {timeout: 10000},
  );

  ownershipTest(
    'unconfirmed terminal cleanup rejects reload and blocks ownership transfer',
    async dir => {
      const f = await ownedPageFixture(dir);
      await f.context.addNetworkOverride(42, {
        match: {url: 'https://fixture.test/items'},
        action: {type: 'fulfill', body: 'synthetic'},
      });
      const sent = Promise.withResolvers<void>();
      f.session.send.withArgs('Fetch.fulfillRequest').callsFake(async () => {
        sent.resolve();
        throw new Error('terminal unconfirmed');
      });
      f.session.emit('Fetch.requestPaused', pausedOverride);
      await sent.promise;
      const before = await f.store.readTab({
        browserId: 'browser',
        targetId: f.page.targetId,
      });
      await assert.rejects(
        f.server.applyConfig(
          createMockServerConfig({
            allowedUrlPattern: ['https://fixture.test/*'],
          }),
        ),
        /cleanup/i,
      );
      assert.strictEqual(f.config.resolved.allowedUrlPattern, undefined);
      await assert.rejects(
        f.context.managePageOwnership(42, {action: 'offer'}),
        /uncertain|terminal|cleanup/i,
      );
      assert.deepStrictEqual(
        await f.store.readTab({
          browserId: 'browser',
          targetId: f.page.targetId,
        }),
        before,
      );
    },
  );

  ownershipTest(
    'does not release the lease when cleanup and live-browser teardown are unconfirmed',
    async dir => {
      const f = await ownedPageFixture(dir);
      await f.context.addNetworkOverride(42, {
        match: {url: 'https://fixture.test/items'},
        action: {type: 'continue'},
      });
      await f.adapter.bootstrap('omp', 'fixture-server');
      f.session.send
        .withArgs('Fetch.disable')
        .rejects(new Error('disable unconfirmed'));
      f.session.detach.rejects(new Error('detach unconfirmed'));
      f.browserManager.close.rejects(new Error('disconnect unconfirmed'));
      await assert.rejects(f.server.close(), /cleanup/i);
      const contender = new TabSession(f.store);
      try {
        await assert.rejects(contender.bootstrap('omp', 'fixture-server'), {
          code: 'SESSION_IN_USE',
        });
      } finally {
        await contender.close();
      }
    },
  );

  for (const resource of ['screencast', 'trace']) {
    ownershipTest(
      `retains the lease when ${resource} stop rejects even after confirmed browser disconnect`,
      async dir => {
        const f = await fixture(dir);
        const pptrPage = createMockPuppeteerPage();
        const target = createMockPuppeteerTarget({
          page: pptrPage,
          targetId: 'recorded-target',
        });
        f.browser.targets.returns([target]);
        await f.context.createPagesSnapshot();
        const [page] = f.context.getPages();
        assert.ok(page);
        const recorder = sinon.createStubInstance(CdpScreenRecording);
        const stop =
          resource === 'screencast' ? recorder.stop : pptrPage.tracing.stop;
        const stopError = new Error(`${resource} stop unconfirmed`);
        stop.rejects(stopError);
        if (resource === 'screencast') {
          page.setScreenRecorder({
            recorder,
            filePath: '/tmp/unconfirmed-recording.mp4',
          });
        } else {
          page.setIsRunningPerformanceTrace(true);
        }
        await f.adapter.bootstrap('omp', 'fixture-server');
        const releaseLease = sinon.spy(TabSession.prototype, 'close');
        f.browserManager.close.callsFake(async () => {
          sinon.stub(f.browser, 'connected').get(() => false);
        });

        await assert.rejects(f.server.close(), error => {
          assert.ok(error instanceof AggregateError);
          assert.ok(error.errors.includes(stopError));
          return true;
        });

        assert.strictEqual(f.browser.connected, false);
        sinon.assert.calledWithExactly(stop);
        sinon.assert.calledOnceWithExactly(f.browserManager.close);
        sinon.assert.notCalled(releaseLease);
        const contender = new TabSession(new OwnershipStore(f.directory.path));
        try {
          await assert.rejects(contender.bootstrap('omp', 'fixture-server'), {
            code: 'SESSION_IN_USE',
          });
        } finally {
          await contender.close();
        }
      },
    );
  }

  ownershipTest(
    'releases the lease after failed network cleanup when browser disconnect is confirmed',
    async dir => {
      const f = await ownedPageFixture(dir);
      await f.context.addNetworkOverride(42, {
        match: {url: 'https://fixture.test/items'},
        action: {type: 'continue'},
      });
      const info = await f.adapter.bootstrap('omp', 'fixture-server');
      f.session.send
        .withArgs('Fetch.disable')
        .rejects(new Error('disable unconfirmed'));
      f.session.detach.rejects(new Error('detach unconfirmed'));
      f.browserManager.close.callsFake(async () => {
        sinon.stub(f.browser, 'connected').get(() => false);
      });
      await f.server.close();
      const contender = new TabSession(f.store);
      try {
        assert.strictEqual(
          (await contender.bootstrap('omp', 'fixture-server')).sessionId,
          info.sessionId,
        );
      } finally {
        await contender.close();
      }
    },
  );

  ownershipTest(
    'preserves one server session when its context reconnects',
    async dir => {
      const {server, browserManager, context, adapter} = await fixture(dir);
      const before = await adapter.sessionInfo();
      await server.callTool('list_pages');
      const replacement = createMockPuppeteerBrowser();
      replacement.targets.returns([]);
      browserManager.ensureBrowser.resolves(replacement);
      await server.callTool('list_pages');
      assert.strictEqual(context.browser, replacement);
      assert.strictEqual(
        (await adapter.sessionInfo()).sessionId,
        before.sessionId,
      );
    },
  );

  ownershipTest(
    'releases the lease after teardown failures only once teardown settles',
    async dir => {
      const {server, browserManager, context, adapter, directory} =
        await fixture(dir);
      const info = await adapter.bootstrap('omp', 'fixture-server');
      sinon
        .stub(context, 'dispose')
        .throws(new Error('context teardown failed'));
      browserManager.close.throws(new Error('browser teardown failed'));
      await server.close();
      const contender = new TabSession(new OwnershipStore(directory.path));
      try {
        assert.strictEqual(
          (await contender.bootstrap('omp', 'fixture-server')).sessionId,
          info.sessionId,
        );
      } finally {
        await contender.close();
      }
    },
  );

  ownershipTest(
    'holds the lease until an admitted guarded effect settles after browser teardown',
    async dir => {
      const {server, browserManager, adapter, directory} = await fixture(dir);
      const info = await adapter.bootstrap('omp', 'fixture-server');
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const rollback = sinon.stub().resolves();
      const effect = adapter.withActiveSession(async () => {
        started.resolve();
        await finish.promise;
        await adapter.registerCreated('late-created-target', rollback);
      });
      await started.promise;
      const closed = server.close();
      const contender = new TabSession(new OwnershipStore(directory.path));
      try {
        await assert.rejects(adapter.bootstrap('omp', 'fixture-server'), {
          code: 'OWNERSHIP_BUSY',
        });
        await assert.rejects(contender.bootstrap('omp', 'fixture-server'), {
          code: 'SESSION_IN_USE',
        });
        await settle();
        sinon.assert.calledOnceWithExactly(browserManager.close);
        finish.resolve();
        await assert.rejects(effect, /late-created-target/);
        await closed;
        sinon.assert.notCalled(rollback);
        assert.strictEqual(
          (await contender.bootstrap('omp', 'fixture-server')).sessionId,
          info.sessionId,
        );
      } finally {
        finish.resolve();
        await effect.catch(() => {});
        await closed;
        await contender.close();
      }
    },
  );

  ownershipTest(
    'waits for disconnected network cleanup before asking for a replacement browser',
    async dir => {
      const {server, browserManager, browser, context} = await fixture(dir);
      await server.callTool('list_pages');
      Object.defineProperty(browser, 'connected', {
        get: () => false,
        configurable: true,
      });
      const cleanup = Promise.withResolvers<void>();
      const dispose = sinon
        .stub(context, 'disposeNetworkOverrides')
        .returns(cleanup.promise);
      const replacement = createMockPuppeteerBrowser();
      replacement.targets.returns([]);
      browserManager.ensureBrowser.resolves(replacement);
      browserManager.ensureBrowser.resetHistory();
      const call = server.callTool('list_pages');
      try {
        await settle();
        sinon.assert.calledOnceWithExactly(dispose);
        sinon.assert.notCalled(browserManager.ensureBrowser);
      } finally {
        cleanup.resolve();
        await call;
      }
      assert.strictEqual(context.browser, replacement);
      sinon.assert.calledOnceWithExactly(
        browserManager.ensureBrowser,
        sinon.match.number,
        sinon.match.instanceOf(AbortSignal),
      );
    },
  );

  ownershipTest(
    'awaits cleanup before resetting connected browser state',
    async dir => {
      const {server, browserManager, browser, context} = await fixture(dir);
      await server.callTool('list_pages');
      const cleanup = Promise.withResolvers<void>();
      sinon.stub(context, 'disposeNetworkOverrides').returns(cleanup.promise);
      const replacement = createMockPuppeteerBrowser();
      replacement.targets.returns([]);
      browserManager.ensureBrowser.resolves(replacement);
      const call = server.callTool('list_pages');
      try {
        await settle();
        assert.strictEqual(context.browser, browser);
      } finally {
        cleanup.resolve();
        await call;
      }
      assert.strictEqual(context.browser, replacement);
    },
  );

  ownershipTest(
    'waits for network cleanup before disposal and browser disconnect',
    async dir => {
      const {server, browserManager, context} = await fixture(dir);
      const cleanup = Promise.withResolvers<void>();
      const release = sinon
        .stub(context, 'disposeNetworkOverrides')
        .returns(cleanup.promise);
      const releaseLease = sinon.spy(TabSession.prototype, 'close');
      const dispose = sinon.spy(context, 'dispose');
      const disconnect = Promise.withResolvers<void>();
      browserManager.close.returns(disconnect.promise);
      const closed = server.close();
      try {
        await settle();
        sinon.assert.calledOnceWithExactly(release);
        sinon.assert.notCalled(releaseLease);
        sinon.assert.notCalled(dispose);
        sinon.assert.notCalled(browserManager.close);
        cleanup.resolve();
        await settle();
        sinon.assert.calledOnceWithExactly(dispose);
        sinon.assert.calledOnceWithExactly(browserManager.close);
        sinon.assert.notCalled(releaseLease);
      } finally {
        cleanup.resolve();
        disconnect.resolve();
        await closed;
      }
      sinon.assert.calledOnceWithExactly(releaseLease);
    },
  );

  ownershipTest(
    'awaits idle network cleanup before resetting context and preserves its session on reconnect',
    async dir => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const f = await fixture(dir, {idleTimeout: '1s'});
      const info = await f.adapter.sessionInfo();
      const cleanup = Promise.withResolvers<void>();
      const release = sinon
        .stub(f.context, 'disposeNetworkOverrides')
        .returns(cleanup.promise);
      const releaseLease = sinon.spy(TabSession.prototype, 'close');
      try {
        await clock.tickAsync(1_000);
        sinon.assert.calledOnceWithExactly(release);
        sinon.assert.notCalled(f.browserManager.close);
        sinon.assert.notCalled(releaseLease);
        assert.strictEqual(f.context.browser, f.browser);
      } finally {
        cleanup.resolve();
        await clock.tickAsync(0);
        release.restore();
      }
      sinon.assert.calledOnceWithExactly(f.browserManager.close);
      assert.throws(() => f.context.browser, /Not connected/);
      const replacement = createMockPuppeteerBrowser(f.connection);
      f.browserManager.ensureBrowser.resolves(replacement);
      assert.strictEqual(
        (await f.server.callTool('list_pages')).isError,
        undefined,
      );
      assert.strictEqual(f.context.browser, replacement);
      assert.strictEqual(
        (await f.adapter.sessionInfo()).sessionId,
        info.sessionId,
      );
      sinon.assert.notCalled(releaseLease);
    },
  );

  ownershipTest(
    'keeps live browser state and its session after idle network cleanup fails',
    async dir => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout'],
      });
      const f = await fixture(dir, {idleTimeout: '1s'});
      const info = await f.adapter.sessionInfo();
      const release = sinon
        .stub(f.context, 'disposeNetworkOverrides')
        .rejects(new Error('cleanup unconfirmed'));
      const releaseLease = sinon.spy(TabSession.prototype, 'close');
      try {
        await clock.tickAsync(1_000);
        sinon.assert.calledOnceWithExactly(release);
        sinon.assert.notCalled(f.browserManager.close);
        sinon.assert.notCalled(releaseLease);
        assert.strictEqual(f.context.browser, f.browser);
        assert.strictEqual(
          (await f.adapter.sessionInfo()).sessionId,
          info.sessionId,
        );
      } finally {
        release.restore();
      }
    },
  );

  ownershipTest(
    'cleans up after real stdio EOF and preserves the transport close callback',
    async dir => {
      const {server, browserManager, context} = await fixture(dir);
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const transport = new StdioServerTransport(stdin, stdout);
      const previous = sinon.stub();
      transport.onclose = previous;
      await server.connect(transport);
      const cleanup = Promise.withResolvers<void>();
      const release = sinon
        .stub(context, 'disposeNetworkOverrides')
        .returns(cleanup.promise);
      stdin.end();
      try {
        await settle();
        sinon.assert.calledOnceWithExactly(previous);
        sinon.assert.calledOnceWithExactly(release);
        sinon.assert.notCalled(browserManager.close);
      } finally {
        cleanup.resolve();
        await server.close();
        stdin.destroy();
        stdout.destroy();
      }
      sinon.assert.calledOnceWithExactly(browserManager.close);
    },
  );

  ownershipTest(
    'retains one close operation through recursive SDK onclose notification',
    async dir => {
      const {server, browserManager, context} = await fixture(dir);
      const cleanup = Promise.withResolvers<void>();
      const release = sinon
        .stub(context, 'disposeNetworkOverrides')
        .returns(cleanup.promise);
      const sdkClose = sinon
        .stub(server.server, 'close')
        .callsFake(async () => {
          server.server.server.onclose?.();
        });
      server.server.server.onclose?.();
      const closed = server.close();
      try {
        await settle();
        sinon.assert.calledOnceWithExactly(release);
        sinon.assert.notCalled(browserManager.close);
      } finally {
        cleanup.resolve();
        await closed;
      }
      await server.close();
      sinon.assert.calledOnceWithExactly(sdkClose);
      sinon.assert.calledOnceWithExactly(browserManager.close);
    },
  );

  ownershipTest(
    'does not rebuild context state when browser acquisition resolves after shutdown',
    async dir => {
      const {server, browserManager, browser, context} = await fixture(dir);
      const acquired = Promise.withResolvers<typeof browser>();
      const started = Promise.withResolvers<void>();
      browserManager.ensureBrowser.callsFake(() => {
        started.resolve();
        return acquired.promise;
      });
      const snapshot = sinon.spy(context, 'createPagesSnapshot');
      const call = server.callTool('list_pages');
      await started.promise;
      await server.close();
      acquired.resolve(browser);
      assert.strictEqual((await call).isError, true);
      sinon.assert.notCalled(snapshot);
      assert.throws(() => context.browser, /Not connected/);
    },
  );
});
