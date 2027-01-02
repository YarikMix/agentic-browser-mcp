/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {toolWireSchema} from '@oh-my-pi/pi-ai';
import {RegisteredToolAdapter} from '@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper';
import {initializeExtensions} from '@oh-my-pi/pi-coding-agent/modes/runtime-init';
import {resolveApproval} from '@oh-my-pi/pi-coding-agent/tools/approval';
import {UiNode} from '@oh-my-pi/pi-tui';
import {renderBlock} from '@oh-my-pi/pi-tui/term/render';
import {visibleWidth} from '@oh-my-pi/pi-tui/text/width';
import {loadThemeSync} from '@oh-my-pi/pi-tui/theme/loader';
import {currentTheme, setCurrentTheme} from '@oh-my-pi/pi-tui/theme/runtime';
import * as utils from '@oh-my-pi/pi-utils';
import {spyOn, test} from 'bun:test';
import assert from 'node:assert/strict';
import {cp, mkdir, readFile, rm, symlink, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {catalogPath, writeCatalog} from '../catalog.mjs';
import {managedPaths, readManagedProfile} from '../session-pool.mjs';

import {
  agentFixture,
  fixture,
  native,
  sdk,
  serverPath,
  startHost,
  version,
} from './fixtures/host.ts';

const source = fileURLToPath(new URL('../', import.meta.url));

async function nativePluginFixture() {
  const f = await fixture();
  const releaseId = `${version.pluginVersion}-${'a'.repeat(64)}`;
  const state = path.join(process.env.HOME, '.local/share/agentic-browser-omp');
  const plugin = path.join(state, 'releases', releaseId);
  const omp = path.join(plugin, 'omp');
  await mkdir(omp, {recursive: true, mode: 0o700});
  await mkdir(state, {recursive: true, mode: 0o700});
  await symlink(
    path.join(source, 'node_modules'),
    path.join(plugin, 'node_modules'),
  );
  for (const name of [
    'extension.mjs',
    'session-pool.mjs',
    'launch-options.mjs',
    'catalog.mjs',
    'scenario.mjs',
  ]) {
    try {
      await cp(path.join(source, name), path.join(omp, name));
    } catch (error) {
      // Настоящий loader покажет отсутствующий модуль как missing active tool в RED.
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      )) {
        throw error;
      }
    }
  }
  await writeFile(
    path.join(omp, 'package.json'),
    JSON.stringify({
      name: '@yarikmix/omp-agent-browser',
      version: version.pluginVersion,
      type: 'module',
      browserApi: 2,
      omp: {extensions: ['./extension.mjs']},
    }),
  );
  await writeFile(
    path.join(plugin, 'SOURCE.md'),
    `- Коммит: ${version.sourceCommit}\n- Версия плагина: ${version.pluginVersion}\n`,
  );
  await mkdir(path.join(plugin, 'bin'));
  await writeFile(
    path.join(plugin, 'bin/run.sh'),
    `#!/bin/sh\nexec '${process.execPath}' '${serverPath}' '${f.root}' "$@"\n`,
    {mode: 0o700},
  );
  await mkdir(path.join(state, '.records'));
  await writeFile(path.join(state, '.records', `${releaseId}.json`), '{}', {
    mode: 0o600,
  });
  await writeFile(
    path.join(state, '.release-store.json'),
    '{"format":"agentic-browser-omp-release-store","version":1}\n',
    {mode: 0o600},
  );
  await symlink(`releases/${releaseId}`, path.join(state, 'current'));
  await writeFile(
    path.join(state, 'run.sh'),
    await readFile(path.join(source, '../marketplace/stable-run.sh')),
    {mode: 0o700},
  );
  await writeFile(
    path.join(state, 'omp-browser.json'),
    JSON.stringify({
      format: 'omp-agent-browser-profile',
      version: 1,
      args: ['--browserUrl', 'http://127.0.0.1:1', '--pageIdRouting'],
      env: {},
    }),
    {mode: 0o600},
  );
  const config = utils.getMCPConfigPath('user');
  await mkdir(path.dirname(config), {recursive: true, mode: 0o700});
  await writeFile(
    config,
    JSON.stringify({disabledServers: ['chrome-devtools']}),
    {mode: 0o600},
  );
  await writeCatalog(
    managedPaths(),
    releaseId,
    await readManagedProfile(),
    f.tools,
  );
  return {
    ...f,
    entry: path.join(omp, 'extension.mjs'),
    catalogFile: catalogPath(
      managedPaths(),
      releaseId,
      await readManagedProfile(),
    ),
    async close() {
      await rm(state, {recursive: true, force: true});
      await f.close();
    },
  };
}

test('managed profile rejects a private launcher whose content no longer matches the release contract', async () => {
  const f = await nativePluginFixture();
  try {
    await writeFile(managedPaths().launcher, '#!/bin/sh\nexit 0\n');
    await assert.rejects(readManagedProfile(), {
      code: 'BROWSER_PROFILE_UNSUPPORTED',
    });
    assert.deepEqual(await f.trace(), []);
  } finally {
    await f.close();
  }
});

for (const source of ['user-hidden', 'project', 'project-hidden']) {
  for (const denied of [false, true]) {
    test(`extension checks native ${source} with user denylist ${denied}`, async () => {
      const f = await nativePluginFixture();
      const cwd = process.cwd();
      process.chdir(f.root);
      const primary = utils.getMCPConfigPath('user');
      const project = utils.getMCPConfigPath('project', f.root);
      let config = project;
      if (source === 'user-hidden') {
        config = path.join(path.dirname(primary), '.mcp.json');
      } else if (source === 'project-hidden') {
        config = path.join(path.dirname(project), '.mcp.json');
      }
      const tools: object[] = [];
      try {
        if (!denied) {
          await rm(primary);
        }
        await mkdir(path.dirname(config), {recursive: true});
        await writeFile(
          config,
          JSON.stringify({
            mcpServers: {'chrome-devtools': {command: 'untrusted'}},
            disabledServers: ['chrome-devtools'],
          }),
        );
        // Загружаем отдельную копию runtime-плагина, созданную fixture.
        const specifier = `${f.entry}?source=${source}&denied=${denied}`;
        const {default: extension} = await import(specifier);
        const api = {
          on() {},
          registerTool(tool: object) {
            tools.push(tool);
          },
          registerTranscriptPresenter() {},
        };
        if (denied) {
          await extension(api);
          assert.ok(tools.length > 0);
        } else {
          await assert.rejects(
            extension(api),
            /BROWSER_GENERIC_ROUTE_NOT_DISABLED/,
          );
          assert.deepEqual(tools, []);
        }
        assert.deepEqual(await f.trace(), []);
      } finally {
        process.chdir(cwd);
        await rm(config, {force: true});
        await f.close();
      }
    });
  }
}

for (const generic of ['absent', 'disabled', 'active', 'corrupt']) {
  test(`native extension accepts only absent or disabled generic routes (${generic}) without an actor`, async () => {
    const f = await nativePluginFixture();
    const config = utils.getMCPConfigPath('user');
    const tools: object[] = [];
    try {
      if (generic === 'absent') {
        await rm(config);
      } else {
        await writeFile(
          config,
          generic === 'corrupt'
            ? '{'
            : JSON.stringify({
                mcpServers: {
                  'chrome-devtools': {
                    command: 'untrusted',
                    enabled: generic !== 'disabled',
                  },
                },
              }),
        );
      }
      // Путь определяет изолированная копия плагина, которую загружает настоящий runtime.
      const {default: extension} = await import(`${f.entry}?route=${generic}`);
      const api = {
        on() {},
        registerTool(tool: object) {
          tools.push(tool);
        },
        registerTranscriptPresenter() {},
      };
      if (generic === 'active' || generic === 'corrupt') {
        await assert.rejects(
          extension(api),
          /BROWSER_GENERIC_ROUTE_NOT_DISABLED/,
        );
        assert.deepEqual(tools, []);
      } else {
        await extension(api);
        assert.ok(tools.length > 0);
      }
      assert.deepEqual(await f.trace(), []);
    } finally {
      await f.close();
    }
  });
}

test('real module loader preserves actual strict/non-strict task, tan and programmatic root grants', async () => {
  const f = await nativePluginFixture();
  const host = await agentFixture();
  const listName = native.createMCPToolName('chrome-devtools', 'list_pages');
  const evaluateName = native.createMCPToolName(
    'chrome-devtools',
    'evaluate_script',
  );
  try {
    for (const entry of [
      {
        name: 'programmatic-root-denied',
        taskDepth: 0,
        tools: ['read'],
        strict: false,
        granted: false,
      },
      {
        name: 'strict-task-denied',
        taskDepth: 1,
        tools: ['read', listName],
        strict: true,
        granted: false,
      },
      {
        name: 'ordinary-task-denied',
        taskDepth: 1,
        tools: ['read'],
        strict: false,
        granted: false,
      },
      {
        name: 'ordinary-task-granted',
        taskDepth: 1,
        tools: ['read', listName],
        strict: false,
        granted: true,
      },
      {
        name: 'tan-granted',
        taskDepth: 0,
        tools: ['read', listName],
        strict: false,
        granted: true,
      },
    ]) {
      const {session} = await sdk.createAgentSession({
        ...host.options,
        sessionManager: sdk.SessionManager.inMemory(host.root),
        agentId: entry.name,
        agentRegistry: new sdk.AgentRegistry(),
        parentTaskPrefix:
          entry.name === 'programmatic-root-denied' ? undefined : entry.name,
        taskDepth: entry.taskDepth,
        restrictToolNames: entry.strict,
        toolNames: entry.tools,
        additionalExtensionPaths: [f.entry],
      });
      try {
        const active = session.getActiveToolNames();
        assert.equal(active.includes(listName), entry.granted, entry.name);
        assert.equal(active.includes(evaluateName), false, entry.name);
        if (entry.granted) {
          const tool = session.getToolByName(listName);
          assert.ok(tool);
          assert.equal(tool.approval, 'write');
          assert.equal(tool.strict, false);
          assert.equal(tool.mcpServerName, 'chrome-devtools');
          assert.equal(tool.mcpToolName, 'list_pages');
          const result = await tool.execute(
            'fixture-call',
            {ownership: 'mine'},
            new AbortController().signal,
          );
          assert.match(
            JSON.stringify(result),
            new RegExp(session.sessionManager.getSessionId()),
          );
          assert.doesNotMatch(JSON.stringify(result), /FIXTURE_RESUME_SECRET/);
        }
      } finally {
        await session.dispose();
      }
    }
    const setup = (await f.trace()).filter(
      entry => entry.params?.name === 'tab_session',
    );
    assert.equal(setup.length, 2);
    assert.ok(setup.every(entry => entry.params?.arguments?.client === 'omp'));
  } finally {
    await host.close();
    await f.close();
  }
});

test('dynamic pair commands retain grants and confirmed native receipts', async () => {
  const f = await fixture();
  const host = await agentFixture();
  const pool = await f.pool();
  try {
    // Граница регистрации загружается после создания fixture нативного SDK.
    const {registerBrowserTools} = await import('../extension.mjs');
    const listName = native.createMCPToolName('chrome-devtools', 'list_pages');
    const openName = native.createMCPToolName(
      'chrome-devtools',
      'open_tab_pair',
    );
    const switchName = native.createMCPToolName(
      'chrome-devtools',
      'switch_tab',
    );
    const {session} = await sdk.createAgentSession({
      ...host.options,
      cacheWarming: 'off',
      agentRegistry: new sdk.AgentRegistry(),
      toolNames: [listName, switchName],
      extensions: [api => registerBrowserTools(api, pool, f.tools)],
    });
    try {
      assert.equal(session.getActiveToolNames().includes(openName), false);
      const list = session.getToolByName(listName);
      const change = session.getToolByName(switchName);
      assert.ok(list);
      assert.ok(change);
      assert.equal(change.name, switchName);
      const signal = new AbortController().signal;
      const params = {fromPageId: 1, pageId: 2};
      const denied = await change.execute('before-list', params, signal);
      assert.equal(
        denied.details.structuredContent.errorCode,
        'TAB_LIST_REQUIRED',
      );
      await list.execute('list', {ownership: 'mine'}, signal);
      await f.control({
        responseTool: 'switch_tab',
        response: {
          content: [
            {
              type: 'text',
              text: '{"tabSwitch":{"fromPageId":1,"activePageId":2,"visibility":"confirmed"}}',
            },
          ],
          structuredContent: {
            tabSwitch: {
              fromPageId: 1,
              activePageId: 2,
              visibility: 'confirmed',
            },
          },
        },
      });
      const result = await change.execute('switch', params, signal);
      assert.deepEqual(result.details.structuredContent.tabSwitch, {
        fromPageId: 1,
        activePageId: 2,
        visibility: 'confirmed',
      });
      assert.equal(result.details.structuredContent.createdPage, undefined);
      assert.equal(result.details.structuredContent.tabDiagnostic, undefined);
      assert.equal(
        (await f.trace()).filter(c => c.params?.name === 'switch_tab').length,
        1,
      );
    } finally {
      await session.dispose();
    }
  } finally {
    await pool.close();
    await host.close();
    await f.close();
  }
});

for (const structured of [false, true]) {
  test(`registered click delivers early refusal without consuming user text structured=${structured}`, async () => {
    // Динамический импорт проверяет загрузку extension после native SDK fixture
    const f = await fixture();
    const host = await agentFixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    try {
      const {registerBrowserTools} = await import('../extension.mjs');
      const name = native.createMCPToolName('chrome-devtools', 'click');
      const listName = native.createMCPToolName(
        'chrome-devtools',
        'list_pages',
      );
      const {session} = await sdk.createAgentSession({
        ...host.options,
        cacheWarming: 'off',
        agentRegistry: new sdk.AgentRegistry(),
        toolNames: [name, listName],
        extensions: [api => registerBrowserTools(api, pool, f.tools)],
      });
      try {
        const list = session.getToolByName(listName);
        const click = session.getToolByName(name);
        assert.ok(list);
        assert.ok(click);
        const signal = new AbortController().signal;
        await list.execute('list', {ownership: 'mine'}, signal);
        const expected = {
          stage: 'admission',
          dispatch: 'not-sent',
          delivery: 'unknown',
        };
        await f.control({
          responseTool: 'click',
          response: {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  'original cause\n' +
                  JSON.stringify({clickDiagnostic: expected}),
              },
            ],
            structuredContent: {clickDiagnostic: expected},
          },
        });
        const result = await click.execute(
          'click',
          {pageId: 1, uid: 'fresh'},
          signal,
        );
        assert.deepEqual(
          result.details.structuredContent.clickDiagnostic,
          expected,
        );
        assert.match(JSON.stringify(result.content), /original cause/);
      } finally {
        await session.dispose();
      }
    } finally {
      await pool.close();
      await host.close();
      await f.close();
    }
  });

  test(`registered navigation delivers verified evidence structured=${structured}`, async () => {
    // Динамический импорт ниже проверяет границу загрузки после native SDK fixture
    const f = await fixture();
    const host = await agentFixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    try {
      const {registerBrowserTools} = await import('../extension.mjs');
      const name = native.createMCPToolName('chrome-devtools', 'new_page');
      const {session} = await sdk.createAgentSession({
        ...host.options,
        cacheWarming: 'off',
        agentRegistry: new sdk.AgentRegistry(),
        toolNames: [name],
        extensions: [api => registerBrowserTools(api, pool, f.tools)],
      });
      try {
        const tool = session.getToolByName(name);
        assert.ok(tool);
        const expected = {
          operation: 'new_page',
          mode: 'url',
          outcome: 'uncertain',
          stage: 'response',
          reason: 'load-timeout',
        };
        await f.control({
          responseTool: 'new_page',
          response: {
            isError: true,
            content: [{type: 'text', text: 'original cause'}],
            structuredContent: {
              navigationDiagnostic: expected,
              diagnostic: {stage: 'tool', message: 'original cause'},
            },
          },
        });
        const result = await tool.execute(
          'navigation',
          {url: 'https://example.test/'},
          new AbortController().signal,
        );
        assert.deepEqual(
          result.details.structuredContent.navigationDiagnostic,
          expected,
        );
        assert.match(JSON.stringify(result.content), /original cause/);
      } finally {
        await session.dispose();
      }
    } finally {
      await pool.close();
      await host.close();
      await f.close();
    }
  });
}

for (const structured of [false, true]) {
  test(`registered pair tools deliver bounded diagnostics structured=${structured}`, async () => {
    const f = await fixture();
    const host = await agentFixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    try {
      // Регистрация загружается после изолированного native SDK fixture.
      const {registerBrowserTools} = await import('../extension.mjs');
      const names = ['list_pages', 'open_tab_pair', 'switch_tab'].map(name =>
        native.createMCPToolName('chrome-devtools', name),
      );
      const {session} = await sdk.createAgentSession({
        ...host.options,
        cacheWarming: 'off',
        agentRegistry: new sdk.AgentRegistry(),
        toolNames: names,
        extensions: [api => registerBrowserTools(api, pool, f.tools)],
      });
      try {
        const list = session.getToolByName(names[0]);
        assert.ok(list);
        const signal = new AbortController().signal;
        const listed = await list.execute('list', {ownership: 'mine'}, signal);
        const generation =
          listed.details.structuredContent.agentBrowser.generation;
        for (const [index, tool] of ['open_tab_pair', 'switch_tab'].entries()) {
          const adapter = session.getToolByName(names[index + 1]);
          assert.ok(adapter);
          const expected = {
            operation: tool === 'open_tab_pair' ? 'open' : 'switch',
            status: 'refused',
            stage: 'availability',
            reason: 'unavailable',
          };
          await f.control({
            responseTool: tool,
            response: {
              isError: true,
              content: [{type: 'text', text: 'unavailable'}],
              structuredContent: {
                diagnostic: {stage: 'execution', message: 'unavailable'},
                tabDiagnostic: {...expected, url: 'https://SECRET_url.test/'},
              },
            },
          });
          const params =
            tool === 'open_tab_pair'
              ? {
                  firstUrl: 'https://example.test/a',
                  secondUrl: 'https://example.test/b',
                  browserGeneration: generation,
                }
              : {fromPageId: 1, pageId: 2, browserGeneration: generation};
          const result = await adapter.execute('pair', params, signal);
          assert.deepEqual(
            result.details.structuredContent.tabDiagnostic,
            expected,
          );
          assert.ok(
            result.content.some(
              part =>
                part.type === 'text' &&
                part.text.includes(JSON.stringify({tabDiagnostic: expected})),
            ),
          );
          assert.doesNotMatch(JSON.stringify(result), /SECRET_/);
          assert.equal(
            (await f.trace()).filter(c => c.params?.name === tool).length,
            1,
          );
        }
      } finally {
        await session.dispose();
      }
    } finally {
      await pool.close();
      await host.close();
      await f.close();
    }
  });
}

test('registered native adapters capture call-time SessionManager identity before awaits and retain per-call ownership', async () => {
  const f = await fixture();
  const host = await agentFixture();
  try {
    const pool = await f.pool();
    try {
      // This test intentionally loads the registration boundary only after its native dependency fixture.
      const {registerBrowserTools} = await import('../extension.mjs');
      const name = native.createMCPToolName('chrome-devtools', 'list_pages');
      const {session} = await sdk.createAgentSession({
        ...host.options,
        agentRegistry: new sdk.AgentRegistry(),
        toolNames: [name],
        extensions: [api => registerBrowserTools(api, pool, f.tools)],
      });
      try {
        const tool = session.getToolByName(name);
        assert.ok(tool);
        await f.control({hold: 'tab_session'});
        const originalId = session.sessionManager.getSessionId();
        const first = tool.execute(
          'before-fork',
          {},
          new AbortController().signal,
        );
        await session.sessionManager.newSession();
        const nextId = session.sessionManager.getSessionId();
        assert.notEqual(nextId, originalId);
        const second = tool.execute(
          'after-fork',
          {},
          new AbortController().signal,
        );
        await f.until(
          entries =>
            entries.filter(
              entry => entry.event === 'held' && entry.name === 'tab_session',
            ).length === 2,
        );
        const held = (await f.trace()).filter(entry => entry.event === 'held');
        for (const entry of held) {
          await f.release(entry.pid, 'tab_session');
        }
        const [a, b] = await Promise.all([first, second]);
        assert.match(JSON.stringify(a), new RegExp(originalId));
        assert.match(JSON.stringify(b), new RegExp(nextId));
        assert.notEqual(
          a.details.structuredContent.pid,
          b.details.structuredContent.pid,
        );
        const ids = (await f.trace())
          .filter(entry => entry.params?.name === 'tab_session')
          .map(entry => entry.params?.arguments?.conversationId);
        assert.deepEqual(new Set(ids), new Set([originalId, nextId]));
      } finally {
        await f.releaseAll();
        await session.dispose();
      }
    } finally {
      await f.releaseAll();
      await pool.close();
    }
  } finally {
    await host.close();
    await f.close();
  }
});

test('metadata, legacy approval key and strict public tab_session schema survive native registration', async () => {
  const f = await fixture();
  const host = await agentFixture();
  try {
    const pool = await f.pool();
    try {
      // Регистрация проверяется через настоящий загрузчик SDK.
      const {registerBrowserTools} = await import('../extension.mjs');
      const connection = await f.bridge.connectToServer(
        'chrome-devtools',
        f.config,
        {live: true, idleMs: 0},
      );
      const definitions = f.wireTools.map(
        tool => new native.MCPTool(connection, tool),
      );
      const names = definitions.map(tool => tool.name);
      const {session} = await sdk.createAgentSession({
        ...host.options,
        agentRegistry: new sdk.AgentRegistry(),
        toolNames: names,
        extensions: [api => registerBrowserTools(api, pool, f.tools)],
      });
      try {
        for (const original of definitions) {
          const tool = session.getToolByName(original.name);
          assert.ok(tool);
          assert.equal(tool.name, original.name);
          assert.equal(tool.legacyName, original.legacyName);
          assert.equal(tool.strict, original.strict);
          assert.equal(tool.approval, original.approval);
          assert.equal(
            tool.mcpReadOnlyHint,
            original.mcpToolName === 'tab_session'
              ? true
              : (original.mcpReadOnlyHint ?? false),
          );
          if (original.mcpToolName !== 'tab_session') {
            const wire = toolWireSchema(tool);
            const {browserGeneration, ...properties} = wire.properties ?? {};
            assert.equal(browserGeneration?.type, 'string');
            assert.deepEqual({...wire, properties}, toolWireSchema(original));
          }
        }
        const tab = session.getToolByName(
          native.createMCPToolName('chrome-devtools', 'tab_session'),
        );
        assert.ok(tab);
        const wire = toolWireSchema(tab);
        const schema = JSON.stringify(wire);
        assert.equal(wire.additionalProperties, false);
        assert.deepEqual(wire.required, ['action']);
        assert.deepEqual(Object.keys(wire.properties ?? {}), ['action']);
        assert.match(schema, /info/);
        assert.doesNotMatch(
          schema,
          /resumeToken|includeResumeToken|conversationId|bootstrap|stateDir/,
        );
        const callsBefore = (await f.trace()).filter(
          entry => entry.method === 'tools/call',
        ).length;
        for (const includeResumeToken of [true, false]) {
          const rejected = await tab.execute(
            'secret-rejected',
            {action: 'info', includeResumeToken},
            new AbortController().signal,
          );
          assert.equal(rejected.isError, true);
          assert.doesNotMatch(
            JSON.stringify(rejected),
            /FIXTURE_RESUME_SECRET/,
          );
        }
        assert.equal(
          (await f.trace()).filter(entry => entry.method === 'tools/call')
            .length,
          callsBefore,
        );
      } finally {
        await session.dispose();
      }
    } finally {
      await pool.close();
    }
  } finally {
    await host.close();
    await f.close();
  }
});

test('real digit-bearing tools retain canonical grants and SDK fail-closed approval keys without alias registration', async () => {
  const f = await fixture();
  const host = await agentFixture();
  const pool = await f.pool();
  // Регистрация проходит ту же границу загрузки плагина, что и соседние SDK-тесты.
  const {registerBrowserTools} = await import('../extension.mjs');
  const tools = ['list_3p_developer_tools', 'execute_3p_developer_tool'].map(
    name => ({
      name,
      description: 'Fixture opt-in tool',
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      annotations: {readOnlyHint: name === 'list_3p_developer_tools'},
    }),
  );
  const names = tools.map(tool =>
    native.createMCPToolName('chrome-devtools', tool.name),
  );
  const {session} = await sdk.createAgentSession({
    ...host.options,
    agentRegistry: new sdk.AgentRegistry(),
    toolNames: [names[0]],
    extensions: [api => registerBrowserTools(api, pool, tools)],
  });
  try {
    assert.deepEqual(
      session.getActiveToolNames().filter(name => name.startsWith('mcp__')),
      [names[0]],
    );
    for (const name of names) {
      const tool = session.getToolByName(name);
      assert.ok(tool);
      assert.ok(tool.legacyName);
      assert.notEqual(tool.legacyName, tool.name);
      assert.equal(session.getToolByName(tool.legacyName), undefined);
      assert.equal(
        resolveApproval(tool, {}, 'yolo', {[tool.legacyName]: 'deny'}).policy,
        'deny',
      );
      assert.equal(
        resolveApproval(tool, {}, 'yolo', {[tool.legacyName]: 'prompt'}).policy,
        'prompt',
      );
      assert.equal(
        resolveApproval(tool, {}, 'always-ask', {[tool.legacyName]: 'allow'})
          .policy,
        'prompt',
      );
      assert.equal(
        resolveApproval(tool, {}, 'yolo', {
          [tool.legacyName]: 'allow',
          [tool.name]: 'deny',
        }).policy,
        'deny',
      );
    }
  } finally {
    await session.dispose();
    await pool.close();
    await host.close();
    await f.close();
  }
});

test('19.5 native loader and real Eval bridge', async () => {
  const f = await nativePluginFixture();
  const host = await agentFixture();
  const listName = native.createMCPToolName('chrome-devtools', 'list_pages');
  try {
    const {session} = await sdk.createAgentSession({
      ...host.options,
      agentRegistry: new sdk.AgentRegistry(),
      settings: sdk.Settings.isolated({
        'mcp.evalNamespaces': true,
      }),
      toolNames: ['eval', listName],
      additionalExtensionPaths: [f.entry],
    });
    try {
      await startHost(session);
      assert.deepEqual(await f.trace(), []);
      assert.ok(session.getEnabledToolNames().includes(listName));
      assert.equal(session.getActiveToolNames().includes(listName), false);
      const registered = session.getToolByName(listName);
      assert.ok(registered);
      assert.equal(registered.approval, 'write');
      const evaluate = session.getToolByName('eval');
      assert.ok(evaluate);
      const before = {
        starts: (await f.trace()).filter(entry => entry.event === 'started')
          .length,
        activeSchemas: session.getActiveToolNames().length,
        enabledTools: session.getEnabledToolNames().length,
      };
      const result = await evaluate.execute(
        'namespace-list',
        {
          language: 'js',
          code: 'console.log(JSON.stringify(await chrome_devtools.list_pages({ownership: "mine"})));',
        },
        new AbortController().signal,
      );
      assert.equal(result.isError, undefined);
      assert.match(
        JSON.stringify(result),
        new RegExp(session.sessionManager.getSessionId()),
      );
      const calls = await f.trace();
      process.stdout.write(
        'OMP 19.5.0 baseline ' +
          JSON.stringify({
            before,
            afterList: {
              starts: calls.filter(entry => entry.event === 'started').length,
              activeSchemas: session.getActiveToolNames().length,
              enabledTools: session.getEnabledToolNames().length,
            },
          }) +
          '\n',
      );
      assert.equal(
        calls.filter(entry => entry.params?.name === 'tab_session').length,
        1,
      );
      assert.equal(
        calls.filter(
          entry => entry.event === 'effect' && entry.name === 'list_pages',
        ).length,
        1,
      );
      assert.doesNotMatch(JSON.stringify(result), /FIXTURE_RESUME_SECRET/);
    } finally {
      await session.dispose();
    }
  } finally {
    await host.close();
    await f.close();
  }
});

interface ActivationGate {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): ActivationGate {
  return Promise.withResolvers<void>();
}

async function activationFixture() {
  const f = await nativePluginFixture();
  const argv = process.argv;
  const execPath = process.execPath;
  process.execPath = '/fixture/bin/omp-dev';
  process.argv = [process.execPath, '/$bunfs/root/omp'];
  type Handler = (event: object, context: typeof ctx) => unknown;
  interface Tool {
    name: string;
    execute(id: string, params: object, signal: AbortSignal, update: undefined, context: typeof ctx): Promise<{
      isError?: boolean;
      details: {structuredContent: {agentBrowser: {tools?: string[]; activation?: string}}};
    }>;
  }
  const handlers = new Map<string, Handler[]>();
  const registered = new Map<string, Tool>();
  let active = ['read'];
  let pause: ActivationGate | undefined;
  const entered = deferred();
  const changes: string[][] = [];
  const ctx = {
    agent: {kind: 'main'}, mode: 'tui', hasUI: true,
    sessionManager: {getSessionId: () => 'fixture-conversation'},
  };
  const api = {
    on(name: string, handler: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool(tool: Tool) { registered.set(tool.name, tool); },
    registerTranscriptPresenter() {},
    getActiveTools: () => [...active],
    async setActiveTools(names: string[]) {
      changes.push([...names]);
      if (pause) {
        const gate = pause;
        pause = undefined;
        entered.resolve();
        await gate.promise;
      }
      active = [...names];
    },
  };
  // Копия плагина выбирается fixture во время исполнения, не из установленного окружения
  const {default: extension} = await import(f.entry);
  await extension(api);
  const versionName = native.createMCPToolName('chrome-devtools', 'get_server_version');
  const listName = native.createMCPToolName('chrome-devtools', 'list_pages');
  const emit = async (name: string, event = {}) => {
    await Promise.all((handlers.get(name) ?? []).map(handler => handler(event, ctx)));
  };
  return {
    ...f, api, ctx, versionName, listName, changes, entered,
    emit,
    active: () => [...active],
    holdChange() { pause = deferred(); return pause; },
    execute: (id: string) => {
      const tool = registered.get(versionName);
      assert.ok(tool);
      return tool.execute(id, {}, new AbortController().signal, undefined, ctx);
    },
    result: (id: string, isError = false) => emit('tool_result', {toolName: versionName, toolCallId: id, isError}),
    async close() {
      await emit('session_shutdown');
      process.argv = argv;
      process.execPath = execPath;
      await f.close();
    },
  };
}

test('cold version marks pending without predicting list grant', async () => {
  const f = await activationFixture();
  try {
    await f.emit('session_start');
    const result = await f.execute('cold');
    assert.deepEqual(result.details.structuredContent.agentBrowser.tools, [f.versionName]);
    assert.equal(result.details.structuredContent.agentBrowser.activation, 'pending-tool-result');
    assert.equal(f.active().includes(f.listName), false);
    assert.equal((await f.trace()).filter(entry => entry.params?.name === 'list_pages').length, 0);
    await f.result('cold');
    assert.equal(f.active().includes(f.listName), true);
  } finally { await f.close(); }
});

test('concurrent version results commit activation once', async () => {
  const f = await activationFixture();
  try {
    await f.emit('session_start');
    await Promise.all([f.execute('first'), f.execute('second')]);
    await f.result('foreign');
    assert.equal(f.active().includes(f.listName), false);
    await f.result('second', true);
    await Promise.all([f.result('first'), f.result('first')]);
    await f.result('second');
    assert.equal(f.active().includes(f.listName), true);
    assert.equal(f.changes.filter(names => names.includes(f.listName)).length, 1);
  } finally { await f.close(); }
});

for (const phase of ['validation', 'setActiveTools']) {
  test(`switch fences delayed activation during ${phase}`, async () => {
    const f = await activationFixture();
    let gate: ActivationGate | undefined;
    try {
      await f.emit('session_start');
      await f.execute('old');
      await f.api.setActiveTools([...f.active(), 'host-added']);
      if (phase === 'setActiveTools') { gate = f.holdChange(); }
      const activating = f.result('old');
      if (gate) { await f.entered.promise; }
      const switching = f.emit('session_switch');
      gate?.resolve();
      await Promise.all([activating, switching]);
      await f.result('old');
      assert.deepEqual(f.active(), ['read', 'host-added', f.versionName]);
    } finally { gate?.resolve(); await f.close(); }
  });
}

for (const namespaces of [false, true]) {
  test(`nested Eval keeps the version input grant snapshot (${namespaces})`, async () => {
    const f = await nativePluginFixture();
    const host = await agentFixture();
    const argv = process.argv;
    const execPath = process.execPath;
    process.execPath = '/fixture/bin/omp-dev';
    process.argv = [process.execPath, '/$bunfs/root/omp'];
    const versionName = native.createMCPToolName('chrome-devtools', 'get_server_version');
    const listName = native.createMCPToolName('chrome-devtools', 'list_pages');
    try {
      const {session} = await sdk.createAgentSession({
        ...host.options,
        settings: sdk.Settings.isolated({'mcp.evalNamespaces': namespaces}),
        additionalExtensionPaths: [f.entry],
      });
      try {
        await startHost(session, 'tui');
        const evaluate = session.getToolByName('eval');
        assert.ok(evaluate);
        const invoke = namespaces ? 'chrome_devtools.get_server_version' : `tool.${versionName}`;
        const result = await evaluate.execute('nested-cold', {
          language: 'js',
          code: `
            const value = await ${invoke}({});
            const data = ${namespaces ? 'value.structured ?? value' : 'value.details?.structuredContent'};
            if (JSON.stringify(data.agentBrowser.tools) !== ${JSON.stringify(JSON.stringify([versionName]))} ||
                data.agentBrowser.activation !== "pending-tool-result") {
              throw new Error("Version predicted grants or lost activation status");
            }
            console.log(typeof ${namespaces ? 'chrome_devtools.list_pages' : `tool.${listName}`});
          `,
        }, new AbortController().signal);
        assert.equal(result.isError, undefined);
        assert.equal((await f.trace()).filter(entry => entry.params?.name === 'list_pages').length, 0);
      } finally { await session.dispose(); }
    } finally {
      process.argv = argv;
      process.execPath = execPath;
      await host.close();
      await f.close();
    }
  });
}

test('restricted grants never imply pending', async () => {
  const f = await activationFixture();
  try {
    const missing = await f.execute('missing-startup');
    assert.equal(missing.details.structuredContent.agentBrowser.activation, undefined);
    await f.emit('session_start');
    await f.api.setActiveTools(['read', f.versionName, f.listName]);
    const active = await f.execute('already-listed');
    assert.equal(active.details.structuredContent.agentBrowser.activation, undefined);
    await f.result('already-listed');
    assert.deepEqual(f.active(), ['read', f.versionName, f.listName]);
  } finally { await f.close(); }
});

for (const restriction of ['explicit', 'no-tools', 'worker', 'version-error']) {
  test(`restricted version omits pending activation (${restriction})`, async () => {
    const f = await activationFixture();
    try {
      await f.emit('session_start');
      if (restriction === 'explicit') { process.argv.push('--tools', f.versionName); }
      if (restriction === 'no-tools') { process.argv.push('--no-tools'); }
      if (restriction === 'worker') { f.ctx.agent.kind = 'task'; }
      if (restriction === 'version-error') {
        await f.control({version: {...version, pluginVersion: '0.0.0-y.0000000'}});
      }
      const result = await f.execute('restricted');
      if (restriction === 'version-error') { assert.equal(result.isError, true); }
      assert.equal(result.details.structuredContent.agentBrowser.activation, undefined);
      await f.result('restricted');
      assert.deepEqual(f.active(), ['read', f.versionName]);
    } finally { await f.close(); }
  });
}

test('agent end preserves activation singleflight until the pending tool-set write finishes', async () => {
  const f = await activationFixture();
  let gate: ActivationGate | undefined;
  let activating: Promise<void> | undefined;
  let switching: Promise<void> | undefined;
  try {
    await f.emit('session_start');
    await f.execute('version-a');
    gate = f.holdChange();
    activating = f.result('version-a');
    await f.entered.promise;
    await f.emit('agent_end');
    const second = await f.execute('version-b');
    await f.result('version-b');
    switching = f.emit('session_switch');
    gate.resolve();
    await Promise.all([activating, switching]);
    assert.equal(f.changes.filter(names => names.includes(f.listName)).length, 1);
    assert.equal(second.details.structuredContent.agentBrowser.activation, undefined);
    assert.deepEqual(f.active(), ['read', f.versionName]);
  } finally {
    gate?.resolve();
    await Promise.all([activating, switching]);
    await f.close();
  }
});

test('agent end fences activation already awaiting validation', async () => {
  const f = await activationFixture();
  try {
    await f.emit('session_start');
    await f.execute('ending');
    const activating = f.result('ending');
    await f.emit('agent_end');
    await activating;
    assert.deepEqual(f.active(), ['read', f.versionName]);
  } finally { await f.close(); }
});

test('agent end discards unmatched activation without adding grants', async () => {
  const f = await activationFixture();
  try {
    await f.emit('session_start');
    await f.execute('unmatched');
    await f.emit('agent_end');
    await f.result('unmatched');
    assert.deepEqual(f.active(), ['read', f.versionName]);
  } finally { await f.close(); }
});

test('cold CLI preserves a host-added list grant without expanding it through version or switch', async () => {
  const f = await nativePluginFixture();
  const host = await agentFixture();
  const argv = process.argv;
  const hostEntry = spyOn(utils, 'workerHostEntry');
  process.argv = [
    process.execPath,
    fileURLToPath(
      new URL(
        '../dist/cli.js',
        import.meta.resolve('@oh-my-pi/pi-coding-agent'),
      ),
    ),
  ];
  hostEntry.mockReturnValue(process.argv[1]);
  const versionName = native.createMCPToolName(
    'chrome-devtools',
    'get_server_version',
  );
  const listName = native.createMCPToolName('chrome-devtools', 'list_pages');
  const clickName = native.createMCPToolName('chrome-devtools', 'click2');
  try {
    const {session} = await sdk.createAgentSession({
      ...host.options,
      additionalExtensionPaths: [f.entry],
    });
    try {
      await startHost(session, 'tui');
      assert.deepEqual(
        session
          .getActiveToolNames()
          .filter(name => name.startsWith('mcp__chrome_devtools_')),
        [versionName],
      );
      assert.deepEqual(await f.trace(), []);
      await session.setActiveToolsByName([
        ...session.getEnabledToolNames(),
        listName,
      ]);
      const versionTool = session.getToolByName(versionName);
      assert.ok(versionTool);
      const result = await versionTool.execute(
        'cold-version',
        {},
        new AbortController().signal,
      );
      assert.equal(result.isError, undefined);
      assert.ok(session.extensionRunner);
      assert.equal(session.getEnabledToolNames().includes(clickName), false);
      assert.equal(result.details.structuredContent.agentBrowser.activation, undefined);
      assert.deepEqual(
        new Set(result.details.structuredContent.agentBrowser.tools),
        new Set([versionName, listName]),
      );
      const list = session.getToolByName(listName);
      assert.ok(list);
      await Promise.all([
        list.execute(
          'mine-a',
          {ownership: 'mine'},
          new AbortController().signal,
        ),
        list.execute(
          'mine-b',
          {ownership: 'mine'},
          new AbortController().signal,
        ),
      ]);
      const trace = await f.trace();
      assert.equal(
        trace.filter(entry => entry.params?.arguments?.action === 'bootstrap')
          .length,
        1,
      );
      assert.equal(
        new Set(
          trace
            .filter(entry => entry.method === 'tools/call')
            .map(entry => entry.pid),
        ).size,
        1,
      );
      const preserved = session
        .getEnabledToolNames()
        .filter(name => !name.startsWith('mcp__chrome_devtools_'));
      await session.extensionRunner.emit({
        type: 'session_switch',
        reason: 'new',
        previousSessionFile: undefined,
      });
      assert.deepEqual(
        session
          .getEnabledToolNames()
          .filter(name => !name.startsWith('mcp__chrome_devtools_')),
        preserved,
      );
      assert.equal(session.getEnabledToolNames().includes(clickName), false);
      assert.equal(session.getEnabledToolNames().includes(listName), true);
      await session.extensionRunner.emit({
        type: 'session_switch',
        reason: 'new',
        previousSessionFile: undefined,
      });
    } finally {
      await session.dispose();
    }
  } finally {
    hostEntry.mockRestore();
    process.argv = argv;
    await host.close();
    await f.close();
  }
});

for (const packedHost of [
  undefined,
  {exe: '/fixture/bin/omp', entry: '/$bunfs/root/omp-darwin-arm64'},
  {exe: '/fixture/bin/omp-dev', entry: '/$bunfs/root/omp'},
]) {
  test(`${packedHost?.exe ?? 'source CLI'} exposes browser tools on the model request immediately following version`, async () => {
    const f = await nativePluginFixture();
    const versionName = native.createMCPToolName(
      'chrome-devtools',
      'get_server_version',
    );
    const listName = native.createMCPToolName('chrome-devtools', 'list_pages');
    const clickName = native.createMCPToolName('chrome-devtools', 'click2');
    const requests: Array<{
      tools: string[];
      ended: number;
      errors: string[];
      versionCompleted: boolean;
    }> = [];
    let ended = 0;
    const host = await agentFixture(context => {
      requests.push({
        tools: (context.tools ?? []).map(tool => tool.name),
        ended,
        versionCompleted: context.messages.some(
          message =>
            message.role === 'toolResult' &&
            message.toolName === versionName &&
            !message.isError,
        ),
        errors: context.messages.flatMap(message =>
          message.role === 'toolResult' && message.isError
            ? [JSON.stringify(message.content)]
            : [],
        ),
      });
      if (requests.length === 1) {
        return [
          {
            type: 'toolCall',
            id: 'loop-version',
            name: versionName,
            arguments: {},
          },
        ];
      }
      if (requests.length === 2) {
        return [
          {
            type: 'toolCall',
            id: 'loop-list',
            name: listName,
            arguments: {ownership: 'mine'},
          },
        ];
      }
      return [{type: 'text', text: 'Fixture complete.'}];
    });
    const argv = process.argv;
    const hostEntry = spyOn(utils, 'workerHostEntry');
    process.argv = [
      process.execPath,
      fileURLToPath(
        new URL(
          '../src/cli.ts',
          import.meta.resolve('@oh-my-pi/pi-coding-agent'),
        ),
      ),
    ];
    const execPath = process.execPath;
    if (packedHost) {
      process.execPath = packedHost.exe;
      process.argv = [packedHost.exe, packedHost.entry];
    }
    hostEntry.mockReturnValue(process.argv[1]);
    try {
      const {session} = await sdk.createAgentSession({
        ...host.options,
        additionalExtensionPaths: [f.entry],
      });
      const unsubscribe = session.subscribe(event => {
        if (event.type === 'agent_end') {
          ended++;
        }
      });
      try {
        await startHost(session, 'tui');
        assert.deepEqual(await f.trace(), []);
        await session.prompt('Check the isolated agent browser.');
        assert.equal(requests.length, 3);
        assert.deepEqual(
          requests[0].tools.filter(name =>
            name.startsWith('mcp__chrome_devtools_'),
          ),
          [versionName],
        );
        assert.equal(requests[1].ended, 0);
        assert.deepEqual(requests[1].errors, []);
        assert.equal(requests[1].versionCompleted, true);
        assert.ok(requests[1].tools.includes(listName));
        assert.ok(requests[1].tools.includes(clickName));
        assert.equal(requests[2].ended, 0);
        assert.deepEqual(requests[2].errors, []);
        const trace = await f.trace();
        assert.equal(
          trace.filter(entry => entry.params?.name === 'get_server_version')
            .length,
          2,
        );
        assert.equal(
          trace.filter(entry => entry.params?.arguments?.action === 'bootstrap')
            .length,
          1,
        );
        assert.equal(
          trace.filter(
            entry => entry.event === 'effect' && entry.name === 'list_pages',
          ).length,
          1,
        );
        assert.equal(
          new Set(
            trace
              .filter(entry => entry.method === 'tools/call')
              .map(entry => entry.pid),
          ).size,
          1,
        );
      } finally {
        unsubscribe();
        await session.dispose();
      }
    } finally {
      hostEntry.mockRestore();
      process.argv = argv;
      process.execPath = execPath;
      await host.close();
      await f.close();
    }
  });
}

test('switch during version does not activate successor and shutdown drains the old actor', async () => {
  const f = await nativePluginFixture();
  const requests: string[][] = [];
  const host = await agentFixture(context => {
    requests.push((context.tools ?? []).map(tool => tool.name));
    return [{type: 'text', text: 'Fixture switched.'}];
  });
  const argv = process.argv;
  const hostEntry = spyOn(utils, 'workerHostEntry');
  process.argv = [
    process.execPath,
    fileURLToPath(
      new URL(
        '../dist/cli.js',
        import.meta.resolve('@oh-my-pi/pi-coding-agent'),
      ),
    ),
  ];
  hostEntry.mockReturnValue(process.argv[1]);
  const versionName = native.createMCPToolName(
    'chrome-devtools',
    'get_server_version',
  );
  const clickName = native.createMCPToolName('chrome-devtools', 'click2');
  try {
    const {session} = await sdk.createAgentSession({
      ...host.options,
      additionalExtensionPaths: [f.entry],
    });
    try {
      await startHost(session, 'tui');
      const tool = session.getToolByName(versionName);
      assert.ok(tool);
      assert.ok(session.extensionRunner);
      await f.control({hold: 'get_server_version'});
      const pending = tool.execute(
        'delayed-version',
        {},
        new AbortController().signal,
      );
      await f.until(entries => entries.some(entry => entry.event === 'held'));
      const switching = session.extensionRunner.emit({
        type: 'session_switch',
        reason: 'new',
        previousSessionFile: undefined,
      });
      await f.releaseAll();
      await pending;
      await switching;
      await session.prompt('Continue in the successor conversation.');
      assert.equal(requests.length, 1);
      assert.equal(requests[0].includes(clickName), false);
      assert.equal(session.getEnabledToolNames().includes(clickName), false);
      await session.extensionRunner.emit({
        type: 'session_switch',
        reason: 'new',
        previousSessionFile: undefined,
      });
      await session.extensionRunner.emit({type: 'session_shutdown'});
    } finally {
      await f.releaseAll();
      await session.dispose();
    }
  } finally {
    hostEntry.mockRestore();
    process.argv = argv;
    await host.close();
    await f.close();
  }
});

test('real Eval tool bridge preserves machine metadata and namespace errors fail closed', async () => {
  const f = await nativePluginFixture();
  const host = await agentFixture();
  const listName = native.createMCPToolName('chrome-devtools', 'list_pages');
  try {
    for (const namespaces of [false, true]) {
      const {session} = await sdk.createAgentSession({
        ...host.options,
        sessionManager: sdk.SessionManager.inMemory(host.root),
        settings: sdk.Settings.isolated({'mcp.evalNamespaces': namespaces}),
        toolNames: ['eval', listName],
        additionalExtensionPaths: [f.entry],
      });
      try {
        await startHost(session);
        const evaluate = session.getToolByName('eval');
        assert.ok(evaluate);
        const invoke = namespaces
          ? 'chrome_devtools.list_pages'
          : `tool.${listName}`;
        const result = await evaluate.execute(
          `bridge-${namespaces}`,
          {
            language: 'js',
            code: `
            const value = await ${invoke}({ownership: "mine"});
            const data = ${namespaces ? 'value.structured ?? value' : 'value.details?.structuredContent'};
            if (typeof data?.agentBrowser?.generation !== "string" ||
                data.agentBrowser.structured !== true ||
                JSON.stringify(data.agentBrowser.tools) !== ${JSON.stringify(JSON.stringify([listName]))}) {
              throw new Error("Missing authoritative browser metadata");
            }
            globalThis.bridgeGeneration = data.agentBrowser.generation;
            console.log(JSON.stringify(value));
          `,
          },
          new AbortController().signal,
        );
        assert.equal(result.isError, undefined);
        assert.match(JSON.stringify(result), /agentBrowser/);
        assert.match(JSON.stringify(result), /generation/);
        assert.doesNotMatch(JSON.stringify(result), /FIXTURE_RESUME_SECRET/);
        const diagnostic =
          'TypeError: bridge WAIT_TIMEOUT ' +
          'x'.repeat(1200) +
          '\nCause: Error: last-cause';
        await f.control({
          responseTool: 'list_pages',
          response: {
            isError: true,
            content: [{type: 'text', text: 'LOWER_PRIORITY'}],
            structuredContent: {
              diagnostic: {stage: 'tool', message: diagnostic},
              stack: 'SECRET_STACK',
              state: 'FORGED_FIELD',
            },
          },
        });
        const failed = await evaluate.execute(
          `error-${namespaces}`,
          {
            language: 'js',
            code: namespaces
              ? `await ${invoke}({ownership: "mine", browserGeneration: globalThis.bridgeGeneration});`
              : `const value = await ${invoke}({ownership: "mine", browserGeneration: globalThis.bridgeGeneration});
               if (value.hasError !== true || value.details?.isError !== true) {
                 throw new Error("Lost native tool error");
               }
               const data = value.details.structuredContent;
               if (data.errorCode !== undefined ||
                   JSON.stringify(data.agentBrowser.tools) !== ${JSON.stringify(JSON.stringify([listName]))}) {
                 throw new Error("Diagnostic text changed status or grants");
               }
               console.log(JSON.stringify(value));`,
          },
          new AbortController().signal,
        );
        if (namespaces) {
          assert.equal(failed.isError, true);
        } else {
          assert.equal(failed.isError, undefined);
          assert.match(JSON.stringify(failed), /hasError/);
        }
        const failureText = JSON.stringify(failed);
        assert.match(failureText, /TypeError: bridge WAIT_TIMEOUT x{1200}/);
        assert.match(failureText, /Cause: Error: last-cause/);
        assert.doesNotMatch(
          failureText,
          /SECRET_STACK|FORGED_FIELD|LOWER_PRIORITY/,
        );
        await f.control({responseTool: undefined, response: undefined});
      } finally {
        await session.dispose();
      }
    }
  } finally {
    await host.close();
    await f.close();
  }
});

test('CLI restrictions, no-tools and host-restricted activation never enable neighboring browser tools', async () => {
  const f = await nativePluginFixture();
  const host = await agentFixture();
  const argv = process.argv;
  const cli = fileURLToPath(
    new URL('../dist/cli.js', import.meta.resolve('@oh-my-pi/pi-coding-agent')),
  );
  const hostEntry = spyOn(utils, 'workerHostEntry');
  const listName = native.createMCPToolName('chrome-devtools', 'list_pages');
  const versionName = native.createMCPToolName(
    'chrome-devtools',
    'get_server_version',
  );
  const clickName = native.createMCPToolName('chrome-devtools', 'click2');
  const execPath = process.execPath;
  const dev = '/fixture/bin/omp-dev';
  const packed = '/$bunfs/root/omp';
  try {
    const foreignCli = path.join(f.root, 'src', 'cli.ts');
    await mkdir(path.dirname(foreignCli));
    await writeFile(foreignCli, '');
    const sourceCli = path.resolve(path.dirname(cli), '../src/cli.ts');
    const none: string[] = [];
    for (const restriction of [
      {entry: foreignCli, args: [], names: none, host: cli},
      {entry: sourceCli, args: [], names: none, host: null},
      {entry: sourceCli, args: ['--no-tools'], names: none},
      {entry: sourceCli, args: ['--tools', versionName], names: [versionName]},
      {entry: cli, args: ['--no-tools'], names: none},
      {entry: cli, args: ['--tools', listName], names: [listName]},
      {entry: cli, args: ['--tools', versionName], names: [versionName]},
      {exe: dev, entry: packed, args: ['--no-tools'], names: none},
      {exe: dev, entry: packed, args: ['--tools', listName], names: [listName]},
      {
        exe: dev,
        entry: packed,
        args: ['--tools', versionName],
        names: [versionName],
      },
      {exe: dev, entry: packed, args: ['--mode', 'json'], names: none},
      {exe: dev, entry: packed, args: [], names: none, print: true},
      {exe: dev, entry: packed, args: [], names: none, sdk: true},
      {exe: dev, entry: packed, args: [], names: none, task: true},
      {exe: dev, entry: '/fixture/omp', args: [], names: none},
      {exe: dev, entry: '/$bunfs/root/omp-darwin-arm64', args: [], names: none},
      {exe: '/fixture/bin/omp', entry: packed, args: [], names: none},
      {exe: '/fixture/bin/not-omp-dev', entry: packed, args: [], names: none},
      {exe: dev, entry: '/$bunfs/root/omp-other', args: [], names: none},
    ]) {
      process.execPath = restriction.exe ?? execPath;
      process.argv = [process.execPath, restriction.entry, ...restriction.args];
      const {host: declaredEntry = restriction.entry} = restriction;
      hostEntry.mockReturnValue(declaredEntry);
      const {session} = await sdk.createAgentSession({
        ...host.options,
        sessionManager: sdk.SessionManager.inMemory(host.root),
        toolNames: restriction.names,
        ...(restriction.task
          ? {parentTaskPrefix: 'dev-child', taskDepth: 1}
          : {}),
        additionalExtensionPaths: [f.entry],
      });
      try {
        if (!restriction.sdk) {
          await startHost(session, restriction.print ? 'print' : 'tui');
        }
        assert.deepEqual(
          session
            .getEnabledToolNames()
            .filter(name => name.startsWith('mcp__chrome_devtools_')),
          restriction.names,
          JSON.stringify(restriction),
        );
        if (restriction.names.includes(versionName)) {
          const tool = session.getToolByName(versionName);
          assert.ok(tool);
          const result = await tool.execute(
            'restricted-version',
            {},
            new AbortController().signal,
          );
          assert.equal(result.isError, undefined);
          assert.equal(result.details.structuredContent.agentBrowser.activation, undefined);
          assert.ok(session.extensionRunner);
          assert.equal(
            session.getEnabledToolNames().includes(clickName),
            false,
          );
        }
      } finally {
        await session.dispose();
      }
    }
    process.execPath = execPath;
    process.argv = [process.execPath, cli];
    hostEntry.mockReturnValue(cli);
    for (const namespaces of [false, true]) {
      const {session} = await sdk.createAgentSession({
        ...host.options,
        sessionManager: sdk.SessionManager.inMemory(host.root),
        settings: sdk.Settings.isolated({
          'mcp.evalNamespaces': namespaces,
          'tools.commands': true,
        }),
        additionalExtensionPaths: [f.entry],
      });
      try {
        await startHost(session, 'tui');
        const mounted = session.getMountedToolCommandNames();
        assert.ok(mounted.length > 0);
        assert.equal(session.getEnabledToolNames().includes(versionName), true);
        assert.equal(
          session.getActiveToolNames().includes(versionName),
          !namespaces,
        );
        const tool = session.getToolByName(versionName);
        assert.ok(tool);
        await tool.execute(
          'namespace-version',
          {},
          new AbortController().signal,
        );
        assert.equal(session.getEnabledToolNames().includes(clickName), true);
        assert.equal(
          session.getActiveToolNames().includes(clickName),
          !namespaces,
        );
        assert.deepEqual(session.getMountedToolCommandNames(), mounted);
        assert.ok(session.getEnabledToolNames().includes('bash'));
      } finally {
        await session.dispose();
      }
    }
  } finally {
    hostEntry.mockRestore();
    process.argv = argv;
    process.execPath = execPath;
    await host.close();
    await f.close();
  }
});

test('missing catalog and changed managed profile fail closed without launching a session actor', async () => {
  const f = await nativePluginFixture();
  const host = await agentFixture();
  const versionName = native.createMCPToolName(
    'chrome-devtools',
    'get_server_version',
  );
  try {
    const originalCatalog = await readFile(f.catalogFile, 'utf8');
    await rm(f.catalogFile);
    const {session} = await sdk.createAgentSession({
      ...host.options,
      additionalExtensionPaths: [f.entry],
    });
    try {
      assert.equal(session.getToolByName(versionName), undefined);
      assert.deepEqual(await f.trace(), []);
    } finally {
      await session.dispose();
    }
    await writeFile(f.catalogFile, originalCatalog, {mode: 0o600});
    await writeFile(
      managedPaths().profile,
      JSON.stringify({
        format: 'omp-agent-browser-profile',
        version: 1,
        args: ['--browserUrl', 'http://127.0.0.1:2', '--pageIdRouting'],
        env: {},
      }),
      {mode: 0o600},
    );
    const next = await sdk.createAgentSession({
      ...host.options,
      sessionManager: sdk.SessionManager.inMemory(host.root),
      additionalExtensionPaths: [f.entry],
    });
    try {
      assert.equal(next.session.getToolByName(versionName), undefined);
      assert.deepEqual(await f.trace(), []);
    } finally {
      await next.session.dispose();
    }
  } finally {
    await host.close();
    await f.close();
  }
});

test('browser card keeps evidence without leaking inputs', async () => {
  const f = await fixture();
  const host = await agentFixture();
  const pool = await f.pool();
  // Проверяем границу загрузки после подготовки настоящего SDK fixture.
  const {registerBrowserTools} = await import('../extension.mjs');
  const tools = ['click', 'fill', 'transfer', 'list_network_requests'].map(
    name => ({
      name,
      description: name,
      inputSchema: {type: 'object', properties: {}, additionalProperties: true},
      annotations: {readOnlyHint: false},
    }),
  );
  const {session} = await sdk.createAgentSession({
    ...host.options,
    toolNames: tools.map(tool =>
      native.createMCPToolName('chrome-devtools', tool.name),
    ),
    extensions: [api => registerBrowserTools(api, pool, tools)],
  });
  const args = {
    pageId: 7,
    value: 'SECRET👩‍💻e\u0301',
    token: 'SECRET',
    url: 'https://SECRET:SECRET@example.test/SECRET?q=SECRET#SECRET',
    headers: {Authorization: 'Bearer SECRET'},
    query: 'SECRET',
    uid: '\x1b]52;c;SECRET\x07',
  };
  const result = {
    content: [
      {type: 'text', text: 'Native evidence 👩‍💻e\u0301\nSECRET Bearer SECRET'},
      {
        type: 'image',
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aOFEAAAAASUVORK5CYII=',
      },
    ],
    details: {
      serverName: 'chrome-devtools',
      mcpToolName: 'click',
      structuredContent: {errorCode: 'SECRET', pageId: 'SECRET'},
    },
  };
  const originalResult = structuredClone(result);
  const originalArgs = structuredClone(args);
  const originalTheme = currentTheme();
  try {
    await startHost(session, 'tui');
    assert.ok(session.extensionRunner);
    // В SDK 19.5 presenters по умолчанию выключены; настройки пользователя не трогаем.
    assert.deepEqual(session.extensionRunner.getTranscriptPresenters(), []);
    for (const mode of ['dark', 'light']) {
      const theme = loadThemeSync(mode);
      setCurrentTheme(theme);
      for (const definition of tools) {
        const name = native.createMCPToolName(
          'chrome-devtools',
          definition.name,
        );
        const registered = session.extensionRunner.getRegisteredTool(name);
        assert.ok(registered);
        const tool = new RegisteredToolAdapter(
          registered,
          session.extensionRunner,
        );
        assert.ok(tool.renderCall);
        assert.ok(tool.renderResult);
        const paint = (
          expanded = false,
          value: Parameters<NonNullable<typeof tool.renderResult>>[0] = result,
          width = 100,
        ) => {
          const node = tool.renderResult(
            value,
            {expanded, isPartial: false},
            theme,
            args,
          );
          assert.ok(node instanceof UiNode);
          return renderBlock(node, width, {theme}).rows.join('\n');
        };
        const pending = tool.renderCall(
          args,
          {expanded: false, isPartial: true},
          theme,
        );
        assert.ok(pending instanceof UiNode);
        assert.doesNotMatch(
          renderBlock(pending, 100, {theme}).rows.join('\n'),
          /SECRET|Bearer|\x1b\]52/,
        );
        const collapsed = paint();
        assert.match(collapsed, new RegExp(`${definition.name}.*7`));
        assert.match(collapsed, /ok.*image attached/);
        assert.doesNotMatch(collapsed, /SECRET|Bearer|\x1b\]52/);
        for (const width of [1, 4, 8, 18, 40]) {
          const rows = paint(false, result, width).split('\n');
          assert.ok(rows.every(row => visibleWidth(row) <= width));
          assert.doesNotMatch(rows.join('\n'), /SECRET|Bearer|\x1b\]52|\ufffd/);
        }
        const expanded = paint(true);
        assert.match(expanded, /Native evidence 👩‍💻e\u0301/);
        assert.match(expanded, /SECRET/);
        assert.match(expanded, /image attached/);
        assert.match(paint(false, {...result, isError: true}), /error/);
        assert.match(
          paint(false, {
            ...result,
            details: {...result.details, isError: true},
          }),
          /error/,
        );
        assert.doesNotMatch(
          paint(false, {...result, content: [result.content[0]]}),
          /image attached|SECRET|Bearer|\x1b\]52/,
        );
        const aborted = tool.renderCall(
          args,
          {expanded: false, isPartial: false, cancelled: true},
          theme,
        );
        assert.ok(aborted instanceof UiNode);
        const abortedRows = renderBlock(aborted, 100, {theme}).rows.join('\n');
        assert.match(abortedRows, /aborted/);
        assert.doesNotMatch(abortedRows, /SECRET|Bearer|\x1b\]52/);
      }
    }
    const {session: enabled} = await sdk.createAgentSession({
      ...host.options,
      sessionManager: sdk.SessionManager.inMemory(host.root),
      settings: sdk.Settings.isolated({
        'extensionRenderers.transcriptPresenters': true,
      }),
      toolNames: session.getEnabledToolNames(),
      extensions: [api => registerBrowserTools(api, pool, tools)],
    });
    try {
      await startHost(enabled, 'tui');
      assert.ok(enabled.extensionRunner);
      const presenters = enabled.extensionRunner.getTranscriptPresenters();
      assert.equal(presenters.length, 1);
      const present = presenters[0];
      const label = (block: Parameters<typeof present>[0]) => {
        const answer = present(block);
        assert.ok(answer && typeof answer === 'object');
        assert.doesNotMatch(JSON.stringify(answer), /SECRET|Bearer|\x1b\]52/);
        return answer.compact.label;
      };
      for (const tool of tools) {
        const block = {
          type: 'toolCall' as const,
          id: 'safe-semantic-header',
          toolName: native.createMCPToolName('chrome-devtools', tool.name),
          args,
          result,
          isError: false,
          isPartial: false,
        };
        assert.equal(
          label(block),
          `${tool.name} · page 7 · ok · image attached`,
        );
        assert.equal(
          label({...block, isError: true}),
          `${tool.name} · page 7 · error · image attached`,
        );
        assert.equal(
          label({...block, isPartial: true}),
          `${tool.name} · page 7 · running · image attached`,
        );
        assert.equal(
          label({...block, args: {...args, pageId: '\x1b]52;c;SECRET\x07'}}),
          `${tool.name} · ok · image attached`,
        );
        assert.equal(present({...block, toolName: 'read'}), undefined);
        assert.equal(
          present({...block, toolName: block.toolName + '_other'}),
          undefined,
        );
        assert.equal(
          label({...block, result: undefined}),
          `${tool.name} · page 7 · pending`,
        );
      }
      assert.equal(
        present({
          type: 'event',
          id: 'not-our-call',
          event: {type: 'ttsr_triggered', rules: []},
        }),
        undefined,
      );
    } finally {
      await enabled.dispose();
    }
    assert.deepEqual(result, originalResult);
    assert.deepEqual(args, originalArgs);
  } finally {
    setCurrentTheme(originalTheme);
    await session.dispose();
    await pool.close();
    await host.close();
    await f.close();
  }
});

test('cookie consent eligibility uses real SDK main TUI context and current grants without changing discovery', async () => {
  const f = await fixture();
  const host = await agentFixture();
  // Граница загрузки SDK проверяется после изоляции fixture.
  const {registerBrowserTools} = await import('../extension.mjs');
  const name = native.createMCPToolName('chrome-devtools', 'delete_cookies');
  let eligibility: (() => boolean) | undefined;
  const tools = [
    {
      name: 'delete_cookies',
      description: 'delete',
      inputSchema: {type: 'object', properties: {}, additionalProperties: true},
      annotations: {readOnlyHint: false},
    },
  ];
  const {session} = await sdk.createAgentSession({
    ...host.options,
    toolNames: ['read', name],
    extensions: [
      api =>
        registerBrowserTools(
          api,
          {
            async execute(_id, _name, _params, context) {
              eligibility = context.canConfirmCookieDeletion;
              return {content: []};
            },
          },
          tools,
        ),
    ],
  });
  try {
    await startHost(session, 'tui');
    const tool = session.getToolByName(name);
    assert.ok(tool);
    await tool.execute('cookie-eligibility', {}, new AbortController().signal);
    assert.equal(typeof eligibility, 'function');
    // Без подключённого UI настоящий SDK не разрешает разрушительный диалог.
    assert.equal(eligibility?.(), false);
    assert.ok(session.extensionRunner);
    await initializeExtensions(session, {
      mode: 'tui',
      uiContext: {
        ...session.extensionRunner.getUIContext(),
        async select() {
          return undefined;
        },
      },
    });
    await tool.execute('cookie-interactive', {}, new AbortController().signal);
    assert.equal(eligibility?.(), true);
    await session.setActiveToolsByName(['read']);
    assert.equal(eligibility?.(), false);
    assert.ok(session.getActiveToolNames().includes('read'));
    await session.setActiveToolsByName(['read', name]);
    assert.ok(session.getActiveToolNames().includes(name));
    await tool.execute(
      'cookie-before-session-change',
      {},
      new AbortController().signal,
    );
    assert.equal(eligibility?.(), true);
    await session.sessionManager.newSession();
    assert.equal(eligibility?.(), false);
    await initializeExtensions(session, {
      mode: 'print',
      uiContext: session.extensionRunner.getUIContext(),
    });
    await tool.execute('cookie-print', {}, new AbortController().signal);
    assert.equal(eligibility?.(), false);
    const {session: task} = await sdk.createAgentSession({
      ...host.options,
      sessionManager: sdk.SessionManager.inMemory(host.root),
      agentId: 'cookie-task',
      parentTaskPrefix: 'cookie-task',
      taskDepth: 1,
      toolNames: ['read', name],
      extensions: [
        api =>
          registerBrowserTools(
            api,
            {
              async execute(_id, _name, _params, context) {
                eligibility = context.canConfirmCookieDeletion;
                return {content: []};
              },
            },
            tools,
          ),
      ],
    });
    try {
      assert.ok(task.extensionRunner);
      await initializeExtensions(task, {
        mode: 'tui',
        uiContext: session.extensionRunner.getUIContext(),
      });
      const taskTool = task.getToolByName(name);
      assert.ok(taskTool);
      await taskTool.execute('cookie-task', {}, new AbortController().signal);
      assert.equal(eligibility?.(), false);
    } finally {
      await task.dispose();
    }
  } finally {
    await session.dispose();
    await host.close();
    await f.close();
  }
});

test('real SDK direct and Eval namespace cookie deletion require fresh UI selection each time', async () => {
  const f = await fixture();
  const host = await agentFixture();
  const tools = [
    {
      name: 'delete_cookies',
      description: 'delete exact domain',
      inputSchema: {
        type: 'object',
        properties: {
          pageId: {type: 'integer'},
          domain: {type: 'string'},
          selection: {type: 'object'},
        },
        additionalProperties: false,
      },
      annotations: {readOnlyHint: false},
    },
  ];
  f.tools.push(...tools);
  f.tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const list = f.bridge.listTools;
  f.bridge.listTools = async (...args) => [...(await list(...args)), ...tools];
  // Проверяем модульную границу с настоящим SDK после подготовки fixture.
  const {registerBrowserTools} = await import('../extension.mjs');
  const name = native.createMCPToolName('chrome-devtools', 'delete_cookies');
  const listName = native.createMCPToolName('chrome-devtools', 'list_pages');
  const params = {
    pageId: 7,
    domain: 'example.test',
    selection: {kind: 'all', confirmDomain: 'example.test'},
  };
  let sends = 0;
  try {
    for (const namespaces of [false, true]) {
      const pool = await f.pool();
      const {session} = await sdk.createAgentSession({
        ...host.options,
        sessionManager: sdk.SessionManager.inMemory(host.root),
        settings: sdk.Settings.isolated({'mcp.evalNamespaces': namespaces}),
        toolNames: ['read', 'eval', name, listName],
        extensions: [api => registerBrowserTools(api, pool, f.tools)],
      });
      try {
        assert.ok(session.extensionRunner);
        let answer: string | undefined;
        let asks = 0;
        await initializeExtensions(session, {
          mode: 'tui',
          uiContext: {
            ...session.extensionRunner.getUIContext(),
            async select(title, options, dialog) {
              asks++;
              assert.match(title, /example\.test/);
              assert.equal(options[0], 'Отмена');
              assert.equal(options[1], 'Удалить все cookie домена');
              assert.equal(dialog?.timeout, 60_000);
              assert.ok(dialog?.signal instanceof AbortSignal);
              return answer;
            },
          },
        });
        const listing = session.getToolByName(listName);
        const direct = session.getToolByName(name);
        const evaluate = session.getToolByName('eval');
        assert.ok(listing && direct && evaluate);
        await listing.execute(
          'list-cookie-page',
          {},
          new AbortController().signal,
        );
        for (const accepted of [false, true]) {
          answer = accepted ? 'Удалить все cookie домена' : undefined;
          const result = await direct.execute(
            'direct-cookie',
            params,
            new AbortController().signal,
          );
          assert.equal(result.isError === true, !accepted);
          if (accepted) {
            sends++;
          }
          const invoke = namespaces
            ? 'chrome_devtools.delete_cookies'
            : `tool.${name}`;
          await evaluate.execute(
            'eval-cookie',
            {
              language: 'js',
              code: `console.log(await ${invoke}(${JSON.stringify(params)}));`,
            },
            new AbortController().signal,
          );
          if (accepted) {
            sends++;
          }
          assert.equal(
            (await f.trace()).filter(
              entry => entry.params?.name === 'delete_cookies',
            ).length,
            sends,
          );
        }
        assert.equal(asks, 4);
        assert.ok(session.getActiveToolNames().includes('read'));
        const registered = session.extensionRunner.getRegisteredTool(name);
        assert.ok(registered);
        const adapter = new RegisteredToolAdapter(
          registered,
          session.extensionRunner,
        );
        assert.ok(adapter.renderCall);
        const theme = loadThemeSync('dark');
        const card = adapter.renderCall(
          params,
          {expanded: false, isPartial: false},
          theme,
        );
        assert.ok(card instanceof UiNode);
        assert.doesNotMatch(
          renderBlock(card, 80, {theme}).rows.join('\n'),
          /example\.test|confirmDomain/,
        );
      } finally {
        await session.dispose();
        await pool.close();
      }
    }
  } finally {
    await host.close();
    await f.close();
  }
});

test('source manifest is module-backed without a host pin or second runtime SDK', async () => {
  const manifest = JSON.parse(
    await readFile(path.join(source, 'package.json'), 'utf8'),
  );
  assert.equal(manifest.name, '@yarikmix/omp-agent-browser');
  assert.equal(manifest.type, 'module');
  assert.deepEqual(manifest.omp.extensions, ['./extension.mjs']);
  assert.equal(manifest.engines?.omp, undefined);
  assert.equal(manifest.dependencies?.['@oh-my-pi/pi-coding-agent'], undefined);
});
