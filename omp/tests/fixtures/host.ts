/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
} from '@oh-my-pi/pi-ai';
import * as sdk from '@oh-my-pi/pi-coding-agent';
import * as mcp from '@oh-my-pi/pi-coding-agent/mcp';
import type {MCPServerConnection} from '@oh-my-pi/pi-coding-agent/mcp';
import {initializeExtensions} from '@oh-my-pi/pi-coding-agent/modes/runtime-init';
import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';

import {publicTools} from '../../catalog.mjs';

const testRoot = process.env.OMP_BROWSER_TEST_ROOT;
assert.ok(
  testRoot && process.env.HOME?.startsWith(testRoot + path.sep),
  'Use npm run test:omp to isolate HOME before SDK imports',
);
assert.equal(sdk.VERSION, '19.5.0');
export const version = {
  upstreamVersion: '1.13.0',
  pluginVersion: '1.13.0-y.1234567',
  sourceCommit: '1234567890abcdef1234567890abcdef12345678',
  buildKind: 'release',
};
export const extensionPath = fileURLToPath(
  new URL('../../extension.mjs', import.meta.url),
);
export const serverPath = fileURLToPath(
  new URL('./mcp-server.mjs', import.meta.url),
);
export const native = {
  ...mcp,
  customToolToDefinition: sdk.customToolToDefinition,
};
export {sdk};

export interface Trace {
  pid: number;
  event?: string;
  marker?: string;
  argv?: string[];
  environment?: {
    extra?: string;
    root?: string;
    discovery?: string;
    thirdParty?: string;
  };
  name?: string;
  method?: string;
  conversationId?: string;
  params?: {name?: string; arguments?: Record<string, unknown>};
}

export async function fixtureDirectory(prefix: string) {
  return await mkdtemp(path.join(testRoot, prefix));
}

export async function fixture() {
  const root = await mkdtemp(path.join(testRoot, 'native-'));
  const controlPath = path.join(root, 'control.json');
  let controls: Record<string, unknown> = {version};
  const control = async (changes: Record<string, unknown>) => {
    controls = {...controls, ...changes};
    await writeFile(controlPath, JSON.stringify(controls));
  };
  await control({});
  const connections: MCPServerConnection[] = [];
  const bridge = {
    ...native,
    async connectToServer(...args: Parameters<typeof mcp.connectToServer>) {
      const connection = await mcp.connectToServer(...args);
      connections.push(connection);
      return connection;
    },
  };
  const launcher = path.join(root, 'run.sh');
  await writeFile(
    launcher,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(serverPath)} ${JSON.stringify(root)} "$@"\n`,
    {mode: 0o700},
  );
  const config = {
    command: 'sh',
    args: [launcher, '--browserUrl=http://127.0.0.1:1', '--pageIdRouting'],
    cwd: root,
    timeout: 5000,
  };
  const probe = await native.connectToServer('chrome-devtools', config, {
    live: true,
    idleMs: 0,
  });
  let wireTools;
  try {
    wireTools = await native.listTools(probe);
  } finally {
    await native.disconnectServer(probe);
  }
  const tools = publicTools(wireTools);
  await rename(
    path.join(root, 'calls.jsonl'),
    path.join(root, 'install.jsonl'),
  );
  const trace = async (): Promise<Trace[]> => {
    try {
      return (await readFile(path.join(root, 'calls.jsonl'), 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line));
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return [];
      }
      throw error;
    }
  };
  const until = async (predicate: (entries: Trace[]) => boolean) => {
    // На Linux уведомления каталога могут объединять несколько записей журнала.
    const deadline = performance.now() + 5000;
    while (!predicate(await trace())) {
      if (performance.now() >= deadline) {
        throw new Error('Fixture event deadline');
      }
      await delay(10);
    }
  };
  const releaseAll = async () => {
    for (const entry of await trace()) {
      if (entry.event === 'held' && entry.name) {
        await writeFile(
          path.join(root, `release-${entry.pid}-${entry.name}`),
          'release',
        );
      }
    }
  };
  return {
    root,
    config,
    tools,
    wireTools,
    bridge,
    connections,
    control,
    trace,
    until,
    releaseAll,
    async pool(serverConfig = config) {
      // Intentionally exercise the new module-loading boundary after native SDK setup.
      const {BrowserSessionPool} = await import('../../session-pool.mjs');
      return new BrowserSessionPool({
        serverConfig,
        expectedVersion: version,
        tools,
        sdk: bridge,
      });
    },
    async release(pid: number, name: string) {
      await writeFile(path.join(root, `release-${pid}-${name}`), 'release');
    },
    async close() {
      await releaseAll();
      for (const connection of connections) {
        await mcp.disconnectServer(connection);
      }
      await rm(root, {recursive: true, force: true});
    },
  };
}

export function callContext(
  conversationId = 'host-root',
  signal?: AbortSignal,
  onUpdate?: (update: unknown) => void,
) {
  return {
    toolCallId: crypto.randomUUID(),
    signal,
    onUpdate,
    ctx: {
      sessionManager: {getSessionId: () => conversationId},
      cwd: process.env.HOME,
      agent: {kind: 'main', id: 'not-the-conversation'},
      modelRegistry: undefined,
      model: undefined,
      localProtocolOptions: undefined,
      isIdle: () => true,
      hasPendingMessages: () => false,
      abort() {},
    },
  };
}

export async function startHost(
  session: sdk.AgentSession,
  mode: 'tui' | 'print' = 'print',
) {
  await initializeExtensions(session, {
    mode,
    reportSendError(_action, error) {
      throw error;
    },
    reportRuntimeError(error) {
      throw new Error(error.message);
    },
  });
}

export async function agentFixture(
  respond?: (context: Context) => AssistantMessage['content'],
) {
  const root = await mkdtemp(path.join(testRoot, 'sdk-'));
  const agentDir = path.join(root, 'agent');
  await mkdir(agentDir, {mode: 0o700});
  const authStorage = await sdk.AuthStorage.create(':memory:');
  const modelRegistry = new sdk.ModelRegistry(
    authStorage,
    path.join(root, 'models.yml'),
    {
      ignoreLocalModelConfig: true,
      settings: sdk.Settings.isolated(),
      cacheDbPath: path.join(root, 'models.db'),
      fetch: Object.assign(
        async () => {
          throw new Error('Fixture refuses model discovery network');
        },
        {
          preconnect() {
            throw new Error('Fixture refuses model preconnect');
          },
        },
      ),
    },
  );
  const provider = `browser-fixture-${crypto.randomUUID()}`;
  modelRegistry.registerProvider(provider, {
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'fixture-only',
    api: 'openai-completions',
    ...(respond
      ? {
          stream(model: Model<Api>, context: Context) {
            const content = respond(context);
            const reason = content.some(part => part.type === 'toolCall')
              ? 'toolUse'
              : 'stop';
            const message: AssistantMessage = {
              role: 'assistant',
              content,
              api: model.api,
              provider: model.provider,
              model: model.id,
              stopReason: reason,
              timestamp: Date.now(),
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  total: 0,
                },
              },
            };
            const stream = new AssistantMessageEventStream();
            stream.push({type: 'start', partial: message});
            for (const [contentIndex, part] of content.entries()) {
              if (part.type === 'toolCall') {
                stream.push({
                  type: 'toolcall_start',
                  contentIndex,
                  partial: message,
                });
                stream.push({
                  type: 'toolcall_end',
                  contentIndex,
                  toolCall: part,
                  partial: message,
                });
              } else if (part.type === 'text') {
                stream.push({
                  type: 'text_start',
                  contentIndex,
                  partial: message,
                });
                stream.push({
                  type: 'text_delta',
                  contentIndex,
                  delta: part.text,
                  partial: message,
                });
                stream.push({
                  type: 'text_end',
                  contentIndex,
                  content: part.text,
                  partial: message,
                });
              }
            }
            stream.push({type: 'done', reason, message});
            return stream;
          },
        }
      : {}),
    models: [
      {
        id: 'fixture',
        name: 'Fixture',
        reasoning: false,
        input: ['text'],
        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0},
        contextWindow: respond ? 1_000_000 : 10000,
        maxTokens: 1000,
      },
    ],
  });
  const model = modelRegistry.find(provider, 'fixture');
  assert.ok(model);
  const options = {
    cwd: root,
    agentDir,
    authStorage,
    modelRegistry,
    model,
    sessionManager: sdk.SessionManager.inMemory(root),
    settings: sdk.Settings.isolated(),
    cacheWarming: 'off',
    deferHintCompression: true,
    autoTitle: false,
    suppressAutoPrewalk: true,
    bindProcessState: false,
    enableMCP: false,
    enableLsp: false,
    enableIrc: false,
    disableExtensionDiscovery: true,
    skills: [],
    rules: [],
    contextFiles: [],
    promptTemplates: [],
    slashCommands: [],
    noContextFiles: true,
    excludeAgentsMd: true,
    workspaceTree: {
      rootPath: root,
      rendered: '',
      truncated: false,
      totalLines: 0,
      agentsMdFiles: [],
    },
    skipPythonPreflight: true,
    hasUI: false,
    interactivePrompts: false,
    systemPrompt: 'Isolated browser extension fixture. Do not call a model.',
  };
  return {
    root,
    options,
    async close() {
      modelRegistry.unregisterProvider(provider);
      authStorage.close();
      await rm(root, {recursive: true, force: true});
    },
  };
}
