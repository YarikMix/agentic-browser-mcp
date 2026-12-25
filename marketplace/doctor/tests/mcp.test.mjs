// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {access, readFile, rm, writeFile, symlink} from 'node:fs/promises';
import path from 'node:path';
import {test} from 'node:test';

import {inspectPlugin, probeMcp} from '../mcp.mjs';

import {stdioPlugin} from './fixtures.mjs';

const options = {
  browserUrl: 'http://127.0.0.1:12345',
  timeoutMs: 1000,
  shutdownTimeoutMs: 100,
  maxStdoutBytes: 4096,
  maxStderrBytes: 4096,
};

function hasCode(result, code) {
  assert.ok(result.checks.some(check => check.code === code), JSON.stringify(result));
}

async function assertClean(plugin) {
  const startup = await plugin.read('startup.json');
  assert.throws(() => process.kill(startup.pid, 0), {code: 'ESRCH'});
  await assert.rejects(access(startup.filesystemRoot), {code: 'ENOENT'});
}

test('runs controlled argv and environment through a spaced plugin root, then closes stdin', async t => {
  const plugin = await stdioPlugin(t, {extraMessages: true});
  const envKeys = ['CDM_EXTRA_ARGS', 'CDM_FILESYSTEM_ROOT', 'CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS', 'CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY', 'CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS'];
  const inherited = new Map(envKeys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of inherited) {
      if (value === undefined) {delete process.env[key];}
      else {process.env[key] = value;}
    }
  });
  for (const key of envKeys) {process.env[key] = 'UNTRUSTED_PARENT_VALUE';}
  const result = await probeMcp(plugin.root, true, options);
  assert.equal(result.ready, true);
  for (const key of envKeys) {assert.equal(process.env[key], 'UNTRUSTED_PARENT_VALUE');}
  const startup = await plugin.read('startup.json');
  assert.deepEqual(startup.argv, ['--browserUrl', 'http://127.0.0.1:12345', '--pageIdRouting', '--bringPagesToFront=false', '--usageStatistics=false', '--categoryExtensions=true']);
  assert.equal(startup.extraArgs, '');
  assert.equal(startup.noConfig, '1');
  assert.equal(startup.noUpdate, '1');
  assert.equal(startup.telemetry, '1');
  assert.deepEqual((await plugin.read('messages.json')).map(message => [message.method, message.params]), [
    ['initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'browser-doctor', version: '1'}}],
    ['notifications/initialized', undefined],
    ['tools/list', {}],
    ['tools/call', {name: 'list_pages', arguments: {}}],
  ]);
  const messages = await plugin.read('messages.json');
  const ids = messages.filter(message => message.id !== undefined).map(message => message.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(await readFile(path.join(plugin.root, 'eof'), 'utf8'), 'eof');
  assert.equal(await readFile(path.join(plugin.root, 'exited'), 'utf8'), 'exit');
  assert.ok(!JSON.stringify(result).includes('SECRET_'));
  await assertClean(plugin);
});

test('inspects version and files without running the launcher', async t => {
  const plugin = await stdioPlugin(t);
  const result = await inspectPlugin(plugin.root);
  assert.equal(result.runnable, true);
  assert.deepEqual(result.target, {pluginRoot: plugin.root, version: '1.2.3-y.8c6159e'});
  await assert.rejects(access(path.join(plugin.root, 'startup.json')), {code: 'ENOENT'});
});

test('launches only the declared GN layout', async t => {
  const plugin = await stdioPlugin(t);
  assert.equal((await probeMcp(plugin.root, true, options)).ready, true);
  await assertClean(plugin);
});

test('rejects the former build/src layout before launch', async t => {
  const plugin = await stdioPlugin(t, {}, 'build/src');
  assert.equal((await probeMcp(plugin.root, true, options)).ready, false);
  await assert.rejects(access(path.join(plugin.root, 'startup.json')), {code: 'ENOENT'});
});

for (const browserApi of [undefined, 1, 3]) {
  test(`rejects incompatible browser API ${browserApi} before launch`, async t => {
    const plugin = await stdioPlugin(t);
    await writeFile(plugin.manifestPath, JSON.stringify({...plugin.manifest, browserApi}));
    assert.equal((await probeMcp(plugin.root, true, options)).ready, false);
    await assert.rejects(access(path.join(plugin.root, 'startup.json')), {code: 'ENOENT'});
  });
}

for (const relative of ['omp/catalog.mjs', 'omp/launch-options.mjs', 'omp/scenario.mjs', 'server/out/Default/gen/src/ownership/session-state.mjs', 'server/out/Default/gen/src/agentChrome/startup.mjs']) {
  test(`refuses an incomplete API 2 package without ${relative} before launch`, async t => {
    const plugin = await stdioPlugin(t);
    await rm(path.join(plugin.root, relative));
    assert.equal((await probeMcp(plugin.root, true, options)).ready, false);
    await assert.rejects(access(path.join(plugin.root, 'startup.json')), {code: 'ENOENT'});
  });
}

for (const bin of [undefined, {}, {'chrome-devtools-mcp': 7},
  {'chrome-devtools-mcp': '/tmp/chrome-devtools-mcp.js'},
  {'chrome-devtools-mcp': '../outside.js'},
  {'chrome-devtools-mcp': './other.js'},
  {'chrome-devtools-mcp': './out/Default/gen/src/bin/chrome-devtools-mcp.js', 'old-client': './old.js'}]) {
  test(`rejects an unsupported server bin ${JSON.stringify(bin)} before launch`, async t => {
    const plugin = await stdioPlugin(t);
    await writeFile(path.join(plugin.root, 'server/package.json'), JSON.stringify({bin}));
    const result = await probeMcp(plugin.root, true, options);
    assert.equal(result.ready, false);
    hasCode(result, 'plugin_server_missing');
    await assert.rejects(access(path.join(plugin.root, 'startup.json')), {code: 'ENOENT'});
  });
}

test('rejects a declared entrypoint symlink outside server before launch', async t => {
  const plugin = await stdioPlugin(t);
  const outside = path.join(plugin.root, 'outside.js');
  await writeFile(outside, await readFile(plugin.server));
  await rm(plugin.server);
  await symlink(outside, plugin.server);
  const result = await probeMcp(plugin.root, true, options);
  assert.equal(result.ready, false);
  hasCode(result, 'plugin_server_missing');
  await assert.rejects(access(path.join(plugin.root, 'startup.json')), {code: 'ENOENT'});
});

for (const [file, code] of [['manifestPath', 'plugin_manifest_unreadable'], ['launcher', 'plugin_launcher_missing'], ['server', 'plugin_server_missing']]) {
  test(`refuses a plugin without ${file}`, async t => {
    const plugin = await stdioPlugin(t);
    await rm(plugin[file]);
    const result = await inspectPlugin(plugin.root);
    assert.equal(result.runnable, false);
    hasCode(result, code);
  });
}

for (const [name, contents, code] of [
  ['invalid JSON', '{', 'plugin_manifest_invalid'],
  ['wrong package', JSON.stringify({name: 'untrusted', version: '1.2.3-test', type: 'module', omp: {extensions: ['./extension.mjs']}}), 'plugin_contract_unsupported'],
  ['wrong extension', JSON.stringify({name: '@yarikmix/omp-agent-browser', version: '1.2.3-test', type: 'module', omp: {extensions: ['./evil.mjs']}}), 'plugin_contract_unsupported'],
  ['missing contract', '{}', 'plugin_contract_unsupported'],
]) {
  test(`refuses ${name} without executing it`, async t => {
    const plugin = await stdioPlugin(t);
    await writeFile(plugin.manifestPath, contents);
    const result = await probeMcp(plugin.root, true, options);
    assert.equal(result.ready, false);
    hasCode(result, code);
    await assert.rejects(access(path.join(plugin.root, 'startup.json')), {code: 'ENOENT'});
  });
}

for (const contents of [
  null,
  '# Missing version\n',
  '- Коммит: 8c6159ed34145b0010343e89996c508dbfbdabec\n- Версия плагина: 9.9.9\n',
  '- Коммит: invalid\n- Версия плагина: 1.2.3-test\n',
]) {
  test(`refuses missing or mismatched SOURCE ${JSON.stringify(contents)} before launch`, async t => {
    const plugin = await stdioPlugin(t);
    const source = path.join(plugin.root, 'SOURCE.md');
    if (contents === null) {await rm(source);}
    else {await writeFile(source, contents);}
    const result = await probeMcp(plugin.root, true, options);
    assert.equal(result.ready, false);
    hasCode(result, 'plugin_source_invalid');
    await assert.rejects(access(path.join(plugin.root, 'startup.json')), {code: 'ENOENT'});
  });
}

for (const [relative, code] of [['SOURCE.md', 'plugin_source_invalid'], ['bin/run.sh', 'plugin_launcher_missing']]) {
  test(`refuses an external ${relative} symlink before launch`, async t => {
    const plugin = await stdioPlugin(t);
    const file = path.join(plugin.root, relative);
    const outside = path.join(plugin.root, '../outside-' + path.basename(plugin.root));
    t.after(() => rm(outside, {force: true}));
    await writeFile(outside, await readFile(file));
    await rm(file);
    await symlink(outside, file);
    const result = await probeMcp(plugin.root, true, options);
    assert.equal(result.ready, false);
    hasCode(result, code);
    await assert.rejects(access(path.join(plugin.root, 'startup.json')), {code: 'ENOENT'});
  });
}

test('refuses a package manifest symlink outside the plugin before launch', async t => {
  const plugin = await stdioPlugin(t);
  const outside = path.join(plugin.root, '../outside-manifest-' + path.basename(plugin.root) + '.json');
  t.after(() => rm(outside, {force: true}));
  await writeFile(outside, JSON.stringify(plugin.manifest));
  await rm(plugin.manifestPath);
  await symlink(outside, plugin.manifestPath);
  const result = await probeMcp(plugin.root, true, options);
  assert.equal(result.ready, false);
  await assert.rejects(access(path.join(plugin.root, 'startup.json')), {code: 'ENOENT'});
});

test('checks protocol but skips tools/call when CDP is unavailable', async t => {
  const plugin = await stdioPlugin(t);
  const result = await probeMcp(plugin.root, false, options);
  assert.equal(result.ready, false);
  hasCode(result, 'mcp_call_skipped');
  assert.deepEqual((await plugin.read('messages.json')).map(message => message.method), ['initialize', 'notifications/initialized', 'tools/list']);
  await assertClean(plugin);
});

for (const [name, scenario, code] of [
  ['early exit', {earlyExit: true}, 'mcp_exited'],
  ['invalid stdout', {invalidLine: true}, 'mcp_invalid_json'],
  ['JSON-RPC error', {rpcError: 'initialize'}, 'mcp_rpc_error'],
  ['invalid envelope', {badEnvelope: 'initialize'}, 'mcp_invalid_response'],
  ['wrong response id', {envelopeOverride: {id: 'wrong'}}, 'mcp_invalid_response'],
  ['result and error together', {envelopeOverride: {error: {code: -1, message: 'SECRET_TOKEN'}}}, 'mcp_invalid_response'],
  ['initialize timeout', {timeout: 'initialize'}, 'mcp_timeout'],
  ['tools/list timeout', {timeout: 'tools/list'}, 'mcp_timeout'],
  ['tools/call timeout', {timeout: 'tools/call'}, 'mcp_timeout'],
  ['invalid initialize', {badInitialize: true}, 'mcp_initialize_invalid'],
  ['invalid tools/list', {pages: [{tools: 'wrong'}]}, 'mcp_tools_invalid'],
  ['invalid tool schema', {pages: [{tools: [{name: 'list_pages'}]}]}, 'mcp_tools_invalid'],
  ['missing list_pages', {pages: [{tools: []}]}, 'mcp_list_pages_missing'],
  ['repeated cursor', {pages: [{tools: [], nextCursor: 'again'}]}, 'mcp_cursor_repeated'],
  ['page limit', {pages: Array.from({length: 21}, (_, index) => ({tools: [], nextCursor: String(index)}))}, 'mcp_page_limit'],
  ['tool isError', {callResult: {isError: true, content: [{type: 'text', text: 'SECRET_TOKEN'}]}}, 'mcp_call_error'],
  ['invalid tool result', {callResult: {}}, 'mcp_call_invalid'],
  ['invalid content', {callResult: {content: [{type: 'text'}]}}, 'mcp_call_invalid'],
  ['stdout limit', {overflow: 'stdout'}, 'mcp_stdout_limit'],
  ['unterminated stdout limit', {overflow: 'line'}, 'mcp_stdout_limit'],
  ['stderr limit', {overflow: 'stderr'}, 'mcp_stderr_limit'],
  ['invalid stdout after last response', {invalidAfterCall: true}, 'mcp_invalid_json'],
  ['stderr limit during cleanup', {lateOverflow: true}, 'mcp_stderr_limit'],
]) {
  test(`reports ${name} and cleans up its process`, async t => {
    const plugin = await stdioPlugin(t, scenario);
    const result = await probeMcp(plugin.root, true, options);
    assert.equal(result.ready, false);
    hasCode(result, code);
    assert.ok(!JSON.stringify(result).includes('SECRET_'));
    await assertClean(plugin);
  });
}

test('follows tools/list cursors before calling list_pages', async t => {
  const plugin = await stdioPlugin(t, {pages: [{tools: [], nextCursor: 'page-two'}, {tools: [{name: 'list_pages', inputSchema: {type: 'object'}}]}]});
  assert.equal((await probeMcp(plugin.root, true, options)).ready, true);
  assert.deepEqual((await plugin.read('messages.json')).filter(message => message.method === 'tools/list').map(message => message.params), [{}, {cursor: 'page-two'}]);
  await assertClean(plugin);
});

for (const ignoreTerm of [false, true]) {
  test(`terminates only its own child after EOF hangs (ignoreTerm=${ignoreTerm})`, async t => {
    const plugin = await stdioPlugin(t, {hangOnEof: true, ignoreTerm});
    const result = await probeMcp(plugin.root, true, options);
    assert.equal(result.ready, true);
    hasCode(result, 'mcp_cleanup_ok');
    await access(path.join(plugin.root, 'eof'));
    await assertClean(plugin);
  });
}

test('includes EOF and ignored SIGTERM waits in the total MCP deadline', async t => {
  const plugin = await stdioPlugin(t, {timeout: 'initialize', hangOnEof: true, ignoreTerm: true});
  const started = performance.now();
  const result = await probeMcp(plugin.root, true, {...options, timeoutMs: 1200, shutdownTimeoutMs: 400});
  const elapsed = performance.now() - started;
  assert.equal(result.ready, false);
  hasCode(result, 'mcp_timeout');
  hasCode(result, 'mcp_cleanup_ok');
  await access(path.join(plugin.root, 'eof'));
  await assertClean(plugin);
  assert.ok(elapsed < 1350, `Protocol and own-child cleanup took ${elapsed}ms for a 1200ms budget`);
});

test('reports synchronous spawn failure without raw error details', async t => {
  const plugin = await stdioPlugin(t);
  let directory;
  t.mock.method(childProcess, 'spawn', (_command, _args, settings) => {
    directory = settings.env.CDM_FILESYSTEM_ROOT;
    throw new Error('SECRET_TOKEN');
  });
  const result = await probeMcp(plugin.root, true, options);
  assert.equal(result.ready, false);
  hasCode(result, 'mcp_spawn_failed');
  assert.ok(!JSON.stringify(result).includes('SECRET_'));
  await assert.rejects(access(directory), {code: 'ENOENT'});
});

test('handles asynchronous spawn ENOENT and removes its temporary directory', async t => {
  const plugin = await stdioPlugin(t);
  const spawn = childProcess.spawn;
  let directory;
  t.mock.method(childProcess, 'spawn', (_command, args, settings) => {
    directory = settings.env.CDM_FILESYSTEM_ROOT;
    return spawn('/nonexistent-browser-doctor-command', args, settings);
  });
  const result = await probeMcp(plugin.root, true, options);
  assert.equal(result.ready, false);
  hasCode(result, 'mcp_spawn_failed');
  await assert.rejects(access(directory), {code: 'ENOENT'});
});

test('handles EPIPE from stdin without leaking its own process', async t => {
  const plugin = await stdioPlugin(t);
  const spawn = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (...args) => {
    const child = spawn(...args);
    t.mock.method(child.stdin, 'write', (_chunk, callback) => {
      const error = new Error('SECRET_TOKEN');
      error.code = 'EPIPE';
      queueMicrotask(() => callback(error));
      return false;
    });
    return child;
  });
  const result = await probeMcp(plugin.root, true, options);
  assert.equal(result.ready, false);
  hasCode(result, 'mcp_write_failed');
  assert.ok(!JSON.stringify(result).includes('SECRET_'));
  await assertClean(plugin);
});

test('requires confirmed process cleanup within the total deadline before declaring ready', async t => {
  const plugin = await stdioPlugin(t, {hangOnEof: true, ignoreTerm: true});
  const spawn = childProcess.spawn;
  const signals = [];
  t.mock.method(childProcess, 'spawn', (...args) => {
    const child = spawn(...args);
    const kill = child.kill.bind(child);
    const closed = new Promise(resolve => child.once('close', resolve));
    t.after(async () => {
      kill('SIGKILL');
      await closed;
    });
    t.mock.method(child, 'kill', signal => {signals.push(signal); return false;});
    return child;
  });
  const started = performance.now();
  const result = await probeMcp(plugin.root, true, {...options, timeoutMs: 1200, shutdownTimeoutMs: 600});
  assert.ok(performance.now() - started < 1350);
  assert.equal(result.ready, false);
  hasCode(result, 'mcp_cleanup_failed');
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  const startup = await plugin.read('startup.json');
  await assert.rejects(access(startup.filesystemRoot), {code: 'ENOENT'});
});
