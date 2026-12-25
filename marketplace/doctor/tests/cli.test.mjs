// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

import {kickstart} from '../../../src/agentChrome/recovery.mjs';
import {DoctorSystem} from '../../../src/agentChrome/system.mjs';
import {main, parseArgs} from '../../doctor.mjs';
import {renderJson, renderText} from '../report.mjs';

import {agentSystem, listenerOutput, deferredService, httpService, stdioPlugin} from './fixtures.mjs';

const cli = fileURLToPath(new URL('../../doctor.mjs', import.meta.url));
const defaultRoot = fileURLToPath(new URL('../../../plugins/chrome-devtools', import.meta.url));

function capture() {
  const stdout = [];
  const stderr = [];
  return {stdout, stderr, writeOut: text => stdout.push(text), writeErr: text => stderr.push(text)};
}

function report(exitCode = 0) {
  return {
    schemaVersion: 1,
    target: {pluginRoot: '/fixture plugin', version: '1.2.3'},
    attempts: [{phase: 'initial', checks: [{stage: 'mcp', code: 'mcp_call_ok', status: 'ok', message: 'Инструмент list_pages ответил.'}]}],
    repair: {requested: false, attempted: false, outcome: 'not-requested'},
    recommendations: [],
    exitCode,
  };
}

test('CLI resolves default root from module and explicit spaced relative path from cwd', () => {
  assert.deepEqual(parseArgs([]), {help: false, json: false, repair: false, pluginRoot: defaultRoot});
  assert.deepEqual(parseArgs(['--repair', '--json', '--plugin-root', 'fixture plugin']), {
    help: false, json: true, repair: true, pluginRoot: path.resolve('fixture plugin'),
  });
});

for (const argv of [['--unknown'], ['--plugin-root'], ['--plugin-root', ''], ['--plugin-root', '  '], ['--plugin-root', '--json'], ['extra'], ['--json', 'extra'], ['--browser-url', 'http://127.0.0.1:9333']]) {
  test(`invalid arguments ${JSON.stringify(argv)} return 2 before diagnostics`, async () => {
    const io = capture();
    let called = false;
    const code = await main(argv, {...io, diagnose: async () => {called = true; throw new Error('must not run');}});
    assert.equal(code, 2);
    assert.equal(called, false);
    if (argv.includes('--json')) {
      const result = JSON.parse(io.stdout.join(''));
      assert.equal(result.exitCode, 2);
      assert.equal(result.schemaVersion, 1);
      assert.equal(result.attempts[0].checks[0].code, 'cli_arguments_invalid');
      assert.match(result.recommendations.join('\n'), /Диагностика нового MCP не выполнялась; подключение текущей сессии не проверено/);
      assert.doesNotMatch(result.recommendations.join('\n'), /Проверен новый диагностический MCP/);
    } else {
      assert.equal(io.stdout.length, 0);
      assert.match(io.stderr.join(''), /аргумент/);
    }
  });
}

test('help returns without diagnosis, including JSON request', async () => {
  const io = capture();
  const code = await main(['--json', '--help'], {...io, diagnose: () => assert.fail('diagnosis on help')});
  assert.equal(code, 0);
  assert.match(io.stdout.join(''), /--plugin-root/);
  assert.equal(io.stderr.length, 0);
});

for (const repair of [false, true]) {
  test(`main wires production defaults and normalized root, repair=${repair}`, async () => {
    const io = capture();
    const code = await main([...(repair ? ['--repair'] : []), '--plugin-root', 'fixture plugin'], {
      ...io,
      diagnose: async (args, dependencies) => {
        assert.deepEqual(args, {pluginRoot: path.resolve('fixture plugin'), repair});
        assert.ok(dependencies.system instanceof DoctorSystem);
        assert.equal(dependencies.probeOptions, undefined);
        assert.equal(dependencies.mcpOptions, undefined);
        await dependencies.onNotice('Возможно окно Chrome Beta.');
        return report();
      },
    });
    assert.equal(code, 0);
    assert.match(io.stdout.join(''), /1\.2\.3/);
    assert.match(io.stdout.join(''), /\/fixture plugin/);
    assert.match(io.stderr.join(''), /окно Chrome Beta/);
  });
}

test('JSON emits one document and keeps notice only in report', async () => {
  const io = capture();
  const code = await main(['--json', '--repair'], {...io, diagnose: async (_args, options) => {
    await options.onNotice('Возможно окно Chrome Beta.');
    return report(1);
  }});
  assert.equal(code, 1);
  assert.equal(io.stdout.length, 1);
  assert.equal(JSON.parse(io.stdout.join('')).exitCode, 1);
  assert.equal(io.stderr.length, 0);
});

for (const json of [false, true]) {
  test(`unexpected diagnostic exception has no unsupported MCP claim, json=${json}`, async () => {
    const io = capture();
    assert.equal(await main(json ? ['--json'] : [], {...io, diagnose: async () => {throw new Error('SECRET_TOKEN https://private.example/page');}}), 1);
    const text = io.stdout.join('');
    if (json) {assert.equal(JSON.parse(text).attempts[0].checks[0].code, 'doctor_internal_error');}
    assert.match(text, /Проверка нового MCP не подтверждена; подключение текущей сессии не проверено/);
    assert.doesNotMatch(text + io.stderr.join(''), /SECRET|private\.example|Проверен новый диагностический MCP/);
    assert.match(text, /OMP/);
  });
}

test('renderers replace unsupported MCP claim when only plugin validation ran', () => {
  const input = report(1);
  input.recommendations = ['Проверен новый диагностический MCP; подключение текущей сессии не проверено.'];
  input.attempts = [{phase: 'initial', checks: [{stage: 'plugin', code: 'plugin_manifest_unreadable', status: 'failed', message: 'Manifest недоступен.'}]}];
  for (const render of [renderText, renderJson]) {
    const text = render(input);
    assert.match(text, /Проверка нового MCP не подтверждена; подключение текущей сессии не проверено/);
    assert.doesNotMatch(text, /Проверен новый диагностический MCP/);
  }
});

test('renderers preserve phases/codes and exclude arbitrary internal fields', () => {
  const input = report(1);
  input.raw = 'SECRET_TOKEN https://private.example/page';
  input.attempts.push(
    {phase: 'recheck', checks: [{stage: 'repair', code: 'repair_kickstart_accepted', status: 'ok', message: 'Команда принята.', raw: input.raw}]},
    {phase: 'after-repair', checks: [{stage: 'repair', code: 'repair_cdp_timeout', status: 'failed', message: 'CDP не появился.'}]},
  );
  for (const render of [renderJson, renderText]) {
    const text = render(input);
    assert.doesNotMatch(text, /SECRET|private\.example/);
    assert.match(text, /mcp_call_ok/);
    assert.match(text, /repair_cdp_timeout/);
    assert.match(text, /текущей сессии не проверено/);
    assert.match(text, /OMP/);
    assert.match(text, /перезапустите/);
  }
  const result = JSON.parse(renderJson(input));
  assert.deepEqual(result.attempts.map(attempt => attempt.phase), ['initial', 'recheck', 'after-repair']);
  assert.equal(result.schemaVersion, 1);
  assert.equal(result.exitCode, 1);
  assert.equal(result.raw, undefined);
});

function discovery(req, res) {
  res.end(JSON.stringify({Browser: 'Chrome/145.0.0.0', webSocketDebuggerUrl: `ws://${req.headers.host}/devtools/browser/fixture`}));
}

function internalOptions(system, browserUrl) {
  return {system, probeOptions: {browserUrl, httpTimeoutMs: 100, tcpTimeoutMs: 100},
    mcpOptions: {browserUrl, timeoutMs: 1500, shutdownTimeoutMs: 50}, recoveryWaitMs: 100};
}

for (const broken of [false, true]) {
  test(`main real chain reports sanitized ${broken ? 'failure' : 'success'} and spaced plugin root`, async t => {
    const service = await httpService(t, discovery);
    const plugin = await stdioPlugin(t, broken ? {overflow: 'stderr'} : {callResult: {content: [{type: 'text', text: 'SECRET_TOKEN https://private.example/page'}]}});
    const system = new DoctorSystem();
    agentSystem(t, system, '/fixture');
    t.mock.method(system, 'platform', () => 'darwin');
    t.mock.method(system, 'uid', () => 501);
    t.mock.method(system, 'home', () => '/fixture');
    t.mock.method(system, 'run', async file => {assert.equal(file, '/usr/sbin/lsof'); return listenerOutput;});
    const io = capture();
    const code = await main(['--json', '--plugin-root', plugin.root], {...io, doctorOptions: internalOptions(system, service.browserUrl)});
    const result = JSON.parse(io.stdout.join(''));
    assert.equal(code, broken ? 1 : 0);
    assert.equal(result.exitCode, code);
    assert.equal(result.target.pluginRoot, plugin.root);
    assert.equal(result.target.version, plugin.manifest.version);
    assert.ok(result.attempts[0].checks.some(check => check.code === (broken ? 'mcp_stderr_limit' : 'mcp_call_ok')));
    assert.ok(result.recommendations.includes('Проверен новый диагностический MCP; подключение текущей сессии не проверено.'));
    assert.doesNotMatch(io.stdout.join('') + io.stderr.join(''), /SECRET|private\.example/);
  });
}

for (const json of [false, true]) {
  test(`main repair preserves all real phases and warns before action, json=${json}`, async t => {
    const service = await deferredService(t, discovery);
    const plugin = await stdioPlugin(t);
    const system = new DoctorSystem();
    const io = capture();
    const home = '/Users/doctor fixture';
    const launcher = `${home}/bin/chrome-agents`;
    const target = 'gui/501/local.chrome-agents';
    const output = (stdout = '', code = 0) => ({code, stdout, failed: false, timedOut: false});
    t.mock.method(system, 'platform', () => 'darwin');
    t.mock.method(system, 'uid', () => 501);
    t.mock.method(system, 'home', () => home);
    t.mock.method(system, 'isExecutable', async () => true);
    agentSystem(t, system, home);
    const commands = [];
    t.mock.method(system, 'run', async (file, args) => {
      commands.push([file, args]);
      if (file === '/usr/sbin/lsof') {return listenerOutput;}
      if (file === '/usr/bin/plutil') {return output(JSON.stringify({Label: 'local.chrome-agents', ProgramArguments: [launcher], AbandonProcessGroup: true}));}
      if (file === '/usr/bin/pgrep') {return output('', 1);}
      if (file === '/bin/launchctl' && args[0] === 'print') {return output(`${target} = {
 path = ${home}/Library/LaunchAgents/local.chrome-agents.plist
 state = not running
 program = ${launcher}
 arguments = {
  ${launcher}
 }
}`);}
      if (file === '/bin/launchctl' && args[0] === 'kickstart') {
        assert.equal(io.stdout.length, 0);
        assert.equal(io.stderr.length, json ? 0 : 1);
        await service.start();
        return output();
      }
      assert.fail('Unexpected system command');
    });
    const code = await main(['--repair', ...(json ? ['--json'] : []), '--plugin-root', plugin.root], {
      ...io, doctorOptions: internalOptions(system, service.browserUrl),
    });
    assert.equal(code, 0);
    assert.deepEqual(commands.filter(([file, args]) => file === '/bin/launchctl' && args[0] === 'kickstart'), [
      ['/bin/launchctl', ['kickstart', 'gui/501/local.chrome-agents']],
    ]);
    const text = io.stdout.join('');
    assert.match(text, /repair_notice/);
    assert.match(text, /mcp_call_ok/);
    assert.match(text, /текущей сессии не проверено/);
    assert.doesNotMatch(text + io.stderr.join(''), /SECRET|MCP восстановлен/);
    if (json) {
      const result = JSON.parse(text);
      assert.deepEqual(result.attempts.map(attempt => attempt.phase), ['initial', 'recheck', 'after-repair']);
      assert.deepEqual(result.repair, {requested: true, attempted: true, outcome: 'recovered'});
    } else {
      assert.match(text, /Исходная проверка/);
      assert.match(text, /Повторная проверка/);
      assert.match(text, /После попытки запуска/);
    }
  });
}

for (const observed of [
  {code: null, stdout: '', failed: false, timedOut: true},
  {code: null, stdout: '', failed: true, timedOut: false},
]) {
  test(`text preserves uncertainty of kickstart result ${JSON.stringify(observed)}`, async t => {
    const system = new DoctorSystem();
    t.mock.method(system, 'run', async () => observed);
    const action = await kickstart(system, 'gui/501/local.chrome-agents');
    assert.equal(action.code, 'repair_kickstart_failed');
    const input = report(1);
    input.attempts.push({phase: 'recheck', checks: [action]});
    input.repair = {requested: true, attempted: true, outcome: 'kickstart-failed'};
    const text = renderText(input);
    assert.match(text, /Выполнение kickstart не подтверждено/);
    assert.doesNotMatch(text, /отклонена/);
    const json = JSON.parse(renderJson(input));
    assert.equal(json.repair.outcome, 'kickstart-failed');
    assert.equal(json.attempts[1].checks[0].code, 'repair_kickstart_failed');
  });
}

for (const [outcome, meaning] of [
  ['not-requested', /не запрошено/], ['not-needed', /не потребовалось/],
  ['blocked', /запрещено/], ['cancelled', /отменили/],
  ['kickstart-failed', /Выполнение kickstart не подтверждено/], ['cdp-timeout', /CDP не появился/],
  ['mcp-failed', /MCP не прошёл/], ['recovered', /list_pages нового MCP успешно проверены/],
]) {
  test(`text explains repair outcome ${outcome} without promising session recovery`, () => {
    const input = report(outcome === 'recovered' ? 0 : 1);
    input.repair = {requested: outcome !== 'not-requested', attempted: ['kickstart-failed', 'cdp-timeout', 'mcp-failed', 'recovered'].includes(outcome), outcome};
    assert.match(renderText(input), meaning);
    assert.equal(JSON.parse(renderJson(input)).repair.outcome, outcome);
    assert.doesNotMatch(renderText(input), /MCP восстановлен/);
  });
}

for (const argv of [['--help'], ['--unknown'], ['--plugin-root']]) {
  test(`CLI subprocess is safe for ${JSON.stringify(argv)}`, () => {
    const child = spawnSync(process.execPath, [cli, ...argv], {encoding: 'utf8', cwd: tmpdir(), timeout: 2000});
    assert.ifError(child.error);
    assert.equal(child.status, argv[0] === '--help' ? 0 : 2);
    assert.equal(child.signal, null);
  });
}
