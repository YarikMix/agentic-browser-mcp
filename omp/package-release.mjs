/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {VERSION} from '@oh-my-pi/pi-coding-agent';
import {createMCPToolName} from '@oh-my-pi/pi-coding-agent/mcp';
import {groupMCPNamespaces} from '@oh-my-pi/pi-coding-agent/mcp/eval-namespaces';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {
  inspectOmpPackage,
  OMP_RUNTIME_FILES,
  SCENARIO_OPERATIONS,
} from '../marketplace/lib/omp-package.mjs';
import {
  resolveBuildInfo,
  renderBuildInfoModule,
} from '../scripts/build-info.mjs';

/** Штампует только staging; SDK нужен сборке и не копируется в runtime. */
export async function packageRelease({
  sourceDir = fileURLToPath(new URL('../', import.meta.url)),
  serverDir,
  ompDir,
  releaseVersion,
  sourceCommit,
}) {
  const source = JSON.parse(
    await fs.readFile(path.join(sourceDir, 'package.json'), 'utf8'),
  );
  const packed = JSON.parse(
    await fs.readFile(path.join(serverDir, 'package.json'), 'utf8'),
  );
  const manifest = JSON.parse(
    await fs.readFile(path.join(sourceDir, 'omp/package.json'), 'utf8'),
  );
  const sdkPackages = ['pi-ai', 'pi-coding-agent', 'pi-utils'];
  if (
    VERSION !== '19.5.0' ||
    sdkPackages.some(
      name => manifest.devDependencies?.[`@oh-my-pi/${name}`] !== '19.5.0',
    )
  ) {
    throw new Error('Release packaging requires exact SDK 19.5.0');
  }
  if (packed.version !== source.version || manifest.browserApi !== 2) {
    throw new Error('Packed version or browser API does not match source');
  }
  const info = resolveBuildInfo({
    upstreamVersion: source.version,
    sourceCommit,
    releaseVersion,
    releaseCommit: sourceCommit,
  });
  if (info.buildKind !== 'release') {
    throw new Error('Release identity required');
  }
  const scenario = await fs.readFile(
    path.join(sourceDir, 'omp/scenario.mjs'),
    'utf8',
  );
  const marker = '/* OMP_SCENARIO_RELEASE */ null';
  if (scenario.split(marker).length !== 2) {
    throw new Error('Expected one OMP scenario release marker');
  }
  const tools = Object.fromEntries(
    SCENARIO_OPERATIONS.map(name => [
      name,
      createMCPToolName('chrome-devtools', name),
    ]),
  );
  const groups = groupMCPNamespaces(
    SCENARIO_OPERATIONS.map(name => ({
      name: tools[name],
      mcpServerName: 'chrome-devtools',
      mcpToolName: name,
    })),
    new Set(),
  );
  if (groups.length !== 1 || groups[0].name !== 'chrome_devtools') {
    throw new Error('Unexpected SDK browser namespace');
  }
  const methods = Object.fromEntries(
    groups[0].methods.map(method => {
      const operation = SCENARIO_OPERATIONS.find(
        name => tools[name] === method.tool.name,
      );
      if (!operation) {
        throw new Error('Unexpected SDK browser method');
      }
      return [operation, method.name];
    }),
  );
  const release = {
    version: info,
    tools,
    namespace: {name: groups[0].name, methods},
  };
  manifest.version = info.pluginVersion;
  delete manifest.devDependencies;
  await fs.mkdir(ompDir);
  for (const name of OMP_RUNTIME_FILES) {
    if (name !== 'package.json' && name !== 'scenario.mjs') {
      await fs.copyFile(
        path.join(sourceDir, 'omp', name),
        path.join(ompDir, name),
      );
    }
  }
  await fs.writeFile(
    path.join(ompDir, 'package.json'),
    JSON.stringify(manifest, null, 2) + '\n',
  );
  await fs.writeFile(
    path.join(ompDir, 'scenario.mjs'),
    scenario.replace(marker, JSON.stringify(release)),
  );
  await inspectOmpPackage(ompDir, {
    version: info.pluginVersion,
    upstreamVersion: info.upstreamVersion,
    sourceCommit: info.sourceCommit,
  });
  await fs.writeFile(
    path.join(serverDir, 'out/Default/gen/src/buildInfo.js'),
    renderBuildInfoModule(info),
  );
  return info;
}

if (import.meta.main) {
  const [serverDir, ompDir, releaseVersion, sourceCommit] =
    process.argv.slice(2);
  await packageRelease({serverDir, ompDir, releaseVersion, sourceCommit});
}
