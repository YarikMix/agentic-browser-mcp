// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {stat} from 'node:fs/promises';
import path from 'node:path';
import {beforeEach, test} from 'node:test';

import {DoctorSystem} from '../../../src/agentChrome/system.mjs';
import {runDoctor} from '../doctor.mjs';

import {agentSystem, listenerOutput, closedPort, deferredService, httpService, stdioPlugin} from './fixtures.mjs';

const home = '/Users/doctor test';
const launcher = `${home}/bin/chrome-agents`;
const target = 'gui/501/local.chrome-agents';
const stopped = `${target} = {
 path = ${home}/Library/LaunchAgents/local.chrome-agents.plist
 state = not running
 program = ${launcher}
 arguments = {
  ${launcher}
 }
 environment = {
  XPC_SERVICE_NAME => local.chrome-agents
 }
}`;
const output = (stdout = '', code = 0) => ({code, stdout, failed: false, timedOut: false});
let system;
let scenario;
beforeEach(t => {
  system = new DoctorSystem();
  scenario = {};
  agentSystem(t, system, home);
  t.mock.method(system, 'platform', () => 'darwin');
  t.mock.method(system, 'uid', () => 501);
  t.mock.method(system, 'home', () => home);
  t.mock.method(system, 'isExecutable', async () => true);
  t.mock.method(system, 'run', async (file, args) => {
    if (file === '/usr/sbin/lsof') {return scenario.listener ?? listenerOutput;}
    if (file === '/usr/bin/plutil') {return output(JSON.stringify({Label: 'local.chrome-agents', ProgramArguments: [launcher], AbandonProcessGroup: true}));}
    if (file === '/usr/bin/pgrep') {return scenario.processes?.shift() ?? output('', 1);}
    if (file === '/bin/launchctl' && args[0] === 'print') {return scenario.jobs?.shift() ?? output(stopped);}
    if (file === '/bin/launchctl' && args[0] === 'kickstart') {return scenario.kickstart ?? output();}
    throw new Error('Unexpected diagnostic command');
  });
});

function discovery(req, res) {
  res.end(JSON.stringify({Browser: 'Chrome/145.0.0.0', webSocketDebuggerUrl: `ws://${req.headers.host}/devtools/browser/fixture`}));
}

function options(browserUrl, extra = {}) {
  return {system, probeOptions: {browserUrl, httpTimeoutMs: 60, tcpTimeoutMs: 60},
    mcpOptions: {browserUrl, timeoutMs: 500, shutdownTimeoutMs: 50}, recoveryWaitMs: 600, ...extra};
}

function checks(report, phase) {
  return report.attempts.filter(attempt => !phase || attempt.phase === phase).flatMap(attempt => attempt.checks);
}

function kickstarts() {
  return system.run.mock.calls.filter(call => call.arguments[0] === '/bin/launchctl' && call.arguments[1][0] === 'kickstart');
}

async function until(predicate) {
  const deadline = Date.now() + 2000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, 'expected test observation before deadline');
    await new Promise(resolve => setTimeout(resolve, 1));
  }
}

async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

for (const repair of [false, true]) {
  test(`healthy chain exits 0 without any recovery command, repair=${repair}`, async t => {
    const cdp = await httpService(t, discovery);
    const plugin = await stdioPlugin(t);
    const report = await runDoctor({pluginRoot: plugin.root, repair}, options(cdp.browserUrl));
    assert.equal(report.exitCode, 0);
    assert.equal(report.target.version, plugin.manifest.version);
    assert.equal(report.schemaVersion, 1);
    assert.deepEqual(report.repair, {requested: repair, attempted: false, outcome: repair ? 'not-needed' : 'not-requested'});
    assert.ok(system.run.mock.calls.every(call => call.arguments[0] === '/usr/sbin/lsof'));
    assert.ok(checks(report).some(check => check.code === 'mcp_call_ok'));
    assert.equal(JSON.stringify(report).includes('SECRET_PAGE'), false);
  });
}

test('isolated discovery endpoint also controls MCP without a separate endpoint override', async t => {
  let requests = 0;
  const cdp = await httpService(t, (req, res) => {
    requests++;
    discovery(req, res);
  });
  const plugin = await stdioPlugin(t);
  const settings = options(cdp.browserUrl);
  delete settings.mcpOptions.browserUrl;
  const report = await runDoctor({pluginRoot: plugin.root}, settings);
  assert.equal(report.exitCode, 0);
  assert.equal(requests, 1);
  assert.deepEqual((await plugin.read('startup.json')).argv.slice(0, 2), ['--browserUrl', cdp.browserUrl]);
  assert.ok(system.run.mock.calls.every(call => call.arguments[0] === '/usr/sbin/lsof'));
});

test('healthy CDP and failed MCP never kickstart', async t => {
  const cdp = await httpService(t, discovery);
  const plugin = await stdioPlugin(t, {callResult: {isError: true, content: []}});
  const report = await runDoctor({pluginRoot: plugin.root, repair: true}, options(cdp.browserUrl));
  assert.equal(report.exitCode, 1);
  assert.ok(checks(report).some(check => check.code === 'mcp_call_error'));
  assert.ok(system.run.mock.calls.every(call => call.arguments[0] === '/usr/sbin/lsof'));
});

test('preserves independent initial CDP and MCP failures without repair', async t => {
  const browserUrl = await closedPort();
  const plugin = await stdioPlugin(t, {earlyExit: true});
  const report = await runDoctor({pluginRoot: plugin.root, repair: false}, options(browserUrl));
  assert.equal(report.exitCode, 1);
  assert.ok(checks(report, 'initial').some(check => check.code === 'cdp_refused'));
  assert.ok(checks(report, 'initial').some(check => check.code === 'mcp_exited'));
  assert.equal(kickstarts().length, 0);
  assert.equal(report.repair.attempted, false);
});

test('eligible job and free port do not launch without --repair', async t => {
  const plugin = await stdioPlugin(t);
  const report = await runDoctor({pluginRoot: plugin.root, repair: false}, options(await closedPort()));
  assert.equal(report.exitCode, 1);
  assert.equal(kickstarts().length, 0);
  assert.ok(checks(report).some(check => check.code === 'mcp_call_skipped'));
});

test('occupied non-CDP listener forbids kickstart', async t => {
  const cdp = await httpService(t, (_req, res) => res.end('{}'));
  const plugin = await stdioPlugin(t);
  const report = await runDoctor({pluginRoot: plugin.root, repair: true}, options(cdp.browserUrl));
  assert.equal(report.exitCode, 1);
  assert.equal(kickstarts().length, 0);
  assert.ok(checks(report).some(check => check.code === 'port_occupied'));
});

for (const [name, lateObservation, code] of [
  ['Beta appeared', {processes: [output('', 1), output('12345\n')]}, 'recovery_beta_running'],
  ['Beta status unknown', {processes: [output('', 1), {...output('', 1), timedOut: true}]}, 'recovery_beta_unknown'],
  ['launcher running', {jobs: [output(stopped), output(stopped.replace('not running', 'running'))]}, 'recovery_job_running'],
  ['job unknown', {jobs: [output(stopped), output('', 113)]}, 'recovery_job_unknown'],
]) {
  test(`rechecks all eligibility before action and cancels when ${name}`, async t => {
    scenario = lateObservation;
    const plugin = await stdioPlugin(t);
    const report = await runDoctor({pluginRoot: plugin.root, repair: true}, options(await closedPort()));
    assert.equal(report.repair.outcome, 'cancelled');
    assert.equal(report.exitCode, 1);
    assert.ok(checks(report, 'recheck').some(check => check.code === code));
    assert.equal(kickstarts().length, 0);
  });
}

test('blocks repair already at initial eligibility when Beta is running', async t => {
  scenario.processes = [output('12345\n')];
  const plugin = await stdioPlugin(t);
  const report = await runDoctor({pluginRoot: plugin.root, repair: true}, options(await closedPort()));
  assert.equal(report.repair.outcome, 'blocked');
  assert.equal(report.attempts.length, 1);
  assert.equal(kickstarts().length, 0);
});

for (const tcp of [false, true]) {
  test(`recheck detects ${tcp ? 'new TCP listener' : 'CDP appearance'} and avoids launch`, async t => {
    const service = await deferredService(t, tcp ? () => {} : discovery, tcp);
    const plugin = await stdioPlugin(t);
    const running = runDoctor({pluginRoot: plugin.root, repair: true}, options(service.browserUrl));
    await until(() => exists(path.join(plugin.root, 'startup.json')));
    await service.start();
    const report = await running;
    assert.equal(kickstarts().length, 0);
    assert.equal(report.repair.attempted, false);
    assert.equal(report.exitCode, tcp ? 1 : 0);
    assert.ok(checks(report, 'recheck').some(check => check.code === (tcp ? 'port_occupied' : 'mcp_call_ok')));
    if (!tcp) {assert.equal((await plugin.read('messages.json')).filter(message => message.method === 'tools/call').length, 1);}
  });
}

test('reports rejected kickstart without polling or retry', async t => {
  scenario.kickstart = output('SECRET refused', 1);
  const plugin = await stdioPlugin(t);
  const notices = [];
  const report = await runDoctor({pluginRoot: plugin.root, repair: true}, options(await closedPort(), {onNotice: message => {
    assert.equal(kickstarts().length, 0);
    notices.push(message);
  }}));
  assert.equal(report.exitCode, 1);
  assert.equal(report.repair.outcome, 'kickstart-failed');
  assert.equal(report.repair.attempted, true);
  assert.equal(kickstarts().length, 1);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /окно Chrome Beta/);
  assert.ok(checks(report).some(check => check.code === 'repair_notice'));
  assert.equal(JSON.stringify(report).includes('SECRET'), false);
});

test('accepted kickstart with absent CDP times out distinctly without a retry', async t => {
  const plugin = await stdioPlugin(t);
  const start = Date.now();
  const report = await runDoctor({pluginRoot: plugin.root, repair: true}, options(await closedPort(), {recoveryWaitMs: 100}));
  assert.equal(report.exitCode, 1);
  assert.equal(report.repair.outcome, 'cdp-timeout');
  assert.ok(checks(report, 'after-repair').some(check => check.code === 'repair_cdp_timeout'));
  assert.equal(kickstarts().length, 1);
  assert.ok(Date.now() - start < 1500);
});

test('post-repair HTTP attempt cannot exceed the remaining recovery deadline', async t => {
  const service = await deferredService(t, () => {});
  const plugin = await stdioPlugin(t);
  const start = Date.now();
  const dependencies = options(service.browserUrl, {recoveryWaitMs: 400});
  dependencies.probeOptions.httpTimeoutMs = 2000;
  const running = runDoctor({pluginRoot: plugin.root, repair: true}, dependencies);
  await until(() => kickstarts().length === 1);
  await service.start();
  const report = await running;
  assert.equal(report.repair.outcome, 'cdp-timeout');
  assert.ok(checks(report, 'after-repair').some(check => check.code === 'cdp_timeout'));
  assert.ok(Date.now() - start < 1000);
  assert.equal(kickstarts().length, 1);
});

test('failure to deliver the window notice cancels the action', async t => {
  const plugin = await stdioPlugin(t);
  const report = await runDoctor({pluginRoot: plugin.root, repair: true}, options(await closedPort(), {
    onNotice: () => {throw new Error('SECRET notice failure');},
  }));
  assert.equal(report.repair.attempted, false);
  assert.equal(report.repair.outcome, 'cancelled');
  assert.equal(kickstarts().length, 0);
  assert.ok(checks(report).some(check => check.code === 'repair_notice_failed'));
  assert.equal(JSON.stringify(report).includes('SECRET'), false);
});

for (const failedMcp of [false, true]) {
  test(`one exact kickstart is followed by independent CDP and MCP probes, tool failure=${failedMcp}`, async t => {
    const service = await deferredService(t, discovery);
    const plugin = await stdioPlugin(t, failedMcp ? {callResult: {isError: true, content: []}} : {});
    const notices = [];
    const running = runDoctor({pluginRoot: plugin.root, repair: true}, options(service.browserUrl, {onNotice: message => notices.push(message)}));
    await until(() => kickstarts().length === 1);
    await service.start();
    const report = await running;
    assert.equal(report.exitCode, failedMcp ? 1 : 0);
    assert.equal(report.repair.outcome, failedMcp ? 'mcp-failed' : 'recovered');
    assert.equal(kickstarts().length, 1);
    assert.deepEqual(kickstarts()[0].arguments, ['/bin/launchctl', ['kickstart', target], {timeoutMs: 2000, maxBytes: 65536}]);
    assert.equal(notices.length, 1);
    assert.ok(checks(report, 'initial').some(check => check.code === 'cdp_refused'));
    assert.ok(checks(report, 'recheck').some(check => check.code === 'recovery_beta_absent'));
    assert.ok(checks(report, 'after-repair').some(check => check.code === 'cdp_ready'));
    assert.ok(checks(report, 'after-repair').some(check => check.code === (failedMcp ? 'mcp_call_error' : 'mcp_call_ok')));
  });
}
