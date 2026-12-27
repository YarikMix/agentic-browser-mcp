/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {PluginManager} from '@oh-my-pi/pi-coding-agent/extensibility/plugins';
import {
  getMCPConfigPath,
  getPluginsDir,
  getPluginsNodeModules,
  getPluginsLockfile,
} from '@oh-my-pi/pi-utils';
import {test} from 'bun:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {fileURLToPath, pathToFileURL} from 'node:url';
import sinon from 'sinon';

import {ReleaseStore} from '../../marketplace/lib/release-store.mjs';
import {acquireUpdateLock} from '../../marketplace/lib/transaction.mjs';
import {
  InstalledTabBridgeState,
  readTabBridgePayload,
  type BridgeUpdateAttempt,
} from '../../src/agentChrome/bridge-state.mjs';
import {installation} from '../../tests/marketplace/installations.ts';
import {catalogKey, publicTools, readCatalog} from '../catalog.mjs';
import {packageRelease} from '../package-release.mjs';
import {runScenario as sourceScenario} from '../scenario.mjs';
import {
  actorOptions,
  readManagedProfile,
  validateLaunchOptions,
} from '../session-pool.mjs';

import {native} from './fixtures/host.ts';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const sourceVersion = JSON.parse(
  await fs.readFile(path.join(workspace, 'package.json'), 'utf8'),
).version;
const sourceReleaseVersion = `${sourceVersion}-y.1234567`;
const cli = path.join(workspace, 'marketplace/install-omp-browser.mjs');
const state = path.join(process.env.HOME, '.local/share/agentic-browser-omp');
const nativeConfig = getMCPConfigPath('user');
const ompSkillPath = path.join(
  path.dirname(nativeConfig),
  'skills/agent-browser',
);
const pluginLink = path.join(
  getPluginsNodeModules(),
  '@yarikmix/omp-agent-browser',
);

async function snapshot(root: string): Promise<Record<string, string>> {
  const entries: Record<string, string> = {};
  async function visit(relative: string) {
    const file = path.join(root, relative);
    let stat;
    try {
      stat = await fs.lstat(file);
    } catch (error) {
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return;
      }
      throw error;
    }
    if (stat.isSymbolicLink()) {
      entries[relative] = `link:${await fs.readlink(file)}`;
    } else if (stat.isDirectory()) {
      entries[relative] = `directory:${stat.mode & 0o777}`;
      for (const name of (await fs.readdir(file)).sort()) {
        await visit(path.join(relative, name));
      }
    } else {
      entries[relative] =
        `${stat.mode & 0o777}:${(await fs.readFile(file)).toString('base64')}`;
    }
  }
  await visit('');
  return entries;
}

async function startupModules(plugin: string) {
  const directory = path.join(plugin, 'server/out/Default/gen/src/agentChrome');
  await fs.mkdir(directory, {recursive: true});
  for (const module of ['startup', 'cdp', 'recovery', 'system']) {
    await fs.cp(
      path.join(workspace, `src/agentChrome/${module}.mjs`),
      path.join(directory, `${module}.mjs`),
    );
  }
}

async function tabBridgeStateFixture() {
  const f = await installation('release', sourceReleaseVersion);
  await fs.cp(
    path.join(workspace, 'plugins/chrome-devtools/tab-switch-extension'),
    path.join(f.plugin, 'tab-switch-extension'),
    {recursive: true},
  );
  const store = new ReleaseStore(f.state);
  await store.ensureState();
  const release = await store.publish(await store.stage(f.plugin));
  await store.activate(release, null);
  await store.ensureLauncher();
  await fs.writeFile(
    path.join(f.state, 'omp-browser.json'),
    JSON.stringify({
      format: 'omp-agent-browser-profile',
      version: 1,
      args: [
        '--browserUrl=http://127.0.0.1:9333',
        '--pageIdRouting',
        '--categoryExtensions=true',
      ],
      env: {},
    }),
    {mode: 0o600},
  );
  const bridge = new InstalledTabBridgeState(
    await fs.realpath(f.state),
    release.directory,
    {
      buildKind: 'release',
      pluginVersion: release.pluginVersion,
      sourceCommit: release.sourceCommit,
    },
  );
  return {
    ...f,
    store,
    release,
    bridge,
    async cleanup() {
      const bridgeRoot = path.join(f.state, 'tab-switch');
      try {
        for (const name of await fs.readdir(bridgeRoot)) {
          const file = path.join(bridgeRoot, name);
          const info = await fs.lstat(file);
          if (info.isDirectory() && !info.isSymbolicLink()) {
            await fs.chmod(file, 0o700);
          }
        }
      } catch (error) {
        if (!(
          error instanceof Error &&
          'code' in error &&
          error.code === 'ENOENT'
        )) {
          throw error;
        }
      }
      await f.cleanup();
    },
  };
}

test('managed tab bridge prepares immutable bytes bound to release and profile under update.lock', async () => {
  const f = await tabBridgeStateFixture();
  try {
    assert.equal(await f.bridge.enabled(), false);
    await assert.rejects(f.bridge.prepare());
    const lock = await acquireUpdateLock(f.state);
    try {
      await f.bridge.prepare();
    } finally {
      await lock.release();
    }
    assert.equal(await f.bridge.enabled(), true);
    const copy = await f.bridge.resolve();
    assert.match(path.basename(copy), /^[a-f0-9]{64}$/);
    assert.equal(
      path.dirname(copy),
      path.join(await fs.realpath(f.state), 'tab-switch'),
    );
    assert.equal((await fs.stat(copy)).mode & 0o777, 0o500);
    await f.store.readCurrent();
    const attempt = await f.bridge.fence();
    const restarted = new InstalledTabBridgeState(
      await fs.realpath(f.state),
      f.release.directory,
      {
        buildKind: 'release',
        pluginVersion: f.release.pluginVersion,
        sourceCommit: f.release.sourceCommit,
      },
    );
    assert.equal(await restarted.pending(), true);
    await restarted.complete(attempt);
    assert.equal(await restarted.pending(), false);
    await fs.writeFile(path.join(f.state, 'omp-browser.json'), '{}', {
      mode: 0o600,
    });
    await assert.rejects(restarted.assertCurrent());
  } finally {
    await f.cleanup();
  }
});

test('explicit recovery reads the exact durable pending nonce without changing or clearing it', async () => {
  const f = await tabBridgeStateFixture();
  try {
    const lock = await acquireUpdateLock(f.state);
    try {
      await f.bridge.prepare();
    } finally {
      await lock.release();
    }
    const attempt = await f.bridge.fence();
    const root = path.join(f.state, 'tab-switch');
    const before = await snapshot(root);
    assert.deepEqual(await f.bridge.pendingAttempt(), attempt);
    assert.deepEqual(await snapshot(root), before);
    const intentFile = path.join(root, 'intent.json');
    const bytes = await fs.readFile(intentFile, 'utf8');
    const intent = JSON.parse(bytes);
    for (const mismatch of ['releaseId', 'payloadHash']) {
      const changed = {
        ...attempt,
        [mismatch]:
          mismatch === 'releaseId' ? 'other-' + 'c'.repeat(64) : 'c'.repeat(64),
      };
      await fs.writeFile(
        path.join(root, 'attempt.json'),
        JSON.stringify(changed) + '\n',
        {mode: 0o600},
      );
      await assert.rejects(f.bridge.pendingAttempt());
      assert.equal(await f.bridge.pending(), true);
      assert.deepEqual(
        JSON.parse(await fs.readFile(intentFile, 'utf8')),
        intent,
      );
    }
    await fs.writeFile(
      path.join(root, 'attempt.json'),
      JSON.stringify(attempt) + '\n',
      {mode: 0o600},
    );
    await f.bridge.complete(attempt);
    assert.equal(await f.bridge.pendingAttempt(), undefined);
    assert.equal(await f.bridge.pending(), false);
  } finally {
    await f.cleanup();
  }
});

test('an old cleanup completion cannot clear the durable barrier of a newer attempt', async () => {
  const f = await tabBridgeStateFixture();
  try {
    const lock = await acquireUpdateLock(f.state);
    try {
      await f.bridge.prepare();
    } finally {
      await lock.release();
    }
    const first = await f.bridge.fence();
    await f.bridge.complete(first);
    const proofDirectory = path.join(
      await fs.realpath(f.state),
      'tab-switch',
      `attempt-${first.attemptId}`,
    );
    const originalOpen = fs.open;
    let second: BridgeUpdateAttempt | undefined;
    const opened = sinon
      .stub(fs, 'open')
      .callsFake(async (file, flags, mode) => {
        const handle = await originalOpen(file, flags, mode);
        try {
          if (
            typeof file === 'string' &&
            path.dirname(file) === proofDirectory &&
            path.basename(file).startsWith('.write-') &&
            typeof flags === 'number' &&
            (flags & constants.O_CREAT) !== 0
          ) {
            second = await f.bridge.fence();
          }
          return handle;
        } catch (error) {
          await handle.close();
          throw error;
        }
      });
    try {
      await assert.rejects(f.bridge.complete(first));
    } finally {
      opened.restore();
    }
    assert.ok(second);
    assert.notEqual(first.attemptId, second.attemptId);
    assert.equal(await f.bridge.pending(), true);
    await f.bridge.complete(second);
    await assert.rejects(f.bridge.complete(first));
    assert.equal(await f.bridge.pending(), false);
    assert.equal(await f.bridge.verified(), true);
    assert.equal((await f.store.readCurrent())?.releaseId, f.release.releaseId);
  } finally {
    await f.cleanup();
  }
});

test('repeated explicit verification retains only the current bounded completion state', async () => {
  const f = await tabBridgeStateFixture();
  try {
    const lock = await acquireUpdateLock(f.state);
    try {
      await f.bridge.prepare();
    } finally {
      await lock.release();
    }
    const bridgeRoot = path.join(f.state, 'tab-switch');
    const orphan = 'attempt-00000000-0000-4000-8000-000000000001';
    const temporary = '.write-00000000-0000-4000-8000-000000000002';
    for (let index = 0; index < 8; index++) {
      await fs.mkdir(path.join(bridgeRoot, orphan), {mode: 0o700});
      await fs.writeFile(
        path.join(bridgeRoot, temporary),
        'partial private publication',
        {mode: 0o600},
      );
      const attempt = await f.bridge.fence();
      await assert.rejects(fs.lstat(path.join(bridgeRoot, temporary)), {
        code: 'ENOENT',
      });
      assert.equal(await f.bridge.pending(), true);
      await f.bridge.complete(attempt);
      assert.equal(await f.bridge.verified(), true);
      const proofNames = (await fs.readdir(bridgeRoot)).filter(name =>
        name.startsWith('attempt-'),
      );
      assert.deepEqual(proofNames, [`attempt-${attempt.attemptId}`]);
      assert.deepEqual(await fs.readdir(path.join(bridgeRoot, proofNames[0])), [
        'completed.json',
      ]);
      assert.equal(
        (await f.store.readCurrent())?.releaseId,
        f.release.releaseId,
      );
    }
    const before = await snapshot(bridgeRoot);
    for (let index = 0; index < 4; index++) {
      assert.equal(await f.bridge.pending(), false);
      assert.equal(await f.bridge.verified(), true);
      await f.bridge.resolve();
    }
    assert.deepEqual(await snapshot(bridgeRoot), before);
  } finally {
    await f.cleanup();
  }
});

test('a modified control.js cannot masquerade as the verified prior stock 1.1 bridge', async () => {
  const f = await tabBridgeStateFixture();
  try {
    const previous = path.join(await fs.realpath(f.root), 'manual-1.1');
    await fs.cp(path.join(f.plugin, 'tab-switch-extension'), previous, {
      recursive: true,
    });
    const manifest = path.join(previous, 'manifest.json');
    await fs.writeFile(
      manifest,
      (await fs.readFile(manifest, 'utf8')).replace(
        '"version": "1.2"',
        '"version": "1.1"',
      ),
    );
    await fs.writeFile(
      path.join(previous, 'control.js'),
      '// Изменённый нештатный control.\n',
    );
    await readTabBridgePayload(previous, '1.1');
    await assert.rejects(f.bridge.checkExisting(previous, '1.1'));
  } finally {
    await f.cleanup();
  }
});

for (const alteration of [
  'payload bytes',
  'payload symlink',
  'payload hardlink',
  'unsafe permissions',
  'current actor',
]) {
  test(`managed tab bridge rejects ${alteration} before returning a loadable path`, async () => {
    const f = await tabBridgeStateFixture();
    try {
      const lock = await acquireUpdateLock(f.state);
      try {
        await f.bridge.prepare();
      } finally {
        await lock.release();
      }
      const copy = await f.bridge.resolve();
      const asset = path.join(copy, 'control.js');
      if (alteration === 'payload bytes') {
        await fs.chmod(asset, 0o600);
        await fs.writeFile(asset, 'tampered');
        await fs.chmod(asset, 0o400);
      }
      if (alteration === 'unsafe permissions') {
        await fs.chmod(asset, 0o644);
      }
      if (
        alteration === 'payload symlink' ||
        alteration === 'payload hardlink'
      ) {
        await fs.chmod(copy, 0o700);
        await fs.unlink(asset);
        const source = path.join(f.plugin, 'tab-switch-extension/control.js');
        if (alteration === 'payload symlink') {
          await fs.symlink(source, asset);
        } else {
          await fs.link(source, asset);
        }
        await fs.chmod(copy, 0o500);
      }
      if (alteration === 'current actor') {
        await fs.unlink(path.join(f.state, 'current'));
      }
      await assert.rejects(f.bridge.resolve());
    } finally {
      await f.cleanup();
    }
  });
}

for (const {command, legacy} of [
  {command: 'chrome-devtools-mcp', legacy: true},
  {command: 'chrome-devtools-mcp tab-bridge-lease-v1', legacy: false},
]) {
  for (const {suffix, known} of [
    {suffix: '', known: true},
    {suffix: ' ', known: true},
    {suffix: '   ', known: true},
    {suffix: ' unknown', known: false},
    {suffix: '\t', known: false},
    {suffix: '\u00a0', known: false},
    {suffix: '\u2028', known: false},
  ]) {
    for (const final of [false, true]) {
      const title = command + suffix;
      test(`tab bridge ${known ? 'recognizes' : 'refuses'} ${final ? 'final' : 'non-final'} process title: ${JSON.stringify(title)}`, async () => {
        const f = await tabBridgeStateFixture();
        const ownRow = `${process.pid} node fixture\n`;
        const candidateRow = `${process.pid + 1} ${title}\n`;
        const processes = sinon
          .stub(childProcess, 'execFile')
          .yields(
            null,
            final ? ownRow + candidateRow : candidateRow + ownRow,
            '',
          );
        try {
          if (known) {
            assert.equal(await f.bridge.legacyProcesses(), legacy);
          } else {
            await assert.rejects(f.bridge.legacyProcesses());
          }
        } finally {
          processes.restore();
          await f.cleanup();
        }
      });
    }
  }
}

test('native lease title is observable in the real platform ps of only an owned fixture child', async () => {
  const child = childProcess.spawn(
    'node',
    [
      '-e',
      "process.title = 'chrome-devtools-mcp tab-bridge-lease-v1'; process.on('message', () => {}); process.send('ready');",
    ],
    {stdio: ['ignore', 'ignore', 'ignore', 'ipc']},
  );
  const closed = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  child.once('close', () => {
    closed.resolve();
    ready.reject(new Error('Owned child closed before readiness'));
  });
  child.once('error', ready.reject);
  child.once('message', () => ready.resolve());
  try {
    await ready.promise;
    const snapshot = Promise.withResolvers<string>();
    childProcess.execFile(
      process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps',
      [
        '-ww',
        '-p',
        String(child.pid),
        '-o',
        process.platform === 'darwin' ? 'command=' : 'args=',
      ],
      {encoding: 'utf8', timeout: 2000},
      (error, stdout, stderr) => {
        if (error || stderr) {
          snapshot.reject(new Error('Owned process snapshot failed'));
        } else {
          snapshot.resolve(stdout.trim());
        }
      },
    );
    assert.equal(
      await snapshot.promise,
      'chrome-devtools-mcp tab-bridge-lease-v1',
    );
  } finally {
    child.kill('SIGTERM');
    await closed.promise;
  }
});

async function installerFixture(
  timeout?: number,
  version = '1.16.0-y.1234567',
  sourceCommit = '1234567890abcdef1234567890abcdef12345678',
  webMcpProfile = true,
  preparePlugin?: (plugin: string) => Promise<void>,
) {
  const f = await installation(
    'release',
    version,
    'out/Default/gen/src',
    sourceCommit,
  );
  if (!webMcpProfile) {
    const file = path.join(f.plugin, 'omp/package.json');
    const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
    delete manifest.webMcpProfile;
    await fs.writeFile(file, JSON.stringify(manifest));
  }
  const ownership = path.join(f.plugin, 'server/out/Default/gen/src/ownership');
  await startupModules(f.plugin);
  await fs.mkdir(ownership, {recursive: true});
  await fs.cp(
    path.join(workspace, 'src/ownership/session-state.mjs'),
    path.join(ownership, 'session-state.mjs'),
  );
  await preparePlugin?.(f.plugin);
  const store = new ReleaseStore(state);
  await store.ensureState();
  const prior = await store.publish(await store.stage(f.plugin));
  await store.activate(prior, null);
  await store.ensureLauncher();
  const route = {
    enabled: false,
    command: 'sh',
    args: [
      path.join(f.plugin, 'bin/run.sh'),
      '--browserUrl',
      'http://127.0.0.1:9333',
      '--pageIdRouting',
      '--bringPagesToFront=false',
      '--usageStatistics=false',
      '--categoryExtensions=true',
      '--categoryExperimentalThirdParty=true',
      '--blockedUrlPattern=private.example/*',
      '--fileNavigations=false',
    ],
    env: {
      CDM_FILESYSTEM_ROOT: path.join(f.root, 'workspace'),
      CDM_EXTRA_ARGS: '--javascriptEvaluation=false',
    },
    ...(timeout === undefined ? {} : {timeout}),
  };
  await fs.mkdir(path.dirname(nativeConfig), {recursive: true, mode: 0o700});
  await fs.writeFile(
    nativeConfig,
    JSON.stringify({
      mcpServers: {
        'chrome-devtools': route,
        unrelated: {command: 'unrelated-fixture', args: []},
      },
    }),
    {mode: 0o600},
  );
  const options = {pluginDir: f.plugin, profile: nativeConfig};
  const links: string[] = [];
  const dependencies = {
    async link(target: string) {
      const config = JSON.parse(await fs.readFile(nativeConfig, 'utf8'));
      assert.ok(
        config.disabledServers?.includes('chrome-devtools') ||
          config.mcpServers['chrome-devtools'].enabled === false,
        'generic route must be disabled before native link',
      );
      links.push(target);
      await new PluginManager(f.root).link(target);
    },
  };
  return {
    ...f,
    store,
    prior,
    route,
    options,
    links,
    dependencies,
    async installer() {
      // Проверяем настоящий модуль установщика через публичную точку входа.
      return await import('../../marketplace/install-omp-browser.mjs');
    },
    async cleanup() {
      await fs.rm(state, {recursive: true, force: true});
      await fs.rm(getPluginsDir(), {recursive: true, force: true});
      await fs.rm(nativeConfig, {force: true});
      await fs.rm(
        path.join(path.dirname(nativeConfig), 'skills/agent-browser'),
        {recursive: true, force: true},
      );
      await f.cleanup();
    },
  };
}

async function bridgeInstallerFixture() {
  const f = await installerFixture(
    undefined,
    undefined,
    undefined,
    true,
    async plugin => {
      const directory = path.join(plugin, 'server/out/Default/gen/src');
      await fs.cp(
        path.join(workspace, 'src/agentChrome/bridge-state.mjs'),
        path.join(directory, 'agentChrome/bridge-state.mjs'),
      );
      await fs.cp(
        path.join(workspace, 'plugins/chrome-devtools/tab-switch-extension'),
        path.join(plugin, 'tab-switch-extension'),
        {recursive: true},
      );
      await fs.writeFile(
        path.join(directory, 'TabBridgeUpdate.js'),
        `
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {InstalledTabBridgeState} from './agentChrome/bridge-state.mjs';
const release = path.resolve(fileURLToPath(new URL('../../../../../', import.meta.url)));
const root = path.dirname(path.dirname(release));
const record = JSON.parse(await fs.readFile(path.join(root, '.records', path.basename(release) + '.json'), 'utf8'));
const state = new InstalledTabBridgeState(root, release, {buildKind:'release', pluginVersion:record.pluginVersion, sourceCommit:record.sourceCommit});
export const installedTabBridgeOptIn = () => state.enabled();
export async function syncInstalledTabBridge() { await state.assertCurrent(); return {status:'verified'}; }
export async function withInstalledTabBridgeUpdate(action) {
  const result = await action({prepare:() => state.prepare(), sync:syncInstalledTabBridge});
  if (process.env.OMP_TEST_BRIDGE_CLEANUP === 'fail') throw new Error('cleanup');
  return result;
}
`,
      );
    },
  );
  return {
    ...f,
    async cleanup() {
      const bridge = path.join(state, 'tab-switch');
      try {
        for (const name of await fs.readdir(bridge)) {
          if (/^[a-f0-9]{64}$/.test(name)) {
            await fs.chmod(path.join(bridge, name), 0o700);
          }
        }
      } catch (error) {
        if (!(
          error instanceof Error &&
          'code' in error &&
          error.code === 'ENOENT'
        )) {
          throw error;
        }
      }
      await f.cleanup();
    },
  };
}

test('extension preview has no side effects or executable candidate imports', async () => {
  const f = await bridgeInstallerFixture();
  try {
    const {installOmpBrowser} = await f.installer();
    const before = await snapshot(state);
    const spawn = sinon.spy(Bun, 'spawn');
    try {
      const result = await installOmpBrowser(
        {...f.options, enableExtensions: true},
        f.dependencies,
      );
      assert.equal(result.tabBridge.status, 'planned');
      sinon.assert.notCalled(spawn);
      assert.deepEqual(await snapshot(state), before);
      assert.equal(f.links.length, 0);
    } finally {
      spawn.restore();
    }
  } finally {
    await f.cleanup();
  }
});

test('extension opt-in preserves existing profile and unchanged reconciles without another flag', async () => {
  const f = await bridgeInstallerFixture();
  try {
    f.route.args = f.route.args.filter(
      arg => arg !== '--categoryExtensions=true',
    );
    await fs.writeFile(
      nativeConfig,
      JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
    );
    const before = {args: f.route.args.slice(1), env: {...f.route.env}};
    const {installOmpBrowser} = await f.installer();
    const result = await installOmpBrowser(
      {...f.options, apply: true, enableExtensions: true},
      f.dependencies,
    );
    assert.equal(result.tabBridge.status, 'verified');
    const after = JSON.parse(
      await fs.readFile(path.join(state, 'omp-browser.json'), 'utf8'),
    );
    assert.deepEqual(after.args, ['--categoryExtensions=true', ...before.args]);
    assert.deepEqual(after.env, before.env);
    const again = await installOmpBrowser(
      {pluginDir: f.plugin, apply: true},
      f.dependencies,
    );
    assert.equal(again.status, 'unchanged');
    assert.equal(again.tabBridge.status, 'verified');
    const web = await installOmpBrowser(
      {
        pluginDir: f.plugin,
        enableWebMcp: true,
        enableExtensions: false,
        apply: true,
      },
      f.dependencies,
    );
    assert.equal(web.tabBridge.status, 'verified');
    assert.ok(
      (await readManagedProfile()).args.includes(
        '--categoryExperimentalWebmcp=true',
      ),
    );
  } finally {
    await f.cleanup();
  }
});

for (const flag of ['--categoryExtensions=false', '--no-category-extensions']) {
  test(`extension opt-in respects effective extra opt-out ${flag}`, async () => {
    const f = await bridgeInstallerFixture();
    try {
      f.route.env.CDM_EXTRA_ARGS += ' ' + flag;
      await fs.writeFile(
        nativeConfig,
        JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
      );
      const {installOmpBrowser} = await f.installer();
      const before = await snapshot(state);
      await assert.rejects(
        installOmpBrowser(
          {...f.options, enableExtensions: true, apply: true},
          f.dependencies,
        ),
        {code: 'OMP_BROWSER_PROFILE_UNSUPPORTED'},
      );
      assert.deepEqual(await snapshot(state), before);
    } finally {
      await f.cleanup();
    }
  });
}

test('category alone does not opt in and cleanup failure cannot claim bridge success', async () => {
  const f = await bridgeInstallerFixture();
  try {
    const {installOmpBrowser} = await f.installer();
    assert.equal(
      (await installOmpBrowser({...f.options, apply: true}, f.dependencies))
        .tabBridge.code,
      'not-opted-in',
    );
    process.env.OMP_TEST_BRIDGE_CLEANUP = 'fail';
    const failed = await installOmpBrowser(
      {pluginDir: f.plugin, enableExtensions: true, apply: true},
      f.dependencies,
    );
    assert.equal(failed.status, 'unchanged');
    assert.deepEqual(failed.tabBridge, {
      status: 'uncertain',
      stage: 'cleanup',
      code: 'failed',
    });
    delete process.env.OMP_TEST_BRIDGE_CLEANUP;
    assert.equal(
      (
        await installOmpBrowser(
          {pluginDir: f.plugin, apply: true},
          f.dependencies,
        )
      ).tabBridge.status,
      'verified',
    );
  } finally {
    delete process.env.OMP_TEST_BRIDGE_CLEANUP;
    await f.cleanup();
  }
});

for (const extra of ['', '--category-extensions=true']) {
  test(`extension opt-in does not duplicate effective true from ${extra ? 'extra' : 'argv'}`, async () => {
    const f = await bridgeInstallerFixture();
    try {
      if (extra) {
        f.route.args = f.route.args.filter(
          arg => arg !== '--categoryExtensions=true',
        );
        f.route.env.CDM_EXTRA_ARGS += ' ' + extra;
      }
      await fs.writeFile(
        nativeConfig,
        JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
      );
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser(
        {...f.options, enableExtensions: true, apply: true},
        f.dependencies,
      );
      const profile = JSON.parse(
        await fs.readFile(path.join(state, 'omp-browser.json'), 'utf8'),
      );
      assert.deepEqual(profile.args, f.route.args.slice(1));
      assert.deepEqual(profile.env, f.route.env);
    } finally {
      await f.cleanup();
    }
  });
}

for (const unsafe of ['missing', 'symlink', 'hardlink']) {
  test(`extension opt-in rejects ${unsafe} executable integration before import`, async () => {
    const f = await bridgeInstallerFixture();
    try {
      const module = path.join(
        f.plugin,
        'server/out/Default/gen/src/TabBridgeUpdate.js',
      );
      const external = path.join(f.root, 'integration.js');
      if (unsafe === 'missing') {
        await fs.unlink(module);
      } else if (unsafe === 'symlink') {
        await fs.rename(module, external);
        await fs.symlink(external, module);
      } else {
        await fs.link(module, external);
      }
      const {installOmpBrowser} = await f.installer();
      const before = await snapshot(state);
      await assert.rejects(
        installOmpBrowser(
          {...f.options, enableExtensions: true, apply: true},
          f.dependencies,
        ),
      );
      assert.deepEqual(await snapshot(state), before);
      assert.equal(f.links.length, 0);
    } finally {
      await f.cleanup();
    }
  });
}

test('extension opt-in rejects a different endpoint without changing the profile', async () => {
  const f = await bridgeInstallerFixture();
  try {
    f.route.args[f.route.args.indexOf('http://127.0.0.1:9333')] =
      'http://127.0.0.1:9334';
    await fs.writeFile(
      nativeConfig,
      JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
    );
    const {installOmpBrowser} = await f.installer();
    await assert.rejects(
      installOmpBrowser({...f.options, enableExtensions: true}, f.dependencies),
      {code: 'OMP_BROWSER_PROFILE_UNSUPPORTED'},
    );
  } finally {
    await f.cleanup();
  }
});

test('extension management survives interrupted link and a later release update without another flag', async () => {
  const f = await bridgeInstallerFixture();
  const next = await installation('release', '1.18.0-y.1234567');
  try {
    await fs.cp(
      path.join(f.plugin, 'server/out/Default/gen/src/TabBridgeUpdate.js'),
      path.join(next.plugin, 'server/out/Default/gen/src/TabBridgeUpdate.js'),
    );
    await fs.cp(
      path.join(workspace, 'src/agentChrome/bridge-state.mjs'),
      path.join(
        next.plugin,
        'server/out/Default/gen/src/agentChrome/bridge-state.mjs',
      ),
    );
    await fs.cp(
      path.join(workspace, 'plugins/chrome-devtools/tab-switch-extension'),
      path.join(next.plugin, 'tab-switch-extension'),
      {recursive: true},
    );
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser(
      {...f.options, enableExtensions: true, apply: true},
      f.dependencies,
    );
    const link = sinon.stub().rejects(new Error('interrupted'));
    await assert.rejects(
      installOmpBrowser({pluginDir: next.plugin, apply: true}, {link}),
    );
    const recovered = await installOmpBrowser(
      {pluginDir: next.plugin, apply: true},
      f.dependencies,
    );
    assert.equal(recovered.status, 'installed');
    assert.equal(recovered.tabBridge.status, 'verified');
    assert.equal(
      (
        await installOmpBrowser(
          {pluginDir: next.plugin, apply: true},
          f.dependencies,
        )
      ).tabBridge.status,
      'verified',
    );
  } finally {
    await next.cleanup();
    await f.cleanup();
  }
});

test('extension management recovers an interrupted release-store publication without another opt-in or candidate execution', async () => {
  const f = await bridgeInstallerFixture();
  const next = await installation('release', '1.18.0-y.1234567');
  try {
    const module = 'server/out/Default/gen/src/TabBridgeUpdate.js';
    const trace = path.join(f.root, 'bridge-imports.jsonl');
    await fs.writeFile(
      path.join(next.plugin, module),
      `await fs.appendFile(${JSON.stringify(trace)}, JSON.stringify(fileURLToPath(import.meta.url)) + '\\n');\n` +
        (await fs.readFile(path.join(f.plugin, module), 'utf8')),
    );
    await fs.cp(
      path.join(workspace, 'plugins/chrome-devtools/tab-switch-extension'),
      path.join(next.plugin, 'tab-switch-extension'),
      {recursive: true},
    );
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser(
      {...f.options, enableExtensions: true, apply: true},
      f.dependencies,
    );
    const intentFile = path.join(state, 'tab-switch/intent.json');
    const beforeIntent = await fs.readFile(intentFile);
    const beforeProfile = await fs.readFile(
      path.join(state, 'omp-browser.json'),
    );
    const links = f.links.length;
    const rename = fs.rename.bind(fs);
    const interrupted = sinon
      .stub(fs, 'rename')
      .callsFake(async (source, destination) => {
        if (
          path.dirname(String(destination)) ===
          path.join(await fs.realpath(state), 'releases')
        ) {
          throw new Error(
            'Interrupted release-store publication before rename',
          );
        }
        await rename(source, destination);
      });
    try {
      await assert.rejects(
        installOmpBrowser(
          {pluginDir: next.plugin, apply: true},
          f.dependencies,
        ),
        {code: 'OMP_BROWSER_INSTALL_FAILED'},
      );
    } finally {
      interrupted.restore();
    }
    assert.equal((await f.store.readCurrent())?.releaseId, f.prior.releaseId);
    assert.equal(f.links.length, links);
    assert.deepEqual(await fs.readFile(intentFile), beforeIntent);
    assert.deepEqual(
      await fs.readFile(path.join(state, 'omp-browser.json')),
      beforeProfile,
    );
    await assert.rejects(fs.lstat(trace), {code: 'ENOENT'});
    const publications = await fs.readdir(path.join(state, '.publications'));
    assert.equal(publications.length, 1);
    const publication = JSON.parse(
      await fs.readFile(
        path.join(state, '.publications', publications[0]),
        'utf8',
      ),
    );
    const stageIdentity = await fs.lstat(
      path.join(state, '.staging', publication.stage),
    );
    assert.equal(publication.ino, stageIdentity.ino);
    await assert.rejects(
      fs.lstat(path.join(state, 'releases', publication.releaseId)),
      {code: 'ENOENT'},
    );
    await assert.rejects(
      fs.lstat(path.join(state, '.records', publication.releaseId + '.json')),
      {code: 'ENOENT'},
    );

    const result = await installOmpBrowser(
      {pluginDir: next.plugin, apply: true},
      f.dependencies,
    );
    assert.equal(result.status, 'installed');
    assert.equal(result.tabBridge.status, 'verified');
    const current = await f.store.readCurrent();
    assert.ok(current);
    assert.equal(current.releaseId, publication.releaseId);
    const recoveredIdentity = await fs.lstat(current.directory);
    assert.equal(recoveredIdentity.ino, stageIdentity.ino);
    assert.equal(recoveredIdentity.dev, stageIdentity.dev);
    assert.deepEqual(await fs.readdir(path.join(state, '.publications')), []);
    assert.deepEqual(await fs.readdir(path.join(state, '.staging')), []);
    const intent = JSON.parse(await fs.readFile(intentFile, 'utf8'));
    const priorIntent = JSON.parse(beforeIntent.toString('utf8'));
    assert.equal(intent.releaseId, current.releaseId);
    assert.notEqual(intent.releaseId, priorIntent.releaseId);
    assert.equal(
      intent.profileHash,
      createHash('sha256').update(beforeProfile).digest('hex'),
    );
    assert.equal(intent.payloadHash, priorIntent.payloadHash);
    assert.deepEqual(intent.files, priorIntent.files);
    assert.deepEqual(
      await fs.readFile(path.join(state, 'omp-browser.json')),
      beforeProfile,
    );
    assert.deepEqual(
      (await fs.readFile(trace, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line)),
      [path.join(current.directory, module)],
    );
  } finally {
    await next.cleanup();
    await f.cleanup();
  }
});

test('extension CLI rejects duplicate opt-in flags', async () => {
  // Проверяем загрузку CLI на границе установщика без запуска хоста.
  const {runInstallerCli} = await import('../install.mjs');
  await assert.rejects(
    runInstallerCli(['--enable-extensions', '--enable-extensions']),
    {code: 'OMP_BROWSER_ARGUMENTS_INVALID'},
  );
});

test('initial extension opt-in uses only the published release and preserves its choice', async () => {
  const f = await bridgeInstallerFixture();
  try {
    await fs.rm(state, {recursive: true, force: true});
    const {installOmpBrowser} = await f.installer();
    const result = await installOmpBrowser(
      {...f.options, enableExtensions: true, apply: true},
      f.dependencies,
    );
    assert.equal(result.status, 'installed');
    assert.equal(result.tabBridge.status, 'verified');
    assert.equal(
      (
        await installOmpBrowser(
          {pluginDir: f.plugin, enableExtensions: false, apply: true},
          f.dependencies,
        )
      ).tabBridge.status,
      'verified',
    );
  } finally {
    await f.cleanup();
  }
});

test('unsafe managed bridge copy blocks unchanged reconciliation without linking again', async () => {
  const f = await bridgeInstallerFixture();
  try {
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser(
      {...f.options, enableExtensions: true, apply: true},
      f.dependencies,
    );
    const root = path.join(state, 'tab-switch');
    const payload = (await fs.readdir(root)).find(name =>
      /^[a-f0-9]{64}$/.test(name),
    );
    assert.ok(payload);
    await fs.chmod(path.join(root, payload), 0o700);
    const count = f.links.length;
    await assert.rejects(
      installOmpBrowser({pluginDir: f.plugin, apply: true}, f.dependencies),
    );
    assert.equal(f.links.length, count);
  } finally {
    await f.cleanup();
  }
});

test('current substitution after preflight cannot execute a stale bridge activation', async () => {
  const f = await bridgeInstallerFixture();
  try {
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser(
      {...f.options, enableExtensions: true, apply: true},
      f.dependencies,
    );
    const before = await snapshot(path.join(state, 'tab-switch'));
    const original = f.store.readRelease;
    const swapped = sinon
      .stub(ReleaseStore.prototype, 'readRelease')
      .callsFake(async id => {
        const release = await original.call(f.store, id);
        await fs.unlink(path.join(state, 'current'));
        await fs.symlink('releases/missing', path.join(state, 'current'));
        return release;
      });
    try {
      const result = await installOmpBrowser(
        {pluginDir: f.plugin, apply: true},
        f.dependencies,
      );
      assert.equal(result.tabBridge.status, 'blocked');
      assert.deepEqual(await snapshot(path.join(state, 'tab-switch')), before);
    } finally {
      swapped.restore();
    }
  } finally {
    await f.cleanup();
  }
});

test('CLI never reports a provisional bridge verification as successful delivery', async () => {
  const f = await bridgeInstallerFixture();
  const previous = process.exitCode;
  try {
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser(
      {...f.options, enableExtensions: true, apply: true},
      f.dependencies,
    );
    process.env.OMP_TEST_BRIDGE_CLEANUP = 'fail';
    // Загружаем CLI после подготовки изолированного установленного выпуска.
    const {runInstallerCli} = await import('../install.mjs');
    const stdout = sinon.stub(process.stdout, 'write').returns(true);
    const stderr = sinon.stub(process.stderr, 'write').returns(true);
    try {
      await runInstallerCli(['--plugin-dir', f.plugin, '--apply']);
      assert.equal(process.exitCode, 2);
      sinon.assert.calledOnceWithExactly(
        stderr,
        'OMP_BROWSER_TAB_BRIDGE_FAILED\n',
      );
      const line = stdout.firstCall.args[0];
      assert.equal(typeof line, 'string');
      assert.equal(JSON.parse(String(line)).tabBridge.status, 'uncertain');
    } finally {
      stdout.restore();
      stderr.restore();
    }
  } finally {
    process.exitCode = previous ?? 0;
    delete process.env.OMP_TEST_BRIDGE_CLEANUP;
    await f.cleanup();
  }
});

test('prior API 2 releases without the new bridge integration remain readable and installable without opt-in', async () => {
  const f = await installerFixture(
    undefined,
    undefined,
    undefined,
    true,
    async plugin => {
      await fs.unlink(
        path.join(plugin, 'server/out/Default/gen/src/TabBridgeUpdate.js'),
      );
      await fs.unlink(
        path.join(
          plugin,
          'server/out/Default/gen/src/agentChrome/bridge-state.mjs',
        ),
      );
    },
  );
  try {
    const {installOmpBrowser} = await f.installer();
    const result = await installOmpBrowser(
      {...f.options, apply: true},
      f.dependencies,
    );
    assert.equal(result.status, 'installed');
    assert.equal(result.tabBridge.code, 'not-opted-in');
    assert.equal((await f.store.readCurrent())?.releaseId, f.prior.releaseId);
  } finally {
    await f.cleanup();
  }
});

async function retentionFixture(webMcpProfile = true) {
  const f = await installerFixture(
    undefined,
    undefined,
    undefined,
    webMcpProfile,
  );
  const candidates = [];
  try {
    for (const version of ['1.17.0-y.1234567', '1.18.0-y.1234567']) {
      const candidate = await installation('release', version);
      candidates.push(candidate);
      const ownership = path.join(
        candidate.plugin,
        'server/out/Default/gen/src/ownership',
      );
      await startupModules(candidate.plugin);
      await fs.mkdir(ownership, {recursive: true});
      await fs.cp(
        path.join(workspace, 'src/ownership/session-state.mjs'),
        path.join(ownership, 'session-state.mjs'),
      );
    }
    const {installOmpBrowser} = await f.installer();
    assert.equal(
      (await installOmpBrowser({...f.options, apply: true}, f.dependencies))
        .status,
      'installed',
    );
    const a = f.prior;
    assert.equal(
      (
        await installOmpBrowser(
          {pluginDir: candidates[0].plugin, apply: true},
          f.dependencies,
        )
      ).status,
      'installed',
    );
    const b = await f.store.readCurrent();
    return {
      ...f,
      a,
      b,
      installOmpBrowser,
      options: {pluginDir: candidates[1].plugin, apply: true},
      async cleanup() {
        for (const candidate of candidates) {
          await candidate.cleanup();
        }
        await f.cleanup();
      },
    };
  } catch (error) {
    for (const candidate of candidates) {
      await candidate.cleanup();
    }
    await f.cleanup();
    throw error;
  }
}

// Исполняем настоящий runner, заменяя только внешние процессы и MCP-транспорт.
// Ошибочная ветка запуска браузера падает в памяти, а не открывает окно.
async function acceptanceFixture(
  args: string[],
  {
    tools = [],
    identity = {},
    root = workspace,
  }: {tools?: object[]; identity?: object; root?: string} = {},
) {
  const output: string[] = [];
  const effects: string[] = [];
  const fakeProcess = {
    argv: ['node', 'probe', ...args],
    env: {},
    platform: 'darwin',
    execPath: process.execPath,
    exitCode: 0,
    once() {},
    stdin: new PassThrough(),
    stdout: {
      write(value: string, callback: () => void) {
        output.push(value);
        callback();
      },
    },
  };
  class Transport {
    stderr = {resume() {}};
    async close() {}
  }
  class ProbeClient {
    async connect() {}
    async close() {}
    async listTools() {
      return {tools};
    }
    async callTool() {
      return {content: [], structuredContent: identity};
    }
  }
  const forbid = (effect: string) => {
    effects.push(effect);
    throw new Error(`Forbidden acceptance side effect: ${effect}`);
  };
  const file = path.join(
    workspace,
    'marketplace/background-popup-focus-check.mjs',
  );
  const source = (await fs.readFile(file, 'utf8'))
    .replace(/^#![^\n]*\n/, '')
    .replace(/^import (.+) from '([^']+)';$/gm, (_line, binding, specifier) => {
      const value = binding.startsWith('{') ? binding : `{default: ${binding}}`;
      return `const ${value} = await dependency(${JSON.stringify(specifier)});`;
    })
    .replaceAll(
      'import.meta.dirname',
      JSON.stringify(path.join(root, 'marketplace')),
    )
    .replaceAll('import.meta.url', JSON.stringify(pathToFileURL(file).href));
  const dependency = async (specifier: string) => {
    if (specifier === '@modelcontextprotocol/client') {
      return {Client: ProbeClient};
    }
    if (specifier === '@modelcontextprotocol/client/stdio') {
      return {StdioClientTransport: Transport};
    }
    if (specifier === 'puppeteer') {
      return {default: {launch: () => forbid('Chrome')}};
    }
    if (specifier === 'node:child_process') {
      return {spawn: () => forbid('process')};
    }
    if (specifier === 'node:console') {
      return {log: (value: string) => output.push(value)};
    }
    const resolved = specifier.startsWith('.')
      ? new URL(specifier, pathToFileURL(file)).href
      : specifier;
    return await import(resolved);
  };
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  await new AsyncFunction('dependency', 'process', 'console', source)(
    dependency,
    fakeProcess,
    {
      error: (value: string) => output.push(value),
      warn: (value: string) => output.push(value),
    },
  );
  return {exitCode: fakeProcess.exitCode, output: output.join('\n'), effects};
}

test('switch acceptance refuses legacy packages without launching or changing installation', async () => {
  const f = await installation();
  try {
    const before = await snapshot(f.root);
    const result = await acceptanceFixture([
      '--switch-tab',
      '--schema-only',
      '--plugin-dir',
      f.plugin,
    ]);
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.effects, []);
    assert.match(result.output, /tab-switch|Tab switch/);
    assert.doesNotMatch(result.output, /PASS/);
    assert.deepEqual(await snapshot(f.root), before);
  } finally {
    await f.cleanup();
  }
});

const switchAcceptance = {
  identity: {
    upstreamVersion: '1.11.0',
    pluginVersion: '1.11.0-y.1234567',
    sourceCommit: '1234567890abcdef1234567890abcdef12345678',
    buildKind: 'release',
  },
  tools: [
    {
      name: 'new_page',
      inputSchema: {
        properties: {url: {type: 'string'}},
        required: ['url'],
        additionalProperties: false,
      },
    },
    {
      name: 'select_page',
      inputSchema: {
        properties: {pageId: {type: 'number'}},
        required: ['pageId'],
        additionalProperties: false,
      },
    },
    {
      name: 'open_tab_pair',
      inputSchema: {
        properties: {firstUrl: {type: 'string'}, secondUrl: {type: 'string'}},
        required: ['firstUrl', 'secondUrl'],
      },
    },
    {
      name: 'switch_tab',
      inputSchema: {
        properties: {
          fromPageId: {type: 'integer'},
          pageId: {type: 'integer'},
        },
        required: ['fromPageId', 'pageId'],
      },
    },
  ],
};

test('switch acceptance validates shipped assets and both tools before admitting schema', async () => {
  const f = await installation();
  try {
    const extension = path.join(f.plugin, 'tab-switch-extension');
    await fs.cp(
      path.join(workspace, 'plugins/chrome-devtools/tab-switch-extension'),
      extension,
      {recursive: true},
    );
    const {identity, tools} = switchAcceptance;
    const args = ['--switch-tab', '--schema-only', '--plugin-dir', f.plugin];
    const before = await snapshot(f.root);
    for (const catalog of [
      [],
      ...tools.map(omitted => tools.filter(tool => tool !== omitted)),
      tools.map(tool =>
        tool.name === 'new_page'
          ? {
              ...tool,
              inputSchema: {...tool.inputSchema, additionalProperties: true},
            }
          : tool,
      ),
    ]) {
      const result = await acceptanceFixture(args, {tools: catalog, identity});
      assert.equal(result.exitCode, 1);
      assert.deepEqual(result.effects, []);
      assert.doesNotMatch(result.output, /PASS/);
    }
    const good = await acceptanceFixture(args, {tools, identity});
    assert.equal(good.exitCode, 0, good.output);
    assert.deepEqual(good.effects, []);
    assert.match(good.output, /schema verified; no Chrome launched/);
    const unattended = await acceptanceFixture(
      ['--switch-tab', '--plugin-dir', f.plugin],
      {tools, identity},
    );
    assert.equal(unattended.exitCode, 1);
    assert.deepEqual(unattended.effects, []);
    assert.match(unattended.output, /--checkpoints/);
    const mismatch = await acceptanceFixture(args, {
      tools,
      identity: {...identity, sourceCommit: 'f'.repeat(40)},
    });
    assert.equal(mismatch.exitCode, 1);
    assert.deepEqual(mismatch.effects, []);
    assert.deepEqual(await snapshot(f.root), before);
    const manifest = path.join(extension, 'manifest.json');
    const original = await fs.readFile(manifest, 'utf8');
    await fs.writeFile(
      manifest,
      JSON.stringify({...JSON.parse(original), permissions: ['tabs']}),
    );
    const unsafe = await acceptanceFixture(args, {tools, identity});
    assert.equal(unsafe.exitCode, 1);
    assert.deepEqual(unsafe.effects, []);
  } finally {
    await f.cleanup();
  }
});

test('both focus modes reject substituted MV3 assets before any external launch', async () => {
  const f = await installation();
  try {
    for (const name of [
      'TabSwitchBridge.ts',
      'TabVisibility.ts',
      'TabDiagnostics.ts',
      'utils/tabSwitchOrigin.ts',
      'utils/errorHandling.ts',
      'utils/logger.ts',
    ]) {
      const target = path.join(f.root, 'src', name);
      await fs.mkdir(path.dirname(target), {recursive: true});
      await fs.cp(path.join(workspace, 'src', name), target);
    }
    const plugin = path.join(f.root, 'plugins/chrome-devtools');
    await fs.mkdir(path.dirname(plugin), {recursive: true});
    await fs.cp(f.plugin, plugin, {recursive: true});
    const extension = path.join(plugin, 'tab-switch-extension');
    const source = path.join(
      workspace,
      'plugins/chrome-devtools/tab-switch-extension',
    );
    await fs.cp(source, extension, {recursive: true});
    const admitted = await acceptanceFixture(
      ['--bridge-only', '--checkpoints'],
      {root: f.root},
    );
    assert.deepEqual(admitted.effects, ['process'], admitted.output);
    const options = {...switchAcceptance, root: f.root};
    const schemaArgs = [
      '--switch-tab',
      '--schema-only',
      '--plugin-dir',
      plugin,
    ];
    const good = await acceptanceFixture(schemaArgs, options);
    assert.equal(good.exitCode, 0, good.output);
    assert.deepEqual(good.effects, []);
    assert.match(good.output, /schema verified; no Chrome launched/);
    const modes = [schemaArgs, ['--bridge-only', '--checkpoints']];
    for (const damage of [
      'name',
      'key',
      'version',
      'permissions',
      'extra',
      'file-link',
      'directory-link',
    ]) {
      await fs.rm(extension, {recursive: true, force: true});
      await fs.cp(source, extension, {recursive: true});
      if (damage === 'extra') {
        await fs.writeFile(path.join(extension, 'worker.js'), 'unexpected');
      } else if (damage === 'file-link') {
        await fs.rm(path.join(extension, 'marker.html'));
        await fs.symlink('control.html', path.join(extension, 'marker.html'));
      } else if (damage === 'directory-link') {
        const linked = path.join(f.root, 'linked-extension');
        await fs.cp(source, linked, {recursive: true});
        await fs.rm(extension, {recursive: true});
        await fs.symlink(linked, extension);
      } else {
        const file = path.join(extension, 'manifest.json');
        const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
        if (damage === 'name') {
          manifest.name = 'Unrelated extension';
        }
        if (damage === 'version') {
          manifest.version = '1.1';
        }
        if (damage === 'key') {
          manifest.key = 'unrelated-public-key';
        }
        if (damage === 'permissions') {
          manifest.permissions = ['tabs'];
        }
        await fs.writeFile(file, JSON.stringify(manifest));
      }
      const before = await snapshot(f.root);
      for (const args of modes) {
        const result = await acceptanceFixture(args, options);
        assert.equal(result.exitCode, 1, `${damage}: ${result.output}`);
        assert.deepEqual(result.effects, [], damage);
        assert.doesNotMatch(result.output, /PASS/);
      }
      assert.deepEqual(await snapshot(f.root), before, damage);
    }
    await fs.rm(extension, {recursive: true, force: true});
    await fs.cp(source, extension, {recursive: true});
    const diagnosticSource = path.join(f.root, 'src/TabDiagnostics.ts');
    await fs.appendFile(diagnosticSource, "\nimport './unapproved.js';\n");
    const refusedSource = await acceptanceFixture(
      ['--bridge-only', '--checkpoints'],
      {root: f.root},
    );
    assert.equal(refusedSource.exitCode, 1, refusedSource.output);
    assert.deepEqual(refusedSource.effects, []);
  } finally {
    await f.cleanup();
  }
});

test('retired focus modes and unattended popup never launch a process', async () => {
  const cases: Array<[string[], RegExp]> = [
    [[], /--checkpoints/],
    [['--control-only'], /--control-only/],
    [['--control-only', '--checkpoints'], /--control-only/],
    [['--bridge-only'], /--checkpoints/],
    [['--tabs-only'], /--bridge-only.*--switch-tab/],
    [['--tabs-only', '--checkpoints'], /--bridge-only.*--switch-tab/],
    [['--tabs-only', '--schema-only'], /--bridge-only.*--switch-tab/],
    [
      ['--tabs-only', '--schema-only', '--checkpoints'],
      /--bridge-only.*--switch-tab/,
    ],
  ];
  for (const [args, reason] of cases) {
    const result = await acceptanceFixture(args);
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.effects, []);
    assert.match(result.output, reason);
  }
});

test('new acceptance arguments cannot fall through to legacy launch modes', async () => {
  for (const args of [
    ['--plugin-dir', '/not/a/package'],
    ['--switch-tab'],
    ['--switch-tab', '--plugin-dir', 'relative'],
    ['--switch-tab', '--bridge-only', '--plugin-dir', '/not/a/package'],
    ['--bridge-only', '--schema-only'],
    ['--plugin-dir=/not/a/package'],
    ['--switch-tab=true'],
    ['--bridge-only=true'],
  ]) {
    const result = await acceptanceFixture(args);
    assert.equal(result.exitCode, 1);
    assert.deepEqual(result.effects, []);
    assert.doesNotMatch(result.output, /PASS/);
  }
});

test('tab-switch staging preserves exact assets and refuses retained reactivation', async () => {
  const f = await installerFixture();
  const candidate = await installation('release', '1.18.0-y.1234567');
  try {
    const extension = path.join(candidate.plugin, 'tab-switch-extension');
    await fs.cp(
      path.join(workspace, 'plugins/chrome-devtools/tab-switch-extension'),
      extension,
      {recursive: true},
    );
    const assets = await snapshot(extension);
    const previous = await snapshot(f.prior.directory);
    const staged = await f.store.stage(candidate.plugin);
    assert.notEqual(staged.directory, candidate.plugin);
    assert.deepEqual(
      await snapshot(path.join(staged.directory, 'tab-switch-extension')),
      assets,
    );
    assert.equal((await f.store.readCurrent())?.releaseId, f.prior.releaseId);
    assert.deepEqual(await snapshot(f.prior.directory), previous);
    const published = await f.store.publish(staged);
    await f.store.activate(published, f.prior.releaseId);
    assert.deepEqual(
      await snapshot(path.join(published.directory, 'tab-switch-extension')),
      assets,
    );
    await assert.rejects(f.store.activate(f.prior, published.releaseId));
    assert.equal((await f.store.readCurrent())?.releaseId, published.releaseId);
    assert.deepEqual(await snapshot(f.prior.directory), previous);
    assert.deepEqual(await snapshot(extension), assets);
  } finally {
    await candidate.cleanup();
    await f.cleanup();
  }
});

test('release records use the physical store root across parent aliases', async () => {
  const f = await installerFixture();
  const alias = path.join(f.root, 'store-parent');
  try {
    const physical = await fs.realpath(state);
    if (process.platform === 'darwin') {
      assert.ok(physical.startsWith('/private/var/'));
    }
    await fs.symlink(path.dirname(physical), alias);
    const store = new ReleaseStore(path.join(alias, path.basename(physical)));
    assert.equal(
      (await store.readCurrent())?.directory,
      path.join(physical, 'releases', f.prior.releaseId),
    );
    assert.equal(
      (await store.readRelease(f.prior.releaseId)).directory,
      f.prior.directory,
    );
    const file = path.join(state, '.records', `${f.prior.releaseId}.json`);
    const record = JSON.parse(await fs.readFile(file, 'utf8'));
    record.directory = path.join(
      alias,
      path.basename(physical),
      'releases',
      f.prior.releaseId,
    );
    await fs.writeFile(file, JSON.stringify(record));
    await assert.rejects(
      store.readRelease(f.prior.releaseId),
      /Release record integrity failure/,
    );
  } finally {
    await f.cleanup();
  }
});

for (const source of ['user-hidden', 'project', 'project-hidden']) {
  for (const policy of ['active', 'user-deny', 'project-deny', 'user-enable']) {
    test(`native ${source} route respects only user overrides (${policy})`, async () => {
      const f = await installation();
      const cwd = process.cwd();
      process.chdir(f.root);
      const project = getMCPConfigPath('project', f.root);
      let config = project;
      if (source === 'user-hidden') {
        config = path.join(path.dirname(nativeConfig), '.mcp.json');
      } else if (source === 'project-hidden') {
        config = path.join(path.dirname(project), '.mcp.json');
      }
      const explicit = path.join(f.root, 'profile.json');
      try {
        await fs.mkdir(path.dirname(nativeConfig), {recursive: true});
        await fs.rm(nativeConfig, {force: true});
        await fs.mkdir(path.dirname(config), {recursive: true});
        await fs.writeFile(
          config,
          JSON.stringify({
            mcpServers: {
              'chrome-devtools': {
                command: 'untrusted',
                enabled: policy !== 'user-enable',
              },
            },
            ...(policy === 'project-deny'
              ? {disabledServers: ['chrome-devtools']}
              : {}),
          }),
          {mode: 0o600},
        );
        if (policy === 'user-deny' || policy === 'user-enable') {
          await fs.writeFile(
            nativeConfig,
            JSON.stringify({
              [policy === 'user-deny' ? 'disabledServers' : 'enabledServers']: [
                'chrome-devtools',
              ],
            }),
            {mode: 0o600},
          );
        }
        await fs.writeFile(
          explicit,
          JSON.stringify({
            mcpServers: {
              'chrome-devtools': {
                command: 'sh',
                args: [
                  path.join(f.plugin, 'bin/run.sh'),
                  '--browserUrl=http://127.0.0.1:1',
                  '--pageIdRouting',
                ],
                env: {},
              },
            },
          }),
          {mode: 0o600},
        );
        // Проверяем загрузку установщика после выбора изолированного cwd.
        const {installOmpBrowser} = await import('../install.mjs');
        if (policy === 'user-deny') {
          assert.equal(
            (
              await installOmpBrowser({
                pluginDir: f.plugin,
                profile: explicit,
              })
            ).status,
            'planned',
          );
        } else {
          for (const apply of [false, true]) {
            await assert.rejects(
              installOmpBrowser({
                pluginDir: f.plugin,
                profile: explicit,
                apply,
              }),
              {code: 'OMP_BROWSER_GENERIC_ROUTE_CONFLICT'},
            );
          }
        }
        await assert.rejects(fs.lstat(state), {code: 'ENOENT'});
      } finally {
        process.chdir(cwd);
        await fs.rm(config, {force: true});
        await fs.rm(nativeConfig, {force: true});
        await f.cleanup();
      }
    });
  }
}

for (const generic of ['absent', 'disabled', 'active', 'corrupt']) {
  test(`clean API 2 install requires an explicit candidate profile and refuses ${generic} conflicts without side effects`, async () => {
    const f = await installation();
    const oldStore = path.join(
      process.env.HOME,
      '.local/share/chrome-devtools-mcp',
    );
    const explicit = path.join(f.root, 'profile.json');
    try {
      await fs.mkdir(oldStore, {recursive: true, mode: 0o700});
      await fs.writeFile(path.join(oldStore, 'sentinel'), 'OLD_PRIVATE_STATE', {
        mode: 0o600,
      });
      const oldBefore = await snapshot(oldStore);
      const route = {
        command: 'sh',
        args: [
          path.join(f.plugin, 'bin/run.sh'),
          '--browserUrl=http://127.0.0.1:1',
          '--pageIdRouting',
        ],
        env: {},
      };
      await fs.writeFile(
        explicit,
        JSON.stringify({mcpServers: {'chrome-devtools': route}}),
        {mode: 0o600},
      );
      await fs.mkdir(path.dirname(nativeConfig), {
        recursive: true,
        mode: 0o700,
      });
      await fs.rm(nativeConfig, {force: true});
      if (generic !== 'absent') {
        await fs.writeFile(
          nativeConfig,
          generic === 'corrupt'
            ? '{'
            : JSON.stringify({
                mcpServers: {
                  'chrome-devtools': {
                    ...route,
                    enabled: generic !== 'disabled',
                  },
                },
              }),
          {mode: 0o600},
        );
      }
      // Проверяем исходную границу загрузки установщика после подготовки изолированного HOME.
      const {installOmpBrowser} = await import('../install.mjs');
      const dependencies = {
        link: async (target: string) => {
          await new PluginManager(f.root).link(target);
        },
      };
      const guarded = ['lstat', 'readFile', 'readdir', 'realpath', 'open'].map(
        name => sinon.spy(fs, name),
      );
      try {
        const options = {pluginDir: f.plugin, profile: explicit};
        if (generic === 'active' || generic === 'corrupt') {
          for (const apply of [false, true]) {
            await assert.rejects(
              installOmpBrowser({...options, apply}, dependencies),
            );
          }
          await assert.rejects(fs.lstat(state), {code: 'ENOENT'});
        } else {
          await assert.rejects(
            installOmpBrowser({pluginDir: f.plugin}, dependencies),
          );
          assert.equal(
            (await installOmpBrowser(options, dependencies)).status,
            'planned',
          );
          await assert.rejects(fs.lstat(state), {code: 'ENOENT'});
          assert.equal(
            (await installOmpBrowser({...options, apply: true}, dependencies))
              .status,
            'installed',
          );
          const before = await snapshot(state);
          assert.equal(
            (
              await installOmpBrowser(
                {pluginDir: f.plugin, apply: true},
                dependencies,
              )
            ).status,
            'unchanged',
          );
          assert.deepEqual(await snapshot(state), before);
        }
        for (const spy of guarded) {
          assert.equal(
            spy
              .getCalls()
              .some(call => String(call.args[0]).startsWith(oldStore)),
            false,
          );
        }
      } finally {
        for (const spy of guarded) {
          spy.restore();
        }
      }
      assert.deepEqual(await snapshot(oldStore), oldBefore);
    } finally {
      await fs.rm(state, {recursive: true, force: true});
      await fs.rm(oldStore, {recursive: true, force: true});
      await fs.rm(getPluginsDir(), {recursive: true, force: true});
      await fs.rm(nativeConfig, {force: true});
      await f.cleanup();
    }
  });
}

test('a previously activated API 2 release cannot be replayed from its original external candidate', async () => {
  const f = await retentionFixture();
  try {
    const before = await snapshot(state);
    for (const apply of [false, true]) {
      await assert.rejects(
        f.installOmpBrowser({pluginDir: f.plugin, apply}, f.dependencies),
      );
      assert.deepEqual(await snapshot(state), before);
    }
  } finally {
    await f.cleanup();
  }
});

for (const mode of [0o755, 0o775]) {
  test(`existing managed launcher ${mode.toString(8)} refuses preview and apply before writes`, async () => {
    const f = await installerFixture();
    try {
      await fs.chmod(path.join(state, 'run.sh'), mode);
      const before = await snapshot(state);
      const config = await fs.readFile(nativeConfig);
      const {installOmpBrowser} = await f.installer();
      for (const apply of [false, true]) {
        await assert.rejects(
          installOmpBrowser({...f.options, apply}, f.dependencies),
        );
        assert.deepEqual(await snapshot(state), before);
        assert.deepEqual(await fs.readFile(nativeConfig), config);
      }
      assert.equal(f.links.length, 0);
    } finally {
      await f.cleanup();
    }
  });
}

test('concurrent updater cannot enter or change an active current-format transaction', async () => {
  const f = await installerFixture();
  const lock = await acquireUpdateLock(state);
  try {
    const before = await snapshot(state);
    const {installOmpBrowser} = await f.installer();
    await assert.rejects(
      installOmpBrowser({...f.options, apply: true}, f.dependencies),
    );
    assert.deepEqual(await snapshot(state), before);
    assert.equal(f.links.length, 0);
  } finally {
    await lock.release();
    await f.cleanup();
  }
});

for (const at of [
  'lock',
  'catalog',
  'hidden-lock',
  'hidden-catalog',
  'project-lock',
  'project-catalog',
]) {
  test(`generic route changed at ${at} boundary refuses before activation or native link`, async () => {
    const f = await installerFixture();
    const next = await installation('release', '1.17.0-y.1234567');
    const cwd = process.cwd();
    process.chdir(f.root);
    let changedConfig = nativeConfig;
    if (at.startsWith('hidden-')) {
      changedConfig = path.join(path.dirname(nativeConfig), '.mcp.json');
    } else if (at.startsWith('project-')) {
      changedConfig = path.join(
        path.dirname(getMCPConfigPath('project', f.root)),
        '.mcp.json',
      );
      await fs.mkdir(path.dirname(changedConfig), {recursive: true});
    }
    try {
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser({...f.options, apply: true}, f.dependencies);
      const links = f.links.length;
      let changed = false;
      const change = async () => {
        changed = true;
        await fs.writeFile(
          changedConfig,
          JSON.stringify({
            mcpServers: {'chrome-devtools': {...f.route, enabled: true}},
          }),
        );
      };
      const open = fs.open.bind(fs);
      const rename = fs.rename.bind(fs);
      const hook = at.endsWith('lock')
        ? sinon.stub(fs, 'open').callsFake(async (...args) => {
            const handle = await open(...args);
            if (
              String(args[0]) === path.join(state, 'update.lock') &&
              args[1] === 'wx'
            ) {
              await change();
            }
            return handle;
          })
        : sinon.stub(fs, 'rename').callsFake(async (source, destination) => {
            await rename(source, destination);
            if (/omp-tools-[a-f0-9]{64}\.json$/.test(String(destination))) {
              await change();
            }
          });
      try {
        await assert.rejects(
          installOmpBrowser(
            {pluginDir: next.plugin, apply: true},
            f.dependencies,
          ),
          {code: 'OMP_BROWSER_GENERIC_ROUTE_CONFLICT'},
        );
        assert.equal(changed, true);
        assert.equal(
          (await f.store.readCurrent())?.releaseId,
          f.prior.releaseId,
        );
        assert.equal(f.links.length, links);
      } finally {
        hook.restore();
      }
    } finally {
      process.chdir(cwd);
      await fs.rm(changedConfig, {force: true});
      await next.cleanup();
      await f.cleanup();
    }
  });
}

for (const [failure, code] of [
  ['profile', 'OMP_BROWSER_PROFILE_UNSUPPORTED'],
  ['registration', 'OMP_BROWSER_PLUGIN_CONFLICT'],
  ['generic', 'OMP_BROWSER_GENERIC_ROUTE_CONFLICT'],
]) {
  test(`installer CLI preserves actionable ${failure} refusal without private details`, async () => {
    const f = await installerFixture();
    try {
      if (failure === 'registration') {
        await fs.mkdir(pluginLink, {recursive: true});
      }
      if (failure === 'generic') {
        await fs.writeFile(
          nativeConfig,
          JSON.stringify({
            mcpServers: {
              'chrome-devtools': {
                ...f.route,
                enabled: true,
                env: {SECRET: 'fixture-private-sentinel'},
              },
            },
          }),
        );
      }
      const before = await snapshot(state);
      const child = Bun.spawn(
        [
          process.execPath,
          '--no-install',
          '--no-env-file',
          cli,
          '--plugin-dir',
          f.plugin,
          ...(failure === 'profile' ? [] : ['--profile', nativeConfig]),
        ],
        {cwd: workspace, env: process.env, stdout: 'pipe', stderr: 'pipe'},
      );
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      assert.equal(status, 2);
      assert.match(stderr, new RegExp(`^${code}:`));
      assert.equal(stdout, '');
      assert.doesNotMatch(
        stderr,
        /fixture-private-sentinel|private\.example|CDM_FILESYSTEM_ROOT/,
      );
      assert.deepEqual(await snapshot(state), before);
    } finally {
      await f.cleanup();
    }
  });
}

async function installedCatalog() {
  const names = (await fs.readdir(state)).filter(name =>
    /^omp-tools-[a-f0-9]{64}\.json$/.test(name),
  );
  const name = names.at(-1);
  assert.ok(name, 'installation must publish a public tool catalog');
  const file = path.join(state, name);
  const bytes = await fs.readFile(file, 'utf8');
  return {file, bytes, catalog: JSON.parse(bytes)};
}

test('release packager stamps one server identity and SDK names without shipping build dependencies', async () => {
  const f = await installation(
    'release',
    sourceReleaseVersion,
    'out/Default/gen/src',
  );
  try {
    const staged = path.join(f.root, 'staged-omp');
    const info = await packageRelease({
      serverDir: path.join(f.plugin, 'server'),
      ompDir: staged,
      releaseVersion: sourceReleaseVersion,
      sourceCommit: '1234567890abcdef1234567890abcdef12345678',
    });
    assert.deepEqual(info, {
      upstreamVersion: sourceVersion,
      pluginVersion: sourceReleaseVersion,
      sourceCommit: '1234567890abcdef1234567890abcdef12345678',
      buildKind: 'release',
    });
    const buildInfoUrl = pathToFileURL(
      path.join(f.plugin, 'server/out/Default/gen/src/buildInfo.js'),
    ).href;
    const built = await import(buildInfoUrl);
    assert.deepEqual(built.BUILD_INFO, info);
    const manifest = JSON.parse(
      await fs.readFile(path.join(staged, 'package.json'), 'utf8'),
    );
    assert.equal(manifest.browserApi, 2);
    assert.equal(manifest.webMcpProfile, true);
    assert.equal(manifest.version, info.pluginVersion);
    assert.equal(manifest.dependencies, undefined);
    assert.equal(manifest.devDependencies, undefined);
    assert.equal(manifest.engines?.omp, undefined);
    assert.deepEqual((await fs.readdir(staged)).sort(), [
      'catalog.mjs',
      'extension.mjs',
      'launch-options.mjs',
      'package.json',
      'scenario.mjs',
      'session-pool.mjs',
    ]);
    const scenarioUrl = pathToFileURL(path.join(staged, 'scenario.mjs')).href;
    const {runScenario} = await import(scenarioUrl);
    const calls: object[] = [];
    const mismatch = async (args: object) => {
      calls.push(args);
      return {
        details: {
          structuredContent: {
            ...info,
            sourceCommit: 'f'.repeat(40),
            agentBrowser: {
              generation: 'packaged-generation',
              structured: true,
              tools: [],
            },
          },
        },
      };
    };
    assert.equal(
      (
        await runScenario(
          {
            [native.createMCPToolName('chrome-devtools', 'get_server_version')]:
              mismatch,
          },
          {url: 'https://example.test/', steps: [{wait: 'done'}]},
        )
      ).reason,
      'RELEASE_MISMATCH',
    );
    assert.deepEqual(calls, [{}]);
    calls.length = 0;
    assert.equal(
      (
        await runScenario(
          {
            get_server_version: async () => ({
              structured: (await mismatch({})).details.structuredContent,
            }),
          },
          {url: 'https://example.test/', steps: [{wait: 'done'}]},
        )
      ).reason,
      'RELEASE_MISMATCH',
    );
    assert.deepEqual(calls, [{}]);
    assert.equal(
      (
        await sourceScenario(
          {},
          {url: 'https://example.test/', steps: [{wait: 'done'}]},
        )
      ).reason,
      'BUILD_IDENTITY_REQUIRED',
    );
  } finally {
    await f.cleanup();
  }
});

test('release packager rejects bad versions and missing or duplicate source stamps before writing', async () => {
  const f = await installation(
    'release',
    sourceReleaseVersion,
    'out/Default/gen/src',
  );
  try {
    const sourceDir = path.join(f.root, 'source');
    await fs.mkdir(sourceDir);
    await fs.cp(
      path.join(workspace, 'package.json'),
      path.join(sourceDir, 'package.json'),
    );
    await fs.mkdir(path.join(sourceDir, 'omp'));
    for (const name of [
      'extension.mjs',
      'session-pool.mjs',
      'launch-options.mjs',
      'catalog.mjs',
      'scenario.mjs',
      'package.json',
    ]) {
      await fs.cp(
        path.join(workspace, 'omp', name),
        path.join(sourceDir, 'omp', name),
      );
    }
    const serverDir = path.join(f.plugin, 'server');
    const scenario = path.join(sourceDir, 'omp/scenario.mjs');
    const original = await fs.readFile(scenario, 'utf8');
    const manifestFile = path.join(sourceDir, 'omp/package.json');
    const originalManifest = await fs.readFile(manifestFile, 'utf8');
    for (const [damage, message] of [
      ['missing', 'Expected one OMP scenario release marker'],
      ['duplicate', 'Expected one OMP scenario release marker'],
      ['sdk-pin', 'Release packaging requires exact SDK 19.5.0'],
      ['version', 'Release version and commit must both match source HEAD'],
      ['server-version', 'Packed version or browser API does not match source'],
    ]) {
      await fs.writeFile(
        scenario,
        damage === 'missing'
          ? original.replace('/* OMP_SCENARIO_RELEASE */ null', 'null')
          : damage === 'duplicate'
            ? original + '\n/* OMP_SCENARIO_RELEASE */ null\n'
            : original,
      );
      const manifest = JSON.parse(originalManifest);
      if (damage === 'sdk-pin') {
        manifest.devDependencies['@oh-my-pi/pi-ai'] = '^19.5.0';
      }
      await fs.writeFile(manifestFile, JSON.stringify(manifest));
      const serverFile = path.join(serverDir, 'package.json');
      const server = JSON.parse(await fs.readFile(serverFile, 'utf8'));
      server.version = damage === 'server-version' ? '1.15.0' : sourceVersion;
      await fs.writeFile(serverFile, JSON.stringify(server));
      const unchanged = await snapshot(serverDir);
      const ompDir = path.join(f.root, `invalid-${damage}`);
      await assert.rejects(
        packageRelease({
          sourceDir,
          serverDir,
          ompDir,
          releaseVersion:
            damage === 'version'
              ? `${sourceVersion}-y.7654321`
              : sourceReleaseVersion,
          sourceCommit: '1234567890abcdef1234567890abcdef12345678',
        }),
        {message},
      );
      await assert.rejects(fs.lstat(ompDir), {code: 'ENOENT'});
      assert.deepEqual(await snapshot(serverDir), unchanged);
    }
  } finally {
    await f.cleanup();
  }
});

test('packaging without a local SDK fails before writing the staged package', async () => {
  const f = await installation(
    'release',
    '1.16.0-y.1234567',
    'out/Default/gen/src',
  );
  try {
    const build = path.join(f.root, 'build-source');
    await fs.mkdir(path.join(build, 'omp'), {recursive: true});
    await fs.mkdir(path.join(build, 'scripts'));
    await fs.mkdir(path.join(build, 'marketplace/lib'), {recursive: true});
    await fs.cp(
      path.join(workspace, 'omp/package-release.mjs'),
      path.join(build, 'omp/package-release.mjs'),
    );
    await fs.cp(
      path.join(workspace, 'scripts/build-info.mjs'),
      path.join(build, 'scripts/build-info.mjs'),
    );
    await fs.cp(
      path.join(workspace, 'marketplace/lib/omp-package.mjs'),
      path.join(build, 'marketplace/lib/omp-package.mjs'),
    );
    await fs.symlink(
      path.join(workspace, 'node_modules'),
      path.join(build, 'node_modules'),
    );
    const serverDir = path.join(f.plugin, 'server');
    const before = await snapshot(serverDir);
    const ompDir = path.join(f.root, 'not-created');
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-install',
        '--no-env-file',
        path.join(build, 'omp/package-release.mjs'),
        serverDir,
        ompDir,
        '1.16.0-y.1234567',
        '1234567890abcdef1234567890abcdef12345678',
      ],
      {cwd: f.root, env: process.env, stdout: 'pipe', stderr: 'pipe'},
    );
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    assert.notEqual(status, 0, stdout + stderr);
    assert.match(stderr, /Cannot find (?:package|module) ['"]@oh-my-pi/);
    await assert.rejects(fs.lstat(ompDir), {code: 'ENOENT'});
    assert.deepEqual(await snapshot(serverDir), before);
  } finally {
    await f.cleanup();
  }
});

test('install indexes only public tools and never bootstraps during discovery', async () => {
  const f = await installerFixture();
  const trace = path.join(f.root, 'probe-trace');
  const previousTrace = process.env.CDM_PROBE_TRACE;
  process.env.CDM_PROBE_TRACE = trace;
  try {
    const {installOmpBrowser} = await f.installer();
    const before = await snapshot(state);
    assert.equal(
      (await installOmpBrowser(f.options, f.dependencies)).status,
      'planned',
    );
    assert.deepEqual(await snapshot(state), before);
    await assert.rejects(fs.lstat(trace), {code: 'ENOENT'});
    assert.equal(
      (await installOmpBrowser({...f.options, apply: true}, f.dependencies))
        .status,
      'installed',
    );
    const {file, bytes, catalog} = await installedCatalog();
    assert.equal(catalog.version, 1);
    assert.equal(
      path.basename(file),
      `omp-tools-${createHash('sha256').update(catalog.key).digest('hex')}.json`,
    );
    assert.deepEqual(Object.keys(catalog).sort(), ['key', 'tools', 'version']);
    const tab = catalog.tools.find(
      (tool: {name: string}) => tool.name === 'tab_session',
    );
    assert.deepEqual(tab.inputSchema.properties.action.enum, ['info']);
    assert.deepEqual(Object.keys(tab.inputSchema.properties), ['action']);
    assert.equal(tab.inputSchema.additionalProperties, false);
    assert.deepEqual(tab.inputSchema.required, ['action']);
    assert.doesNotMatch(
      bytes,
      /resumeToken|conversationId|FIXTURE_RESUME_SECRET/,
    );
    assert.doesNotMatch(bytes, /private\.example|9333|CDM_FILESYSTEM_ROOT/);
    assert.deepEqual(
      catalog.tools.map((tool: {name: string}) => tool.name),
      catalog.tools.map((tool: {name: string}) => tool.name).sort(),
    );
    for (const name of [
      'list_3p_developer_tools',
      'execute_3p_developer_tool',
    ]) {
      assert.ok(
        catalog.tools.some((tool: {name: string}) => tool.name === name),
      );
    }
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    const events = (await fs.readFile(trace, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line));
    assert.ok(events.some(event => event.method === 'tools/list'));
    assert.ok(
      events
        .filter(event => event.pid)
        .every(event =>
          event.argv.includes('--experimentalStructuredContent=true'),
        ),
    );
    assert.ok(
      events
        .filter(event => event.method === 'tools/call')
        .every(event => event.params.name === 'get_server_version'),
    );
    const stable = await snapshot(state);
    assert.equal(
      (await installOmpBrowser({...f.options, apply: true}, f.dependencies))
        .status,
      'unchanged',
    );
    assert.deepEqual(await snapshot(state), stable);
    assert.equal(
      await fs.readFile(trace, 'utf8'),
      events.map(event => JSON.stringify(event)).join('\n') + '\n',
    );
  } finally {
    if (previousTrace === undefined) {
      delete process.env.CDM_PROBE_TRACE;
    } else {
      process.env.CDM_PROBE_TRACE = previousTrace;
    }
    await f.cleanup();
  }
});

test('catalog keys bind complete release identity and canonical launch profile', async () => {
  const f = await installerFixture();
  try {
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser({...f.options, apply: true}, f.dependencies);
    const files = {stateDir: state};
    const profile = await readManagedProfile();
    const initial = await readCatalog(files, f.prior.releaseId, profile);
    assert.ok(
      !initial.some(({name}: {name: string}) => name.includes('webmcp')),
    );
    const keyA = catalogKey(f.prior.releaseId, profile);
    const keyB = catalogKey(f.prior.releaseId, {
      ...profile,
      args: [...profile.args, '--categoryExtensions=false'],
    });
    assert.notEqual(keyA, keyB);
    assert.notEqual(
      keyA,
      catalogKey(f.prior.releaseId, {
        ...profile,
        env: {...profile.env, CDM_EXTRA_ARGS: '--javascriptEvaluation=true'},
      }),
    );
    assert.notEqual(
      keyA,
      catalogKey(`1.16.0-y.1234567-${'b'.repeat(64)}`, profile),
    );
    assert.equal(
      keyA,
      catalogKey(f.prior.releaseId, {
        ...profile,
        env: {
          CDM_EXTRA_ARGS: profile.env.CDM_EXTRA_ARGS,
          CDM_FILESYSTEM_ROOT: profile.env.CDM_FILESYSTEM_ROOT,
        },
      }),
    );
    const tools = await readCatalog(files, f.prior.releaseId, profile);
    assert.ok(
      tools.some((tool: {name: string}) => tool.name === 'list_extensions'),
    );
    f.route.args.push('--categoryExtensions=false');
    await fs.writeFile(
      nativeConfig,
      JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
    );
    assert.equal(
      (
        await installOmpBrowser(
          {pluginDir: f.plugin, apply: true},
          f.dependencies,
        )
      ).status,
      'unchanged',
    );
    const managed = JSON.parse(
      await fs.readFile(path.join(state, 'omp-browser.json'), 'utf8'),
    );
    managed.args.push('--categoryExtensions=false');
    await fs.writeFile(
      path.join(state, 'omp-browser.json'),
      JSON.stringify(managed),
    );
    await installOmpBrowser({pluginDir: f.plugin, apply: true}, f.dependencies);
    const changed = await readCatalog(
      files,
      f.prior.releaseId,
      await readManagedProfile(),
    );
    assert.equal(
      changed.some((tool: {name: string}) => tool.name === 'list_extensions'),
      false,
    );
    assert.ok(
      (await readCatalog(files, f.prior.releaseId, profile)).some(
        (tool: {name: string}) => tool.name === 'list_extensions',
      ),
    );
  } finally {
    await f.cleanup();
  }
});

for (const damage of [
  'missing',
  'empty',
  'json',
  'schema',
  'key',
  'duplicate',
  'private-tab',
]) {
  test(`explicit apply repairs ${damage} catalog but preview never writes or starts a process`, async () => {
    const f = await installerFixture();
    const previousTrace = process.env.CDM_PROBE_TRACE;
    const trace = path.join(f.root, 'trace');
    try {
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser({...f.options, apply: true}, f.dependencies);
      const {file, catalog} = await installedCatalog();
      if (damage === 'missing') {
        await fs.rm(file);
      } else {
        await fs.writeFile(
          file,
          damage === 'empty'
            ? ''
            : damage === 'json'
              ? '{'
              : JSON.stringify({
                  ...catalog,
                  ...(damage === 'schema' ? {tools: []} : {}),
                  ...(damage === 'key' ? {key: 'other'} : {}),
                  ...(damage === 'duplicate'
                    ? {tools: [...catalog.tools, catalog.tools[0]]}
                    : {}),
                  ...(damage === 'private-tab'
                    ? {
                        tools: catalog.tools.map((tool: {name: string}) =>
                          tool.name === 'tab_session'
                            ? {
                                ...tool,
                                description:
                                  'resumeToken conversationId FIXTURE_RESUME_SECRET',
                              }
                            : tool,
                        ),
                      }
                    : {}),
                }),
        );
      }
      process.env.CDM_PROBE_TRACE = trace;
      const damaged = await snapshot(state);
      assert.equal(
        (await installOmpBrowser(f.options, f.dependencies)).status,
        'planned',
      );
      assert.deepEqual(await snapshot(state), damaged);
      await assert.rejects(fs.lstat(trace), {code: 'ENOENT'});
      await assert.rejects(
        readCatalog(
          {stateDir: state},
          f.prior.releaseId,
          await readManagedProfile(),
        ),
      );
      assert.equal(
        (await installOmpBrowser({...f.options, apply: true}, f.dependencies))
          .status,
        'installed',
      );
      assert.ok(
        (
          await readCatalog(
            {stateDir: state},
            f.prior.releaseId,
            await readManagedProfile(),
          )
        ).length,
      );
      assert.equal(
        (await fs.readdir(state)).filter(name => name === path.basename(file))
          .length,
        1,
      );
      const after = await fs.readFile(trace, 'utf8');
      assert.equal(
        (await installOmpBrowser({...f.options, apply: true}, f.dependencies))
          .status,
        'unchanged',
      );
      assert.equal(await fs.readFile(trace, 'utf8'), after);
    } finally {
      if (previousTrace === undefined) {
        delete process.env.CDM_PROBE_TRACE;
      } else {
        process.env.CDM_PROBE_TRACE = previousTrace;
      }
      await f.cleanup();
    }
  });
}

for (const damage of [
  'public',
  'symlink',
  'hardlink',
  'foreign-owner',
  'directory',
]) {
  test(`unsafe ${damage} catalog is never read or replaced`, async () => {
    const f = await installerFixture();
    try {
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser({...f.options, apply: true}, f.dependencies);
      const {file} = await installedCatalog();
      const external = path.join(f.root, 'external');
      if (damage === 'public') {
        await fs.chmod(file, 0o644);
      } else if (damage === 'symlink') {
        await fs.rename(file, external);
        await fs.symlink(external, file);
      } else if (damage === 'hardlink') {
        await fs.link(file, external);
      } else if (damage === 'directory') {
        await fs.rm(file);
        await fs.mkdir(file, {mode: 0o700});
      } else {
        const getuid = process.getuid;
        assert.ok(getuid);
        const owner = getuid();
        const lstat = fs.lstat.bind(fs);
        sinon
          .stub(fs, 'lstat')
          .callsFake(async (...args: Parameters<typeof fs.lstat>) => {
            const info = await lstat(...args);
            if (String(args[0]) === file) {
              Object.defineProperty(info, 'uid', {value: owner + 1});
            }
            return info;
          });
      }
      const before = await snapshot(state);
      await assert.rejects(
        readCatalog(
          {stateDir: state},
          f.prior.releaseId,
          await readManagedProfile(),
        ),
      );
      for (const apply of [false, true]) {
        await assert.rejects(
          installOmpBrowser({...f.options, apply}, f.dependencies),
        );
        assert.deepEqual(await snapshot(state), before);
      }
    } finally {
      sinon.restore();
      await f.cleanup();
    }
  });
}

test('catalog reader refuses an inode substituted between lstat and open', async () => {
  const f = await installerFixture();
  try {
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser({...f.options, apply: true}, f.dependencies);
    const {file} = await installedCatalog();
    const profile = await readManagedProfile();
    const open = fs.open.bind(fs);
    sinon
      .stub(fs, 'open')
      .callsFake(async (...args: Parameters<typeof fs.open>) => {
        const handle = await open(...args);
        if (String(args[0]) === file) {
          const stat = handle.stat.bind(handle);
          sinon.stub(handle, 'stat').callsFake(async () => {
            const info = await stat();
            Object.defineProperty(info, 'ino', {value: Number(info.ino) + 1});
            return info;
          });
        }
        return handle;
      });
    await assert.rejects(
      readCatalog({stateDir: state}, f.prior.releaseId, profile),
      {code: 'BROWSER_CATALOG_UNSAFE'},
    );
  } finally {
    sinon.restore();
    await f.cleanup();
  }
});

test('catalog publication does not overwrite a late symlink substitution', async () => {
  const f = await installerFixture();
  try {
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser({...f.options, apply: true}, f.dependencies);
    const {file} = await installedCatalog();
    await fs.writeFile(file, '');
    const external = path.join(f.root, 'foreign-catalog');
    await fs.writeFile(external, 'foreign sentinel', {mode: 0o600});
    const open = fs.open.bind(fs);
    sinon
      .stub(fs, 'open')
      .callsFake(async (...args: Parameters<typeof fs.open>) => {
        if (path.basename(String(args[0])).startsWith('.omp-tools-')) {
          await fs.rm(file);
          await fs.symlink(external, file);
        }
        return await open(...args);
      });
    await assert.rejects(
      installOmpBrowser({...f.options, apply: true}, f.dependencies),
    );
    assert.equal(await fs.readlink(file), external);
    assert.equal(await fs.readFile(external, 'utf8'), 'foreign sentinel');
    assert.equal(
      await fs.readlink(path.join(state, 'current')),
      `releases/${f.prior.releaseId}`,
    );
    assert.equal(f.links.length, 1);
  } finally {
    sinon.restore();
    await f.cleanup();
  }
});

test('catalog writer leaves an unowned temporary object untouched on exclusive-create failure', async () => {
  const f = await installerFixture();
  let collision: string | undefined;
  try {
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser({...f.options, apply: true}, f.dependencies);
    const {file} = await installedCatalog();
    await fs.writeFile(file, '');
    const external = path.join(f.root, 'unowned-temporary');
    await fs.writeFile(external, 'keep this', {mode: 0o600});
    const open = fs.open.bind(fs);
    sinon
      .stub(fs, 'open')
      .callsFake(async (...args: Parameters<typeof fs.open>) => {
        const target = String(args[0]);
        if (path.basename(target).startsWith('.omp-tools-')) {
          collision = target;
          await fs.symlink(external, target);
        }
        return await open(...args);
      });
    await assert.rejects(
      installOmpBrowser({...f.options, apply: true}, f.dependencies),
    );
    assert.ok(collision);
    assert.equal(await fs.readlink(collision), external);
    assert.equal(await fs.readFile(external, 'utf8'), 'keep this');
  } finally {
    sinon.restore();
    await f.cleanup();
  }
});

test('catalog public projection validates private capabilities and rejects unserializable schemas', () => {
  const schema = {type: 'object', properties: {}};
  const tools = [
    {
      name: 'get_server_version',
      inputSchema: schema,
      annotations: {readOnlyHint: true, category: 'private'},
    },
    {name: 'list_pages', inputSchema: schema},
    {name: 'new_page', inputSchema: schema},
    {
      name: 'tab_session',
      inputSchema: {
        type: 'object',
        properties: {
          action: {type: 'string', enum: ['info', 'bootstrap']},
          client: {type: 'string', const: 'omp'},
          conversationId: {type: 'string'},
        },
        required: ['action'],
        additionalProperties: false,
      },
      _meta: {secret: 'FIXTURE_RESUME_SECRET'},
    },
  ];
  const result = publicTools(tools);
  assert.deepEqual(Object.keys(result[0]).sort(), [
    'annotations',
    'description',
    'inputSchema',
    'name',
  ]);
  assert.deepEqual(result[0].annotations, {readOnlyHint: true});
  assert.doesNotMatch(
    JSON.stringify(result),
    /conversationId|FIXTURE_RESUME_SECRET|category/,
  );
  const session = tools.find(tool => tool.name === 'tab_session');
  assert.ok(session);
  for (const properties of [
    {
      ...session.inputSchema.properties,
      action: {type: 'string', enum: ['info', 'bootstrap', 'resume']},
    },
    {...session.inputSchema.properties, includeResumeToken: {type: 'boolean'}},
    {...session.inputSchema.properties, resumeToken: {type: 'string'}},
  ]) {
    assert.throws(
      () =>
        publicTools(
          tools.map(tool =>
            tool === session
              ? {...tool, inputSchema: {...session.inputSchema, properties}}
              : tool,
          ),
        ),
      {code: 'BROWSER_CATALOG_INVALID'},
    );
  }
  assert.throws(() => publicTools([...tools, tools[0]]));
  assert.throws(() =>
    publicTools(tools.filter(tool => tool.name !== 'list_pages')),
  );
  assert.throws(() =>
    publicTools(
      tools.map(tool =>
        tool.name === 'tab_session'
          ? {
              ...tool,
              inputSchema: {
                type: 'object',
                properties: {action: {enum: ['info']}},
              },
            }
          : tool,
      ),
    ),
  );
  assert.throws(() =>
    publicTools(
      tools.map(tool =>
        tool.name === 'new_page'
          ? {...tool, inputSchema: {...schema, custom: () => 'not JSON'}}
          : tool,
      ),
    ),
  );
});

for (const module of ['startup', 'cdp', 'recovery', 'system']) {
  test(`candidate missing ${module} startup module cannot activate`, async () => {
    const f = await installerFixture();
    const next = await installation('release', '1.17.0-y.1234567');
    try {
      await startupModules(next.plugin);
      const ownership = path.join(
        next.plugin,
        'server/out/Default/gen/src/ownership',
      );
      await fs.mkdir(ownership, {recursive: true});
      await fs.cp(
        path.join(workspace, 'src/ownership/session-state.mjs'),
        path.join(ownership, 'session-state.mjs'),
      );
      await fs.rm(
        path.join(
          next.plugin,
          `server/out/Default/gen/src/agentChrome/${module}.mjs`,
        ),
      );
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser({...f.options, apply: true}, f.dependencies);
      const links = f.links.length;
      await assert.rejects(
        installOmpBrowser(
          {pluginDir: next.plugin, apply: true},
          f.dependencies,
        ),
      );
      assert.equal(f.links.length, links);
      assert.equal((await f.store.readCurrent()).releaseId, f.prior.releaseId);
    } finally {
      await next.cleanup();
      await f.cleanup();
    }
  });
}

test('interrupted catalog publication preserves current, refuses another candidate and explicit apply recovers', async () => {
  const f = await installerFixture();
  const next = await installation('release', '1.17.0-y.1234567');
  const other = await installation('release', '1.18.0-y.1234567');
  try {
    const ownership = path.join(
      next.plugin,
      'server/out/Default/gen/src/ownership',
    );
    await startupModules(next.plugin);
    await fs.mkdir(ownership, {recursive: true});
    await fs.cp(
      path.join(workspace, 'src/ownership/session-state.mjs'),
      path.join(ownership, 'session-state.mjs'),
    );
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser({...f.options, apply: true}, f.dependencies);
    const old = await installedCatalog();
    const links = f.links.length;
    const rename = fs.rename.bind(fs);
    const broken = sinon
      .stub(fs, 'rename')
      .callsFake(async (source, destination) => {
        if (/omp-tools-[a-f0-9]{64}\.json$/.test(String(destination))) {
          throw new Error('Interrupted catalog write');
        }
        await rename(source, destination);
      });
    await assert.rejects(
      installOmpBrowser({pluginDir: next.plugin, apply: true}, f.dependencies),
    );
    assert.equal((await f.store.readCurrent()).releaseId, f.prior.releaseId);
    assert.equal(f.links.length, links);
    assert.equal(await fs.readFile(old.file, 'utf8'), old.bytes);
    const interrupted = await snapshot(state);
    await assert.rejects(
      installOmpBrowser({pluginDir: other.plugin, apply: true}, f.dependencies),
    );
    assert.deepEqual(await snapshot(state), interrupted);
    broken.restore();
    assert.equal(
      (
        await installOmpBrowser(
          {pluginDir: next.plugin, apply: true},
          f.dependencies,
        )
      ).status,
      'installed',
    );
    assert.equal(
      (await f.store.readCurrent()).pluginVersion,
      '1.17.0-y.1234567',
    );
    await installedCatalog();
  } finally {
    sinon.restore();
    await other.cleanup();
    await next.cleanup();
    await f.cleanup();
  }
});

for (const mode of [
  'catalog-private-missing',
  'catalog-bootstrap-missing',
  'catalog-duplicate',
  'catalog-runtime-mismatch',
  'session-resume',
  'session-token',
  'session-token-flag',
  'session-client',
  'browser-window',
  'legacy-video',
]) {
  test(`invalid package ${mode} fails before activation`, async () => {
    const f = await installerFixture();
    const next = await installation(mode, '1.17.0-y.1234567');
    const previousTrace = process.env.CDM_PROBE_TRACE;
    try {
      const ownership = path.join(
        next.plugin,
        'server/out/Default/gen/src/ownership',
      );
      await startupModules(next.plugin);
      await fs.mkdir(ownership, {recursive: true});
      await fs.cp(
        path.join(workspace, 'src/ownership/session-state.mjs'),
        path.join(ownership, 'session-state.mjs'),
      );
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser({...f.options, apply: true}, f.dependencies);
      const links = f.links.length;
      process.env.CDM_PROBE_TRACE = path.join(f.root, 'trace');
      await assert.rejects(
        installOmpBrowser(
          {pluginDir: next.plugin, apply: true},
          f.dependencies,
        ),
      );
      assert.equal((await f.store.readCurrent()).releaseId, f.prior.releaseId);
      assert.equal(f.links.length, links);
      const calls = (await fs.readFile(process.env.CDM_PROBE_TRACE, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      if (mode.startsWith('catalog-')) {
        assert.ok(
          calls.some(
            call => call.pid && call.extra === '--javascriptEvaluation=false',
          ),
        );
      }
      assert.ok(
        calls
          .filter(call => call.method === 'tools/call')
          .every(call => call.params.name === 'get_server_version'),
      );
    } finally {
      if (previousTrace === undefined) {
        delete process.env.CDM_PROBE_TRACE;
      } else {
        process.env.CDM_PROBE_TRACE = previousTrace;
      }
      await next.cleanup();
      await f.cleanup();
    }
  });
}

const noncanonicalArrayOptions = [
  ['blocked-urlPattern', 'https://one.invalid/*', 'https://two.invalid/*'],
  ['blockedUrl-pattern', 'https://one.invalid/*', 'https://two.invalid/*'],
  ['allowed-urlPattern', 'https://one.invalid/*', 'https://two.invalid/*'],
  ['allowedUrl-pattern', 'https://one.invalid/*', 'https://two.invalid/*'],
  ['filesystem-Root', '/tmp/one', '/tmp/two'],
].flatMap(([name, first, second]) => [
  [`--${name}`, first, second],
  [`--${name}=${first}`, second],
]);

for (const viaEnv of [false, true]) {
  test(`removed and managed-only forbidden options refuse before writes (${viaEnv ? 'extra' : 'argv'})`, async () => {
    const f = await installerFixture();
    try {
      const {installOmpBrowser} = await f.installer();
      for (const option of [
        '--workspace=/tmp/files',
        '--allowUnrestrictedPaths=false',
        '--allow-unrestricted-paths=0',
        '--experimentalToonFormat=false',
        '--experimentalDataFormat=gcf',
        '--experimentalMemory=false',
        '--memoryDebugging',
        '--memoryDebugging=true',
        '--memoryDebugging=false',
        '--memory-debugging=false',
        '--no-memory-debugging',
        '--config=false',
        '--tabOwnershipDir=0',
        '--tabOwnershipDir=false',
        '--config=0',
        '--filesystemRoot=/tmp/conflicting-root',
        '--experimentalScreencastFps=30',
        ...noncanonicalArrayOptions,
      ]) {
        const options = Array.isArray(option) ? option : [option];
        const baseArgs = Array.isArray(option)
          ? [
              f.route.args[0],
              '--browserUrl=http://127.0.0.1:9333',
              '--pageIdRouting',
            ]
          : f.route.args;
        const route = {
          ...f.route,
          args: [...baseArgs, ...(viaEnv ? [] : options)],
          env: {
            ...f.route.env,
            CDM_FILESYSTEM_ROOT: Array.isArray(option)
              ? ''
              : f.route.env.CDM_FILESYSTEM_ROOT,
            CDM_EXTRA_ARGS: `${f.route.env.CDM_EXTRA_ARGS}${viaEnv ? ` ${options.join(' ')}` : ''}`,
          },
        };
        await fs.writeFile(
          nativeConfig,
          JSON.stringify({mcpServers: {'chrome-devtools': route}}),
        );
        const before = await snapshot(state);
        const config = await fs.readFile(nativeConfig);
        for (const apply of [false, true]) {
          await assert.rejects(
            installOmpBrowser({...f.options, apply}, f.dependencies),
            {code: 'OMP_BROWSER_PROFILE_UNSUPPORTED'},
            options.join(' '),
          );
          assert.deepEqual(await snapshot(state), before);
          assert.deepEqual(await fs.readFile(nativeConfig), config);
          assert.deepEqual(f.links, []);
        }
      }
    } finally {
      await f.cleanup();
    }
  });
}

test('managed validation preserves canonical fps, dashed restrictions, zero timeout and literal profile identity', () => {
  const args = [
    '--browser-url=http://127.0.0.1:9333',
    '--page-id-routing',
    '--no-javascript-evaluation',
    '--bring-pages-to-front=false',
    '--performance-crux=false',
    '--usage-statistics=false',
    '--allowed-url-pattern=https://example.test/*',
    '--filesystem-root',
    '/tmp/explicit files',
    '/tmp/second',
    '--screencastFps=30',
    '--filesystemRoot=/tmp/third',
    '/tmp/fourth',
    '--category-experimentalWebmcp=false',
    '--category-experimentalThirdParty=true',
  ];
  const env = {
    CDM_EXTRA_ARGS: '--devtools-comments=false\u00a0--source-maps=false',
  };
  assert.deepEqual(validateLaunchOptions(args, env, 0), {
    args,
    env,
    timeout: 0,
  });
  const withoutFps = args.filter(arg => arg !== '--screencastFps=30');
  for (const fps of ['0', '-1', '1.5', '01', '1e1', '+1', '9007199254740992']) {
    assert.throws(
      () =>
        validateLaunchOptions(
          [...withoutFps, `--screencastFps=${fps}`],
          env,
          0,
        ),
      {code: 'BROWSER_PROFILE_UNSUPPORTED'},
      fps,
    );
  }
});

test('duplicate scalars within argv, within extra and across sources refuse before writes', async () => {
  const f = await installerFixture();
  try {
    const {installOmpBrowser} = await f.installer();
    for (const [name, first, last] of [
      ['browserUrl', 'http://127.0.0.1:1', 'http://127.0.0.1:2'],
      ['idleTimeout', '30m', '1s'],
      ['screencastFps', '30', '1'],
    ]) {
      for (const source of ['argv', 'extra', 'mixed']) {
        const args = [f.route.args[0], '--pageIdRouting'];
        if (name !== 'browserUrl') {
          args.push('--browserUrl=http://127.0.0.1:1');
        }
        const firstOption = `--${name}=${first}`;
        const lastOption = `--${name}=${last}`;
        if (source !== 'extra') {
          args.push(firstOption);
        }
        if (source === 'argv') {
          args.push(lastOption);
        }
        let extra = lastOption;
        if (source === 'argv') {
          extra = '';
        } else if (source === 'extra') {
          extra = `${firstOption} ${lastOption}`;
        }
        const env = {...f.route.env, CDM_EXTRA_ARGS: extra};
        assert.throws(() => validateLaunchOptions(args.slice(1), env), {
          code: 'BROWSER_PROFILE_UNSUPPORTED',
        });
        assert.throws(() => actorOptions({command: 'sh', args, env}), {
          code: 'BROWSER_PROFILE_UNSUPPORTED',
        });
        const route = {...f.route, args, env};
        await fs.writeFile(
          nativeConfig,
          JSON.stringify({mcpServers: {'chrome-devtools': route}}),
        );
        const before = await snapshot(state);
        const config = await fs.readFile(nativeConfig);
        for (const apply of [false, true]) {
          await assert.rejects(
            installOmpBrowser({...f.options, apply}, f.dependencies),
            {code: 'OMP_BROWSER_PROFILE_UNSUPPORTED'},
          );
          assert.deepEqual(await snapshot(state), before);
          assert.deepEqual(await fs.readFile(nativeConfig), config);
          assert.deepEqual(f.links, []);
        }
      }
    }
  } finally {
    await f.cleanup();
  }
});

test('managed roots reject ambiguous sources without discarding same-source roots', () => {
  const base = ['--browserUrl=http://127.0.0.1:1', '--pageIdRouting'];
  for (const env of [
    {CDM_FILESYSTEM_ROOT: '/tmp/environment'},
    {CDM_EXTRA_ARGS: '--filesystemRoot=/tmp/extra'},
    {
      CDM_FILESYSTEM_ROOT: '/tmp/environment',
      CDM_EXTRA_ARGS: '--filesystemRoot=/tmp/extra',
    },
  ]) {
    assert.throws(
      () => validateLaunchOptions([...base, '--filesystemRoot=/tmp/argv'], env),
      {code: 'BROWSER_PROFILE_UNSUPPORTED'},
    );
  }
  assert.throws(
    () =>
      validateLaunchOptions(base, {
        CDM_FILESYSTEM_ROOT: '/tmp/environment',
        CDM_EXTRA_ARGS: '--filesystemRoot=/tmp/extra',
      }),
    {code: 'BROWSER_PROFILE_UNSUPPORTED'},
  );
  const args = [
    ...base,
    '--filesystemRoot',
    '/tmp/one',
    '/tmp/two',
    '--filesystemRoot=/tmp/three',
  ];
  assert.deepEqual(validateLaunchOptions(args), {args, env: {}});
});

test('real launcher preserves literal roots and last extra options without an accidental temporary root', async () => {
  const f = await installation('release', undefined, 'out/Default/gen/src');
  try {
    const plugin = `${f.plugin} #%`;
    await fs.rename(f.plugin, plugin);
    f.plugin = plugin;
    await fs.cp(
      path.join(workspace, 'plugins/chrome-devtools/bin/run.sh'),
      path.join(f.plugin, 'bin/run.sh'),
    );
    await fs.writeFile(
      path.join(
        f.plugin,
        'server/out/Default/gen/src/bin/chrome-devtools-mcp.js',
      ),
      'console.log(JSON.stringify({args: process.argv.slice(2), discovery: process.env.CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY}));',
    );
    const base = ['--browserUrl=http://127.0.0.1:1', '--pageIdRouting'];
    const root = path.join(f.root, 'explicit files');
    const injection = path.join(f.root, 'must-not-exist');
    for (const entry of [
      {
        args: ['--filesystemRoot', root],
        env: {},
        roots: ['--filesystemRoot', root],
      },
      {
        args: [`--filesystemRoot=${root}`],
        env: {},
        roots: [`--filesystemRoot=${root}`],
      },
      {
        args: [
          '--filesystemRoot',
          root,
          '/tmp/second',
          '--filesystemRoot=/tmp/third',
        ],
        env: {},
        roots: [
          '--filesystemRoot',
          root,
          '/tmp/second',
          '--filesystemRoot=/tmp/third',
        ],
      },
      {
        args: [],
        env: {CDM_FILESYSTEM_ROOT: root},
        prefix: ['--filesystemRoot', root],
        roots: [],
      },
      {
        args: [],
        env: {
          CDM_EXTRA_ARGS:
            '--filesystem-root=/tmp/extra\u00a0--bringPagesToFront=false',
        },
        roots: ['--filesystem-root=/tmp/extra', '--bringPagesToFront=false'],
      },
      {
        args: [],
        env: {
          CDM_EXTRA_ARGS:
            '--filesystemRoot=/tmp/one /tmp/two --filesystem-root /tmp/three',
        },
        roots: [
          '--filesystemRoot=/tmp/one',
          '/tmp/two',
          '--filesystem-root',
          '/tmp/three',
        ],
      },
      {
        args: [],
        env: {},
        prefix: [
          '--filesystemRoot',
          path.join(f.root, `omp-browser-${process.getuid?.()}`),
        ],
        roots: [],
      },
      {
        args: [],
        env: {CDM_FILESYSTEM_ROOT: '/tmp/literal $HOME * --config=false'},
        prefix: ['--filesystemRoot', '/tmp/literal $HOME * --config=false'],
        roots: [],
      },
    ]) {
      const result = childProcess.spawnSync(
        'sh',
        [path.join(f.plugin, 'bin/run.sh'), ...base, ...entry.args],
        {
          env: {
            PATH: process.env.PATH,
            HOME: f.root,
            TMPDIR: f.root,
            CDM_EXTRA_ARGS: '',
            ...entry.env,
          },
          encoding: 'utf8',
          timeout: 5000,
        },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        args: [...(entry.prefix ?? []), ...base, ...entry.roots],
        discovery: '1',
      });
    }
    for (const entry of [
      {
        args: ['--filesystemRoot=/tmp/argv'],
        env: {CDM_FILESYSTEM_ROOT: '/tmp/env'},
      },
      {
        args: ['--filesystemRoot=/tmp/argv'],
        env: {CDM_EXTRA_ARGS: '--filesystemRoot=/tmp/extra'},
      },
      {args: [], env: {CDM_EXTRA_ARGS: '--workspace=/tmp/old'}},
      {args: ['--allowUnrestrictedPaths=false'], env: {}},
      {args: ['--memoryDebugging=true'], env: {}},
      {args: [], env: {CDM_EXTRA_ARGS: '--memory-debugging=false'}},
      {args: [], env: {CDM_EXTRA_ARGS: '--tabOwnershipDir=0'}},
      {args: ['--config=false'], env: {}},
      {args: ['--idleTimeout=30m', '--idleTimeout=1s'], env: {}},
      {args: [], env: {CDM_EXTRA_ARGS: '--screencastFps=30 --screencastFps=1'}},
      {args: [], env: {CDM_EXTRA_ARGS: '--browserUrl=http://127.0.0.1:2'}},
      {args: [], env: {CDM_EXTRA_ARGS: `$(touch ${injection})`}},
      ...noncanonicalArrayOptions.flatMap(args => [
        {args, env: {}},
        {args: [], env: {CDM_EXTRA_ARGS: args.join(' ')}},
      ]),
    ]) {
      const result = childProcess.spawnSync(
        'sh',
        [path.join(f.plugin, 'bin/run.sh'), ...base, ...entry.args],
        {
          env: {
            PATH: process.env.PATH,
            HOME: f.root,
            TMPDIR: f.root,
            CDM_EXTRA_ARGS: '',
            ...entry.env,
          },
          encoding: 'utf8',
          timeout: 5000,
        },
      );
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, '');
      assert.doesNotMatch(
        result.stderr,
        /\/tmp\/old|\/tmp\/argv|must-not-exist/,
      );
    }
    await assert.rejects(fs.lstat(injection), {code: 'ENOENT'});
  } finally {
    await f.cleanup();
  }
});

for (const rootSource of ['default', 'environment']) {
  test(`real launcher preserves split restrictions with ${rootSource} root`, async () => {
    const f = await installation('release', undefined, 'out/Default/gen/src');
    try {
      await fs.cp(
        path.join(workspace, 'plugins/chrome-devtools/bin/run.sh'),
        path.join(f.plugin, 'bin/run.sh'),
      );
      await fs.writeFile(
        path.join(
          f.plugin,
          'server/out/Default/gen/src/bin/chrome-devtools-mcp.js',
        ),
        [
          `import yargs from ${JSON.stringify(pathToFileURL(path.join(workspace, 'node_modules/yargs/index.mjs')).href)};`,
          'const options = yargs(process.argv.slice(2))',
          "  .parserConfiguration({'strip-aliased': true, 'strip-dashed': true, 'dot-notation': false})",
          '  .options({',
          "    browserUrl: {type: 'string'}, pageIdRouting: {type: 'boolean'},",
          "    filesystemRoot: {type: 'array', string: true},",
          "    javascriptEvaluation: {type: 'boolean', default: true},",
          "    bringPagesToFront: {type: 'boolean', default: true},",
          "    performanceCrux: {type: 'boolean', default: true},",
          "    usageStatistics: {type: 'boolean', default: true},",
          "    fileNavigations: {type: 'boolean', default: true},",
          "    experimentalStructuredContent: {type: 'boolean', default: false},",
          "    devtoolsComments: {type: 'boolean', default: true},",
          "    sourceMaps: {type: 'boolean', default: true},",
          "    idleTimeout: {type: 'string'}, screencastFps: {type: 'number'},",
          "    allowedUrlPattern: {type: 'array', string: true},",
          "    blockedUrlPattern: {type: 'array', string: true},",
          "    categoryExperimentalThirdParty: {type: 'boolean'},",
          "    categoryExperimentalWebmcp: {type: 'boolean'},",
          '  })',
          '  .exitProcess(false).fail(false).parseSync();',
          'console.log(JSON.stringify(options));',
        ].join('\n'),
      );
      const root =
        rootSource === 'environment'
          ? path.join(f.root, 'explicit files')
          : path.join(f.root, `omp-browser-${process.getuid?.()}`);
      for (const [name, spellings, values] of [
        [
          'blockedUrlPattern',
          ['blockedUrlPattern', 'blocked-url-pattern'],
          ['https://one.invalid/*', 'https://two.invalid/*'],
        ],
        [
          'allowedUrlPattern',
          ['allowedUrlPattern', 'allowed-url-pattern'],
          ['https://one.invalid/*', 'https://two.invalid/*'],
        ],
        [
          'filesystemRoot',
          ['filesystemRoot', 'filesystem-root'],
          ['/tmp/one', '/tmp/two'],
        ],
      ] as const) {
        if (name === 'filesystemRoot' && rootSource === 'environment') {
          continue;
        }
        for (const spelling of spellings) {
          for (const equals of [false, true]) {
            for (const source of ['argv', 'extra']) {
              const options = equals
                ? [`--${spelling}=${values[0]}`, values[1]]
                : [`--${spelling}`, ...values];
              const args = [
                '--browserUrl=http://127.0.0.1:1',
                '--pageIdRouting',
                ...(source === 'argv' ? options : []),
              ];
              const env = {
                CDM_EXTRA_ARGS: [
                  ...(source === 'extra' ? options : []),
                  '--category-experimentalThirdParty=false',
                  '--category-experimentalWebmcp=true',
                ].join(' '),
                CDM_FILESYSTEM_ROOT: rootSource === 'environment' ? root : '',
              };
              assert.deepEqual(validateLaunchOptions(args, env, 0), {
                args,
                env,
                timeout: 0,
              });
              const result = childProcess.spawnSync(
                'sh',
                [path.join(f.plugin, 'bin/run.sh'), ...args],
                {
                  env: {
                    PATH: process.env.PATH,
                    HOME: f.root,
                    TMPDIR: f.root,
                    ...env,
                  },
                  encoding: 'utf8',
                  timeout: 5000,
                },
              );
              assert.equal(result.status, 0, result.stderr);
              const parsed = JSON.parse(result.stdout);
              assert.deepEqual(Reflect.get(parsed, name), values);
              assert.deepEqual(
                parsed.filesystemRoot,
                name === 'filesystemRoot' ? values : [root],
              );
              assert.deepEqual(parsed._, []);
              assert.equal(parsed.categoryExperimentalThirdParty, false);
              assert.equal(parsed.categoryExperimentalWebmcp, true);
            }
          }
        }
      }
      for (const entry of [
        {name: 'javascriptEvaluation', extra: 'false', value: false},
        {name: 'bringPagesToFront', extra: 'false', value: false},
        {name: 'performanceCrux', extra: 'false', value: false},
        {name: 'usageStatistics', extra: 'false', value: false},
        {name: 'fileNavigations', extra: 'false', value: false},
        {name: 'experimentalStructuredContent', extra: 'false', value: false},
        {name: 'devtoolsComments', extra: 'false', value: false},
        {name: 'sourceMaps', extra: 'false', value: false},
        {
          name: 'browserUrl',
          extra: 'http://127.0.0.1:1',
          value: 'http://127.0.0.1:1',
        },
        {name: 'idleTimeout', extra: '30m', value: '30m'},
        {name: 'screencastFps', extra: '30', value: 30},
        {
          name: 'allowedUrlPattern',
          extra: 'https://example.test/* https://other.test/*',
          value: ['https://example.test/*', 'https://other.test/*'],
        },
      ]) {
        const args = ['--pageIdRouting'];
        if (entry.name !== 'browserUrl') {
          args.push('--browserUrl=http://127.0.0.1:1');
        }
        args.push(`--${entry.name}`);
        const env = {
          CDM_EXTRA_ARGS: entry.extra,
          CDM_FILESYSTEM_ROOT: rootSource === 'environment' ? root : '',
        };
        validateLaunchOptions(args, env);
        const result = childProcess.spawnSync(
          'sh',
          [path.join(f.plugin, 'bin/run.sh'), ...args],
          {
            env: {PATH: process.env.PATH, HOME: f.root, TMPDIR: f.root, ...env},
            encoding: 'utf8',
            timeout: 5000,
          },
        );
        assert.equal(result.status, 0, result.stderr);
        const parsed = JSON.parse(result.stdout);
        assert.deepEqual(
          Reflect.get(parsed, entry.name),
          entry.value,
          entry.name,
        );
        assert.deepEqual(parsed.filesystemRoot, [root], entry.name);
        assert.equal(parsed.pageIdRouting, true);
        assert.deepEqual(parsed._, []);
      }
    } finally {
      await f.cleanup();
    }
  });
}

for (const [args, extra, structured, background, added] of [
  [[], '', true, false, true],
  [
    [],
    '--javascriptEvaluation=false --bringPagesToFront=false',
    true,
    true,
    true,
  ],
  [['--experimentalStructuredContent=false'], '', false, false, false],
  [['--experimentalStructuredContent', 'false'], '', false, false, false],
  [['--javascriptEvaluation'], 'false', true, false, true],
  [
    ['--experimentalStructuredContent=false'],
    '--experimentalStructuredContent=true --bringPagesToFront=true',
    true,
    false,
    false,
  ],
  [
    ['--experimentalStructuredContent=true'],
    '--experimentalStructuredContent=false --bringPagesToFront=false',
    false,
    true,
    false,
  ],
  [
    ['--experimental-structured-content=true'],
    '--experimental-structured-content=false\u00a0--bring-pages-to-front=false',
    false,
    true,
    false,
  ],
] as const) {
  test(`actor options respect explicit output and last extra-args value (${JSON.stringify([args, extra])})`, async () => {
    const profile = {
      command: 'sh',
      args: [
        '/managed/run.sh',
        '--browserUrl',
        'http://127.0.0.1:1',
        '--pageIdRouting',
        ...args,
      ],
      env: {CDM_EXTRA_ARGS: extra},
    };
    const before = JSON.stringify(profile);
    const options = actorOptions(profile);
    const indexProfile = {args: profile.args.slice(1), env: profile.env};
    assert.equal(
      catalogKey(`release-${'a'.repeat(64)}`, profile),
      catalogKey(`release-${'a'.repeat(64)}`, indexProfile),
    );
    assert.equal(options.structured, structured);
    assert.equal(options.background, background);
    assert.equal(JSON.stringify(profile), before);
    assert.deepEqual(
      options.config.args,
      added
        ? [
            profile.args[0],
            '--experimentalStructuredContent=true',
            ...profile.args.slice(1),
          ]
        : profile.args,
    );
  });
}

test('prunes only after verified native link and preserves the previous release and private data', async () => {
  const f = await retentionFixture();
  const processes = sinon
    .stub(childProcess, 'execFile')
    .yields(null, `${process.pid} node installer-fixture\n`, '');
  try {
    const profile = path.join(state, 'omp-browser.json');
    const sessions = path.join(state, 'client-sessions', 'control.json');
    await fs.mkdir(path.dirname(sessions), {recursive: true, mode: 0o700});
    await fs.writeFile(sessions, 'private-session-control\n', {mode: 0o600});
    const protectedFiles = [profile, sessions, path.join(state, 'run.sh')];
    const before = await Promise.all(
      protectedFiles.map(file => fs.readFile(file)),
    );
    const previous = await snapshot(f.b.directory);
    const result = await f.installOmpBrowser(f.options, {
      async link(target: string) {
        await f.store.readRelease(f.a.releaseId);
        await f.dependencies.link(target);
      },
    });
    assert.equal(result.status, 'installed');
    const c = await f.store.readCurrent();
    assert.deepEqual(
      (await fs.readdir(path.join(state, 'releases'))).sort(),
      [f.b.releaseId, c.releaseId].sort(),
    );
    assert.deepEqual(
      (await fs.readdir(path.join(state, '.records'))).sort(),
      [f.b.releaseId + '.json', c.releaseId + '.json'].sort(),
    );
    assert.deepEqual(await snapshot(f.b.directory), previous);
    assert.deepEqual(
      await Promise.all(protectedFiles.map(file => fs.readFile(file))),
      before,
    );
    for (const apply of [false, true]) {
      await assert.rejects(
        f.installOmpBrowser({pluginDir: f.b.directory, apply}, f.dependencies),
      );
    }
    await f.store.readRelease(c.releaseId);
    assert.equal((await f.store.readCurrent()).releaseId, c.releaseId);
    assert.deepEqual(await snapshot(f.b.directory), previous);
    assert.deepEqual(
      await Promise.all(protectedFiles.map(file => fs.readFile(file))),
      before,
    );
  } finally {
    processes.restore();
    await f.cleanup();
  }
});

test('preview and unchanged retain a busy third release without state changes', async () => {
  const f = await retentionFixture();
  try {
    const processes = sinon
      .stub(childProcess, 'execFile')
      .yields(null, `${process.pid} chrome-devtools-mcp\n`, '');
    try {
      await f.installOmpBrowser(f.options, f.dependencies);
    } finally {
      processes.restore();
    }
    await f.store.readRelease(f.a.releaseId);
    const before = await snapshot(state);
    assert.equal(
      (
        await f.installOmpBrowser(
          {pluginDir: f.options.pluginDir},
          f.dependencies,
        )
      ).status,
      'planned',
    );
    assert.deepEqual(await snapshot(state), before);
    assert.equal(
      (await f.installOmpBrowser(f.options, f.dependencies)).status,
      'unchanged',
    );
    assert.deepEqual(await snapshot(state), before);
  } finally {
    await f.cleanup();
  }
});

test('missing current cannot turn retained releases into a fresh installation', async () => {
  const f = await retentionFixture();
  try {
    await fs.unlink(path.join(state, 'current'));
    const before = await snapshot(state);
    await assert.rejects(
      f.installOmpBrowser(
        {pluginDir: f.b.directory, apply: true},
        f.dependencies,
      ),
    );
    assert.deepEqual(await snapshot(state), before);
  } finally {
    await f.cleanup();
  }
});

for (const confirmation of [
  'missing link',
  'missing registration',
  'wrong registration',
]) {
  test(`does not prune without verified native ${confirmation}`, async () => {
    const f = await retentionFixture();
    try {
      await assert.rejects(
        f.installOmpBrowser(f.options, {
          async link(target: string) {
            await f.dependencies.link(target);
            if (confirmation === 'missing link') {
              await fs.unlink(pluginLink);
            } else {
              const file = getPluginsLockfile();
              const config = JSON.parse(await fs.readFile(file, 'utf8'));
              if (confirmation === 'missing registration') {
                delete config.plugins['@yarikmix/omp-agent-browser'];
              } else {
                config.plugins['@yarikmix/omp-agent-browser'].version = 'wrong';
              }
              await fs.writeFile(file, JSON.stringify(config));
            }
          },
        }),
      );
      await f.store.readRelease(f.a.releaseId);
      await f.store.readRelease(f.b.releaseId);
    } finally {
      await f.cleanup();
    }
  });
}

for (const outcome of ['error', 'busy']) {
  test(`cleanup ${outcome} preserves successful installation and releases the lock with safe diagnostics`, async () => {
    const f = await retentionFixture();
    const prune = ReleaseStore.prototype.prune;
    const write = process.stderr.write;
    let stderr = '';
    try {
      ReleaseStore.prototype.prune = async function (
        current: string,
        previous: string,
      ) {
        await this.readRelease(current);
        await this.readRelease(previous);
        assert.equal(previous, f.b.releaseId);
        await fs.lstat(path.join(state, 'update.lock'));
        if (outcome === 'error') {
          throw new Error('ENV_BAIT_SECRET private-process argv');
        }
        return [f.a.releaseId];
      };
      process.stderr.write = ((chunk: string) => {
        stderr += chunk;
        return true;
      }) as typeof process.stderr.write;
      const result = await f.installOmpBrowser(f.options, f.dependencies);
      assert.equal(result.status, 'installed');
      await f.store.readRelease(f.a.releaseId);
      await f.store.readRelease(f.b.releaseId);
      await f.store.readCurrent();
      assert.match(
        stderr,
        outcome === 'error'
          ? /OMP_BROWSER_CLEANUP_DEFERRED/
          : /OMP_BROWSER_CLEANUP_BUSY/,
      );
      assert.doesNotMatch(stderr, /ENV_BAIT_SECRET|private-process|argv|9333/);
      assert.doesNotMatch(
        stderr,
        outcome === 'error'
          ? /OMP_BROWSER_CLEANUP_BUSY/
          : /OMP_BROWSER_CLEANUP_DEFERRED/,
      );
      await assert.rejects(fs.lstat(path.join(state, 'update.lock')), {
        code: 'ENOENT',
      });
    } finally {
      ReleaseStore.prototype.prune = prune;
      process.stderr.write = write;
      await f.cleanup();
    }
  });
}

test('CLI no-write preview works using native OMP only and does not print private launch settings', async () => {
  const f = await installerFixture();
  try {
    const beforeState = await snapshot(state);
    const beforeAgent = await snapshot(path.dirname(nativeConfig));
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-install',
        '--no-env-file',
        cli,
        '--plugin-dir',
        f.plugin,
        '--profile',
        nativeConfig,
      ],
      {cwd: workspace, env: process.env, stdout: 'pipe', stderr: 'pipe'},
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    assert.equal(
      code,
      0,
      'new OMP-only preview must succeed through its real CLI',
    );
    assert.match(stdout, /planned/);
    assert.doesNotMatch(
      stdout + stderr,
      /private\.example|9333|javascriptEvaluation|CDM_FILESYSTEM_ROOT|unrelated-fixture/,
    );
    assert.deepEqual(await snapshot(state), beforeState);
    assert.deepEqual(await snapshot(path.dirname(nativeConfig)), beforeAgent);
    assert.equal(f.links.length, 0);
    await assert.rejects(fs.lstat(path.join(process.env.HOME, '.codex')), {
      code: 'ENOENT',
    });
    await assert.rejects(fs.lstat(path.join(process.env.HOME, '.claude')), {
      code: 'ENOENT',
    });
  } finally {
    await f.cleanup();
  }
});

for (const damage of [
  'missing-catalog',
  'missing-scenario',
  'missing-launch-options',
  'symlink-catalog',
  'symlink-scenario',
  'symlink-launch-options',
  'browser-api',
  'missing-browser-api',
  'scenario-version',
  'unstamped-scenario',
  'scenario-tool',
  'scenario-namespace',
]) {
  test(`new release requires runtime modules and rejects ${damage} without changing current`, async () => {
    const f = await installerFixture();
    const next = await installation('release', '1.17.0-y.1234567');
    try {
      const helper = path.join(
        next.plugin,
        'server/out/Default/gen/src/ownership/session-state.mjs',
      );
      await fs.mkdir(path.dirname(helper), {recursive: true});
      await fs.cp(
        path.join(workspace, 'src/ownership/session-state.mjs'),
        helper,
      );
      await startupModules(next.plugin);
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser({...f.options, apply: true}, f.dependencies);
      assert.equal(
        (await installOmpBrowser({pluginDir: next.plugin}, f.dependencies))
          .status,
        'planned',
      );
      const manifestFile = path.join(next.plugin, 'omp/package.json');
      if (damage.includes('browser-api')) {
        const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
        if (damage === 'missing-browser-api') {
          delete manifest.browserApi;
        } else {
          manifest.browserApi = 1;
        }
        await fs.writeFile(manifestFile, JSON.stringify(manifest));
      } else if (damage === 'scenario-version') {
        const file = path.join(next.plugin, 'omp/scenario.mjs');
        await fs.writeFile(
          file,
          (await fs.readFile(file, 'utf8')).replaceAll(
            '1.17.0-y.1234567',
            '1.17.0-y.7654321',
          ),
        );
      } else if (damage === 'unstamped-scenario') {
        await fs.cp(
          path.join(workspace, 'omp/scenario.mjs'),
          path.join(next.plugin, 'omp/scenario.mjs'),
        );
      } else if (
        damage === 'scenario-tool' ||
        damage === 'scenario-namespace'
      ) {
        const file = path.join(next.plugin, 'omp/scenario.mjs');
        const source = await fs.readFile(file, 'utf8');
        await fs.writeFile(
          file,
          damage === 'scenario-tool'
            ? source.replace('mcp__chrome_devtools_click', 'mcp__other_click')
            : source.replace('"name":"chrome_devtools"', '"name":"other"'),
        );
      } else {
        const file = path.join(
          next.plugin,
          'omp',
          `${damage.slice(damage.indexOf('-') + 1)}.mjs`,
        );
        const bytes = await fs.readFile(file);
        await fs.rm(file);
        if (damage.startsWith('symlink')) {
          const samePackage = path.join(next.plugin, 'omp/linked.mjs');
          await fs.writeFile(samePackage, bytes);
          await fs.symlink('linked.mjs', file);
        }
      }
      const before = await snapshot(state);
      const nativeBefore = await snapshot(path.dirname(nativeConfig));
      const child = Bun.spawn(
        [
          process.execPath,
          '--no-install',
          '--no-env-file',
          cli,
          '--plugin-dir',
          next.plugin,
          '--apply',
        ],
        {cwd: f.root, env: process.env, stdout: 'pipe', stderr: 'pipe'},
      );
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      assert.equal(status !== 0, true, stdout + stderr);
      assert.equal((await f.store.readCurrent())?.releaseId, f.prior.releaseId);
      assert.deepEqual(await snapshot(state), before);
      assert.deepEqual(
        await snapshot(path.dirname(nativeConfig)),
        nativeBefore,
      );
    } finally {
      await next.cleanup();
      await f.cleanup();
    }
  });
}

for (const invalid of ['version', 'external entrypoint', 'external journal']) {
  test(`installer rejects ${invalid} before changing current or native config`, async () => {
    const f = await installerFixture();
    try {
      if (invalid === 'version') {
        const file = path.join(f.plugin, 'server/package.json');
        const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
        manifest.version = '1.14.0';
        await fs.writeFile(file, JSON.stringify(manifest));
      } else if (invalid === 'external entrypoint') {
        const entry = path.join(
          f.plugin,
          'server/out/Default/gen/src/bin/chrome-devtools-mcp.js',
        );
        const external = path.join(f.root, 'external-server.mjs');
        await fs.rename(entry, external);
        await fs.symlink(external, entry);
      } else {
        const external = path.join(f.root, 'external-transaction');
        await fs.mkdir(external, {mode: 0o700});
        await fs.symlink(external, path.join(state, 'transactions'));
      }
      const before = await snapshot(state);
      const nativeBefore = await snapshot(path.dirname(nativeConfig));
      const {installOmpBrowser} = await f.installer();
      for (const apply of [false, true]) {
        await assert.rejects(
          installOmpBrowser({...f.options, apply}, f.dependencies),
        );
        assert.deepEqual(await snapshot(state), before);
        assert.deepEqual(
          await snapshot(path.dirname(nativeConfig)),
          nativeBefore,
        );
      }
    } finally {
      await f.cleanup();
    }
  });
}

test('new packages cannot register a legacy skill', async () => {
  const f = await installerFixture();
  try {
    const file = path.join(f.plugin, 'omp/package.json');
    const manifest = JSON.parse(await fs.readFile(file, 'utf8'));
    manifest.omp.skills = ['../server/skills/agent-browser'];
    await fs.writeFile(file, JSON.stringify(manifest));
    const {installOmpBrowser} = await f.installer();
    const before = await snapshot(state);
    for (const apply of [false, true]) {
      await assert.rejects(
        installOmpBrowser({...f.options, apply}, f.dependencies),
      );
      assert.deepEqual(await snapshot(state), before);
    }
  } finally {
    await f.cleanup();
  }
});

for (const unsafe of ['public', 'symlink', 'hardlink']) {
  test(`managed ${unsafe} profile blocks installation without writes`, async () => {
    const f = await installerFixture();
    try {
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser({...f.options, apply: true}, f.dependencies);
      const file = path.join(state, 'omp-browser.json');
      const external = path.join(f.root, 'external-profile');
      if (unsafe === 'public') {
        await fs.chmod(file, 0o644);
      } else if (unsafe === 'symlink') {
        await fs.rename(file, external);
        await fs.symlink(external, file);
      } else {
        await fs.link(file, external);
      }
      const before = await snapshot(state);
      const config = await fs.readFile(nativeConfig);
      for (const apply of [false, true]) {
        await assert.rejects(
          installOmpBrowser({...f.options, apply}, f.dependencies),
        );
        assert.deepEqual(await snapshot(state), before);
        assert.deepEqual(await fs.readFile(nativeConfig), config);
      }
    } finally {
      await f.cleanup();
    }
  });
}

for (const mode of [0o640, 0o644]) {
  test(`explicit profile with public mode ${mode.toString(8)} is rejected without writes`, async () => {
    const f = await installerFixture();
    try {
      const file = path.join(f.root, 'profile.json');
      await fs.writeFile(
        file,
        JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
        {mode},
      );
      await fs.chmod(file, mode);
      const before = await snapshot(state);
      const {installOmpBrowser} = await f.installer();
      for (const apply of [false, true]) {
        await assert.rejects(
          installOmpBrowser(
            {...f.options, profile: file, apply},
            f.dependencies,
          ),
        );
        assert.deepEqual(await snapshot(state), before);
      }
    } finally {
      await f.cleanup();
    }
  });
}

for (const entry of [
  'transactions',
  'legacy-recovery',
  'legacy-marker',
  'unknown',
]) {
  test(`refuses unknown ${entry} in the new store without inspecting it`, async () => {
    const f = await installerFixture();
    try {
      const external = path.join(f.root, 'private-sentinel');
      await fs.writeFile(external, 'DO_NOT_READ');
      if (entry === 'legacy-marker') {
        await fs.writeFile(
          path.join(state, '.release-store.json'),
          '{"format":"chrome-devtools-release-store","version":1}\n',
        );
      } else {
        await fs.symlink(external, path.join(state, entry));
      }
      const before = await snapshot(state);
      const {installOmpBrowser} = await f.installer();
      for (const apply of [false, true]) {
        await assert.rejects(
          installOmpBrowser({...f.options, apply}, f.dependencies),
        );
        assert.deepEqual(await snapshot(state), before);
      }
      assert.equal(f.links.length, 0);
    } finally {
      await f.cleanup();
    }
  });
}

test('apply preserves the explicit policy and disabled generic config, links current/omp and is idempotent', async () => {
  const f = await installerFixture();
  try {
    const {installOmpBrowser} = await f.installer();
    const result = await installOmpBrowser(
      {...f.options, apply: true},
      f.dependencies,
    );
    assert.equal(result.status, 'installed');
    assert.deepEqual(f.links, [path.join(state, 'current/omp')]);
    const profile = JSON.parse(
      await fs.readFile(path.join(state, 'omp-browser.json'), 'utf8'),
    );
    assert.deepEqual(profile.args, f.route.args.slice(1));
    assert.ok(profile.args.includes('--categoryExperimentalThirdParty=true'));
    assert.deepEqual(profile.env, f.route.env);
    assert.equal(
      (await fs.stat(path.join(state, 'omp-browser.json'))).mode & 0o777,
      0o600,
    );
    const config = JSON.parse(await fs.readFile(nativeConfig, 'utf8'));
    assert.deepEqual(config.mcpServers.unrelated, {
      command: 'unrelated-fixture',
      args: [],
    });
    assert.deepEqual(config.mcpServers['chrome-devtools'].args, f.route.args);
    assert.equal(
      await fs.readlink(pluginLink),
      path.join(state, 'current/omp'),
    );
    await assert.rejects(fs.lstat(ompSkillPath), {code: 'ENOENT'});
    const again = await installOmpBrowser(
      {...f.options, apply: true},
      f.dependencies,
    );
    assert.equal(again.status, 'unchanged');
    assert.equal(f.links.length, 1);
    await f.store.readCurrent();
  } finally {
    await f.cleanup();
  }
});

test('WebMCP opt-in survives managed reapply and rejects an incompatible rollback before activation', async () => {
  const f = await retentionFixture(false);
  try {
    const {installOmpBrowser} = f;
    const opts = {pluginDir: f.b.directory, enableWebMcp: true};
    assert.equal(
      (await installOmpBrowser(opts, f.dependencies)).status,
      'planned',
    );
    assert.deepEqual(
      (await readManagedProfile()).args.slice(1),
      f.route.args.slice(1),
    );
    await installOmpBrowser({...opts, apply: true}, f.dependencies);
    const profile = await readManagedProfile();
    assert.deepEqual(profile.args, [
      path.join(state, 'run.sh'),
      '--categoryExperimentalWebmcp=true',
      ...f.route.args.slice(1),
    ]);
    assert.deepEqual(profile.env, f.route.env);
    assert.equal(
      (
        await installOmpBrowser(
          {pluginDir: f.b.directory, apply: true},
          f.dependencies,
        )
      ).status,
      'unchanged',
    );
    for (const apply of [false, true]) {
      await assert.rejects(
        installOmpBrowser({pluginDir: f.a.directory, apply}, f.dependencies),
        {code: 'OMP_BROWSER_PROFILE_UNSUPPORTED'},
      );
      assert.equal((await f.store.readCurrent())?.releaseId, f.b.releaseId);
    }
  } finally {
    await f.cleanup();
  }
});

test('WebMCP opt-in preserves an option split between argv and extra args', async () => {
  const f = await installerFixture();
  try {
    f.route.args.push(
      '--experimentalStructuredContent=true',
      '--javascriptEvaluation',
    );
    f.route.env.CDM_EXTRA_ARGS = 'false';
    await fs.writeFile(
      nativeConfig,
      JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
    );
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser(
      {...f.options, apply: true, enableWebMcp: true},
      f.dependencies,
    );
    const managed = await readManagedProfile();
    assert.equal(managed.args.at(-1), '--javascriptEvaluation');
    assert.equal(managed.env.CDM_EXTRA_ARGS, 'false');
  } finally {
    await f.cleanup();
  }
});

for (const flag of [
  '--categoryExperimentalWebmcp false',
  '--category-experimentalWebmcp=false',
  '--no-category-experimental-webmcp',
]) {
  test(`installer opt-in cannot override a WebMCP opt-out in extra arguments: ${flag}`, async () => {
    const f = await installerFixture();
    try {
      f.route.env.CDM_EXTRA_ARGS += ` ${flag}`;
      await fs.writeFile(
        nativeConfig,
        JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
      );
      const {installOmpBrowser} = await f.installer();
      await assert.rejects(
        installOmpBrowser({...f.options, enableWebMcp: true}, f.dependencies),
        {code: 'OMP_BROWSER_PROFILE_UNSUPPORTED'},
      );
    } finally {
      await f.cleanup();
    }
  });
}

async function thirdPartyFixture() {
  const f = await installerFixture(12000);
  f.route.args = f.route.args.filter(
    arg => arg !== '--categoryExperimentalThirdParty=true',
  );
  const saveRoute = () =>
    fs.writeFile(
      nativeConfig,
      JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
    );
  await saveRoute();
  const trace = path.join(f.root, 'third-party-trace');
  const previousTrace = process.env.CDM_PROBE_TRACE;
  process.env.CDM_PROBE_TRACE = trace;
  return {
    ...f,
    trace,
    saveRoute,
    async cleanup() {
      if (previousTrace === undefined) {
        delete process.env.CDM_PROBE_TRACE;
      } else {
        process.env.CDM_PROBE_TRACE = previousTrace;
      }
      await f.cleanup();
    },
  };
}

async function assertThirdPartyCatalog(releaseId: string) {
  const tools = await readCatalog(
    {stateDir: state},
    releaseId,
    await readManagedProfile(),
  );
  for (const name of ['list_3p_developer_tools', 'execute_3p_developer_tool']) {
    assert.ok(
      tools.some((tool: {name: string}) => tool.name === name),
      name,
    );
  }
  return tools;
}

test('third-party opt-in updates an existing profile and survives upgrades', async () => {
  const f = await thirdPartyFixture();
  const next = await installation('release', '1.17.0-y.1234567');
  try {
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser({...f.options, apply: true}, f.dependencies);
    const original = await readManagedProfile();
    const before = await snapshot(state);
    const trace = await fs.readFile(f.trace, 'utf8');
    const opts = {pluginDir: f.plugin, enableThirdParty: true};
    assert.equal(
      (await installOmpBrowser(opts, f.dependencies)).status,
      'planned',
    );
    assert.deepEqual(await snapshot(state), before);
    assert.equal(await fs.readFile(f.trace, 'utf8'), trace);
    assert.equal(
      (await installOmpBrowser({...opts, apply: true}, f.dependencies)).status,
      'installed',
    );
    const enabled = await readManagedProfile();
    assert.deepEqual(enabled.args, [
      original.args[0],
      '--categoryExperimentalThirdParty=true',
      ...original.args.slice(1),
    ]);
    assert.deepEqual(enabled.env, original.env);
    assert.equal(enabled.timeout, 12000);
    await assertThirdPartyCatalog(f.prior.releaseId);
    const stable = await fs.readFile(f.trace, 'utf8');
    assert.equal(
      (await installOmpBrowser({...opts, apply: true}, f.dependencies)).status,
      'unchanged',
    );
    assert.equal(await fs.readFile(f.trace, 'utf8'), stable);
    await installOmpBrowser(
      {pluginDir: next.plugin, apply: true, enableThirdParty: false},
      f.dependencies,
    );
    assert.deepEqual(await readManagedProfile(), enabled);
    const current = await f.store.readCurrent();
    assert.ok(current);
    await assertThirdPartyCatalog(current.releaseId);
  } finally {
    await next.cleanup();
    await f.cleanup();
  }
});

for (const webMcp of [false, true]) {
  test(`third-party first install supports independent WebMCP opt-in (${webMcp})`, async () => {
    const f = await thirdPartyFixture();
    try {
      await fs.rm(state, {recursive: true, force: true});
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser(
        {
          ...f.options,
          apply: true,
          enableThirdParty: true,
          enableWebMcp: webMcp,
        },
        f.dependencies,
      );
      const current = await f.store.readCurrent();
      assert.ok(current);
      const tools = await assertThirdPartyCatalog(current.releaseId);
      for (const name of ['list_webmcp_tools', 'execute_webmcp_tool']) {
        assert.equal(
          tools.some((tool: {name: string}) => tool.name === name),
          webMcp,
        );
      }
      assert.deepEqual((await readManagedProfile()).env, f.route.env);
    } finally {
      await f.cleanup();
    }
  });
}

for (const extra of [
  '--javascriptEvaluation=false --categoryExperimentalThirdParty true',
  'true --javascriptEvaluation=false',
]) {
  test(`third-party opt-in preserves effective true and split arguments: ${extra}`, async () => {
    const f = await thirdPartyFixture();
    try {
      if (extra.startsWith('true')) {
        f.route.args.push('--categoryExperimentalThirdParty');
      }
      f.route.env.CDM_EXTRA_ARGS = extra;
      await f.saveRoute();
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser(
        {...f.options, apply: true, enableThirdParty: true},
        f.dependencies,
      );
      const managed = await readManagedProfile();
      assert.deepEqual(managed.args.slice(1), f.route.args.slice(1));
      assert.deepEqual(managed.env, f.route.env);
      await assertThirdPartyCatalog(f.prior.releaseId);
    } finally {
      await f.cleanup();
    }
  });
}

test('third-party opt-in prepends the category without splitting another option from extra', async () => {
  const f = await thirdPartyFixture();
  try {
    f.route.args.push('--javascriptEvaluation');
    f.route.env.CDM_EXTRA_ARGS = 'false';
    await f.saveRoute();
    const {installOmpBrowser} = await f.installer();
    await installOmpBrowser(
      {...f.options, apply: true, enableThirdParty: true},
      f.dependencies,
    );
    const managed = await readManagedProfile();
    assert.deepEqual(managed.args.slice(1), [
      '--categoryExperimentalThirdParty=true',
      ...f.route.args.slice(1),
    ]);
    assert.deepEqual(managed.env, f.route.env);
    await assertThirdPartyCatalog(f.prior.releaseId);
  } finally {
    await f.cleanup();
  }
});

for (const source of ['argv', 'extra']) {
  for (const flag of [
    '--categoryExperimentalThirdParty false',
    '--category-experimental-third-party=false',
    '--no-category-experimental-third-party',
  ]) {
    test(`third-party opt-in cannot override ${source} opt-out: ${flag}`, async () => {
      const f = await thirdPartyFixture();
      try {
        f.route.args.push('--categoryExperimentalThirdParty=true');
        if (source === 'argv') {
          f.route.args.push(...flag.split(' '));
        } else {
          f.route.env.CDM_EXTRA_ARGS += ` ${flag}`;
        }
        await f.saveRoute();
        const {installOmpBrowser} = await f.installer();
        const before = await snapshot(state);
        const nativeBefore = await snapshot(path.dirname(nativeConfig));
        for (const apply of [false, true]) {
          await assert.rejects(
            installOmpBrowser(
              {...f.options, apply, enableThirdParty: true},
              f.dependencies,
            ),
            {code: 'OMP_BROWSER_PROFILE_UNSUPPORTED'},
          );
        }
        assert.deepEqual(await snapshot(state), before);
        assert.deepEqual(
          await snapshot(path.dirname(nativeConfig)),
          nativeBefore,
        );
        await assert.rejects(fs.lstat(f.trace), {code: 'ENOENT'});
        assert.deepEqual(f.links, []);
      } finally {
        await f.cleanup();
      }
    });
  }
}

test('third-party CLI preview is side-effect free and rejects malformed opt-in options', async () => {
  const f = await thirdPartyFixture();
  try {
    // Загружаем CLI только после настройки изолированного HOME и профиля.
    const {runInstallerCli, installOmpBrowser} = await import('../install.mjs');
    const before = await snapshot(state);
    const nativeBefore = await snapshot(path.dirname(nativeConfig));
    const stdout = sinon.stub(process.stdout, 'write').returns(true);
    try {
      await runInstallerCli([
        '--plugin-dir',
        f.plugin,
        '--profile',
        nativeConfig,
        '--enable-third-party',
      ]);
      assert.equal(
        JSON.parse(String(stdout.firstCall.args[0])).status,
        'planned',
      );
    } finally {
      stdout.restore();
    }
    for (const args of [
      ['--enable-third-party', '--enable-third-party'],
      ['--enable-third-party=true'],
      ['--enable-third-party', 'false'],
    ]) {
      await assert.rejects(
        runInstallerCli([
          '--plugin-dir',
          f.plugin,
          '--profile',
          nativeConfig,
          ...args,
        ]),
        {code: 'OMP_BROWSER_ARGUMENTS_INVALID'},
      );
    }
    for (const value of ['true', 1, null]) {
      await assert.rejects(
        installOmpBrowser(
          {...f.options, enableThirdParty: value},
          f.dependencies,
        ),
        {code: 'OMP_BROWSER_ARGUMENTS_INVALID'},
      );
    }
    assert.deepEqual(await snapshot(state), before);
    assert.deepEqual(await snapshot(path.dirname(nativeConfig)), nativeBefore);
    await assert.rejects(fs.lstat(f.trace), {code: 'ENOENT'});
    assert.deepEqual(f.links, []);
  } finally {
    await f.cleanup();
  }
});

for (const missing of [
  'list_3p_developer_tools',
  'execute_3p_developer_tool',
]) {
  test(`third-party explicit apply repairs a safe catalog missing ${missing}`, async () => {
    const f = await thirdPartyFixture();
    try {
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser(
        {...f.options, apply: true, enableThirdParty: true},
        f.dependencies,
      );
      const {file, catalog} = await installedCatalog();
      catalog.tools = catalog.tools.filter(
        (tool: {name: string}) => tool.name !== missing,
      );
      await fs.writeFile(file, JSON.stringify(catalog));
      const before = await snapshot(state);
      const trace = await fs.readFile(f.trace, 'utf8');
      const opts = {pluginDir: f.plugin, enableThirdParty: true};
      await installOmpBrowser(opts, f.dependencies);
      assert.deepEqual(await snapshot(state), before);
      assert.equal(await fs.readFile(f.trace, 'utf8'), trace);
      assert.equal(
        (await installOmpBrowser({...opts, apply: true}, f.dependencies))
          .status,
        'installed',
      );
      assert.notEqual(await fs.readFile(f.trace, 'utf8'), trace);
      await assertThirdPartyCatalog(f.prior.releaseId);
      await fs.chmod(file, 0o644);
      const unsafe = await snapshot(state);
      const repairedTrace = await fs.readFile(f.trace, 'utf8');
      await assert.rejects(
        installOmpBrowser({...opts, apply: true}, f.dependencies),
        {code: 'OMP_BROWSER_INSTALL_FAILED'},
      );
      assert.deepEqual(await snapshot(state), unsafe);
      assert.equal(await fs.readFile(f.trace, 'utf8'), repairedTrace);
    } finally {
      await f.cleanup();
    }
  });

  test(`third-party incomplete probe missing ${missing} cannot publish or activate`, async () => {
    const f = await thirdPartyFixture();
    const next = await installation(`missing-${missing}`, '1.17.0-y.1234567');
    try {
      const {installOmpBrowser} = await f.installer();
      await installOmpBrowser({...f.options, apply: true}, f.dependencies);
      const profileFile = path.join(state, 'omp-browser.json');
      const profile = await fs.readFile(profileFile, 'utf8');
      const indexes = (await fs.readdir(state)).filter(name =>
        name.startsWith('omp-tools-'),
      );
      const beforeIndex = await Promise.all(
        indexes.map(name => fs.readFile(path.join(state, name), 'utf8')),
      );
      const nativeBefore = await snapshot(path.dirname(nativeConfig));
      const links = [...f.links];
      await assert.rejects(
        installOmpBrowser(
          {pluginDir: next.plugin, apply: true, enableThirdParty: true},
          f.dependencies,
        ),
        {code: 'OMP_BROWSER_INSTALL_FAILED'},
      );
      assert.equal((await f.store.readCurrent())?.releaseId, f.prior.releaseId);
      assert.equal(await fs.readFile(profileFile, 'utf8'), profile);
      assert.deepEqual(
        (await fs.readdir(state)).filter(name => name.startsWith('omp-tools-')),
        indexes,
      );
      assert.deepEqual(
        await Promise.all(
          indexes.map(name => fs.readFile(path.join(state, name), 'utf8')),
        ),
        beforeIndex,
      );
      assert.deepEqual(
        await snapshot(path.dirname(nativeConfig)),
        nativeBefore,
      );
      assert.deepEqual(f.links, links);
    } finally {
      await next.cleanup();
      await f.cleanup();
    }
  });
}

test('apply does not add experimental third-party category without an explicit flag', async () => {
  const f = await installerFixture();
  try {
    f.route.args = f.route.args.filter(
      arg => arg !== '--categoryExperimentalThirdParty=true',
    );
    const config = JSON.parse(await fs.readFile(nativeConfig, 'utf8'));
    config.mcpServers['chrome-devtools'] = f.route;
    await fs.writeFile(nativeConfig, JSON.stringify(config), {mode: 0o600});
    const {installOmpBrowser} = await f.installer();
    assert.equal(
      (await installOmpBrowser({...f.options, apply: true}, f.dependencies))
        .status,
      'installed',
    );
    const profile = JSON.parse(
      await fs.readFile(path.join(state, 'omp-browser.json'), 'utf8'),
    );
    assert.deepEqual(profile.args, f.route.args.slice(1));
    assert.equal(
      profile.args.some((arg: string) =>
        arg.startsWith('--categoryExperimentalThirdParty'),
      ),
      false,
    );
  } finally {
    await f.cleanup();
  }
});

for (const entry of ['managed symlink', 'foreign file']) {
  test(`OMP install leaves ${entry} skill entry untouched in preview and apply`, async () => {
    const f = await installerFixture();
    try {
      const target = path.join(state, 'current/server/skills/agent-browser');
      const bytes = Buffer.from('foreign skill entry\n');
      await fs.mkdir(path.dirname(ompSkillPath), {recursive: true});
      if (entry === 'managed symlink') {
        await fs.symlink(target, ompSkillPath);
      } else {
        await fs.writeFile(ompSkillPath, bytes);
      }
      const {installOmpBrowser} = await f.installer();
      const beforeState = await snapshot(state);
      const beforeAgent = await snapshot(path.dirname(nativeConfig));
      assert.equal(
        (await installOmpBrowser(f.options, f.dependencies)).status,
        'planned',
      );
      assert.deepEqual(await snapshot(state), beforeState);
      assert.deepEqual(await snapshot(path.dirname(nativeConfig)), beforeAgent);
      const apply = () =>
        installOmpBrowser({...f.options, apply: true}, f.dependencies);
      assert.equal((await apply()).status, 'installed');
      if (entry === 'managed symlink') {
        assert.equal(await fs.readlink(ompSkillPath), target);
      } else {
        assert.deepEqual(await fs.readFile(ompSkillPath), bytes);
      }
      assert.equal((await apply()).status, 'unchanged');
    } finally {
      await f.cleanup();
    }
  });
}

test('OMP runtime preview does not require legacy skills', async () => {
  const f = await installerFixture();
  try {
    await fs.rm(path.join(f.plugin, 'server/skills'), {
      recursive: true,
      force: true,
    });
    const {installOmpBrowser} = await f.installer();
    assert.equal(
      (await installOmpBrowser(f.options, f.dependencies)).status,
      'planned',
    );
    await assert.rejects(fs.lstat(ompSkillPath), {code: 'ENOENT'});
  } finally {
    await f.cleanup();
  }
});

for (const viaEnv of [false, true]) {
  test(`installer and managed profile preserve explicit WebMCP, comments and idle controls (${viaEnv ? 'env' : 'argv'})`, async () => {
    const f = await installerFixture();
    try {
      const controls = [
        '--categoryExperimentalWebmcp=true',
        '--devtoolsComments=false',
        '--idleTimeout=30m',
        '--screencastFps=30',
      ];
      if (viaEnv) {
        f.route.env.CDM_EXTRA_ARGS += ` ${controls.join(' ')}`;
      } else {
        f.route.args.push(...controls);
      }
      await fs.writeFile(
        nativeConfig,
        JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
      );
      const {installOmpBrowser} = await f.installer();
      assert.equal(
        (await installOmpBrowser({...f.options, apply: true}, f.dependencies))
          .status,
        'installed',
      );
      const managed = await readManagedProfile();
      assert.deepEqual(managed.args.slice(1), f.route.args.slice(1));
      assert.deepEqual(managed.env, f.route.env);
      const profileFile = path.join(state, 'omp-browser.json');
      const catalog = await readCatalog(
        {stateDir: state},
        f.prior.releaseId,
        managed,
      );
      for (const name of ['list_webmcp_tools', 'execute_webmcp_tool']) {
        assert.ok(catalog.some((t: {name: string}) => t.name === name));
      }
      const profile = JSON.parse(await fs.readFile(profileFile, 'utf8'));
      for (const controls of [
        ['--categoryExperimentalWebmcp', 'false'],
        ['--devtoolsComments=true', '--idleTimeout=1s'],
        ['--devtoolsComments', 'false', '--idleTimeout', '596h'],
        ['--idleTimeout=2147483s'],
        ['--idleTimeout=00030m'],
      ]) {
        const replacesIdle = controls.some(arg =>
          arg.startsWith('--idleTimeout'),
        );
        const args = replacesIdle
          ? profile.args.filter(arg => arg !== '--idleTimeout=30m')
          : profile.args;
        const extra = replacesIdle
          ? profile.env.CDM_EXTRA_ARGS.replace('--idleTimeout=30m', '')
          : profile.env.CDM_EXTRA_ARGS;
        const changed = {
          ...profile,
          args: [...args, ...(viaEnv ? [] : controls)],
          env: {
            ...profile.env,
            ...(viaEnv
              ? {CDM_EXTRA_ARGS: `${extra} ${controls.join(' ')}`}
              : {}),
          },
        };
        await fs.writeFile(profileFile, JSON.stringify(changed));
        const managed = await readManagedProfile();
        assert.deepEqual(managed.args.slice(1), changed.args);
        assert.deepEqual(managed.env, changed.env);
      }
      for (const invalid of [
        '--categoryExperimentalWebmcp=maybe',
        '--devtoolsComments=maybe',
        '--idleTimeout=0s',
        '--idleTimeout=1ms',
        '--idleTimeout=-1m',
        '--idleTimeout=597h',
        '--idleTimeout=2147484s',
        '--idleTimeout=1H',
        '--idleTimeout=',
        '--devtoolsComments=',
        '--idleTimeout=1.5h',
        '--idleTimeout',
        '--unknownProfileFlag=true',
      ]) {
        const replacesIdle = invalid.startsWith('--idleTimeout');
        const args = replacesIdle
          ? profile.args.filter(arg => arg !== '--idleTimeout=30m')
          : profile.args;
        const extra = replacesIdle
          ? profile.env.CDM_EXTRA_ARGS.replace('--idleTimeout=30m', '')
          : profile.env.CDM_EXTRA_ARGS;
        const changed = {
          ...profile,
          args: [...args, ...(viaEnv ? [] : [invalid])],
          env: {
            ...profile.env,
            ...(viaEnv ? {CDM_EXTRA_ARGS: `${extra} ${invalid}`} : {}),
          },
        };
        await fs.writeFile(profileFile, JSON.stringify(changed));
        await assert.rejects(readManagedProfile(), {
          code: 'BROWSER_PROFILE_UNSUPPORTED',
        });
        await fs.writeFile(
          nativeConfig,
          JSON.stringify({
            mcpServers: {
              'chrome-devtools': {
                ...f.route,
                args: [f.route.args[0], ...changed.args],
                env: changed.env,
              },
            },
          }),
        );
        await fs.rm(profileFile);
        await assert.rejects(
          installOmpBrowser({...f.options, apply: true}, f.dependencies),
        );
      }
    } finally {
      await f.cleanup();
    }
  });
}

for (const timeout of [12345, 0, Number.MAX_SAFE_INTEGER]) {
  test(`apply preserves native timeout ${timeout} through consumer config and disabled recovery`, async () => {
    const f = await installerFixture(timeout);
    try {
      const {installOmpBrowser} = await f.installer();
      const explicit = path.join(f.root, 'profile.json');
      await fs.writeFile(
        explicit,
        JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
        {mode: 0o600},
      );
      assert.equal(
        (
          await installOmpBrowser(
            {...f.options, profile: explicit, apply: true},
            f.dependencies,
          )
        ).status,
        'installed',
      );
      await fs.writeFile(
        explicit,
        JSON.stringify({
          mcpServers: {
            'chrome-devtools': {...f.route, timeout: timeout === 0 ? 1 : 0},
          },
        }),
      );
      await assert.rejects(
        installOmpBrowser({...f.options, profile: explicit}, f.dependencies),
      );
      const profileFile = path.join(state, 'omp-browser.json');
      const profile = JSON.parse(await fs.readFile(profileFile, 'utf8'));
      assert.equal(profile.timeout, timeout);
      assert.equal((await readManagedProfile()).timeout, timeout);
      assert.equal(
        (await installOmpBrowser({...f.options, apply: true}, f.dependencies))
          .status,
        'unchanged',
      );
      const config = JSON.parse(await fs.readFile(nativeConfig, 'utf8'));
      assert.equal(config.mcpServers['chrome-devtools'].timeout, timeout);
      delete config.mcpServers['chrome-devtools'];
      await fs.writeFile(nativeConfig, JSON.stringify(config));
      assert.equal(
        (
          await installOmpBrowser(
            {pluginDir: f.plugin, apply: true},
            f.dependencies,
          )
        ).status,
        'unchanged',
      );
      assert.equal((await readManagedProfile()).timeout, timeout);
      for (const invalid of [
        '-1',
        '"12345"',
        'null',
        '1.5',
        '1e400',
        '9007199254740992',
      ]) {
        await fs.writeFile(
          profileFile,
          JSON.stringify({...profile, timeout: 'INVALID_TIMEOUT'}).replace(
            '"INVALID_TIMEOUT"',
            invalid,
          ),
        );
        await assert.rejects(readManagedProfile(), {
          code: 'BROWSER_PROFILE_UNSUPPORTED',
        });
      }
    } finally {
      await f.cleanup();
    }
  });
}

for (const timeout of [
  '-1',
  '"12345"',
  'null',
  '1.5',
  '1e400',
  '9007199254740992',
]) {
  test(`invalid native timeout ${timeout} refuses preview and apply without writes`, async () => {
    const f = await installerFixture();
    try {
      await fs.writeFile(
        nativeConfig,
        JSON.stringify({
          mcpServers: {
            'chrome-devtools': {...f.route, timeout: 'INVALID_TIMEOUT'},
          },
        }).replace('"INVALID_TIMEOUT"', timeout),
      );
      const beforeState = await snapshot(state);
      const beforeAgent = await snapshot(path.dirname(nativeConfig));
      const {installOmpBrowser} = await f.installer();
      for (const apply of [false, true]) {
        await assert.rejects(
          installOmpBrowser({...f.options, apply}, f.dependencies),
        );
        assert.deepEqual(await snapshot(state), beforeState);
        assert.deepEqual(
          await snapshot(path.dirname(nativeConfig)),
          beforeAgent,
        );
      }
      assert.equal(f.links.length, 0);
    } finally {
      await f.cleanup();
    }
  });
}

for (const change of [
  {command: 'node'},
  {cwd: '/foreign'},
  {env: {API_TOKEN: 'ENV_BAIT_SECRET'}},
  {args: ['/foreign/run.sh', '--browserUrl', 'http://127.0.0.1:9333']},
  {args: ['--browserUrl', 'https://user:ENV_BAIT_SECRET@example.test']},
  {args: ['--config', '/private/secret.json']},
  {args: ['--slim']},
  {args: ['--unknownProfileFlag=true']},
]) {
  test(`foreign or lossy native route rejects before writes (${Object.keys(change).join(',')}:${JSON.stringify(change).length})`, async () => {
    const f = await installerFixture();
    try {
      const route = {...f.route, ...change};
      if ('args' in change && change.args[0].startsWith('--')) {
        route.args = [f.route.args[0], ...change.args];
      }
      await fs.writeFile(
        nativeConfig,
        JSON.stringify({mcpServers: {'chrome-devtools': route}}),
        {mode: 0o600},
      );
      const before = await snapshot(state);
      const config = await fs.readFile(nativeConfig);
      const {installOmpBrowser} = await f.installer();
      for (const apply of [false, true]) {
        await assert.rejects(
          installOmpBrowser({...f.options, apply}, f.dependencies),
          error => {
            assert.ok(error instanceof Error);
            assert.doesNotMatch(
              error.message,
              /ENV_BAIT_SECRET|private\/secret|foreign\/run/,
            );
            return true;
          },
        );
        assert.deepEqual(await snapshot(state), before);
        assert.deepEqual(await fs.readFile(nativeConfig), config);
        assert.equal(f.links.length, 0);
      }
    } finally {
      await f.cleanup();
    }
  });
}

test('clean setup requires explicit native profile and cannot override a conflicting existing route', async () => {
  const f = await installerFixture();
  try {
    await fs.writeFile(
      nativeConfig,
      JSON.stringify({
        mcpServers: {'chrome-devtools': {...f.route, enabled: true}},
      }),
    );
    const {installOmpBrowser} = await f.installer();
    const explicit = path.join(f.root, 'profile.json');
    await fs.writeFile(
      explicit,
      JSON.stringify({
        mcpServers: {
          'chrome-devtools': {
            ...f.route,
            args: [...f.route.args, '--bringPagesToFront=true'],
          },
        },
      }),
      {mode: 0o600},
    );
    await assert.rejects(
      installOmpBrowser({...f.options, profile: explicit}, f.dependencies),
    );
    await fs.writeFile(
      nativeConfig,
      JSON.stringify({mcpServers: {unrelated: {command: 'fixture'}}}),
      {mode: 0o600},
    );
    await assert.rejects(installOmpBrowser(f.options, f.dependencies));
    await fs.writeFile(
      explicit,
      JSON.stringify({mcpServers: {'chrome-devtools': f.route}}),
      {mode: 0o600},
    );
    assert.equal(
      (
        await installOmpBrowser(
          {...f.options, profile: explicit},
          f.dependencies,
        )
      ).status,
      'planned',
    );
  } finally {
    await f.cleanup();
  }
});

test('foreign native plugin entry and pending legacy transaction are never replaced', async () => {
  const f = await installerFixture();
  try {
    const {installOmpBrowser} = await f.installer();
    await fs.mkdir(pluginLink, {recursive: true});
    await fs.writeFile(path.join(pluginLink, 'foreign'), 'preserve');
    const config = await fs.readFile(nativeConfig);
    await assert.rejects(
      installOmpBrowser({...f.options, apply: true}, f.dependencies),
    );
    assert.equal(
      await fs.readFile(path.join(pluginLink, 'foreign'), 'utf8'),
      'preserve',
    );
    assert.deepEqual(await fs.readFile(nativeConfig), config);
    await fs.rm(pluginLink, {recursive: true});
    await fs.mkdir(path.join(state, 'transactions/pending'), {recursive: true});
    await fs.writeFile(
      path.join(state, 'transactions/pending/journal.json'),
      '{"status":"pending"}',
    );
    const before = await fs.readlink(path.join(state, 'current'));
    await assert.rejects(
      installOmpBrowser({...f.options, apply: true}, f.dependencies),
    );
    assert.equal(await fs.readlink(path.join(state, 'current')), before);
    assert.deepEqual(await fs.readFile(nativeConfig), config);
    assert.equal(f.links.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('link failure remains generic-disabled and an explicit repeated apply repairs the interrupted cutover', async () => {
  const f = await retentionFixture();
  try {
    const {installOmpBrowser} = await f.installer();
    await assert.rejects(
      installOmpBrowser(
        {...f.options, apply: true},
        {
          link: async () => {
            throw new Error('ENV_BAIT_SECRET');
          },
        },
      ),
      error => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /ENV_BAIT_SECRET/);
        return true;
      },
    );
    await f.store.readRelease(f.a.releaseId);
    const interrupted = await f.store.readCurrent();
    const config = JSON.parse(await fs.readFile(nativeConfig, 'utf8'));
    assert.ok(
      config.disabledServers?.includes('chrome-devtools') ||
        config.mcpServers['chrome-devtools'].enabled === false,
    );
    assert.equal(
      (await installOmpBrowser({...f.options, apply: true}, f.dependencies))
        .status,
      'installed',
    );
    assert.equal(
      (await f.store.readCurrent()).releaseId,
      interrupted.releaseId,
    );
    await f.store.readRelease(f.a.releaseId);
    assert.equal(f.links.length, 3);
  } finally {
    await f.cleanup();
  }
});

test('unknown, missing and relative CLI inputs fail safely without changing managed state', async () => {
  const f = await installerFixture();
  try {
    const before = await snapshot(state);
    for (const args of [
      [],
      ['--plugin-dir'],
      ['--plugin-dir', 'relative'],
      ['--plugin-dir', f.plugin, '--unknown'],
    ]) {
      const child = Bun.spawn(
        [process.execPath, '--no-install', '--no-env-file', cli, ...args],
        {cwd: workspace, env: process.env, stdout: 'pipe', stderr: 'pipe'},
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      assert.notEqual(code, 0);
      assert.doesNotMatch(
        stdout + stderr,
        /ENV_BAIT_SECRET|private\.example|CDM_FILESYSTEM_ROOT/,
      );
      assert.deepEqual(await snapshot(state), before);
    }
  } finally {
    await f.cleanup();
  }
});
