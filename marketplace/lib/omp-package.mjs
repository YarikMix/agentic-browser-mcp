/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';

export const OMP_RUNTIME_FILES = [
  'catalog.mjs',
  'extension.mjs',
  'launch-options.mjs',
  'package.json',
  'scenario.mjs',
  'session-pool.mjs',
];
export const SCENARIO_OPERATIONS = [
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

/** Проверяет только данные пакета; retained разрешён после проверки record/hash. */
export async function inspectOmpPackage(directory, {
  version, upstreamVersion, sourceCommit, retained = false,
}) {
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Invalid OMP package directory');
  }
  const root = await fs.realpath(directory);
  const regular = async name => {
    const file = path.join(root, name);
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || await fs.realpath(file) !== file) {
      throw new Error('Invalid OMP package asset');
    }
  };
  for (const name of ['package.json', 'extension.mjs', 'session-pool.mjs']) {
    await regular(name);
  }
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  if (
    manifest.name !== '@yarikmix/omp-agent-browser' ||
    manifest.type !== 'module' || manifest.version !== version ||
    !isDeepStrictEqual(manifest.omp?.extensions, ['./extension.mjs']) ||
    manifest.dependencies || manifest.devDependencies
  ) {
    throw new Error('Invalid OMP release identity');
  }
  if (retained && !Object.hasOwn(manifest, 'browserApi')) {
    return manifest;
  }
  if (manifest.browserApi !== 1) {
    throw new Error('Unsupported OMP browser API');
  }
  for (const name of ['catalog.mjs', 'launch-options.mjs', 'scenario.mjs']) {
    await regular(name);
  }
  const source = await fs.readFile(path.join(root, 'scenario.mjs'), 'utf8');
  const declarations = [...source.matchAll(/^const RELEASE = (.+);$/gm)];
  if (declarations.length !== 1) {
    throw new Error('Missing OMP scenario release identity');
  }
  // JSON.parse не исполняет ни модуль candidate, ни выражение вместо stamp.
  const release = JSON.parse(declarations[0][1]);
  if (!isDeepStrictEqual(release, {
    version: {upstreamVersion, pluginVersion: version, sourceCommit, buildKind: 'release'},
    tools: Object.fromEntries(SCENARIO_OPERATIONS.map(name => [name, `mcp__chrome_devtools_${name}`])),
    namespace: {
      name: 'chrome_devtools',
      methods: Object.fromEntries(SCENARIO_OPERATIONS.map(name => [name, name])),
    },
  })) {
    throw new Error('Invalid OMP scenario release identity');
  }
  return manifest;
}
