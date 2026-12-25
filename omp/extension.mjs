/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {normalizeSchemaForMCP} from '@oh-my-pi/pi-ai/utils/schema';
import {parseArgs} from '@oh-my-pi/pi-coding-agent/cli/args';
import {
  createMCPToolName,
  createLegacyMCPToolName,
} from '@oh-my-pi/pi-coding-agent/mcp';
import {jsx} from '@oh-my-pi/pi-tui';
import {getMCPConfigPath, workerHostEntry} from '@oh-my-pi/pi-utils';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {readCatalog} from './catalog.mjs';
import {
  BrowserSessionPool,
  managedPaths,
  readManagedProfile,
} from './session-pool.mjs';

function browserLabel(operation, args, options, result) {
  const page =
    Number.isSafeInteger(args?.pageId) && args.pageId >= 0
      ? ` · page ${args.pageId}`
      : '';
  const status = options.cancelled
    ? 'aborted'
    : options.isError || result?.isError || result?.details?.isError
      ? 'error'
      : options.isPartial
        ? 'running'
        : result
          ? 'ok'
          : 'pending';
  const image =
    result?.content?.some(block => block.type === 'image') ||
    result?.details?.images?.length > 0;
  // Только имя из каталога, числовой pageId и локальные статусы, не текст страницы.
  return `${operation}${page} · ${status}${image ? ' · image attached' : ''}`;
}

function browserCard(operation, args, options, result) {
  const header = jsx('text', {
    spans: [
      {
        t: browserLabel(operation, args, options, result),
        s:
          options.cancelled || result?.isError || result?.details?.isError
            ? 'error'
            : 'accent',
      },
    ],
    wrap: 'none',
  });
  if (!options.expanded || !result) {
    return header;
  }
  // Штатный ToolBlock добавляет исходные изображения на терминалах с поддержкой графики.
  return jsx('col', {
    children: [
      header,
      ...result.content
        .filter(block => block.type === 'text')
        .map(block => jsx('ansi', {text: block.text})),
      args
        ? jsx('section', {
            head: 'Args',
            collapsible: true,
            collapsed: true,
            children: jsx('json', {value: args}),
          })
        : undefined,
    ],
  });
}

export async function registerBrowserTools(api, pool, tools) {
  const names = tools.map(tool =>
    createMCPToolName('chrome-devtools', tool.name),
  );
  const browserNames = new Set(names);
  const operations = new Map();
  let started = false;
  api.on('session_start', () => {
    started = true;
  });
  for (const tool of tools) {
    const operation = /^[a-z][a-z0-9_]{0,63}$/.test(tool.name)
      ? tool.name
      : 'browser';
    operations.set(createMCPToolName('chrome-devtools', tool.name), operation);
    const parameters = normalizeSchemaForMCP(tool.inputSchema);
    if (tool.name !== 'tab_session') {
      parameters.properties.browserGeneration = {
        type: 'string',
        description: 'Connection generation from the preceding browser result.',
      };
    }
    api.registerTool({
      name: createMCPToolName('chrome-devtools', tool.name),
      // Текущий SDK использует этот ключ только для fail-closed deny/prompt, не регистрации alias.
      legacyName: createLegacyMCPToolName('chrome-devtools', tool.name),
      label: `chrome-devtools/${tool.name}`,
      description:
        tool.name === 'get_server_version'
          ? tool.description +
            ' Agent Chrome: call to enable browser tools on the next turn.'
          : tool.description,
      parameters,
      defaultInactive: true,
      approval: 'write',
      strict: false,
      mcpServerName: 'chrome-devtools',
      mcpToolName: tool.name,
      mcpReadOnlyHint: tool.annotations.readOnlyHint,
      renderCall(args, options) {
        return browserCard(operation, args, options);
      },
      renderResult(result, options, _theme, args) {
        return browserCard(operation, args, options, result);
      },
      execute(toolCallId, params, signal, onUpdate, ctx) {
        // Идентичность и выданный набор снимаем до первого await.
        const conversationId = ctx.sessionManager.getSessionId();
        const granted = started
          ? api.getActiveTools().filter(name => browserNames.has(name))
          : undefined;
        return pool.execute(conversationId, tool.name, params, {
          toolCallId,
          signal,
          onUpdate,
          ctx,
          tools: granted,
          canConfirmCookieDeletion: () =>
            ctx.agent.kind === 'main' &&
            ctx.mode === 'tui' &&
            ctx.hasUI === true &&
            conversationId === ctx.sessionManager.getSessionId() &&
            started &&
            api
              .getActiveTools()
              .includes(createMCPToolName('chrome-devtools', 'delete_cookies')),
        });
      },
    });
  }
  api.registerTranscriptPresenter(block => {
    if (block.type !== 'toolCall' || !operations.has(block.toolName)) {
      return undefined;
    }
    // SDK применяет compact только в поддерживаемом UI и сохраняет раскрытие пользователем.
    return {
      compact: {
        label: browserLabel(
          operations.get(block.toolName),
          block.args,
          {isPartial: block.isPartial, isError: block.isError},
          block.result,
        ),
      },
    };
  });
  return names;
}

async function ordinaryCliRoot(ctx) {
  if (ctx.agent.kind !== 'main' || ctx.mode !== 'tui') {
    return false;
  }
  const args = parseArgs(process.argv.slice(2));
  if (
    args.tools !== undefined ||
    args.noTools ||
    (args.mode && args.mode !== 'tui')
  ) {
    return false;
  }
  const entry = process.argv[1] ?? '';
  const executable = path.basename(process.execPath);
  const entryName = path.basename(entry);
  if (
    entry.includes('$bunfs') &&
    ((executable === 'omp' &&
      /^omp-(darwin|linux|windows)-(arm64|x64)(?:\.exe)?$/.test(entryName)) ||
      (executable === 'omp-dev' && entryName === 'omp'))
  ) {
    return true;
  }
  // CLI сам объявляет точку входа; поиск SDK через Bun может заблокировать TUI.
  const host = workerHostEntry();
  if (!host || !entry) {
    return false;
  }
  try {
    const cli = await fs.realpath(host);
    return (
      (cli.endsWith(path.sep + path.join('src', 'cli.ts')) ||
        cli.endsWith(path.sep + path.join('dist', 'cli.js'))) &&
      cli === (await fs.realpath(entry))
    );
  } catch {
    return false;
  }
}

async function releaseVersion() {
  try {
    const manifest = JSON.parse(
      await fs.readFile(new URL('./package.json', import.meta.url), 'utf8'),
    );
    const source = await fs.readFile(
      new URL('../SOURCE.md', import.meta.url),
      'utf8',
    );
    const sourceCommit = source.match(/^- Коммит: ([a-f0-9]{40})$/m)?.[1];
    const pluginVersion = source.match(/^- Версия плагина: ([^\r\n]+)$/m)?.[1];
    const match = /^(\d+\.\d+\.\d+)-y\.([a-f0-9]{7})$/.exec(
      pluginVersion ?? '',
    );
    if (
      manifest.name !== '@yarikmix/omp-agent-browser' ||
      manifest.version !== pluginVersion ||
      !match ||
      !sourceCommit?.startsWith(match[2])
    ) {
      throw new Error();
    }
    return {
      upstreamVersion: match[1],
      pluginVersion,
      sourceCommit,
      buildKind: 'release',
      releaseId: path.basename(fileURLToPath(new URL('../', import.meta.url))),
    };
  } catch {
    throw new Error('BROWSER_VERSION_MISMATCH');
  }
}

async function agentBrowser(api) {
  const expectedVersion = await releaseVersion();
  const serverConfig = await readManagedProfile();
  const tools = await readCatalog(
    managedPaths(),
    expectedVersion.releaseId,
    serverConfig,
  );
  // Установка закрывает generic-маршрут до подключения native writer.
  try {
    const configPath = getMCPConfigPath('user');
    const info = await fs.lstat(configPath);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      (process.getuid && info.uid !== process.getuid())
    ) {
      throw new Error();
    }
    const config = JSON.parse(await fs.readFile(configPath, 'utf8'));
    if (!config.disabledServers?.includes('chrome-devtools')) {
      throw new Error();
    }
  } catch {
    throw new Error('BROWSER_GENERIC_ROUTE_NOT_DISABLED');
  }
  const options = {serverConfig, expectedVersion, tools};
  let pool = new BrowserSessionPool(options);
  const owned = new Set([pool]);
  const automatic = new Set();
  let epoch = 0;
  let stopped = false;
  let startup;
  let activation;
  const versionName = createMCPToolName(
    'chrome-devtools',
    'get_server_version',
  );
  const names = await registerBrowserTools(
    api,
    {
      async execute(id, name, params, context) {
        const actorPool = pool;
        const invocationEpoch = epoch;
        const result = await actorPool.execute(id, name, params, context);
        if (
          name === 'get_server_version' &&
          !result.isError &&
          !stopped &&
          actorPool === pool &&
          epoch === invocationEpoch &&
          id === context.ctx.sessionManager.getSessionId()
        ) {
          activation = {id, epoch, toolCallId: context.toolCallId};
        }
        return result;
      },
    },
    tools,
  );
  const start = async (ctx, generation) => {
    const id = ctx.sessionManager.getSessionId();
    if (
      !(await ordinaryCliRoot(ctx)) ||
      stopped ||
      epoch !== generation ||
      id !== ctx.sessionManager.getSessionId()
    ) {
      return;
    }
    const active = api.getActiveTools();
    if (names.some(name => active.includes(name))) {
      return;
    }
    startup = {id, epoch, base: active};
    automatic.add(versionName);
    await api.setActiveTools([...active, versionName]);
  };
  api.on('session_start', (_event, ctx) => start(ctx, epoch));
  // tool_result ожидается до следующей сборки схем, agent_end завершает весь запрос.
  api.on('tool_result', async (event, ctx) => {
    const pending = activation;
    if (
      !pending ||
      event.toolName !== versionName ||
      event.toolCallId !== pending.toolCallId
    ) {
      return;
    }
    activation = undefined;
    if (
      event.isError ||
      !startup ||
      stopped ||
      pending.epoch !== epoch ||
      startup.epoch !== epoch ||
      pending.id !== startup.id ||
      pending.id !== ctx.sessionManager.getSessionId() ||
      !(await ordinaryCliRoot(ctx)) ||
      pending.epoch !== epoch ||
      pending.id !== ctx.sessionManager.getSessionId()
    ) {
      return;
    }
    const active = api.getActiveTools();
    if (
      !active.includes(versionName) ||
      !startup.base.every(name => active.includes(name))
    ) {
      return;
    }
    const added = names.filter(name => !active.includes(name));
    for (const name of added) {
      automatic.add(name);
    }
    await api.setActiveTools([...active, ...added]);
    startup = undefined;
  });
  api.on('session_switch', async (_event, ctx) => {
    const generation = ++epoch;
    activation = undefined;
    startup = undefined;
    const previous = pool;
    pool = new BrowserSessionPool(options);
    owned.add(pool);
    const active = api.getActiveTools();
    const removed = active.filter(name => !automatic.has(name));
    automatic.clear();
    try {
      if (removed.length !== active.length) {
        await api.setActiveTools(removed);
      }
      await start(ctx, generation);
    } finally {
      try {
        await previous.close();
      } finally {
        owned.delete(previous);
      }
    }
  });
  api.on('session_shutdown', async () => {
    stopped = true;
    epoch++;
    activation = undefined;
    await Promise.allSettled([...owned].map(entry => entry.close()));
    owned.clear();
  });
}

export {agentBrowser as default};
