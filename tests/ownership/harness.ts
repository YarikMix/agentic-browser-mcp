/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import net from 'node:net';
import path from 'node:path';
import type {Browser, Page} from 'puppeteer';

import {createTempDir, withBrowser} from '../utils.js';

export interface OwnershipClient {
  client: Client;
  pid: number;
  close(): Promise<void>;
  stderr(): string;
}

export class OwnershipResources {
  readonly #clients = new Set<OwnershipClient>();

  constructor(
    private readonly closeRelay: () => Promise<void>,
    private readonly closeBrowser: () => Promise<void>,
  ) {}

  track(client: Client, pid: number, stderr: () => string): OwnershipClient {
    let closing: Promise<void> | undefined;
    const handle: OwnershipClient = {
      client,
      pid,
      stderr,
      close: async () => {
        if (!this.#clients.has(handle)) {
          return;
        }
        closing ??= client
          .close()
          .then(() => {
            this.#clients.delete(handle);
          })
          .finally(() => {
            closing = undefined;
          });
        await closing;
      },
    };
    this.#clients.add(handle);
    return handle;
  }

  async run(callback: () => Promise<void>): Promise<void> {
    const errors: unknown[] = [];
    try {
      await callback();
    } catch (error: unknown) {
      errors.push(error);
    }
    const results = await Promise.allSettled(
      [...this.#clients].map(client => client.close()),
    );
    for (const result of results) {
      if (result.status === 'rejected') {
        errors.push(result.reason);
      }
    }
    for (const cleanup of [this.closeRelay, this.closeBrowser]) {
      try {
        await cleanup();
      } catch (error: unknown) {
        errors.push(error);
      }
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(
        errors,
        'Ownership harness callback or cleanup failed.',
      );
    }
  }
}

interface OwnershipRelay {
  endpoint: string;
  disconnect(): number;
  passthrough(): void;
  close(): Promise<void>;
}

async function createRelay(endpoint: string): Promise<OwnershipRelay> {
  const upstream = new URL(endpoint);
  const sockets = new Set<net.Socket>();
  let disconnected = false;
  const server = net.createServer(socket => {
    if (disconnected) {
      socket.destroy();
      return;
    }
    const target = net.connect(Number(upstream.port), upstream.hostname);
    for (const connection of [socket, target]) {
      sockets.add(connection);
      connection.on('close', () => sockets.delete(connection));
      connection.on('error', () => {
        socket.destroy();
        target.destroy();
      });
    }
    socket.on('close', () => target.destroy());
    target.on('close', () => socket.destroy());
    socket.pipe(target);
    target.pipe(socket);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const relayEndpoint = new URL(endpoint);
  relayEndpoint.host = `127.0.0.1:${address.port}`;
  const relay: OwnershipRelay = {
    endpoint: relayEndpoint.href,
    disconnect() {
      disconnected = true;
      const count = sockets.size;
      for (const socket of sockets) {
        socket.destroy();
      }
      return count;
    },
    passthrough() {
      disconnected = false;
    },
    async close() {
      this.disconnect();
      await new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
      });
    },
  };
  return relay;
}

interface OwnershipBrowser {
  browser: Browser;
  humanTab: Page;
  ownershipDir: string;
  stateDir: string;
  endpoint: string;
  relay: OwnershipRelay;
  startClient(throughRelay?: boolean): Promise<OwnershipClient>;
}

export async function withOwnershipBrowser(
  callback: (harness: OwnershipBrowser) => Promise<void>,
  options: {ownershipDir?: string; stateDir?: string; port?: number} = {},
): Promise<void> {
  using directory = createTempDir('session-tabs-live-');
  await withBrowser(
    async (browser, humanTab) => {
      const endpoint = browser.wsEndpoint();
      const url = new URL(endpoint);
      assert.match(url.pathname, /^\/devtools\/browser\/[a-f0-9-]+$/i);
      assert.notEqual(url.port, '9333');
      const ownershipDir = options.ownershipDir ?? directory.path;
      const stateDir =
        options.stateDir ??
        path.join(
          directory.path,
          'home',
          '.local/share/chrome-devtools-mcp/client-sessions',
        );
      const home = path.resolve(stateDir, '../../../..');
      const relay = await createRelay(endpoint);
      const resources = new OwnershipResources(
        () => relay.close(),
        async () => {
          if (browser.connected) {
            await browser.close();
          }
        },
      );
      await resources.run(async () => {
        await callback({
          browser,
          humanTab,
          ownershipDir,
          stateDir,
          endpoint,
          relay,
          async startClient(throughRelay = false) {
            const transport = new StdioClientTransport({
              command: process.execPath,
              args: [
                path.resolve(
                  new URL(
                    '../../src/bin/chrome-devtools-mcp.js',
                    import.meta.url,
                  ).pathname,
                ),
                '--wsEndpoint',
                throughRelay ? relay.endpoint : endpoint,
                '--tabOwnershipDir',
                ownershipDir,
                '--bringPagesToFront=false',
                '--usageStatistics=false',
                '--experimentalStructuredContent',
              ],
              env: {
                ...process.env,
                HOME: home,
                PI_SESSION_ID: 'stale-fixture-parent',
                CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true',
                CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: 'true',
                CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: 'true',
                NODE_DEBUG: 'mcp:log',
              },
              stderr: 'pipe',
            });
            let stderr = '';
            transport.stderr?.on('data', chunk => {
              stderr += chunk.toString();
            });
            const client = new Client({
              name: 'session-tabs-test',
              version: '1',
            });
            try {
              await client.connect(transport);
            } catch (error) {
              await transport.close();
              throw error;
            }
            const pid = transport.pid;
            assert.ok(pid);
            return resources.track(client, pid, () => stderr);
          },
        });
      });
    },
    {
      pipe: false,
      args: [
        `--ownership-test-run=${randomUUID()}`,
        ...(options.port ? [`--remote-debugging-port=${options.port}`] : []),
      ],
    },
  );
}
