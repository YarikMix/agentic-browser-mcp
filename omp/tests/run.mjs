/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {mkdtemp, mkdir, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const allowed = [
  'session-pool.test.ts',
  'extension.test.ts',
  'install.test.ts',
  'scenario.test.ts',
];
const requested = process.argv.slice(2);
if (requested.some(name => !allowed.includes(name))) {
  console.error('Expected test filenames: ' + allowed.join(', '));
  process.exit(1);
}
const files = requested.length ? [...new Set(requested)] : allowed;

const root = await mkdtemp(path.join(os.tmpdir(), 'omp-browser-tests-'));
const cwd = fileURLToPath(new URL('../../', import.meta.url));
try {
  const home = path.join(root, 'home');
  const temporary = path.join(root, 'tmp');
  await mkdir(home, {mode: 0o700});
  await mkdir(temporary, {mode: 0o700});
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-install',
      '--no-env-file',
      '--config=/dev/null',
      'test',
      '--timeout',
      '30000',
      ...files.map(name => `./omp/tests/${name}`),
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        PI_CODING_AGENT_DIR: path.join(home, '.omp/agent'),
        TMPDIR: temporary,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        XDG_CACHE_HOME: path.join(home, '.cache'),
        XDG_DATA_HOME: path.join(home, '.local/share'),
        LC_ALL: 'en_US.UTF-8',
        NO_COLOR: '1',
        OMP_BROWSER_TEST_ROOT: root,
      },
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    },
  );
  process.exitCode = await child.exited;
} finally {
  await rm(root, {recursive: true, force: true});
}
