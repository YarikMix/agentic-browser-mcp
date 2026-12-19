/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import childProcess, {
  execFile,
  spawn,
  type ChildProcess,
} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import fs, {
  chmod,
  cp,
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {describe, it} from 'node:test';
import {promisify} from 'node:util';

import sinon from 'sinon';

import {
  ReleaseStore,
  inspectPlugin,
  type ReleaseRecord,
} from '../../marketplace/lib/release-store.mjs';
import {acquireUpdateLock} from '../../marketplace/lib/transaction.mjs';
import {installation, retainLegacyOmp, version} from './installations.js';

async function retainArchive(
  plugin: string,
  state: string,
  kind: 'release' | 'legacy-recovery',
  mutate?: () => Promise<void>,
) {
  await rm(path.join(plugin, 'omp'), {recursive: true});
  await mutate?.();
  const hash = createHash('sha256');
  async function walk(relative: string) {
    const file = path.join(plugin, relative);
    const info = await fs.lstat(file);
    if (info.isDirectory()) {
      hash.update(JSON.stringify([relative, 'directory', info.mode & 0o111]));
      for (const name of (await fs.readdir(file)).sort()) {
        await walk(path.join(relative, name));
      }
    } else if (info.isSymbolicLink()) {
      hash.update(JSON.stringify([relative, 'link', await readlink(file)]));
    } else {
      hash.update(
        JSON.stringify([relative, 'file', info.mode & 0o111, info.size]),
      );
      hash.update(await readFile(file));
    }
  }
  await walk('');
  const source = await readFile(path.join(plugin, 'SOURCE.md'), 'utf8');
  const pluginVersion = source.match(/^- Версия плагина: (.+)$/m)?.[1];
  const sourceCommit = source.match(/^- Коммит: (.+)$/m)?.[1];
  assert.ok(pluginVersion);
  assert.ok(sourceCommit);
  const contentHash = hash.digest('hex');
  const releaseId = `${pluginVersion}-${contentHash}`;
  const directory = path.join(state, 'releases', releaseId);
  await fs.cp(plugin, directory, {
    recursive: true,
    verbatimSymlinks: true,
  });
  const record = {
    releaseId,
    pluginVersion,
    sourceCommit,
    contentHash,
    directory,
    kind,
  };
  const file = path.join(state, '.records', `${releaseId}.json`);
  await writeFile(file, JSON.stringify(record) + '\n', {mode: 0o600});
  return {record, file};
}

async function retentionFixture(live = false) {
  const f = await installation();
  const state = path.join(await fs.realpath(f.root), 'state files');
  const store = new ReleaseStore(state);
  try {
    await writeFile(path.join(f.plugin, '.in_use'), 'not a lease');
    if (live) {
      await writeFile(path.join(f.plugin, 'resource'), 'A');
      await writeFile(
        path.join(f.plugin, 'bin/hold.mjs'),
        `import fs from 'node:fs/promises';
import readline from 'node:readline';
process.title = 'chrome-devtools-mcp';
process.stdout.write('ready\\n');
for await (const line of readline.createInterface({input:process.stdin})) {
  if (line === 'read') process.stdout.write(await fs.readFile(new URL('../resource',import.meta.url),'utf8')+'\\n');
}
`,
      );
      const launcher = path.join(f.plugin, 'bin/run.sh');
      await writeFile(
        launcher,
        `#!/bin/sh\nif [ "\${1-}" = "--retention-live" ]; then exec '${process.execPath}' "$(dirname "$0")/hold.mjs"; fi\n` +
          (await readFile(launcher, 'utf8')),
      );
    }
    const a = await store.publish(await store.stage(f.plugin, 'release'));
    await store.activate(a, null);
    const rest: ReleaseRecord[] = [];
    let previous = a;
    for (const nextVersion of ['1.14.0-y.1234567', '1.16.0-y.1234567']) {
      const next = await installation('release', nextVersion);
      try {
        const record = await store.publish(
          await store.stage(next.plugin, 'release'),
        );
        await store.activate(record, previous.releaseId);
        rest.push(record);
        previous = record;
      } finally {
        await next.cleanup();
      }
    }
    const [b, c] = rest;
    assert.ok(b && c);
    const lock = await acquireUpdateLock(state);
    return {
      ...f,
      state,
      store,
      a,
      b,
      c,
      lock,
      async cleanup() {
        try {
          await lock.release();
        } finally {
          await f.cleanup();
        }
      },
    };
  } catch (error) {
    await f.cleanup();
    throw error;
  }
}

function processSnapshot(
  output = `${process.pid} node retention-fixture\n`,
  before = async () => {},
) {
  return sinon
    .stub(childProcess, 'execFile')
    .callsFake((...args: unknown[]) => {
      const callback = args.at(-1) as (
        error: Error | null,
        stdout: string,
        stderr: string,
      ) => void;
      void before().then(
        () => callback(null, output, ''),
        error => callback(error, '', ''),
      );
      return new childProcess.ChildProcess();
    });
}

async function deadline<T>(promise: Promise<T>) {
  const expired = Promise.withResolvers<never>();
  // Ждём сигнал настоящего дочернего процесса; таймер лишь ограничивает зависание.
  const timer = setTimeout(
    () => expired.reject(new Error('Fixture deadline')),
    5000,
  );
  try {
    return await Promise.race([promise, expired.promise]);
  } finally {
    clearTimeout(timer);
  }
}

describe('managed release store', () => {
  for (const kind of ['release', 'legacy-recovery'] as const) {
    it(`removes an intact unlaunchable pair without executing it (${kind})`, async () => {
      const f = await retentionFixture();
      const old = await installation('release', '1.10.0-y.1234567', 'unknown');
      try {
        const executed = path.join(f.root, 'executed');
        const {record: archive, file} = await retainArchive(
          old.plugin,
          f.state,
          kind,
          async () => {
            await writeFile(
              path.join(old.plugin, 'bin/run.sh'),
              `touch '${executed}'\n`,
            );
            await writeFile(
              path.join(old.plugin, 'server/package.json'),
              'not a server manifest',
            );
            await mkdir(path.join(old.plugin, 'omp'));
          },
        );
        await assert.rejects(f.store.readRelease(archive.releaseId));
        await assert.rejects(f.store.activate(archive, f.c.releaseId));
        await assert.rejects(f.store.stage(old.plugin, kind));
        processSnapshot();
        assert.deepEqual(await f.store.prune(f.c.releaseId, f.b.releaseId), []);
        await assert.rejects(fs.lstat(archive.directory), {code: 'ENOENT'});
        await assert.rejects(fs.lstat(file), {code: 'ENOENT'});
        await assert.rejects(fs.lstat(executed), {code: 'ENOENT'});
        assert.equal((await f.store.readCurrent())?.releaseId, f.c.releaseId);
      } finally {
        await f.cleanup();
        await old.cleanup();
      }
    });
  }

  for (const damage of [
    'content',
    'record-version',
    'record-commit',
    'record-kind',
    'record-hash',
    'record-id',
    'record-link',
    'root-link',
    'source-commit',
    'source-version',
    'source-id',
    'external-source',
    'external-entry',
    'external-link',
    'current',
    'temporary-current',
    'same-version',
  ]) {
    it(`rejects ${damage} in a pre-OMP archive and preserves current`, async () => {
      const oldVersion =
        damage === 'same-version' ? '1.16.0-y.1234567' : '1.11.0-y.0bc02b4';
      const old = await installation(
        'release',
        oldVersion,
        'build/src',
        oldVersion.slice(-7).padEnd(40, '0'),
      );
      const next = await installation('release', '1.16.0-y.1234567');
      try {
        const store = new ReleaseStore(old.state);
        const current = await store.publish(
          await store.stage(next.plugin, 'release'),
        );
        await store.activate(current, null);
        const staged = await store.stage(next.plugin, 'release');
        let {record, file} = await retainArchive(
          old.plugin,
          old.state,
          'release',
          async () => {
            if (damage.startsWith('source-')) {
              const sourceVersion =
                damage === 'source-version'
                  ? '1.12.0-y.0bc02b4'
                  : damage === 'source-id'
                    ? 'invalid!-y.0bc02b4'
                    : oldVersion;
              await writeFile(
                path.join(old.plugin, 'SOURCE.md'),
                `- Коммит: ${damage === 'source-commit' ? 'bad' : '0bc02b4'.padEnd(40, '0')}\n- Версия плагина: ${sourceVersion}\n`,
              );
            } else if (damage.startsWith('external-')) {
              const target =
                damage === 'external-source'
                  ? path.join(old.plugin, 'SOURCE.md')
                  : damage === 'external-entry'
                    ? path.join(
                        old.plugin,
                        'server/build/src/bin/chrome-devtools-mcp.js',
                      )
                    : path.join(old.plugin, 'extra');
              const outside = path.join(old.root, 'outside');
              await writeFile(
                outside,
                damage === 'external-source'
                  ? await readFile(target)
                  : 'untrusted',
              );
              await rm(target, {force: true});
              await symlink(outside, target);
            }
          },
        );
        if (damage === 'source-version') {
          const releaseId = `${oldVersion}-${record.contentHash}`;
          const directory = path.join(old.state, 'releases', releaseId);
          await rename(record.directory, directory);
          await rm(file);
          record = {...record, releaseId, pluginVersion: oldVersion, directory};
          file = path.join(old.state, '.records', `${releaseId}.json`);
          await writeFile(file, JSON.stringify(record) + '\n', {
            flag: 'wx',
            mode: 0o600,
          });
        }
        if (damage.startsWith('record-') && damage !== 'record-link') {
          const fields: Record<string, string> = {
            'record-version': 'pluginVersion',
            'record-commit': 'sourceCommit',
            'record-kind': 'kind',
            'record-hash': 'contentHash',
            'record-id': 'releaseId',
          };
          const field = fields[damage];
          assert.ok(field);
          await writeFile(
            file,
            JSON.stringify({...record, [field]: 'invalid'}),
          );
        } else if (damage === 'content') {
          await writeFile(path.join(record.directory, 'bin/run.sh'), 'changed');
        } else if (damage === 'record-link') {
          const outside = path.join(old.root, 'record.json');
          await rename(file, outside);
          await symlink(outside, file);
        } else if (damage === 'root-link') {
          const outside = path.join(old.root, 'retained');
          await rename(record.directory, outside);
          await symlink(outside, record.directory);
        } else if (damage === 'current') {
          await rm(path.join(old.state, 'current'));
          await symlink(
            `releases/${record.releaseId}`,
            path.join(old.state, 'current'),
          );
        } else if (damage === 'temporary-current') {
          await symlink(
            `releases/${record.releaseId}`,
            path.join(
              old.state,
              '.current-12345678-1234-4123-8123-123456789abc',
            ),
          );
        }
        const target = await readlink(path.join(old.state, 'current'));
        await assert.rejects(store.publish(staged));
        assert.equal(await readlink(path.join(old.state, 'current')), target);
        if (damage === 'current' || damage === 'temporary-current') {
          await assert.rejects(store.readCurrent());
        } else {
          assert.equal(
            (await store.readCurrent())?.releaseId,
            current.releaseId,
          );
        }
      } finally {
        await old.cleanup();
        await next.cleanup();
      }
    });
  }

  it('admits matching prerelease versions and retires them only when surplus', async () => {
    const prereleaseVersion = '1.16.0-rc.1-y.1234567';
    const old = await installation('release', prereleaseVersion);
    const next = await installation('release', '1.16.0-y.1234567');
    const last = await installation('release', '1.17.0-y.1234567');
    try {
      const store = new ReleaseStore(old.state);
      await store.ensureState();
      const lock = await acquireUpdateLock(old.state);
      try {
        assert.equal(
          (await inspectPlugin(old.plugin)).version,
          prereleaseVersion,
        );
        const a = await store.publish(await store.stage(old.plugin, 'release'));
        await store.activate(a, null);
        assert.equal(
          (await store.readCurrent())?.pluginVersion,
          prereleaseVersion,
        );
        const b = await store.publish(
          await store.stage(next.plugin, 'release'),
        );
        await store.activate(b, a.releaseId);
        assert.deepEqual(await store.prune(b.releaseId, a.releaseId), []);
        assert.equal(
          (await store.readRelease(a.releaseId)).pluginVersion,
          prereleaseVersion,
        );
        const c = await store.publish(
          await store.stage(last.plugin, 'release'),
        );
        await store.activate(c, b.releaseId);
        processSnapshot();
        assert.deepEqual(await store.prune(c.releaseId, b.releaseId), []);
        await assert.rejects(fs.lstat(a.directory), {code: 'ENOENT'});
        await assert.rejects(
          fs.lstat(path.join(old.state, '.records', `${a.releaseId}.json`)),
          {code: 'ENOENT'},
        );
        assert.equal((await store.readCurrent())?.releaseId, c.releaseId);
        assert.equal(
          (await store.readRelease(b.releaseId)).releaseId,
          b.releaseId,
        );
      } finally {
        await lock.release();
      }
    } finally {
      await old.cleanup();
      await next.cleanup();
      await last.cleanup();
    }
  });

  it('upgrades a retained 1.14 OMP record to 1.16 and rolls back without rewriting its profile or old package', async () => {
    const oldCommit = '3c5bc9707cb2909df467c20f3d140a67f8d4bbc8';
    const oldVersion = '1.14.0-y.3c5bc97';
    const old = await installation(
      'release',
      oldVersion,
      'out/Default/gen/src',
      oldCommit,
    );
    const next = await installation('release', '1.16.0-y.1234567');
    try {
      await mkdir(path.join(old.plugin, '.claude-plugin'));
      const oldManifest = path.join(old.plugin, '.claude-plugin/plugin.json');
      await writeFile(
        oldManifest,
        JSON.stringify({
          name: 'chrome-devtools',
          version: oldVersion,
          mcpServers: {
            'chrome-devtools': {
              command: 'sh',
              args: [
                '${CLAUDE_PLUGIN_ROOT}/bin/run.sh',
                '--browserUrl',
                'http://127.0.0.1:9333',
                '--pageIdRouting',
                '--bringPagesToFront=false',
                '--usageStatistics=false',
                '--categoryExtensions=true',
              ],
            },
          },
        }),
      );
      const store = new ReleaseStore(old.state);
      await store.ensureState();
      const previous = await retainLegacyOmp(old.plugin, old.state);
      const {releaseId, directory} = previous;
      const recordFile = path.join(old.state, '.records', `${releaseId}.json`);
      await assert.rejects(inspectPlugin(old.plugin));
      await assert.rejects(store.stage(old.plugin, 'release'));
      await symlink(`releases/${releaseId}`, path.join(old.state, 'current'));
      await store.ensureLauncher();
      const launcher = await readFile(path.join(old.state, 'run.sh'));
      const profile = Buffer.from(
        JSON.stringify({
          format: 'omp-agent-browser-profile',
          version: 1,
          args: [
            '--browserUrl',
            'http://127.0.0.1:9333',
            '--pageIdRouting',
            '--bringPagesToFront=false',
            '--usageStatistics=false',
            '--categoryExtensions=true',
            '--categoryExperimentalThirdParty=true',
            '--blockedUrlPattern=private.example/*',
          ],
          env: {CDM_EXTRA_ARGS: '--javascriptEvaluation=false'},
          timeout: 120000,
        }) + '\n',
      );
      await writeFile(path.join(old.state, 'omp-browser.json'), profile, {
        mode: 0o600,
      });
      const recordBytes = await readFile(recordFile);
      assert.deepEqual(
        await new ReleaseStore(old.state).readCurrent(),
        previous,
      );
      const release = await store.publish(
        await store.stage(next.plugin, 'release'),
      );
      await store.activate(release, releaseId);
      const repeated = await store.publish(
        await store.stage(next.plugin, 'release'),
      );
      assert.equal(repeated.releaseId, release.releaseId);
      const oldLauncher = path.join(directory, 'bin/run.sh');
      const bytes = await readFile(oldLauncher);
      await writeFile(oldLauncher, 'changed old launcher');
      await assert.rejects(store.activate(previous, release.releaseId));
      assert.equal((await store.readCurrent())?.releaseId, release.releaseId);
      await writeFile(oldLauncher, bytes);
      await store.activate(
        await store.readRelease(releaseId),
        release.releaseId,
      );
      assert.deepEqual(await store.readCurrent(), previous);
      assert.deepEqual(await readFile(recordFile), recordBytes);
      assert.deepEqual(
        await readFile(path.join(old.state, 'omp-browser.json')),
        profile,
      );
      assert.deepEqual(
        await readFile(path.join(old.state, 'run.sh')),
        launcher,
      );
      assert.equal(
        (await store.readRelease(releaseId)).contentHash,
        previous.contentHash,
      );
      await assert.rejects(inspectPlugin(directory));
      assert.deepEqual(
        await readFile(path.join(directory, '.claude-plugin/plugin.json')),
        await readFile(oldManifest),
      );
    } finally {
      await old.cleanup();
      await next.cleanup();
    }
  });

  for (const damage of [
    'name',
    'type',
    'version',
    'extensions',
    'dependencies',
    'source',
    'server',
    'server-type',
    'server-bin',
    'missing-host',
    'missing-pool',
    'external-host',
  ]) {
    it(`rejects ${damage} OMP identity before creating state or executing code`, async () => {
      const f = await installation();
      try {
        const file = path.join(f.plugin, 'omp/package.json');
        const manifest = JSON.parse(await readFile(file, 'utf8'));
        if (damage === 'name') {
          manifest.name = '@untrusted/omp-agent-browser';
        } else if (damage === 'type') {
          manifest.type = 'commonjs';
        } else if (damage === 'version') {
          manifest.version = '1.16.0-y.7654321';
        } else if (damage === 'extensions') {
          manifest.omp.extensions = ['../untrusted.mjs'];
        } else if (damage === 'dependencies') {
          manifest.dependencies = {untrusted: '*'};
        } else if (damage === 'source') {
          await writeFile(
            path.join(f.plugin, 'SOURCE.md'),
            `- Коммит: ${'f'.repeat(40)}\n- Версия плагина: ${version}\n`,
          );
        } else if (damage.startsWith('server')) {
          const file = path.join(f.plugin, 'server/package.json');
          const server = JSON.parse(await readFile(file, 'utf8'));
          if (damage === 'server') {
            server.version = '1.16.0';
          } else if (damage === 'server-type') {
            server.type = 'commonjs';
          } else {
            server.bin = {'chrome-devtools-mcp': '../outside.js'};
          }
          await writeFile(file, JSON.stringify(server));
        } else {
          const host = path.join(
            f.plugin,
            damage === 'missing-pool'
              ? 'omp/session-pool.mjs'
              : 'omp/extension.mjs',
          );
          await rm(host);
          if (damage === 'external-host') {
            const outside = path.join(f.root, 'outside.mjs');
            await writeFile(outside, 'throw new Error("untrusted")');
            await symlink(outside, host);
          }
        }
        await writeFile(file, JSON.stringify(manifest));
        const executed = path.join(f.root, 'executed');
        await writeFile(
          path.join(f.plugin, 'bin/run.sh'),
          `touch '${executed}'\n`,
        );
        await assert.rejects(
          new ReleaseStore(f.state).stage(f.plugin, 'release'),
        );
        await assert.rejects(fs.lstat(f.state), {code: 'ENOENT'});
        await assert.rejects(fs.lstat(executed), {code: 'ENOENT'});
      } finally {
        await f.cleanup();
      }
    });
  }

  for (const damage of [
    'missing-catalog',
    'missing-scenario',
    'symlink-catalog',
    'symlink-scenario',
    'missing-browser-api',
    'browser-api',
    'scenario-version',
    'unstamped-scenario',
    'scenario-tool',
    'scenario-namespace',
  ]) {
    it(`new release requires both modules and rejects ${damage} before replacing current`, async () => {
      const f = await installation();
      const next = await installation('release', '1.16.0-y.1234567');
      try {
        const store = new ReleaseStore(f.state);
        const prior = await store.publish(
          await store.stage(f.plugin, 'release'),
        );
        await store.activate(prior, null);
        const manifestFile = path.join(next.plugin, 'omp/package.json');
        if (damage.includes('browser-api')) {
          const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
          if (damage === 'missing-browser-api') {
            delete manifest.browserApi;
          } else {
            manifest.browserApi = 2;
          }
          await writeFile(manifestFile, JSON.stringify(manifest));
        } else if (damage === 'scenario-version') {
          const file = path.join(next.plugin, 'omp/scenario.mjs');
          await writeFile(
            file,
            (await readFile(file, 'utf8')).replaceAll(
              '1.16.0-y.1234567',
              '1.16.0-y.7654321',
            ),
          );
        } else if (damage === 'unstamped-scenario') {
          await cp(
            'omp/scenario.mjs',
            path.join(next.plugin, 'omp/scenario.mjs'),
          );
        } else if (
          damage === 'scenario-tool' ||
          damage === 'scenario-namespace'
        ) {
          const file = path.join(next.plugin, 'omp/scenario.mjs');
          const source = await readFile(file, 'utf8');
          await writeFile(
            file,
            damage === 'scenario-tool'
              ? source.replace('mcp__chrome_devtools_click', 'mcp__other_click')
              : source.replace('"name":"chrome_devtools"', '"name":"other"'),
          );
        } else {
          const file = path.join(
            next.plugin,
            'omp',
            damage.endsWith('catalog') ? 'catalog.mjs' : 'scenario.mjs',
          );
          const bytes = await readFile(file);
          await rm(file);
          if (damage.startsWith('symlink')) {
            await writeFile(path.join(next.plugin, 'omp/linked.mjs'), bytes);
            await symlink('linked.mjs', file);
          }
        }
        await assert.rejects(store.stage(next.plugin, 'release'));
        assert.equal((await store.readCurrent())?.releaseId, prior.releaseId);
      } finally {
        await f.cleanup();
        await next.cleanup();
      }
    });
  }

  it('inspects the scenario identity without executing candidate modules', async () => {
    const f = await installation();
    try {
      const file = path.join(f.plugin, 'omp/scenario.mjs');
      await writeFile(
        file,
        (await readFile(file, 'utf8')) +
          '\nthrow new Error("candidate executed");\n',
      );
      assert.equal((await inspectPlugin(f.plugin)).version, version);
    } finally {
      await f.cleanup();
    }
  });

  for (const damage of ['version', 'entrypoint']) {
    it(`keeps current when the next published ${damage} is replaced before activation`, async () => {
      const f = await installation();
      const next = await installation('release', '1.16.0-y.1234567');
      try {
        const store = new ReleaseStore(f.state);
        const previous = await store.publish(
          await store.stage(f.plugin, 'release'),
        );
        await store.activate(previous, null);
        const release = await store.publish(
          await store.stage(next.plugin, 'release'),
        );
        const target = await readlink(path.join(f.state, 'current'));
        if (damage === 'version') {
          const file = path.join(release.directory, 'omp/package.json');
          const manifest = JSON.parse(await readFile(file, 'utf8'));
          manifest.version = '1.16.0-y.7654321';
          await writeFile(file, JSON.stringify(manifest));
        } else {
          const entry = path.join(
            release.directory,
            'server/build/src/bin/chrome-devtools-mcp.js',
          );
          await rm(entry);
          await symlink(
            path.join(
              next.plugin,
              'server/build/src/bin/chrome-devtools-mcp.js',
            ),
            entry,
          );
        }
        await assert.rejects(store.activate(release, previous.releaseId));
        assert.equal(await readlink(path.join(f.state, 'current')), target);
        assert.equal(
          (await store.readCurrent())?.releaseId,
          previous.releaseId,
        );
      } finally {
        await f.cleanup();
        await next.cleanup();
      }
    });
  }

  for (const layout of ['build/src', 'out/Default/gen/src']) {
    it(`publishes and reopens the declared ${layout} layout`, async () => {
      const f = await installation('release', version, layout);
      try {
        const store = new ReleaseStore(f.state);
        const record = await store.publish(
          await store.stage(f.plugin, 'release'),
        );
        await store.activate(record, null);
        assert.equal(
          (await new ReleaseStore(f.state).readCurrent())?.releaseId,
          record.releaseId,
        );
      } finally {
        await f.cleanup();
      }
    });
  }
  for (const bin of [
    undefined,
    {},
    {'chrome-devtools-mcp': 7},
    {'chrome-devtools-mcp': '/tmp/entry.js'},
    {'chrome-devtools-mcp': '../outside.js'},
    {'chrome-devtools-mcp': './other.js'},
  ]) {
    it(`rejects unsupported bin ${JSON.stringify(bin)} before staging`, async () => {
      const f = await installation();
      try {
        await writeFile(
          path.join(f.plugin, 'server/package.json'),
          JSON.stringify({bin}),
        );
        await assert.rejects(
          new ReleaseStore(f.state).stage(f.plugin, 'release'),
        );
        await assert.rejects(fs.stat(f.state), {code: 'ENOENT'});
      } finally {
        await f.cleanup();
      }
    });
  }
  it('rejects an entrypoint physically outside server even inside the plugin', async () => {
    const f = await installation();
    try {
      const entry = path.join(
        f.plugin,
        'server/build/src/bin/chrome-devtools-mcp.js',
      );
      await rename(entry, path.join(f.plugin, 'outside.js'));
      await symlink('../../../../outside.js', entry);
      await assert.rejects(inspectPlugin(f.plugin));
    } finally {
      await f.cleanup();
    }
  });
  it(
    'accepts only a private owned client-sessions directory without reading its contents',
    {
      skip:
        process.platform === 'win32'
          ? 'Requires POSIX owner and mode checks'
          : false,
    },
    async () => {
      const f = await installation();
      try {
        const store = new ReleaseStore(f.state);
        await store.ensureState();
        const sessions = path.join(f.state, 'client-sessions');
        await mkdir(sessions, {mode: 0o700});
        await writeFile(path.join(sessions, 'opaque'), 'not release metadata');
        assert.equal(await store.readCurrent(), null);
        await chmod(sessions, 0o750);
        await assert.rejects(
          store.readCurrent(),
          /Unsafe client sessions directory/,
        );
        await chmod(sessions, 0o700);
        const original = fs.lstat.bind(fs);
        const owner = sinon
          .stub(fs, 'lstat')
          .callsFake(async (...args: Parameters<typeof fs.lstat>) => {
            const info = await original(...args);
            if (args[0] === sessions) {
              Object.defineProperty(info, 'uid', {value: Number(info.uid) + 1});
            }
            return info;
          });
        await assert.rejects(
          store.readCurrent(),
          /Unsafe client sessions directory/,
        );
        owner.restore();
        await rm(sessions, {recursive: true});
        await writeFile(sessions, 'foreign');
        await assert.rejects(
          store.readCurrent(),
          /Unsafe client sessions directory/,
        );
        await rm(sessions);
        await symlink(f.root, sessions);
        await assert.rejects(
          store.readCurrent(),
          /Unsafe client sessions directory/,
        );
        await rm(sessions);
        await mkdir(path.join(f.state, 'unknown'), {mode: 0o700});
        await assert.rejects(store.readCurrent(), /Unexpected state entry/);
      } finally {
        await f.cleanup();
      }
    },
  );

  for (const replacement of ['version', 'same-version']) {
    it(`rejects a ${replacement} source swap between inspection and copy`, async () => {
      const f = await installation();
      const next = await installation(
        'release',
        replacement === 'version' ? '1.12.0-y.1234567' : version,
      );
      try {
        await writeFile(path.join(next.plugin, 'extra'), 'changed content');
        const store = new ReleaseStore(f.state);
        const originalCopy = fs.cp.bind(fs);
        const canonical = await fs.realpath(f.plugin);
        let replaced = false;
        sinon.stub(fs, 'cp').callsFake(async (source, destination, options) => {
          if (!replaced && String(source) === canonical) {
            replaced = true;
            await originalCopy(next.plugin, f.plugin, {
              recursive: true,
              force: true,
            });
          }
          return await originalCopy(source, destination, options);
        });
        await assert.rejects(
          async () =>
            await store.publish(await store.stage(f.plugin, 'release')),
        );
        assert.equal(replaced, true);
        assert.deepEqual(await fs.readdir(path.join(f.state, '.records')), []);
        assert.deepEqual(await fs.readdir(path.join(f.state, 'releases')), []);
      } finally {
        await f.cleanup();
        await next.cleanup();
      }
    });
  }

  it('rejects a source replaced by a root symlink before copying or probing root', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      const originalCopy = fs.cp.bind(fs);
      let replaced = false;
      sinon.stub(fs, 'cp').callsFake(async (source, destination, options) => {
        if (!replaced) {
          replaced = true;
          await rename(f.plugin, path.join(f.root, 'saved'));
          await symlink('/', f.plugin);
        }
        return await originalCopy(source, destination, options);
      });
      const rootStat = sinon
        .stub(fs, 'lstat')
        .callThrough()
        .withArgs('/')
        .rejects(new Error('Root traversal sentinel'));
      const rootList = sinon
        .stub(fs, 'readdir')
        .callThrough()
        .withArgs('/')
        .rejects(new Error('Root traversal sentinel'));
      await assert.rejects(store.stage(f.plugin, 'release'));
      sinon.assert.notCalled(rootStat);
      sinon.assert.notCalled(rootList);
      assert.deepEqual(await fs.readdir(path.join(f.state, 'releases')), []);
    } finally {
      await f.cleanup();
    }
  });

  it('resumes its durable pre-rename publication without probing the retained copy again', async () => {
    const f = await installation();
    const previousTrace = process.env['CDM_PROBE_TRACE'];
    try {
      const trace = path.join(f.root, 'probe.jsonl');
      process.env['CDM_PROBE_TRACE'] = trace;
      const store = new ReleaseStore(f.state);
      const staged = await store.stage(f.plugin, 'release');
      const originalRename = fs.rename.bind(fs);
      const interrupted = sinon
        .stub(fs, 'rename')
        .callsFake(async (source, destination) => {
          if (String(destination).includes('/releases/')) {
            throw new Error('Interrupted before rename');
          }
          return await originalRename(source, destination);
        });
      await assert.rejects(store.publish(staged), /Interrupted/);
      interrupted.restore();
      await store.discardStage(staged);
      assert.ok(await fs.lstat(staged.directory));
      const reopened = new ReleaseStore(f.state);
      assert.equal(await reopened.readCurrent(), null);
      await assert.rejects(reopened.readRelease(staged.releaseId));
      const published = await reopened.publish(
        await reopened.stage(f.plugin, 'release'),
      );
      assert.equal(
        (await reopened.readRelease(published.releaseId)).contentHash,
        staged.contentHash,
      );
      assert.equal(
        (await fs.readdir(path.join(f.state, 'releases'))).length,
        1,
      );
      const requests = (await readFile(trace, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      assert.equal(
        requests.filter(request => request.method === 'initialize').length,
        4,
      );
      assert.deepEqual(
        await fs.readdir(path.join(f.state, '.publications')),
        [],
      );
    } finally {
      if (previousTrace === undefined) {
        delete process.env['CDM_PROBE_TRACE'];
      } else {
        process.env['CDM_PROBE_TRACE'] = previousTrace;
      }
      await f.cleanup();
    }
  });

  for (const foreign of [
    'orphan',
    'replaced-inode',
    'corrupt-intent',
    'foreign-record',
  ]) {
    it(`does not adopt ${foreign} after interrupted release publication`, async () => {
      const f = await installation();
      try {
        const store = new ReleaseStore(f.state);
        const staged = await store.stage(f.plugin, 'release');
        const final = path.join(f.state, 'releases', staged.releaseId);
        const record = path.join(
          f.state,
          '.records',
          `${staged.releaseId}.json`,
        );
        const intent = path.join(
          f.state,
          '.publications',
          `${staged.releaseId}.json`,
        );
        const originalLink = fs.link.bind(fs);
        const failed = sinon
          .stub(fs, 'link')
          .callsFake(async (source, destination) => {
            if (String(destination) === record) {
              throw new Error('Interrupted record write');
            }
            return await originalLink(source, destination);
          });
        await assert.rejects(store.publish(staged), /Interrupted/);
        failed.restore();
        if (foreign === 'orphan') {
          await rm(intent);
        }
        if (foreign === 'replaced-inode') {
          await rename(final, path.join(f.root, 'owned-release'));
          await fs.cp(f.plugin, final, {recursive: true});
        }
        if (foreign === 'corrupt-intent') {
          await writeFile(intent, '{');
        }
        if (foreign === 'foreign-record') {
          await writeFile(record, 'foreign record', {flag: 'wx'});
        }
        const before = await fs.lstat(final);
        const source = await readFile(path.join(final, 'SOURCE.md'));
        const reopened = new ReleaseStore(f.state);
        await assert.rejects(
          reopened.publish(await reopened.stage(f.plugin, 'release')),
        );
        assert.equal((await fs.lstat(final)).ino, before.ino);
        assert.deepEqual(await readFile(path.join(final, 'SOURCE.md')), source);
        if (foreign === 'foreign-record') {
          assert.equal(await readFile(record, 'utf8'), 'foreign record');
        } else {
          await assert.rejects(fs.lstat(record));
        }
      } finally {
        await f.cleanup();
      }
    });
  }

  it('keeps record publication atomic when its own writer is killed during a partial temp write', async () => {
    const f = await installation();
    try {
      const module = new URL(
        '../../marketplace/lib/release-store.mjs',
        import.meta.url,
      ).href;
      const script = path.join(f.root, 'interrupt-record.mjs');
      await writeFile(
        script,
        `import fs from 'node:fs/promises';\nimport {ReleaseStore} from ${JSON.stringify(module)};\nconst open=fs.open.bind(fs); let writes=0; fs.open=async(...args)=>{const h=await open(...args);if(String(args[0]).endsWith('.tmp') && args[1]==='wx' && ++writes===2)h.writeFile=async()=>{await h.write(Buffer.from('{'));process.kill(process.pid,'SIGKILL');};return h;};\nconst store=new ReleaseStore(${JSON.stringify(f.state)}); await store.publish(await store.stage(${JSON.stringify(f.plugin)},'release'));\n`,
      );
      const signal = await new Promise<NodeJS.Signals | null>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [script]);
          child.once('error', reject);
          child.once('close', (_code, signal) => resolve(signal));
        },
      );
      assert.equal(signal, 'SIGKILL');
      assert.deepEqual(await fs.readdir(path.join(f.state, '.records')), []);
      const intentNames = await fs.readdir(path.join(f.state, '.publications'));
      assert.equal(
        intentNames.filter(name => name.endsWith('.json')).length,
        1,
      );
      assert.equal(intentNames.filter(name => name.endsWith('.tmp')).length, 1);
      const store = new ReleaseStore(f.state);
      const published = await store.publish(
        await store.stage(f.plugin, 'release'),
      );
      assert.equal(
        (await store.readRelease(published.releaseId)).pluginVersion,
        version,
      );
      assert.equal(
        (await fs.readdir(path.join(f.state, 'releases'))).length,
        1,
      );
      assert.equal(
        (await fs.readdir(path.join(f.state, '.records'))).length,
        1,
      );
    } finally {
      await f.cleanup();
    }
  });

  it('reads current during activation and reopens interrupted managed switches', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      const release = await store.publish(
        await store.stage(f.plugin, 'release'),
      );
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const originalRename = fs.rename;
      const rename = sinon
        .stub(fs, 'rename')
        .callsFake(async (source, destination) => {
          entered.resolve();
          await resume.promise;
          return await originalRename(source, destination);
        });
      const activation = store.activate(release, null);
      try {
        await entered.promise;
        assert.equal(await store.readCurrent(), null);
        const reopened = new ReleaseStore(f.state);
        await reopened.ensureState();
        assert.equal(await reopened.readCurrent(), null);
      } finally {
        resume.resolve();
        await activation;
        rename.restore();
      }
      assert.equal((await store.readCurrent())?.releaseId, release.releaseId);
      const leftover = path.join(
        f.state,
        '.current-12345678-1234-4234-8234-123456789abc',
      );
      await symlink(`releases/${release.releaseId}`, leftover);
      const recovered = new ReleaseStore(f.state);
      await recovered.ensureState();
      assert.equal(
        (await recovered.readCurrent())?.releaseId,
        release.releaseId,
      );
      assert.equal(await readlink(leftover), `releases/${release.releaseId}`);
      await rm(leftover);
      await symlink(f.plugin, leftover);
      await assert.rejects(recovered.ensureState());
      await rm(leftover);
      await writeFile(leftover, 'foreign');
      await assert.rejects(recovered.ensureState());
    } finally {
      await f.cleanup();
    }
  });
  it('keeps reads read-only and creates state idempotently without launcher', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      assert.equal(await store.readCurrent(), null);
      await assert.rejects(readFile(path.join(f.state, '.release-store.json')));
      await mkdir(f.state);
      await store.ensureState();
      await store.ensureState();
      await assert.rejects(readFile(path.join(f.state, 'run.sh')));
    } finally {
      await f.cleanup();
    }
  });
  it('publishes only a complete private launcher through a sibling no-replace link', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      const release = await store.publish(
        await store.stage(f.plugin, 'release'),
      );
      await store.activate(release, null);
      const entered = Promise.withResolvers<string>();
      const resume = Promise.withResolvers<void>();
      const originalLink = fs.link.bind(fs);
      sinon.stub(fs, 'link').callsFake(async (source, destination) => {
        entered.resolve(String(source));
        await resume.promise;
        return await originalLink(source, destination);
      });
      const publication = store.ensureLauncher();
      try {
        const temporary = await Promise.race([
          entered.promise,
          publication.then(() => null),
        ]);
        assert.ok(
          temporary,
          'launcher publication must link a complete sibling file',
        );
        assert.equal(path.dirname(temporary), f.state);
        assert.equal((await fs.lstat(temporary)).mode & 0o777, 0o700);
        assert.deepEqual(
          await readFile(temporary),
          await readFile('marketplace/stable-run.sh'),
        );
        await assert.rejects(fs.lstat(path.join(f.state, 'run.sh')));
        const reopened = new ReleaseStore(f.state);
        await reopened.ensureState();
        assert.equal(
          (await reopened.readCurrent())?.releaseId,
          release.releaseId,
        );
      } finally {
        resume.resolve();
        await publication;
      }
      const launcher = path.join(f.state, 'run.sh');
      const before = (await fs.stat(launcher)).mtimeMs;
      assert.equal(await store.ensureLauncher(), false);
      assert.equal((await fs.stat(launcher)).mtimeMs, before);
      assert.deepEqual(
        await readFile(launcher),
        await readFile('marketplace/stable-run.sh'),
      );
    } finally {
      await f.cleanup();
    }
  });
  it('reopens partial inactive launcher files and rejects foreign temporary or final paths', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      await store.ensureState();
      const temporary = path.join(
        f.state,
        '.launcher-12345678-1234-4234-8234-123456789abc',
      );
      await writeFile(temporary, '#!/bin/', {mode: 0o700});
      await new ReleaseStore(f.state).ensureState();
      assert.equal(await store.readCurrent(), null);
      assert.equal(await store.ensureLauncher(), true);
      assert.equal(await readFile(temporary, 'utf8'), '#!/bin/');
      await chmod(temporary, 0o755);
      await assert.rejects(store.ensureState());
      await rm(temporary);
      await symlink(path.join(f.state, 'run.sh'), temporary);
      await assert.rejects(store.ensureState());
      await rm(temporary);
      await mkdir(temporary);
      await assert.rejects(store.ensureState());
      await rm(temporary, {recursive: true});
      await writeFile(temporary, 'partial', {mode: 0o700});
      const info = await fs.lstat(temporary);
      Object.defineProperty(info, 'uid', {value: info.uid + 1});
      const foreignOwner = sinon.stub(fs, 'lstat').callThrough();
      foreignOwner.withArgs(temporary).resolves(info);
      await assert.rejects(store.ensureState());
      foreignOwner.restore();
      await rm(temporary);
      const launcher = path.join(f.state, 'run.sh');
      await rm(launcher);
      await symlink(path.join(f.plugin, 'bin/run.sh'), launcher);
      await assert.rejects(store.ensureLauncher());
      await rm(launcher);
      await writeFile(launcher, 'foreign');
      await assert.rejects(store.ensureLauncher());
      assert.equal(await readFile(launcher, 'utf8'), 'foreign');
    } finally {
      await f.cleanup();
    }
  });
  it('refuses a foreign launcher created after temporary-file verification begins', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      await store.ensureState();
      const launcher = path.join(f.state, 'run.sh');
      const content = Buffer.from('foreign launcher created concurrently');
      const originalRead = fs.readFile.bind(fs);
      let injected = false;
      sinon.stub(fs, 'readFile').callsFake(async (...args) => {
        if (!injected && String(args[0]).includes('/.launcher-')) {
          injected = true;
          await writeFile(launcher, content, {flag: 'wx', mode: 0o700});
        }
        return await originalRead(...args);
      });
      await assert.rejects(store.ensureLauncher(), /launcher/i);
      assert.equal(injected, true);
      assert.deepEqual(await readFile(launcher), content);
    } finally {
      await f.cleanup();
    }
  });
  it('recovers an interrupted two-link publication without promoting an inactive file', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      const release = await store.publish(
        await store.stage(f.plugin, 'release'),
      );
      await store.activate(release, null);
      const module = new URL(
        '../../marketplace/lib/release-store.mjs',
        import.meta.url,
      ).href;
      const script = path.join(f.root, 'interrupt-linked-launcher.mjs');
      await writeFile(
        script,
        `import fs from 'node:fs/promises';\nimport {ReleaseStore} from ${JSON.stringify(module)};\nconst link=fs.link.bind(fs);fs.link=async(...args)=>{await link(...args);process.kill(process.pid,'SIGKILL');};\nawait new ReleaseStore(${JSON.stringify(f.state)}).ensureLauncher();\n`,
      );
      const signal = await new Promise<NodeJS.Signals | null>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [script]);
          child.once('error', reject);
          child.once('close', (_code, signal) => resolve(signal));
        },
      );
      assert.equal(signal, 'SIGKILL');
      const launcher = path.join(f.state, 'run.sh');
      const names = (await fs.readdir(f.state)).filter(name =>
        name.startsWith('.launcher-'),
      );
      assert.equal(names.length, 1);
      const temporary = path.join(f.state, names[0]);
      const finalInfo = await fs.lstat(launcher);
      const pendingInfo = await fs.lstat(temporary);
      assert.equal(finalInfo.ino, pendingInfo.ino);
      assert.equal(finalInfo.dev, pendingInfo.dev);
      assert.equal(finalInfo.nlink, 2);
      const reopened = new ReleaseStore(f.state);
      await reopened.ensureState();
      assert.equal(
        (await reopened.readCurrent())?.releaseId,
        release.releaseId,
      );
      assert.equal(await reopened.ensureLauncher(), false);
      assert.equal((await fs.lstat(launcher)).mtimeMs, finalInfo.mtimeMs);
      assert.deepEqual(
        await readFile(launcher),
        await readFile('marketplace/stable-run.sh'),
      );
      assert.ok(await fs.lstat(temporary));
      const outsideAlias = path.join(f.root, 'outside-alias');
      await fs.link(launcher, outsideAlias);
      await assert.rejects(reopened.ensureState());
      await rm(outsideAlias);
      await rename(launcher, outsideAlias);
      await writeFile(launcher, await readFile('marketplace/stable-run.sh'), {
        mode: 0o700,
      });
      await assert.rejects(reopened.ensureState());
    } finally {
      await f.cleanup();
    }
  });
  it('reuses an exact managed launcher created at the no-replace boundary', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      await store.ensureState();
      const launcher = path.join(f.state, 'run.sh');
      const template = await readFile('marketplace/stable-run.sh');
      const originalRead = fs.readFile.bind(fs);
      let injected = false;
      let mtime = 0;
      sinon.stub(fs, 'readFile').callsFake(async (...args) => {
        if (!injected && String(args[0]).includes('/.launcher-')) {
          injected = true;
          await writeFile(launcher, template, {flag: 'wx', mode: 0o700});
          mtime = (await fs.stat(launcher)).mtimeMs;
        }
        return await originalRead(...args);
      });
      assert.equal(await store.ensureLauncher(), false);
      assert.equal(injected, true);
      assert.equal((await fs.stat(launcher)).mtimeMs, mtime);
      assert.deepEqual(await readFile(launcher), template);
      assert.equal(
        (await fs.readdir(f.state)).filter(name =>
          name.startsWith('.launcher-'),
        ).length,
        0,
      );
    } finally {
      await f.cleanup();
    }
  });
  it('retains the readable target when its launcher publisher is interrupted before link', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      const release = await store.publish(
        await store.stage(f.plugin, 'release'),
      );
      await store.activate(release, null);
      const module = new URL(
        '../../marketplace/lib/release-store.mjs',
        import.meta.url,
      ).href;
      const script = path.join(f.root, 'interrupt-launcher.mjs');
      await writeFile(
        script,
        `import fs from 'node:fs/promises';\nimport {ReleaseStore} from ${JSON.stringify(module)};\nfs.link=async()=>process.kill(process.pid,'SIGKILL');\nawait new ReleaseStore(${JSON.stringify(f.state)}).ensureLauncher();\n`,
      );
      const signal = await new Promise<NodeJS.Signals | null>(
        (resolve, reject) => {
          const child = spawn(process.execPath, [script]);
          child.once('error', reject);
          child.once('close', (_code, signal) => resolve(signal));
        },
      );
      assert.equal(signal, 'SIGKILL');
      await assert.rejects(fs.lstat(path.join(f.state, 'run.sh')));
      const leftovers = (await fs.readdir(f.state)).filter(name =>
        name.startsWith('.launcher-'),
      );
      assert.equal(leftovers.length, 1);
      const reopened = new ReleaseStore(f.state);
      await reopened.ensureState();
      assert.equal(
        (await reopened.readCurrent())?.releaseId,
        release.releaseId,
      );
      await reopened.ensureLauncher();
      assert.deepEqual(
        await readFile(path.join(f.state, 'run.sh')),
        await readFile('marketplace/stable-run.sh'),
      );
      assert.ok(await fs.lstat(path.join(f.state, leftovers[0])));
    } finally {
      await f.cleanup();
    }
  });
  it('upgrades modern recovery identity and reuses the release content', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      const recovery = await store.publish(
        await store.stage(f.plugin, 'legacy-recovery'),
      );
      assert.equal(recovery.kind, 'release');
      const release = await store.publish(
        await store.stage(f.plugin, 'release'),
      );
      assert.equal(release.releaseId, recovery.releaseId);
      await store.activate(release, null);
      const file = path.join(f.state, '.records', `${release.releaseId}.json`);
      await writeFile(
        file,
        JSON.stringify({...release, directory: '/untrusted/path'}),
      );
      assert.equal((await store.readCurrent())?.directory, release.directory);
    } finally {
      await f.cleanup();
    }
  });
  it('does not publish a failed probe and refuses symlinked destinations', async () => {
    const f = await installation('schema');
    try {
      const store = new ReleaseStore(f.state);
      await assert.rejects(
        store.publish(await store.stage(f.plugin, 'release')),
      );
      assert.equal(await store.readCurrent(), null);
      await rm(path.join(f.state, 'releases'), {recursive: true});
      await symlink(f.root, path.join(f.state, 'releases'));
      await assert.rejects(store.ensureState());
    } finally {
      await f.cleanup();
    }
  });
  it('rejects a changed stage before executing it', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      const staged = await store.stage(f.plugin, 'release');
      const touched = path.join(f.root, 'executed');
      await writeFile(
        path.join(staged.directory, 'bin/run.sh'),
        `touch '${touched}'\nprintf 'bad stdout\\n'\n`,
      );
      await assert.rejects(store.publish(staged));
      await assert.rejects(readFile(touched));
    } finally {
      await f.cleanup();
    }
  });
  it('accepts an old OMP engine field without depending on either client manifest', async () => {
    const f = await installation();
    try {
      const file = path.join(f.plugin, 'omp/package.json');
      const manifest = JSON.parse(await readFile(file, 'utf8'));
      manifest.engines = {omp: '19.0.0'};
      await writeFile(file, JSON.stringify(manifest));
      assert.equal((await inspectPlugin(f.plugin)).version, version);
      await assert.rejects(fs.lstat(path.join(f.plugin, '.claude-plugin')), {
        code: 'ENOENT',
      });
      await assert.rejects(fs.lstat(path.join(f.plugin, '.codex-plugin')), {
        code: 'ENOENT',
      });
    } finally {
      await f.cleanup();
    }
  });
  it('stages an independent copy, publishes once and activates atomically', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      assert.equal((await inspectPlugin(f.plugin)).version, version);
      const staged = await store.stage(f.plugin, 'release');
      assert.equal(await store.readCurrent(), null);
      const first = await store.publish(staged);
      const second = await store.publish(
        await store.stage(f.plugin, 'release'),
      );
      assert.equal(second.releaseId, first.releaseId);
      await rm(f.plugin, {recursive: true});
      await store.activate(first, null);
      assert.equal((await store.readCurrent())?.releaseId, first.releaseId);
      assert.equal(
        await readlink(path.join(f.state, 'current')),
        `releases/${first.releaseId}`,
      );
      await assert.rejects(store.activate(first, null));
      await writeFile(path.join(first.directory, 'SOURCE.md'), 'tampered');
      await assert.rejects(store.readCurrent());
    } finally {
      await f.cleanup();
    }
  });
  it('rejects same version with different content and preserves relative symlinks', async () => {
    const f = await installation();
    try {
      await symlink('../SOURCE.md', path.join(f.plugin, 'bin/source'));
      const store = new ReleaseStore(f.state);
      const first = await store.publish(await store.stage(f.plugin, 'release'));
      assert.equal(
        await readlink(path.join(first.directory, 'bin/source')),
        '../SOURCE.md',
      );
      await chmod(path.join(f.plugin, 'bin/run.sh'), 0o600);
      await assert.rejects(
        store.publish(await store.stage(f.plugin, 'release')),
      );
      await symlink('/tmp', path.join(f.plugin, 'outside'));
      await assert.rejects(store.stage(f.plugin, 'release'));
      await rm(path.join(f.plugin, 'outside'));
      await writeFile(path.join(f.root, 'external'), 'private');
      await symlink('../external', path.join(f.plugin, 'outside'));
      await assert.rejects(store.stage(f.plugin, 'release'));
    } finally {
      await f.cleanup();
    }
  });
  it('rejects foreign state and intersections including symlinked parents before writing', async () => {
    const f = await installation();
    try {
      await mkdir(f.state);
      await writeFile(path.join(f.state, 'foreign'), 'keep');
      await assert.rejects(
        new ReleaseStore(f.state).stage(f.plugin, 'release'),
      );
      await assert.rejects(
        new ReleaseStore(path.join(f.plugin, 'state')).stage(
          f.plugin,
          'release',
        ),
      );
      await symlink(f.plugin, path.join(f.root, 'alias'));
      await assert.rejects(
        new ReleaseStore(path.join(f.root, 'alias/new/state')).stage(
          f.plugin,
          'release',
        ),
      );
      await rm(f.state, {recursive: true});
      await assert.rejects(new ReleaseStore(f.root).stage(f.plugin, 'release'));
    } finally {
      await f.cleanup();
    }
  });
  it('refuses foreign current and launcher and discards only private staging', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      const staged = await store.stage(f.plugin, 'release');
      await assert.rejects(
        store.discardStage({...staged, directory: f.plugin}),
      );
      await store.discardStage(staged);
      await assert.rejects(readFile(path.join(staged.directory, 'SOURCE.md')));
      assert.equal(await store.ensureLauncher(), true);
      assert.equal(await store.ensureLauncher(), false);
      await writeFile(path.join(f.state, 'run.sh'), 'foreign');
      await assert.rejects(store.ensureLauncher());
      await writeFile(path.join(f.state, 'current'), 'foreign');
      await assert.rejects(store.readCurrent());
      await rm(path.join(f.state, 'current'));
      await symlink(f.plugin, path.join(f.state, 'current'));
      await assert.rejects(store.readCurrent());
    } finally {
      await f.cleanup();
    }
  });
  it('launcher preserves argv/env, follows switch and rejects lost/foreign targets', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      await store.ensureLauncher();
      const launcher = path.join(f.state, 'run.sh');
      const run = promisify(execFile);
      for (const id of ['A', 'B']) {
        const directory = path.join(f.state, 'releases', id);
        await mkdir(path.join(directory, 'bin'), {recursive: true});
        await writeFile(
          path.join(directory, 'bin/run.sh'),
          `printf '%s\\n' '${id}' "$@" "$CDM_EXTRA_ARGS" "$CDM_FILESYSTEM_ROOT"\n`,
        );
        await writeFile(path.join(f.state, '.records', `${id}.json`), '{}');
        await rm(path.join(f.state, 'current'), {force: true});
        await symlink(`releases/${id}`, path.join(f.state, 'current'));
        const result = await run('sh', [launcher, 'space value', 'кириллица'], {
          env: {
            ...process.env,
            CDM_EXTRA_ARGS: '--keep value',
            CDM_FILESYSTEM_ROOT: '/каталог files',
          },
        });
        assert.equal(
          result.stdout,
          `${id}\nspace value\nкириллица\n--keep value\n/каталог files\n`,
        );
        assert.equal(result.stderr, '');
      }
      await rm(path.join(f.state, 'releases/B'), {recursive: true});
      await assert.rejects(run('sh', [launcher]), error => {
        assert.ok(
          error instanceof Error && 'stdout' in error && 'stderr' in error,
        );
        assert.equal(error.stdout, '');
        assert.match(String(error.stderr), /current|release/);
        return true;
      });
      await rm(path.join(f.state, 'current'));
      await symlink(f.plugin, path.join(f.state, 'current'));
      await assert.rejects(run('sh', [launcher]));
    } finally {
      await f.cleanup();
    }
  });
  for (const link of ['entrypoint', 'bin']) {
    it(`launches a published release with an internal ${link} symlink`, async () => {
      const f = await installation();
      try {
        if (link === 'entrypoint') {
          await mkdir(path.join(f.plugin, 'scripts'));
          await rename(
            path.join(f.plugin, 'bin/run.sh'),
            path.join(f.plugin, 'scripts/run.sh'),
          );
          await symlink('../scripts/run.sh', path.join(f.plugin, 'bin/run.sh'));
        } else {
          await rename(
            path.join(f.plugin, 'bin'),
            path.join(f.plugin, 'scripts'),
          );
          await symlink('scripts', path.join(f.plugin, 'bin'));
        }
        const store = new ReleaseStore(f.state);
        const record = await store.publish(
          await store.stage(f.plugin, 'release'),
        );
        await store.activate(record, null);
        await store.ensureLauncher();
        assert.equal(
          await readlink(
            path.join(
              record.directory,
              link === 'entrypoint' ? 'bin/run.sh' : 'bin',
            ),
          ),
          link === 'entrypoint' ? '../scripts/run.sh' : 'scripts',
        );
        const child = spawn('sh', [path.join(f.state, 'run.sh')]);
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', data => {
          stdout += data.toString();
        });
        child.stderr.on('data', data => {
          stderr += data.toString();
        });
        child.stdin.on('error', () => {});
        const done = new Promise(resolve => child.once('close', resolve));
        try {
          child.stdin.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'initialize',
              params: {},
            }) + '\n',
          );
          assert.equal(await done, 0, stderr);
          assert.equal(JSON.parse(stdout).result.serverInfo.version, version);
        } finally {
          child.kill();
          await done;
        }
      } finally {
        await f.cleanup();
      }
    });
  }
  it('rejects external, absolute, dangling and cyclic launcher symlinks', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      await store.ensureLauncher();
      const release = path.join(f.state, 'releases/A');
      const outside = path.join(f.root, 'outside');
      await mkdir(path.join(release, 'bin'), {recursive: true});
      await mkdir(path.join(release, 'scripts'));
      await mkdir(outside);
      await writeFile(path.join(outside, 'run.sh'), 'printf escaped');
      await writeFile(path.join(release, 'scripts/run.sh'), 'printf internal');
      await writeFile(path.join(f.state, '.records/A.json'), '{}');
      await symlink('releases/A', path.join(f.state, 'current'));
      const run = promisify(execFile);
      const entrypoint = path.join(release, 'bin/run.sh');
      for (const target of [
        path.join(outside, 'run.sh'),
        path.relative(path.dirname(entrypoint), path.join(outside, 'run.sh')),
        path.join(release, 'scripts/run.sh'),
        'missing.sh',
        'run.sh',
      ]) {
        await symlink(target, entrypoint);
        await assert.rejects(
          run('sh', [path.join(f.state, 'run.sh')]),
          error => {
            assert.ok(
              error instanceof Error && 'stdout' in error && 'stderr' in error,
            );
            assert.equal(error.stdout, '');
            assert.match(String(error.stderr), /current|release/);
            return true;
          },
        );
        await rm(entrypoint);
      }
      await rm(path.join(release, 'bin'), {recursive: true});
      for (const target of [outside, path.relative(release, outside)]) {
        await symlink(target, path.join(release, 'bin'));
        await assert.rejects(
          run('sh', [path.join(f.state, 'run.sh')]),
          error => {
            assert.ok(error instanceof Error && 'stdout' in error);
            assert.equal(error.stdout, '');
            return true;
          },
        );
        await rm(path.join(release, 'bin'));
      }
    } finally {
      await f.cleanup();
    }
  });
  it('removes only catalogs of a successfully retired release and preserves busy and rollback catalogs', async () => {
    const f = await retentionFixture();
    const index = async (releaseId: string, profileHash: string) => {
      const key = `${releaseId}:${profileHash.repeat(64)}`;
      const name = `omp-tools-${createHash('sha256').update(key).digest('hex')}.json`;
      const file = path.join(f.state, name);
      const bytes = JSON.stringify({version: 1, key, tools: []}) + '\n';
      await writeFile(file, bytes, {mode: 0o600});
      return {file, bytes};
    };
    try {
      const a = await index(f.a.releaseId, 'a');
      const aOther = await index(f.a.releaseId, 'b');
      const b = await index(f.b.releaseId, 'a');
      const c = await index(f.c.releaseId, 'a');
      const foreign = await index(`1.0.0-y.1234567-${'f'.repeat(64)}`, 'a');
      const record = path.join(f.state, '.records', `${f.b.releaseId}.json`);
      const beforeRecord = await readFile(record);
      const busy = processSnapshot(
        `${process.pid} node fixture\n42 node ${f.a.directory}/server/entry.js\n`,
      );
      assert.deepEqual(await f.store.prune(f.c.releaseId, f.b.releaseId), [
        f.a.releaseId,
      ]);
      for (const entry of [a, aOther, b, c, foreign]) {
        assert.equal(await readFile(entry.file, 'utf8'), entry.bytes);
      }
      busy.restore();
      processSnapshot();
      assert.deepEqual(await f.store.prune(f.c.releaseId, f.b.releaseId), []);
      for (const entry of [a, aOther]) {
        await assert.rejects(fs.lstat(entry.file), {code: 'ENOENT'});
      }
      for (const entry of [b, c, foreign]) {
        assert.equal(await readFile(entry.file, 'utf8'), entry.bytes);
      }
      assert.deepEqual(await readFile(record), beforeRecord);
      await f.store.activate(f.b, f.c.releaseId);
      assert.deepEqual(await f.store.prune(f.b.releaseId, f.c.releaseId), []);
      assert.equal(await readFile(b.file, 'utf8'), b.bytes);
      assert.equal(await readFile(c.file, 'utf8'), c.bytes);
    } finally {
      sinon.restore();
      await f.cleanup();
    }
  });

  it('keeps a catalog when release removal is interrupted', async () => {
    const f = await retentionFixture();
    try {
      const key = `${f.a.releaseId}:${'a'.repeat(64)}`;
      const file = path.join(
        f.state,
        `omp-tools-${createHash('sha256').update(key).digest('hex')}.json`,
      );
      const bytes = JSON.stringify({version: 1, key, tools: []}) + '\n';
      await writeFile(file, bytes, {mode: 0o600});
      processSnapshot();
      const original = fs.rm.bind(fs);
      sinon.stub(fs, 'rm').callsFake(async (target, options) => {
        if (
          String(target).endsWith('/release') &&
          String(target).includes('/retire-')
        ) {
          throw new Error('Interrupted release deletion');
        }
        await original(target, options);
      });
      await assert.rejects(
        f.store.prune(f.c.releaseId, f.b.releaseId),
        /Interrupted release deletion/,
      );
      assert.equal(await readFile(file, 'utf8'), bytes);
      assert.equal((await f.store.readCurrent())?.releaseId, f.c.releaseId);
    } finally {
      sinon.restore();
      await f.cleanup();
    }
  });

  it('keeps the actual prior release through downgrade and removes only surplus pairs', async () => {
    const f = await retentionFixture();
    try {
      const {store, b, c} = f;
      await store.activate(b, c.releaseId);
      const releases = path.join(f.state, 'releases');
      const records = path.join(f.state, '.records');
      const before = await Promise.all(
        [b, c].map(async record => ({
          record: await readFile(
            path.join(records, `${record.releaseId}.json`),
          ),
          content: await inspectPlugin(record.directory),
        })),
      );
      await fs.utimes(b.directory, 1, 1);
      processSnapshot();
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.deepEqual(await store.prune(b.releaseId, c.releaseId), []);
        assert.deepEqual(
          (await fs.readdir(releases)).sort(),
          [b.releaseId, c.releaseId].sort(),
        );
        assert.deepEqual(
          (await fs.readdir(records)).sort(),
          [b.releaseId + '.json', c.releaseId + '.json'].sort(),
        );
        assert.deepEqual(
          await Promise.all(
            [b, c].map(async record => ({
              record: await readFile(
                path.join(records, `${record.releaseId}.json`),
              ),
              content: await inspectPlugin(record.directory),
            })),
          ),
          before,
        );
        assert.equal((await store.readCurrent())?.releaseId, b.releaseId);
      }
      await store.activate(c, b.releaseId);
      assert.equal((await store.readCurrent())?.releaseId, c.releaseId);
      await store.activate(b, c.releaseId);
    } finally {
      await f.cleanup();
    }
  });

  it('defers every surplus release when an MCP process title hides its release path', async () => {
    for (const command of [
      'chrome-devtools-mcp',
      'chrome-devtools-mcp   \t',
      'chrome-devtools-mcp --browserUrl http://127.0.0.1:9333',
    ]) {
      const f = await retentionFixture();
      const next = await installation('release', '1.17.0-y.1234567');
      try {
        const d = await f.store.publish(
          await f.store.stage(next.plugin, 'release'),
        );
        const snapshot = processSnapshot(
          `${process.pid} node fixture\n42 ${command}\n`,
        );
        try {
          assert.deepEqual(
            await f.store.prune(f.c.releaseId, f.b.releaseId),
            [f.a.releaseId, d.releaseId].sort(),
          );
          for (const record of [f.a, f.b, f.c, d]) {
            assert.equal(
              (await f.store.readRelease(record.releaseId)).releaseId,
              record.releaseId,
            );
          }
          assert.equal((await f.store.readCurrent())?.releaseId, f.c.releaseId);
        } finally {
          snapshot.restore();
        }
      } finally {
        await f.cleanup();
        await next.cleanup();
      }
    }
  });

  it('keeps pruning selective for visible release paths and ignores incidental MCP title text', async () => {
    for (const command of [
      'chrome-devtools-mcp-other',
      'other-chrome-devtools-mcp',
      'node /foreign/chrome-devtools-mcp',
      'node --label chrome-devtools-mcp',
      'visible-release',
    ]) {
      const f = await retentionFixture();
      const next = await installation('release', '1.17.0-y.1234567');
      try {
        const d = await f.store.publish(
          await f.store.stage(next.plugin, 'release'),
        );
        const visible = command === 'visible-release';
        const snapshot = processSnapshot(
          `${process.pid} node fixture\n42 ${
            visible
              ? `chrome-devtools-mcp ${f.a.directory}/bin/hold.mjs`
              : command
          }\n`,
        );
        try {
          assert.deepEqual(
            await f.store.prune(f.c.releaseId, f.b.releaseId),
            visible ? [f.a.releaseId] : [],
          );
          await assert.rejects(fs.lstat(d.directory), {code: 'ENOENT'});
          if (visible) {
            await f.store.readRelease(f.a.releaseId);
          } else {
            await assert.rejects(fs.lstat(f.a.directory), {code: 'ENOENT'});
          }
        } finally {
          snapshot.restore();
        }
      } finally {
        await f.cleanup();
        await next.cleanup();
      }
    }
  });

  it('defers a live physical release until another switch', async () => {
    const f = await retentionFixture(true);
    const next = await installation('release', '1.17.0-y.1234567');
    let child: ChildProcess | undefined;
    let done: Promise<unknown[]> | undefined;
    try {
      const {store, a, b, c} = f;
      await store.activate(a, c.releaseId);
      await store.ensureLauncher();
      child = spawn('sh', [path.join(f.state, 'run.sh'), '--retention-live']);
      done = once(child, 'close');
      assert.ok(child.stdout && child.stdin);
      const [ready] = await deadline(once(child.stdout, 'data'));
      assert.equal(String(ready), 'ready\n');
      await store.activate(b, a.releaseId);
      await store.activate(c, b.releaseId);
      assert.deepEqual(await store.prune(c.releaseId, b.releaseId), [
        a.releaseId,
      ]);
      const resource = deadline(once(child.stdout, 'data'));
      child.stdin.write('read\n');
      assert.equal(String((await resource)[0]), 'A\n');
      child.stdin.end();
      assert.equal((await deadline(done))[0], 0);
      const d = await store.publish(await store.stage(next.plugin, 'release'));
      await store.activate(d, c.releaseId);
      // После выхода дочернего процесса исключаем влияние посторонних MCP.
      processSnapshot();
      assert.deepEqual(await store.prune(d.releaseId, c.releaseId), []);
      for (const record of [a, b]) {
        await assert.rejects(fs.lstat(record.directory), {code: 'ENOENT'});
        await assert.rejects(
          fs.lstat(path.join(f.state, '.records', `${record.releaseId}.json`)),
          {code: 'ENOENT'},
        );
      }
    } finally {
      child?.kill('SIGKILL');
      if (done) {
        await deadline(done);
      }
      await f.cleanup();
      await next.cleanup();
    }
  });

  for (const command of [
    'intermediate',
    'id-boundary',
    'root-boundary',
    'launcher-boundary',
    'stable',
    'alias-stable',
  ]) {
    it(`matches physical process paths safely (${command})`, async () => {
      const f = await retentionFixture();
      try {
        const alias = path.join(f.root, 'alias');
        await symlink(f.root, alias);
        const store = new ReleaseStore(path.join(alias, 'state files'));
        const root = await fs.realpath(f.state);
        const commandPath =
          command === 'stable'
            ? path.join(root, 'run.sh')
            : command === 'alias-stable'
              ? path.join(alias, 'state files/run.sh')
              : command === 'launcher-boundary'
                ? path.join(root, 'run.sh-other')
                : command === 'id-boundary'
                  ? path.join(
                      root,
                      'releases',
                      f.a.releaseId + '-other',
                      'bin/run.sh',
                    )
                  : command === 'root-boundary'
                    ? '/foreign' +
                      path.join(root, 'releases', f.a.releaseId, 'bin/run.sh')
                    : path.join(root, 'releases', f.a.releaseId, 'bin/run.sh');
        processSnapshot(`${process.pid} node fixture\n42 sh ${commandPath}\n`);
        const busy = !command.endsWith('boundary');
        assert.deepEqual(
          await store.prune(f.c.releaseId, f.b.releaseId),
          busy ? [f.a.releaseId] : [],
        );
        if (busy) {
          assert.equal(
            (await store.readRelease(f.a.releaseId)).releaseId,
            f.a.releaseId,
          );
        } else {
          await assert.rejects(fs.lstat(f.a.directory), {code: 'ENOENT'});
        }
      } finally {
        await f.cleanup();
      }
    });
  }

  for (const damage of [
    'wrong-current',
    'wrong-previous',
    'missing-previous',
    'same-id',
    'missing-lock',
    'foreign-lock',
    'lock-hardlink',
    'state-mode',
    'foreign-root',
    'foreign-owner',
    'record-hardlink',
    'record-directory',
    'record-link',
    'root-link',
    'orphan',
    'temporary-current',
    'publication',
    'same-version',
    'replaced-inode',
    'replaced-record',
    'changed-current',
    'changed-lock',
  ]) {
    it(`refuses unsafe disposal (${damage})`, async () => {
      const f = await retentionFixture();
      const undo: Array<() => Promise<void>> = [];
      try {
        const {store, a, b, c} = f;
        const outside = path.join(f.root, 'outside');
        await writeFile(outside, 'private external sentinel');
        const before = await readFile(outside);
        const record = path.join(f.state, '.records', `${a.releaseId}.json`);
        const saved = path.join(f.root, 'saved');
        const replace = async (file: string, link: boolean) => {
          await rename(file, saved);
          if (link) {
            await symlink(outside, file);
          } else {
            await fs.cp(saved, file, {recursive: true});
          }
          undo.push(async () => {
            await rm(file, {recursive: true});
            await rename(saved, file);
          });
        };
        if (damage === 'missing-lock') {
          const file = path.join(f.state, 'update.lock');
          await rename(file, saved);
          undo.push(() => rename(saved, file));
        } else if (damage === 'foreign-lock') {
          const file = path.join(f.state, 'update.lock');
          const bytes = await readFile(file);
          await writeFile(
            file,
            JSON.stringify({schemaVersion: 1, pid: process.pid + 1}),
          );
          undo.push(() => writeFile(file, bytes));
        } else if (damage === 'state-mode') {
          await chmod(f.state, 0o755);
          undo.push(() => chmod(f.state, 0o700));
        } else if (damage === 'foreign-root') {
          const file = path.join(f.state, '.release-store.json');
          const bytes = await readFile(file);
          await writeFile(file, 'foreign');
          undo.push(() => writeFile(file, bytes));
        } else if (damage === 'foreign-owner') {
          const info = await fs.lstat(f.state);
          Object.defineProperty(info, 'uid', {value: info.uid + 1});
          const owner = sinon.stub(fs, 'lstat').callThrough();
          owner.withArgs(f.state).resolves(info);
          undo.push(async () => {
            owner.restore();
          });
        } else if (damage.endsWith('hardlink')) {
          const file =
            damage === 'lock-hardlink'
              ? path.join(f.state, 'update.lock')
              : record;
          await fs.link(file, saved);
          undo.push(() => rm(saved));
        } else if (damage === 'record-directory') {
          const bytes = await readFile(record);
          await writeFile(record, JSON.stringify({...a, directory: outside}));
          undo.push(() => writeFile(record, bytes));
        } else if (damage === 'record-link' || damage === 'root-link') {
          await replace(damage === 'record-link' ? record : a.directory, true);
        } else if (damage === 'orphan') {
          const file = path.join(f.state, 'releases', 'unrecorded');
          await mkdir(file);
          undo.push(() => rm(file, {recursive: true}));
        } else if (damage === 'temporary-current') {
          const file = path.join(
            f.state,
            '.current-12345678-1234-4123-8123-123456789abc',
          );
          await symlink(`releases/${c.releaseId}`, file);
          undo.push(() => rm(file));
        } else if (damage === 'publication') {
          const file = path.join(f.state, '.publications', 'unfinished.json');
          await writeFile(file, '{}', {mode: 0o600});
          undo.push(() => rm(file));
        }
        if (damage === 'same-version') {
          const {record: archive, file} = await retainArchive(
            f.plugin,
            f.state,
            'release',
          );
          undo.push(async () => {
            await rm(file);
            await rm(archive.directory, {recursive: true});
          });
        }
        processSnapshot(undefined, async () => {
          if (damage === 'replaced-inode' || damage === 'replaced-record') {
            await replace(
              damage === 'replaced-inode' ? a.directory : record,
              false,
            );
          } else if (damage === 'changed-current') {
            await store.activate(b, c.releaseId);
            undo.push(() => store.activate(c, b.releaseId));
          } else if (damage === 'changed-lock') {
            await replace(path.join(f.state, 'update.lock'), false);
          }
        });
        await assert.rejects(
          store.prune(
            damage === 'wrong-current' ? a.releaseId : c.releaseId,
            damage === 'wrong-previous'
              ? '../outside'
              : damage === 'missing-previous'
                ? 'not-published'
                : damage === 'same-id'
                  ? c.releaseId
                  : b.releaseId,
          ),
        );
        assert.deepEqual(await readFile(outside), before);
        for (const restore of undo.reverse()) {
          await restore();
        }
        undo.length = 0;
        assert.equal((await store.readCurrent())?.releaseId, c.releaseId);
        assert.equal(
          (await store.readRelease(b.releaseId)).releaseId,
          b.releaseId,
        );
        assert.equal(
          (await store.readRelease(a.releaseId)).releaseId,
          a.releaseId,
        );
      } finally {
        for (const restore of undo.reverse()) {
          await restore();
        }
        await f.cleanup();
      }
    });
  }

  for (const failure of [
    'missing',
    'overflow',
    'timeout',
    'empty',
    'truncated',
    'invisible-self',
    'stderr',
    'secret',
  ]) {
    it(`preserves all pairs on an unreliable process snapshot (${failure})`, async () => {
      const f = await retentionFixture();
      try {
        const secret = 'PRIVATE_PROCESS_SENTINEL';
        if (['missing', 'overflow', 'timeout', 'secret'].includes(failure)) {
          sinon.stub(childProcess, 'execFile').yields(
            Object.assign(new Error(secret), {
              code:
                failure === 'missing'
                  ? 'ENOENT'
                  : failure === 'overflow'
                    ? 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
                    : failure === 'timeout'
                      ? 'ETIMEDOUT'
                      : 1,
            }),
            secret,
            secret,
          );
        } else if (failure === 'stderr') {
          sinon
            .stub(childProcess, 'execFile')
            .yields(null, `${process.pid} node fixture\n`, secret);
        } else {
          processSnapshot(
            failure === 'empty'
              ? ''
              : failure === 'truncated'
                ? `${process.pid} node ${secret}`
                : `42 node ${secret}\n`,
          );
        }
        await assert.rejects(
          f.store.prune(f.c.releaseId, f.b.releaseId),
          error => {
            assert.ok(error instanceof Error);
            assert.ok(
              !JSON.stringify(
                error,
                Object.getOwnPropertyNames(error),
              ).includes(secret),
            );
            return true;
          },
        );
        assert.equal(
          (await f.store.readRelease(f.a.releaseId)).releaseId,
          f.a.releaseId,
        );
        assert.equal((await f.store.readCurrent())?.releaseId, f.c.releaseId);
      } finally {
        await f.cleanup();
      }
    });
  }

  it('does not inspect processes when only the protected pair remains', async () => {
    const f = await retentionFixture();
    try {
      const snapshot = processSnapshot();
      await f.store.prune(f.c.releaseId, f.b.releaseId);
      const [program, args, options] = snapshot.firstCall.args;
      assert.equal(
        program,
        process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps',
      );
      assert.deepEqual(args, [
        '-ww',
        '-U',
        String(process.getuid?.()),
        '-o',
        process.platform === 'darwin' ? 'pid=,command=' : 'pid=,args=',
      ]);
      assert.equal(options?.encoding, 'utf8');
      assert.ok(options && 'timeout' in options && Number(options.timeout) > 0);
      assert.ok(
        options && 'maxBuffer' in options && Number(options.maxBuffer) > 0,
      );
      snapshot.restore();
      sinon
        .stub(childProcess, 'execFile')
        .throws(new Error('Process inspection forbidden'));
      assert.deepEqual(await f.store.prune(f.c.releaseId, f.b.releaseId), []);
    } finally {
      await f.cleanup();
    }
  });

  for (const interruption of [
    'record-move',
    'record-moved',
    'directory-move',
    'directory-moved',
    'directory-remove',
    'record-remove',
    'quarantine-remove',
  ]) {
    it(`interrupted retirement leaves current and rollback usable (${interruption})`, async () => {
      const f = await retentionFixture();
      try {
        const foreign = path.join(
          f.state,
          '.staging',
          'retire-12345678-1234-4123-8123-123456789abc',
        );
        await mkdir(foreign, {mode: 0o700});
        await writeFile(path.join(foreign, 'foreign'), 'keep staging sentinel');
        processSnapshot();
        const originalRename = fs.rename.bind(fs);
        sinon.stub(fs, 'rename').callsFake(async (source, destination) => {
          if (
            (interruption === 'record-move' &&
              String(source).endsWith(`${f.a.releaseId}.json`)) ||
            (interruption === 'directory-move' &&
              String(source) === f.a.directory)
          ) {
            throw new Error('Retirement interrupted');
          }
          await originalRename(source, destination);
          if (
            (interruption === 'record-moved' &&
              String(source).endsWith(`${f.a.releaseId}.json`)) ||
            (interruption === 'directory-moved' &&
              String(source) === f.a.directory)
          ) {
            throw new Error('Retirement interrupted');
          }
        });
        const originalRm = fs.rm.bind(fs);
        sinon.stub(fs, 'rm').callsFake(async (file, options) => {
          if (
            interruption === 'directory-remove' &&
            String(file).includes('/retire-') &&
            String(file).endsWith('/release')
          ) {
            await rm(path.join(String(file), 'SOURCE.md'));
            throw new Error('Retirement interrupted');
          }
          await originalRm(file, options);
        });
        const originalUnlink = fs.unlink.bind(fs);
        sinon.stub(fs, 'unlink').callsFake(async file => {
          if (
            interruption === 'record-remove' &&
            String(file).includes('/retire-')
          ) {
            throw new Error('Retirement interrupted');
          }
          await originalUnlink(file);
        });
        const originalRmdir = fs.rmdir.bind(fs);
        sinon
          .stub(fs, 'rmdir')
          .callsFake(async (...args: Parameters<typeof fs.rmdir>) => {
            if (
              interruption === 'quarantine-remove' &&
              String(args[0]).includes('/retire-')
            ) {
              throw new Error('Retirement interrupted');
            }
            await originalRmdir(...args);
          });
        await assert.rejects(
          f.store.prune(f.c.releaseId, f.b.releaseId),
          /Retirement interrupted/,
        );
        const reopened = new ReleaseStore(f.state);
        assert.equal((await reopened.readCurrent())?.releaseId, f.c.releaseId);
        assert.equal(
          (await reopened.readRelease(f.b.releaseId)).releaseId,
          f.b.releaseId,
        );
        for (const name of await fs.readdir(path.join(f.state, '.records'))) {
          const record = JSON.parse(
            await readFile(path.join(f.state, '.records', name), 'utf8'),
          );
          assert.ok(
            (
              await fs.lstat(path.join(f.state, 'releases', record.releaseId))
            ).isDirectory(),
          );
        }
        assert.equal(
          await readFile(path.join(foreign, 'foreign'), 'utf8'),
          'keep staging sentinel',
        );
      } finally {
        sinon.restore();
        await f.cleanup();
      }
    });
  }

  it('pins a running process to the physical release after current switches', async () => {
    const f = await installation();
    try {
      const store = new ReleaseStore(f.state);
      await store.ensureLauncher();
      for (const id of ['A', 'B']) {
        const directory = path.join(f.state, 'releases', id);
        await mkdir(path.join(directory, 'bin'), {recursive: true});
        await writeFile(path.join(directory, 'label'), id);
        await writeFile(
          path.join(directory, 'bin/run.sh'),
          `printf 'ready\\n'\nread ignored\ncat "$(dirname "$0")/../label"\n`,
        );
        await writeFile(path.join(f.state, '.records', `${id}.json`), '{}');
      }
      await symlink('releases/A', path.join(f.state, 'current'));
      const child = spawn('sh', [path.join(f.state, 'run.sh')]);
      let output = '';
      child.stdout.on('data', data => {
        output += data.toString();
      });
      const done = new Promise(resolve => child.once('close', resolve));
      try {
        await new Promise(resolve => child.stdout.once('data', resolve));
        await symlink('releases/B', path.join(f.state, 'next'));
        const {rename} = await import('node:fs/promises');
        await rename(path.join(f.state, 'next'), path.join(f.state, 'current'));
        child.stdin.end('\n');
        assert.equal(await done, 0);
        assert.equal(output, 'ready\nA');
      } finally {
        child.kill();
        await done;
      }
    } finally {
      await f.cleanup();
    }
  });
});
