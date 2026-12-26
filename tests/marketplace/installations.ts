/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {mkdtemp, mkdir, writeFile, readFile, rm, cp} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const commit = '1234567890abcdef1234567890abcdef12345678';
export const version = '1.11.0-y.1234567';

export interface Installation {
  root: string;
  plugin: string;
  state: string;
  cleanup: () => Promise<void>;
}

export async function installation(
  mode = 'release',
  pluginVersion: string = version,
  layout = 'out/Default/gen/src',
  sourceCommit: string = commit,
): Promise<Installation> {
  const upstreamVersion = pluginVersion.split('-y.')[0];
  const root = await mkdtemp(path.join(os.tmpdir(), 'cdm-install-'));
  const plugin = path.join(root, 'плагин files');
  await mkdir(path.join(plugin, 'omp'), {recursive: true});
  await mkdir(path.join(plugin, 'bin'));
  for (const name of [
    'extension.mjs',
    'session-pool.mjs',
    'catalog.mjs',
    'launch-options.mjs',
  ]) {
    await cp(path.join('omp', name), path.join(plugin, 'omp', name));
  }
  const operations = [
    'get_server_version',
    'list_pages',
    'new_page',
    'take_snapshot',
    'fill',
    'click',
    'wait_for',
    'list_network_requests',
    'list_console_messages',
    'take_screenshot',
  ];
  await writeFile(
    path.join(plugin, 'omp/scenario.mjs'),
    (await readFile('omp/scenario.mjs', 'utf8')).replace(
      '/* OMP_SCENARIO_RELEASE */ null',
      JSON.stringify({
        version: {
          upstreamVersion,
          pluginVersion,
          sourceCommit,
          buildKind: 'release',
        },
        tools: Object.fromEntries(
          operations.map(name => [name, `mcp__chrome_devtools_${name}`]),
        ),
        namespace: {
          name: 'chrome_devtools',
          methods: Object.fromEntries(operations.map(name => [name, name])),
        },
      }),
    ),
  );
  for (const relative of [
    'ownership/session-state.mjs',
    'agentChrome/startup.mjs',
    'agentChrome/cdp.mjs',
    'agentChrome/recovery.mjs',
    'agentChrome/system.mjs',
    'agentChrome/bridge-state.mjs',
  ]) {
    const destination = path.join(
      plugin,
      'server/out/Default/gen/src',
      relative,
    );
    await mkdir(path.dirname(destination), {recursive: true});
    await cp(path.join('src', relative), destination);
  }
  await writeFile(
    path.join(plugin, 'server/out/Default/gen/src/TabBridgeUpdate.js'),
    `
export async function withInstalledTabBridgeUpdate() { throw new Error('Fixture does not support browser synchronization'); }
`,
  );
  const entry = `${layout}/bin/chrome-devtools-mcp.js`;
  await mkdir(path.dirname(path.join(plugin, 'server', entry)), {
    recursive: true,
  });
  await writeFile(
    path.join(plugin, 'omp/package.json'),
    JSON.stringify({
      name: '@yarikmix/omp-agent-browser',
      version: pluginVersion,
      type: 'module',
      browserApi: 2,
      webMcpProfile: true,
      omp: {extensions: ['./extension.mjs']},
    }),
  );
  await writeFile(
    path.join(plugin, 'SOURCE.md'),
    `- Коммит: ${sourceCommit}\n- Версия плагина: ${pluginVersion}\n`,
  );
  await writeFile(
    path.join(plugin, 'server', entry),
    (await readFile('tests/marketplace/fixtures/mcp-server.mjs', 'utf8'))
      .replaceAll(version, pluginVersion)
      .replaceAll(commit, sourceCommit)
      .replaceAll("'1.11.0'", JSON.stringify(upstreamVersion)),
  );
  await writeFile(
    path.join(plugin, 'server/package.json'),
    JSON.stringify({
      type: 'module',
      version: upstreamVersion,
      bin: {'chrome-devtools-mcp': `./${entry}`},
    }),
  );
  await writeFile(
    path.join(plugin, 'bin/run.sh'),
    `#!/bin/sh\nexec '${process.execPath}' "$(dirname "$0")/../server/${entry}" '${mode}' "$@"\n`,
    {mode: 0o700},
  );
  return {
    root,
    plugin,
    state: path.join(root, 'state'),
    cleanup: () => rm(root, {recursive: true, force: true}),
  };
}
