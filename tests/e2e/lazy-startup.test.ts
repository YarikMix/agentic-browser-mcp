// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {createTempDir} from '../utils.js';

const SERVER_ENTRY = path.resolve(
  import.meta.dirname,
  '../../src/bin/chrome-devtools-mcp.js',
);
const LIGHT_BUNDLE_PATH = fs.realpathSync(
  path.resolve(import.meta.dirname, '../../src/third_party/index.js'),
);
const BROWSER_BUNDLE_PATH = fs.realpathSync(
  path.resolve(import.meta.dirname, '../../src/third_party/browser.js'),
);

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForProcessExit(
  pid: number,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    return;
  }
  const killDeadline = Date.now() + 1_000;
  while (Date.now() < killDeadline && isProcessAlive(pid)) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function readLoadedFilePaths(logPath: string): Set<string> {
  let content: string;
  try {
    content = fs.readFileSync(logPath, 'utf8');
  } catch {
    return new Set();
  }
  const loaded = new Set<string>();
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('file://')) {
      continue;
    }
    const filePath = fileURLToPath(line);
    try {
      loaded.add(fs.realpathSync(filePath));
    } catch {
      loaded.add(path.normalize(filePath));
    }
  }
  return loaded;
}

function updateGuardSource(attempts: string): string {
  return [
    "import childProcess from 'node:child_process';",
    "import fs from 'node:fs';",
    "import {syncBuiltinESMExports} from 'node:module';",
    `const record = value => fs.appendFileSync(${JSON.stringify(attempts)}, value + '\\n');`,
    'const spawn = childProcess.spawn;',
    'childProcess.spawn = function(command, args, options) {',
    "  if (args?.some(arg => String(arg).includes('check-latest-version'))) {",
    "    record('checker'); throw new Error('Unexpected upstream checker');",
    '  }',
    '  return spawn(command, args, options);',
    '};',
    "globalThis.fetch = async () => { record('fetch'); throw new Error('Unexpected request'); };",
    'syncBuiltinESMExports();',
  ].join('\n');
}

function createStartupPreload(directory: string, attempts: string): string {
  const hooksPath = path.join(directory, 'hooks.mjs');
  const registerPath = path.join(directory, 'register.mjs');
  fs.writeFileSync(
    hooksPath,
    [
      "import fs from 'node:fs';",
      'const logPath = process.env.MCP_MODULE_LOAD_LOG;',
      'export async function load(url, context, nextLoad) {',
      '  if (logPath) {',
      '    fs.appendFileSync(logPath, `${url}\\n`);',
      '  }',
      '  return await nextLoad(url, context);',
      '}',
    ].join('\n'),
  );
  fs.writeFileSync(
    registerPath,
    [
      updateGuardSource(attempts),
      'delete globalThis.URLPattern;',
      "import {register} from 'node:module';",
      `register(${JSON.stringify(pathToFileURL(hooksPath).href)});`,
    ].join('\n'),
  );
  return registerPath;
}

describe('lazy browser bundle startup', () => {
  for (const flag of [
    '--slim',
    '--experimentalScreencast',
    '--experimentalFfmpegPath=unused',
    '--experimentalScreencastFps=10',
  ]) {
    it(`refuses removed mode ${flag} without loading browser code`, () => {
      using directory = createTempDir('startup-modes-');
      const attempts = path.join(directory.path, 'attempts.log');
      const logPath = path.join(directory.path, 'loaded-modules.log');
      const preload = createStartupPreload(directory.path, attempts);
      const result = spawnSync(
        process.execPath,
        ['--import', pathToFileURL(preload).href, SERVER_ENTRY, flag],
        {
          encoding: 'utf8',
          timeout: 5000,
          env: {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
            XDG_CONFIG_HOME: directory.path,
            MCP_MODULE_LOAD_LOG: logPath,
            CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true',
            CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: 'true',
          },
        },
      );
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Unknown arguments?: /);
      assert.equal(
        readLoadedFilePaths(logPath).has(BROWSER_BUNDLE_PATH),
        false,
      );
      assert.equal(fs.existsSync(attempts), false);
    });
  }

  for (const flag of ['--help', '--version']) {
    for (const cached of [false, true]) {
      it(`server ${flag} leaves ${cached ? 'newer upstream' : 'empty'} cache untouched without an update subprocess or request`, () => {
        using directory = createTempDir('startup-updates-');
        const cache = path.join(
          directory.path,
          '.cache/chrome-devtools-mcp/latest.json',
        );
        if (cached) {
          fs.mkdirSync(path.dirname(cache), {recursive: true});
          fs.writeFileSync(cache, '{"version":"9999.0.0"}');
          fs.utimesSync(cache, new Date(0), new Date(0));
        }
        const before = cached ? fs.statSync(cache) : undefined;
        const attempts = path.join(directory.path, 'attempts.log');
        const logPath = path.join(directory.path, 'loaded-modules.log');
        const preload = createStartupPreload(directory.path, attempts);
        const env = {...process.env};
        delete env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS;
        const result = spawnSync(
          process.execPath,
          ['--import', pathToFileURL(preload).href, SERVER_ENTRY, flag],
          {
            encoding: 'utf8',
            timeout: 15_000,
            env: {
              ...env,
              HOME: directory.path,
              USERPROFILE: directory.path,
              XDG_CONFIG_HOME: directory.path,
              MCP_MODULE_LOAD_LOG: logPath,
              CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true',
              CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: 'true',
            },
          },
        );
        assert.strictEqual(result.status, 0, result.stderr);
        assert.match(
          result.stdout,
          flag === '--help' ? /Usage|Options/ : /\d+\.\d+\.\d+/,
        );
        const loaded = readLoadedFilePaths(logPath);
        assert.strictEqual(loaded.has(LIGHT_BUNDLE_PATH), true);
        assert.strictEqual(loaded.has(BROWSER_BUNDLE_PATH), false);
        assert.doesNotMatch(
          result.stderr,
          /Update available|npm install|npm update/,
        );
        assert.strictEqual(fs.existsSync(attempts), false);
        if (before) {
          assert.strictEqual(
            fs.readFileSync(cache, 'utf8'),
            '{"version":"9999.0.0"}',
          );
          assert.strictEqual(fs.statSync(cache).mtimeMs, before.mtimeMs);
        } else {
          assert.strictEqual(fs.existsSync(cache), false);
        }
      });
    }
  }

  it('starts without an upstream update from a newer cache and loads the browser bundle only for a tool call', async () => {
    using tempDir = createTempDir('cd4a.lazy-startup-');
    const logPath = path.join(tempDir.path, 'loaded-modules.log');
    const attempts = path.join(tempDir.path, 'update-attempts.log');
    const cache = path.join(
      tempDir.path,
      '.cache/chrome-devtools-mcp/latest.json',
    );
    fs.mkdirSync(path.dirname(cache), {recursive: true});
    fs.writeFileSync(cache, '{"version":"9999.0.0"}');
    fs.utimesSync(cache, new Date(0), new Date(0));
    const cacheBefore = fs.statSync(cache);

    const registerPath = createStartupPreload(tempDir.path, attempts);

    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
    env.CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS = 'true';
    delete env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS;
    env.HOME = tempDir.path;
    env.USERPROFILE = tempDir.path;
    env.CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY = 'true';
    env.MCP_MODULE_LOAD_LOG = logPath;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        '--import',
        pathToFileURL(registerPath).href,
        SERVER_ENTRY,
        '--usage-statistics=false',
        '--browserUrl=http://127.0.0.1:1',
        '--blockedUrlPattern=https://blocked.example/*',
      ],
      env,
      stderr: 'pipe',
    });
    const client = new Client(
      {name: 'lazy-startup-test', version: '1.0.0'},
      {capabilities: {}},
    );

    let stderr = '';
    transport.stderr?.on('data', chunk => {
      stderr += chunk.toString();
    });

    let serverPid: number | null = null;
    try {
      await client.connect(transport);
      serverPid = transport.pid;
      assert.ok(serverPid !== null, 'MCP server did not start');
      const version = await client.callTool(
        {name: 'get_server_version', arguments: {}},
        {timeout: 15_000},
      );
      assert.strictEqual(version.isError, undefined);
      const structuredContent = version.structuredContent;
      assert.ok(structuredContent && typeof structuredContent === 'object');
      assert.ok('upstreamVersion' in structuredContent);
      assert.strictEqual(typeof structuredContent.upstreamVersion, 'string');
      await client.listTools(undefined, {timeout: 15_000});

      const idleLoaded = readLoadedFilePaths(logPath);
      assert.doesNotMatch(stderr, /Update available|npm install|npm update/);
      assert.strictEqual(fs.existsSync(attempts), false);
      assert.strictEqual(
        fs.readFileSync(cache, 'utf8'),
        '{"version":"9999.0.0"}',
      );
      assert.strictEqual(fs.statSync(cache).mtimeMs, cacheBefore.mtimeMs);
      assert.strictEqual(
        [...idleLoaded].some(file =>
          file.endsWith('/utils/check-for-updates.js'),
        ),
        false,
      );
      assert.strictEqual(
        idleLoaded.has(LIGHT_BUNDLE_PATH),
        true,
        'Expected third_party/index.js to be recorded by the loader hook',
      );
      assert.strictEqual(
        idleLoaded.has(BROWSER_BUNDLE_PATH),
        false,
        'Expected third_party/browser.js not to load during startup or tools/list',
      );

      const result = await client.callTool(
        {
          name: 'list_pages',
          arguments: {},
        },
        {timeout: 15_000},
      );
      assert.strictEqual(result.isError, true);

      const afterToolLoaded = readLoadedFilePaths(logPath);
      assert.strictEqual(
        afterToolLoaded.has(BROWSER_BUNDLE_PATH),
        true,
        'Expected third_party/browser.js to load on the first tool call',
      );
    } finally {
      await client.close();
      if (serverPid !== null) {
        await waitForProcessExit(serverPid);
      }
    }
  });
});
