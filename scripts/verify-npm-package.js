// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {execFileSync, execSync} from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

function verifyPackageContents() {
  try {
    const output = execSync(
      'npm pack --dry-run --json --silent --ignore-scripts',
      {cwd: root, encoding: 'utf8'},
    );
    const data = JSON.parse(output);
    const pkgData = Array.isArray(data) ? data[0] : data['chrome-devtools-mcp'];
    const files = pkgData.files.map(f => f.path);
    // Проверяем обязательные компоненты поставки.
    const requiredPaths = [
      'LICENSE',
      'LICENSE-APACHE',
      'out/Default/gen/src/index.js',
      'out/Default/gen/src/buildInfo.js',
      'out/Default/gen/src/serverInfo.js',
      'out/Default/gen/src/bin/chrome-devtools-mcp.js',
      'out/Default/gen/src/bin/chrome-devtools-mcp-main.js',
      'out/Default/gen/src/third_party/index.js',
      'out/Default/gen/src/third_party/browser.js',
      'out/Default/gen/src/third_party/devtools-formatter-worker.js',
      'out/Default/gen/src/third_party/devtools-heap-snapshot-worker.js',
      'out/Default/gen/src/third_party/lighthouse-devtools-mcp-bundle.js',
      'out/Default/gen/src/third_party/THIRD_PARTY_NOTICES',
      'out/Default/gen/src/third_party/issue-descriptions/',
      'out/Default/gen/src/ownership/session-state.mjs',
      'out/Default/gen/src/agentChrome/startup.mjs',
      'out/Default/gen/src/agentChrome/cdp.mjs',
      'out/Default/gen/src/agentChrome/recovery.mjs',
      'out/Default/gen/src/agentChrome/system.mjs',
      'out/Default/gen/src/tools/cookies.js',
      'out/Default/gen/src/tools/networkOverrides.js',
      'out/Default/gen/src/utils/backgroundPopup.js',
    ];
    for (const requiredPath of requiredPaths) {
      const present = requiredPath.endsWith('/')
        ? files.some(file => file.startsWith(requiredPath))
        : files.includes(requiredPath);
      if (!present) {
        console.error(
          `Assertion Failed: "${requiredPath}" not found in tarball.`,
        );
        process.exit(1);
      }
    }
    const forbiddenSuffixes = [
      '.ts',
      '.d.mts',
      '.js.map',
      '.tsbuildinfo',
      '-tsconfig.json',
      '-tsconfig.ref.json',
      '.meta.json',
      '.stamp',
      '.d',
    ];
    for (const file of files) {
      if (
        file.startsWith('skills/') ||
        file.startsWith('out/Default/gen/skills/') ||
        file === 'out/Default/gen/src/bin/check-latest-version.js' ||
        file === 'out/Default/gen/src/utils/check-for-updates.js' ||
        file === 'out/Default/gen/src/bin/chrome-devtools.js' ||
        file === 'out/Default/gen/src/config/cli-options.js' ||
        file === 'out/Default/gen/src/config/cli-commands.js' ||
        file === 'out/Default/gen/src/third_party/cli.js' ||
        file.startsWith('out/Default/gen/src/daemon/') ||
        forbiddenSuffixes.some(suffix => file.endsWith(suffix))
      ) {
        console.error(
          `Assertion Failed: build artifact "${file}" should not be in tarball.`,
        );
        process.exit(1);
      }
      if (/\.(?:js|mjs)$/.test(file)) {
        execFileSync(process.execPath, ['--check', path.join(root, file)], {
          stdio: 'inherit',
        });
      }
    }
    console.log(
      `npm pack --dry-run contained ${JSON.stringify(requiredPaths)}`,
    );
  } catch (err) {
    console.error('failed to verify npm package', err);
    process.exit(1);
  }
}

verifyPackageContents();
