// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';

import {createTempDir} from './utils.js';

function packageFixture(root: string): void {
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(
    'scripts/verify-npm-package.js',
    path.join(root, 'scripts/verify-npm-package.js'),
  );
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'package-verification-fixture',
      version: '1.0.0',
      type: 'module',
      files: ['out/Default/gen/src', 'LICENSE', 'LICENSE-APACHE'],
      scripts: {prepare: 'node -e "process.exit(99)"'},
    }),
  );
  for (const file of [
    'LICENSE',
    'LICENSE-APACHE',
    'index.js',
    'buildInfo.js',
    'serverInfo.js',
    'bin/chrome-devtools-mcp.js',
    'bin/chrome-devtools-mcp-main.js',
    'third_party/index.js',
    'third_party/browser.js',
    'third_party/devtools-formatter-worker.js',
    'third_party/devtools-heap-snapshot-worker.js',
    'third_party/lighthouse-devtools-mcp-bundle.js',
    'third_party/THIRD_PARTY_NOTICES',
    'third_party/issue-descriptions/example.md',
    'ownership/session-state.mjs',
    'agentChrome/startup.mjs',
    'agentChrome/cdp.mjs',
    'agentChrome/recovery.mjs',
    'agentChrome/system.mjs',
    'tools/cookies.js',
    'tools/networkOverrides.js',
    'utils/backgroundPopup.js',
  ]) {
    const target = path.join(
      root,
      file.startsWith('LICENSE') ? '' : 'out/Default/gen/src',
      file,
    );
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, '');
  }
}

function verify(root: string) {
  return spawnSync(process.execPath, ['scripts/verify-npm-package.js'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      npm_config_userconfig: path.join(root, '.npmrc'),
      npm_config_globalconfig: path.join(root, '.global-npmrc'),
      npm_config_cache: path.join(root, '.npm-cache'),
    },
  });
}

describe('npm package verification', () => {
  it('validates staged JavaScript without running prepare', () => {
    using directory = createTempDir('verify-package-');
    packageFixture(directory.path);
    const result = verify(directory.path);
    assert.equal(result.status, 0, result.stderr);
  });

  for (const entry of ['chrome-devtools-mcp', 'chrome-devtools-mcp-main']) {
    it(`rejects a package missing the ${entry} server entry`, () => {
      using directory = createTempDir('verify-package-');
      packageFixture(directory.path);
      fs.unlinkSync(
        path.join(directory.path, `out/Default/gen/src/bin/${entry}.js`),
      );
      const result = verify(directory.path);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(`bin/${entry}.js`), result.stderr);
    });
  }

  for (const clientModule of [
    'bin/chrome-devtools.js',
    'config/cli-options.js',
    'config/cli-commands.js',
    'third_party/cli.js',
    'daemon/chrome-devtools-cli.js',
    'daemon/client.js',
    'daemon/daemon.js',
    'daemon/types.js',
    'daemon/utils.js',
  ]) {
    it(`rejects a package containing the removed client module ${clientModule}`, () => {
      using directory = createTempDir('verify-package-');
      packageFixture(directory.path);
      const target = path.join(
        directory.path,
        'out/Default/gen/src',
        clientModule,
      );
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, '');
      const result = verify(directory.path);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(clientModule), result.stderr);
    });
  }

  for (const module of ['startup', 'cdp', 'recovery', 'system']) {
    it(`rejects a package missing the ${module} startup module`, () => {
      using directory = createTempDir('verify-package-');
      packageFixture(directory.path);
      fs.unlinkSync(
        path.join(
          directory.path,
          `out/Default/gen/src/agentChrome/${module}.mjs`,
        ),
      );
      const result = verify(directory.path);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, new RegExp(`agentChrome/${module}`));
    });
  }

  for (const checker of [
    'bin/check-latest-version.js',
    'utils/check-for-updates.js',
  ]) {
    it(`rejects an old package containing ${checker}`, () => {
      using directory = createTempDir('verify-package-');
      packageFixture(directory.path);
      const target = path.join(directory.path, 'out/Default/gen/src', checker);
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.writeFileSync(target, '');
      const result = verify(directory.path);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(checker), result.stderr);
    });
  }

  it('rejects malformed JavaScript that is included in the package', () => {
    using directory = createTempDir('verify-package-');
    packageFixture(directory.path);
    fs.writeFileSync(
      path.join(directory.path, 'out/Default/gen/src/index.js'),
      'export const broken = ;',
    );
    const result = verify(directory.path);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /SyntaxError/);
  });
});
