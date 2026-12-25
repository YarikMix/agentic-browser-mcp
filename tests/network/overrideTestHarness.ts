/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {createServer, connect, type Socket} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {setTimeout} from 'node:timers/promises';
import {executablePath} from 'puppeteer';

import {
  puppeteer,
  type Page,
  type Browser,
} from '../../src/third_party/browser.js';
import {zod, type CallToolResult} from '../../src/third_party/index.js';

const messageSchema = zod.object({message: zod.string()});
const protocolSchema = zod.object({
  id: zod.number().optional(),
  method: zod.string().optional(),
  sessionId: zod.string().optional(),
  params: zod
    .object({
      sessionId: zod.string().optional(),
      targetId: zod.string().optional(),
      targetInfo: zod
        .object({targetId: zod.string(), type: zod.string(), url: zod.string()})
        .optional(),
      requestId: zod.string().optional(),
      networkId: zod.string().optional(),
      resourceType: zod.string().optional(),
      request: zod.object({url: zod.string(), method: zod.string()}).optional(),
    })
    .optional(),
  result: zod.object({sessionId: zod.string().optional()}).optional(),
});

interface OverrideProtocolMessage {
  direction: string;
  id?: number;
  method?: string;
  sessionId?: string;
  params?: {
    sessionId?: string;
    targetId?: string;
    targetInfo?: {targetId: string; type: string; url: string};
    requestId?: string;
    networkId?: string;
    resourceType?: string;
    request?: {url: string; method: string};
  };
  result?: {sessionId?: string};
}

export class OverrideClient {
  readonly client: Client = new Client({
    name: 'override-acceptance',
    version: '1.0.0',
  });
  readonly transport: StdioClientTransport;
  #stderr = '';

  constructor(
    endpoint: string,
    readonly routing: boolean,
    ownershipDir: string,
  ) {
    this.transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        new URL('../../src/bin/chrome-devtools-mcp.js', import.meta.url)
          .pathname,
        '--tabOwnershipDir',
        ownershipDir,
        '--wsEndpoint',
        endpoint,
        `--pageIdRouting=${routing}`,
        '--bringPagesToFront=false',
        '--redactNetworkHeaders=false',
        '--usageStatistics=false',
        '--experimentalStructuredContent=true',
      ],
      env: {
        ...process.env,
        HOME: path.join(ownershipDir, 'home'),
        NODE_DEBUG: 'puppeteer:*',
        CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true',
        CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: 'true',
      },
      stderr: 'pipe',
    });
    this.transport.stderr?.on('data', chunk => {
      this.#stderr += String(chunk);
    });
  }

  async call(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<CallToolResult> {
    const result = await this.client.callTool({name, arguments: args});
    assert.notEqual(result.isError, true, JSON.stringify(result));
    return result;
  }

  async override(
    name: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const result = await this.call(name, args);
    const {message} = messageSchema.parse(result.structuredContent);
    const value: unknown = JSON.parse(message);
    return value;
  }

  async pageId(url: string): Promise<number> {
    const result = await this.call('list_pages');
    const {pages} = zod
      .object({
        pages: zod.array(zod.object({id: zod.number(), url: zod.string()})),
      })
      .parse(result.structuredContent);
    const page = pages.find(page => page.url === url);
    assert.ok(page, `Missing page ${url}`);
    return page.id;
  }

  async newPage(url: string): Promise<number> {
    await this.call('new_page', {url});
    return await this.pageId(url);
  }

  async evaluate(pageId: number, source: string): Promise<unknown> {
    if (!this.routing) {
      await this.call('select_page', {pageId});
    }
    const result = await this.call('evaluate_script', {
      ...(this.routing ? {pageId} : {}),
      function: source,
      waitForStableDom: false,
    });
    const {message} = messageSchema.parse(result.structuredContent);
    const match = /```json\n([\s\S]*?)\n```/.exec(message);
    assert.ok(match?.[1], message);
    const value: unknown = JSON.parse(match[1]);
    return value;
  }

  protocol(): OverrideProtocolMessage[] {
    return this.#stderr
      .split('\n')
      .slice(0, -1)
      .flatMap(line => {
        if (!line.toLowerCase().includes('puppeteer:protocol:')) {
          return [];
        }
        const start = line.indexOf('{');
        if (start < 0) {
          return [];
        }
        const value: unknown = JSON.parse(line.slice(start));
        return [
          {
            direction: line.includes('SEND') ? 'send' : 'receive',
            ...protocolSchema.parse(value),
          },
        ];
      });
  }

  overrideTargets(): string[] {
    const messages = this.protocol();
    const targets = new Map<string, string>();
    for (const message of messages) {
      if (
        message.method === 'Target.attachedToTarget' &&
        message.params?.sessionId &&
        message.params.targetInfo
      ) {
        targets.set(
          message.params.sessionId,
          message.params.targetInfo.targetId,
        );
      }
      if (message.result?.sessionId) {
        const command = messages.find(
          command =>
            command.direction === 'send' &&
            command.id === message.id &&
            command.method === 'Target.attachToTarget',
        );
        if (command?.params?.targetId) {
          targets.set(message.result.sessionId, command.params.targetId);
        }
      }
    }
    return messages
      .filter(
        message =>
          message.direction === 'send' && message.method === 'Fetch.enable',
      )
      .map(message => {
        assert.ok(message.sessionId);
        const target = targets.get(message.sessionId);
        assert.ok(target, 'Fetch session must have a known target');
        return target;
      });
  }

  assertScopedCommands(): void {
    const messages = this.protocol();
    const sessions = new Set(
      messages
        .filter(message => message.method === 'Fetch.enable')
        .map(message => message.sessionId),
    );
    assert.ok(sessions.size > 0, 'Protocol diagnostics captured Fetch.enable');
    const commands = messages
      .filter(
        message =>
          message.direction === 'send' && sessions.has(message.sessionId),
      )
      .map(message => message.method);
    for (const command of commands) {
      assert.ok(
        command?.startsWith('Fetch.'),
        `Unexpected override-session command ${command}`,
      );
    }
    assert.deepEqual(
      messages
        .filter(
          message =>
            message.direction === 'send' &&
            /^(Network\.(setCacheDisabled|clearBrowserCache|setBypassServiceWorker|.*Cookies?)|Storage\.(clearData|delete)|ServiceWorker\.unregister)/.test(
              message.method ?? '',
            ),
        )
        .map(message => message.method),
      [],
    );
  }
}

export async function until(
  check: () => boolean | Promise<boolean>,
  label: string,
): Promise<void> {
  const deadline = Date.now() + 10000;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `Timed out: ${label}`);
    await setTimeout(25);
  }
}

export async function pageAt(pages: Page[], url: string): Promise<Page> {
  const page = pages.find(page => page.url() === url);
  assert.ok(page, `Missing harness page ${url}`);
  return page;
}

export async function fetchResult(
  page: Page,
  url: string,
  tag: string = 'harness',
): Promise<{
  status?: number;
  body?: string;
  header?: string | null;
  error?: boolean;
}> {
  return await page.evaluate(
    async (url, tag) => {
      try {
        const response = await fetch(url, {headers: {'x-test-client': tag}});
        return {
          status: response.status,
          body: await response.text(),
          header: response.headers.get('x-override'),
        };
      } catch {
        return {error: true};
      }
    },
    url,
    tag,
  );
}

export async function withOverrideBrowser(
  controlUrl: string,
  run: (fixture: {
    browser: Browser;
    control: Page;
    a: OverrideClient;
    b: OverrideClient;
    disconnectA: () => void;
    createClient: () => Promise<OverrideClient>;
  }) => Promise<void>,
  routing: boolean = true,
): Promise<void> {
  const browser = await puppeteer.launch({
    executablePath:
      process.env.PUPPETEER_EXECUTABLE_PATH ?? (await executablePath()),
    headless: true,
    pipe: false,
    debuggingPort: 0,
    args: ['--site-per-process'],
  });
  const sockets = new Set<Socket>();
  const upstream = new URL(browser.wsEndpoint());
  // A dedicated TCP relay lets this test drop A's CDP connection without touching B or Chrome.
  const relay = createServer(socket => {
    const remote = connect(Number(upstream.port), upstream.hostname);
    sockets.add(socket);
    sockets.add(remote);
    socket.pipe(remote).pipe(socket);
    for (const [source, peer] of [
      [socket, remote],
      [remote, socket],
    ]) {
      source?.on('error', () => peer?.destroy());
      source?.on('close', () => {
        peer?.destroy();
        if (source) {
          sockets.delete(source);
        }
      });
    }
  });
  const disconnectA = () => {
    for (const socket of sockets) {
      socket.destroy();
    }
  };
  const ownershipDir = await mkdtemp(
    path.join(os.tmpdir(), 'override-ownership-'),
  );
  const extraClients: OverrideClient[] = [];
  const createClient = async () => {
    const client = new OverrideClient(
      browser.wsEndpoint(),
      routing,
      ownershipDir,
    );
    extraClients.push(client);
    await client.client.connect(client.transport);
    return client;
  };
  let a: OverrideClient | undefined;
  let b: OverrideClient | undefined;
  try {
    const control = await browser.newPage();
    await control.goto(controlUrl);
    await new Promise<void>(resolve => relay.listen(0, '127.0.0.1', resolve));
    const address = relay.address();
    assert.ok(address && typeof address !== 'string');
    const endpoint = new URL(upstream);
    endpoint.port = String(address.port);
    a = new OverrideClient(endpoint.href, routing, ownershipDir);
    b = new OverrideClient(browser.wsEndpoint(), routing, ownershipDir);
    await a.client.connect(a.transport);
    await b.client.connect(b.transport);
    assert.ok(a.transport.pid);
    assert.ok(b.transport.pid);
    assert.notEqual(a.transport.pid, b.transport.pid);
    await run({browser, control, a, b, disconnectA, createClient});
  } finally {
    await Promise.allSettled([
      a?.client.close(),
      b?.client.close(),
      ...extraClients.map(client => client.client.close()),
    ]);
    disconnectA();
    await new Promise<void>(resolve => relay.close(() => resolve()));
    await browser.close();
    await rm(ownershipDir, {recursive: true, force: true});
  }
}
