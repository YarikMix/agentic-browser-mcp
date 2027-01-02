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
import {readGenericConfig} from './launch-options.mjs';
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
      manifest.browserApi !== 2 ||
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
  // Чужой маршрут не отключаем; отсутствие generic-конфига допустимо.
  try {
    await readGenericConfig(
      getMCPConfigPath('user', process.cwd()),
      getMCPConfigPath('project', process.cwd()),
    );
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
  const changingTools = new Set();
  const versionName = createMCPToolName(
    'chrome-devtools',
    'get_server_version',
  );
  const listName = createMCPToolName('chrome-devtools', 'list_pages');
  const changeTools = async active => {
    const changing = Promise.resolve(api.setActiveTools(active));
    changingTools.add(changing);
    try {
      await changing;
    } finally {
      changingTools.delete(changing);
    }
  };
  function pendingActivation(ctx, id, generation, toolCallId) {
    return Boolean(
      startup &&
        !startup.committing &&
        !stopped &&
        startup.id === id &&
        startup.epoch === generation &&
        epoch === generation &&
        id === ctx.sessionManager.getSessionId() &&
        startup.pending.has(toolCallId) &&
        ctx.agent.kind === 'main' &&
        ctx.mode === 'tui',
    );
  }
  const names = await registerBrowserTools(
    api,
    {
      async execute(id, name, params, context) {
        const actorPool = pool;
        const invocationEpoch = epoch;
        const candidate = startup;
        const toolCallId = context.toolCallId;
        const granted = context.tools;
        const eligible =
          name === 'get_server_version' &&
          candidate &&
          granted?.length === 1 &&
          granted[0] === versionName;
        if (eligible) {
          candidate.pending.set(toolCallId, false);
        }
        try {
          const result = await actorPool.execute(id, name, params, context);
          if (
            eligible &&
            !result.isError &&
            actorPool === pool &&
            pendingActivation(context.ctx, id, invocationEpoch, toolCallId) &&
            (await ordinaryCliRoot(context.ctx)) &&
            pendingActivation(context.ctx, id, invocationEpoch, toolCallId) &&
            startup === candidate
          ) {
            const active = api.getActiveTools();
            if (
              active.includes(versionName) &&
              !active.includes(listName) &&
              candidate.base.every(entry => active.includes(entry))
            ) {
              candidate.pending.set(toolCallId, true);
              result.details.structuredContent.agentBrowser.activation =
                'pending-tool-result';
              return result;
            }
          }
          candidate?.pending.delete(toolCallId);
          return result;
        } catch (error) {
          candidate?.pending.delete(toolCallId);
          throw error;
        }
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
    startup = {
      id,
      epoch,
      base: active,
      pending: new Map(),
      committing: false,
      writing: false,
    };
    automatic.add(versionName);
    await changeTools([...active, versionName]);
  };
  api.on('session_start', (_event, ctx) => start(ctx, epoch));
  // tool_result ожидается до следующей сборки схем, agent_end завершает весь запрос.
  api.on('tool_result', async (event, ctx) => {
    const pending = startup;
    if (
      event.toolName !== versionName ||
      !pending?.pending.get(event.toolCallId)
    ) {
      return;
    }
    const eligible = pendingActivation(
      ctx,
      pending.id,
      pending.epoch,
      event.toolCallId,
    );
    pending.pending.delete(event.toolCallId);
    if (event.isError || !eligible) {
      return;
    }
    // Один результат резервирует смену набора до первой асинхронной проверки
    const committing = {};
    pending.committing = committing;
    if (
      !(await ordinaryCliRoot(ctx)) ||
      pending.committing !== committing ||
      startup !== pending ||
      stopped ||
      pending.epoch !== epoch ||
      pending.id !== ctx.sessionManager.getSessionId()
    ) {
      return;
    }
    const active = api.getActiveTools();
    if (
      !active.includes(versionName) ||
      active.includes(listName) ||
      !pending.base.every(name => active.includes(name))
    ) {
      return;
    }
    const added = names.filter(name => !active.includes(name));
    for (const name of added) {
      automatic.add(name);
    }
    pending.writing = true;
    await changeTools([...active, ...added]);
    if (startup === pending && pending.epoch === epoch) {
      startup = undefined;
    }
  });
  api.on('agent_end', () => {
    if (startup) {
      startup.pending.clear();
      // Проверку отменяем, но начатая запись сохраняет singleflight до завершения
      if (!startup.writing) {
        startup.committing = false;
      }
    }
  });
  api.on('session_switch', async (_event, ctx) => {
    const generation = ++epoch;
    startup = undefined;
    const previous = pool;
    pool = new BrowserSessionPool(options);
    owned.add(pool);
    try {
      // Отложенная запись старого набора должна завершиться до его удаления
      await Promise.all(changingTools);
      if (stopped || generation !== epoch) {
        return;
      }
      const active = api.getActiveTools();
      const removed = active.filter(name => !automatic.has(name));
      automatic.clear();
      if (removed.length !== active.length) {
        await changeTools(removed);
      }
      if (!stopped && generation === epoch) {
        await start(ctx, generation);
      }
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
    startup = undefined;
    await Promise.all(changingTools);
    await Promise.allSettled([...owned].map(entry => entry.close()));
    owned.clear();
  });
}

export {agentBrowser as default};
