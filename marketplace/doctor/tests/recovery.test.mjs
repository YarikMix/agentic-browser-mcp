// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {chmod, mkdir, mkdtemp, rm, writeFile, symlink, realpath} from 'node:fs/promises';
import {tmpdir, hostname} from 'node:os';
import path from 'node:path';
import {beforeEach, test} from 'node:test';

import {inspectRecovery, kickstart} from '../../../src/agentChrome/recovery.mjs';
import {DoctorSystem} from '../../../src/agentChrome/system.mjs';

import {agentSystem} from './fixtures.mjs';

const home = '/Users/doctor test';
const launcher = `${home}/bin/chrome-agents`;
const plistPath = `${home}/Library/LaunchAgents/local.chrome-agents.plist`;
const target = 'gui/501/local.chrome-agents';
const plist = {Label: 'local.chrome-agents', ProgramArguments: [launcher], AbandonProcessGroup: true};
const job = `${target} = {
 active count = 0
 path = ${plistPath}
 type = LaunchAgent
 state = not running
 program = ${launcher}
 arguments = {
  ${launcher}
 }
 inherited environment = {
  SSH_AUTH_SOCK => /private/tmp/socket
 }
 default environment = {
  PATH => /usr/bin:/bin
 }
 environment = {
  XPC_SERVICE_NAME => local.chrome-agents
 }
 runs = 1
 last exit code = 0
}`;
const result = (stdout = '', code = 0) => ({code, stdout, timedOut: false, failed: false});

let system;
let scenario;
beforeEach(t => {
  system = new DoctorSystem();
  scenario = {};
  agentSystem(t, system, home);
  t.mock.method(system, 'processInfo', async () => null);
  t.mock.method(system, 'platform', () => scenario.platform ?? 'darwin');
  t.mock.method(system, 'uid', () => scenario.uid === undefined ? 501 : scenario.uid);
  t.mock.method(system, 'home', () => home);
  t.mock.method(system, 'isExecutable', async () => scenario.executable ?? true);
  t.mock.method(system, 'run', async file => {
    if (file === '/usr/bin/plutil') {return scenario.plutil ?? result(JSON.stringify({...plist, ...scenario.plist}));}
    if (file === '/bin/launchctl') {return scenario.launchctl ?? result(scenario.job ?? job);}
    if (file === '/usr/bin/pgrep') {return scenario.pgrep ?? result('', 1);}
    throw new Error('Unexpected diagnostic command');
  });
});

test('eligible stopped job requires exact bounded commands and never executes kickstart', async t => {
  const inspected = await inspectRecovery(system);
  assert.equal(inspected.eligible, true);
  assert.equal(inspected.target, target);
  assert.deepEqual(system.run.mock.calls.map(call => call.arguments), [
    ['/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], {timeoutMs: 2000, maxBytes: 65536}],
    ['/bin/launchctl', ['print', target], {timeoutMs: 2000, maxBytes: 65536}],
    ['/usr/bin/pgrep', ['-f', '^/Applications/Google Chrome Beta\\.app/Contents/MacOS/Google Chrome Beta( |$)'], {timeoutMs: 2000, maxBytes: 65536}],
  ]);
  assert.deepEqual(system.isExecutable.mock.calls[0].arguments, [launcher]);
});

for (const state of ['stopped', 'exited']) {
  test(`recognizes stopped/exited semantic state ${state}`, async t => {
    scenario.job = job.replace('not running', state);
    assert.equal((await inspectRecovery(system)).eligible, true);
  });
}

for (const [name, fixtureScenario, code] of [
  ['non-macOS', {platform: 'linux'}, 'recovery_platform_unsupported'],
  ['missing UID', {uid: null}, 'recovery_uid_unknown'],
  ['invalid UID', {uid: -1}, 'recovery_uid_unknown'],
  ['non-executable launcher', {executable: false}, 'recovery_launcher_unavailable'],
  ['unreadable plist', {plutil: result('', 1)}, 'recovery_plist_unavailable'],
  ['malformed plist', {plutil: result('SECRET malformed')}, 'recovery_plist_invalid'],
  ['non-record plist', {plutil: result('null')}, 'recovery_plist_invalid'],
  ['wrong Label', {plist: {Label: 'other'}}, 'recovery_plist_unsafe'],
  ['empty arguments', {plist: {ProgramArguments: []}}, 'recovery_plist_unsafe'],
  ['extra arguments', {plist: {ProgramArguments: [launcher, '--extra']}}, 'recovery_plist_unsafe'],
  ['different launcher', {plist: {ProgramArguments: ['/tmp/other']}}, 'recovery_plist_unsafe'],
  ['alternative Program', {plist: {Program: launcher}}, 'recovery_plist_unsafe'],
  ['substituted filesystem root', {plist: {RootDirectory: '/tmp/SECRET'}}, 'recovery_plist_unsafe'],
  ['missing AbandonProcessGroup', {plist: {AbandonProcessGroup: undefined}}, 'recovery_plist_unsafe'],
  ['false AbandonProcessGroup', {plist: {AbandonProcessGroup: false}}, 'recovery_plist_unsafe'],
  ['plist override', {plist: {EnvironmentVariables: {CHROME_AGENTS_PORT: '9334'}}}, 'recovery_plist_unsafe'],
  ['shell startup override', {plist: {EnvironmentVariables: {BASH_ENV: '/tmp/SECRET'}}}, 'recovery_plist_unsafe'],
  ['home override', {plist: {EnvironmentVariables: {HOME: '/tmp/SECRET'}}}, 'recovery_plist_unsafe'],
  ['invalid plist environment', {plist: {EnvironmentVariables: []}}, 'recovery_plist_unsafe'],
  ['unloaded job', {launchctl: result('SECRET missing', 113)}, 'recovery_job_unknown'],
  ['print timeout', {launchctl: {...result(), timedOut: true}}, 'recovery_job_unknown'],
  ['print failure', {launchctl: {...result(), failed: true}}, 'recovery_job_unknown'],
  ['different target', {job: job.replace(target, 'gui/502/other')}, 'recovery_job_unsafe'],
  ['different loaded plist', {job: job.replace(plistPath, '/tmp/other.plist')}, 'recovery_job_unsafe'],
  ['different loaded program', {job: job.replace(`program = ${launcher}`, 'program = /tmp/other')}, 'recovery_job_unsafe'],
  ['loaded root override', {job: job.replace('type = LaunchAgent', 'root directory = /tmp/SECRET')}, 'recovery_job_unsafe'],
  ['different loaded argument', {job: job.replace(`  ${launcher}`, '  /tmp/other')}, 'recovery_job_unsafe'],
  ['extra loaded argument', {job: job.replace(`  ${launcher}`, `  ${launcher}\n  --extra`)}, 'recovery_job_unsafe'],
  ['running launcher', {job: job.replace('not running', 'running')}, 'recovery_job_running'],
  ['unknown state', {job: job.replace('not running', 'waiting')}, 'recovery_job_unsafe'],
  ['unrecognized environment format', {job: job.replace('environment = {\n  XPC_SERVICE_NAME => local.chrome-agents\n }', 'environment = unknown')}, 'recovery_job_unsafe'],
  ['malformed override key', {job: job.replace('XPC_SERVICE_NAME => local.chrome-agents', 'CHROME_AGENTS_FUTURE-KEY => SECRET')}, 'recovery_job_unsafe'],
  ['quoted environment override', {job: job.replace('XPC_SERVICE_NAME => local.chrome-agents', "'CHROME_AGENTS_PORT' => SECRET")}, 'recovery_job_unsafe'],
  ['unrecognized environment entry', {job: job.replace('XPC_SERVICE_NAME => local.chrome-agents', 'unrecognized environment entry')}, 'recovery_job_unsafe'],
  ['ambiguous duplicate state', {job: job.replace('state = not running', 'state = not running\n state = running')}, 'recovery_job_unsafe'],
  ['ambiguous duplicate program', {job: job.replace('type = LaunchAgent', `program = ${launcher}`)}, 'recovery_job_unsafe'],
  ['missing brace', {job: job.slice(0, -1)}, 'recovery_job_unsafe'],
  ['unrecognized output', {job: 'SECRET unknown'}, 'recovery_job_unsafe'],
  ['Beta process exists', {pgrep: result('12345\n')}, 'recovery_beta_running'],
  ['pgrep access error', {pgrep: result('SECRET', 2)}, 'recovery_beta_unknown'],
  ['pgrep timeout', {pgrep: {...result('', 1), timedOut: true}}, 'recovery_beta_unknown'],
  ['pgrep failure', {pgrep: {...result('', 1), failed: true}}, 'recovery_beta_unknown'],
  ['plist timeout', {plutil: {...result(JSON.stringify(plist)), timedOut: true}}, 'recovery_plist_unavailable'],
]) {
  test(`blocks repair for ${name} without leaking diagnostic output`, async t => {
    scenario = fixtureScenario;
    const inspected = await inspectRecovery(system);
    assert.equal(inspected.eligible, false);
    assert.equal(inspected.target, null);
    assert.equal(inspected.checks.some(check => check.code === code), true);
    assert.equal(JSON.stringify(inspected).includes('SECRET'), false);
    assert.equal(JSON.stringify(inspected).includes('12345'), false);
    assert.equal(system.run.mock.calls.some(call => call.arguments[1][0] === 'kickstart'), false);
  });
}

for (const [name, directory, expected] of [
  ['other profile with spaces', `${home}/other profile`, true],
  ['same profile', `${home}/chrome-agents`, false],
  ['prefix trick', `${home}/chrome-agents-other`, true],
]) {
  test(`recovery distinguishes ${name}`, async t => {
    scenario.pgrep = result('123\n');
    const executable = '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta';
    t.mock.method(system, 'profileLock', async candidate => candidate === directory ? {local: true, pid: 123} : null);
    t.mock.method(system, 'processInfo', async () => ({uid: 501, executable,
      command: `${executable} --remote-debugging-port=9333 --user-data-dir=${directory} --enable-features=WebMCP`}));
    const inspected = await inspectRecovery(system);
    assert.equal(inspected.eligible, expected);
    assert.equal(inspected.inProgress, !expected);
  });
}

for (const [name, directory, portFlag, lock, inProgress] of [
  ['agent matching lock', `${home}/chrome-agents`, '--remote-debugging-port=9333', {local: true, pid: 123}, true],
  ['canonical agent alias', '/tmp/agent-alias', '--remote-debugging-port=9333', {local: true, pid: 123}, true],
  ['agent conflicting lock', `${home}/chrome-agents`, '--remote-debugging-port=9333', {local: true, pid: 124}, false],
  ['agent missing lock', `${home}/chrome-agents`, '--remote-debugging-port=9333', null, false],
  ['agent nonlocal lock', `${home}/chrome-agents`, '--remote-debugging-port=9333', {local: false, pid: 123}, false],
  ['agent wrong port', `${home}/chrome-agents`, '--remote-debugging-port=9334', {local: true, pid: 123}, false],
  ['agent missing port', `${home}/chrome-agents`, '', {local: true, pid: 123}, false],
  ['other profile matching lock', `${home}/other profile`, '--remote-debugging-port=9333', {local: true, pid: 123}, false],
  ['prefix profile matching lock', `${home}/chrome-agents-other`, '--remote-debugging-port=9333', {local: true, pid: 123}, false],
]) {
  test(`proxy never permits cold launch: ${name}`, async t => {
    scenario.pgrep = result('123\n');
    const executable = '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta';
    t.mock.method(system, 'canonicalPath', async value => value === '/tmp/agent-alias' ? `${home}/chrome-agents` : value);
    t.mock.method(system, 'profileLock', async candidate => candidate === directory || candidate === `${home}/chrome-agents` && directory === '/tmp/agent-alias' ? lock : null);
    t.mock.method(system, 'processInfo', async () => ({uid: 501, executable,
      command: `${executable} --user-data-dir=${directory} --proxy-server=http://127.0.0.1:9090 --enable-features=WebMCP ${portFlag}`.trim()}));
    const inspected = await inspectRecovery(system);
    assert.equal(inspected.eligible, false);
    assert.equal(inspected.inProgress, inProgress);
    assert.doesNotMatch(JSON.stringify(inspected), /PRIVATE|Users|proxy-server/);
  });
}

test('flattened other-profile text without matching lock never permits recovery', async t => {
  scenario.pgrep = result('123\n');
  const executable = '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta';
  t.mock.method(system, 'processInfo', async () => ({uid: 501, executable,
    command: `${executable} --user-data-dir=${home}/other profile --no-first-run`}));
  const inspected = await inspectRecovery(system);
  assert.equal(inspected.eligible, false);
  assert.equal(inspected.inProgress, false);
});

test('a matching live SingletonLock means wait, not forbidden or relaunch', async t => {
  scenario.pgrep = result('123\n');
  const executable = '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta';
  t.mock.method(system, 'processInfo', async () => ({uid: 501, executable,
    command: `${executable} --remote-debugging-port=9333 --user-data-dir=${home}/chrome-agents`}));
  t.mock.method(system, 'profileLock', async () => ({local: true, pid: 123}));
  const inspected = await inspectRecovery(system);
  assert.equal(inspected.eligible, false);
  assert.equal(inspected.inProgress, true);
});

test('canonical aliases of the agent profile cannot permit relaunch', async t => {
  scenario.pgrep = result('123\n');
  const executable = '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta';
  t.mock.method(system, 'canonicalPath', async () => `${home}/chrome-agents`);
  t.mock.method(system, 'processInfo', async () => ({uid: 501, executable,
    command: `${executable} --user-data-dir=/tmp/alias`}));
  assert.equal((await inspectRecovery(system)).eligible, false);
});

for (const lock of [{local: true, pid: 123}, {local: false, pid: 123}, {local: false, pid: null}]) {
  test('unconfirmed SingletonLock never permits launch', async t => {
    t.mock.method(system, 'profileLock', async () => lock);
    const inspected = await inspectRecovery(system);
    assert.equal(inspected.eligible, false);
    assert.equal(inspected.inProgress, false);
  });
}

for (const section of ['environment', 'inherited environment', 'default environment']) {
  test(`blocks CHROME_AGENTS override in ${section}`, async t => {
    scenario.job = job.replace(`${section} = {`, `${section} = {\n CHROME_AGENTS_PROFILE => SECRET`);
    assert.equal((await inspectRecovery(system)).eligible, false);
  });
}

test('kickstart sends only one exact command without -k', async t => {
  const check = await kickstart(system, target);
  assert.equal(check.code, 'repair_kickstart_accepted');
  assert.deepEqual(system.run.mock.calls.map(call => call.arguments), [
    ['/bin/launchctl', ['kickstart', target], {timeoutMs: 2000, maxBytes: 65536}],
  ]);
});

test('kickstart error is a refusal, never a fallback', async t => {
  scenario.launchctl = result('SECRET refused', 1);
  const check = await kickstart(system, target);
  assert.equal(check.code, 'repair_kickstart_failed');
  assert.equal(system.run.mock.calls.length, 1);
  assert.equal(JSON.stringify(check).includes('SECRET'), false);
});

test('DoctorSystem bounds a hung child which ignores SIGTERM', async () => {
  const system = new DoctorSystem();
  const start = Date.now();
  const output = await system.run(process.execPath, ['-e', "process.on('SIGTERM', () => {}); process.stdout.write('partial'); setInterval(() => {}, 1000)"], {timeoutMs: 150, maxBytes: 65536});
  assert.equal(output.timedOut, true);
  assert.equal(output.failed, true);
  assert.ok(Date.now() - start < 2000);
});

for (const stream of ['stdout', 'stderr']) {
  test(`DoctorSystem bounds excessive ${stream} without newline`, async () => {
    const output = await new DoctorSystem().run(process.execPath, ['-e', `process.${stream}.write('SECRET'.repeat(20000)); setInterval(() => {}, 1000)`], {timeoutMs: 1500, maxBytes: 65536});
    assert.equal(output.failed, true);
    assert.equal(output.timedOut, false);
    assert.ok(Buffer.byteLength(output.stdout) <= 65536);
    assert.equal(Object.hasOwn(output, 'stderr'), false);
  });
}

test('DoctorSystem returns spawn failure instead of throwing', async () => {
  const output = await new DoctorSystem().run('/nonexistent/browser-doctor-command', [], {timeoutMs: 100, maxBytes: 100});
  assert.equal(output.failed, true);
  assert.equal(output.code, null);
});

test('DoctorSystem distinguishes normal exit status 1 from diagnostic execution failure', async () => {
  const output = await new DoctorSystem().run(process.execPath, ['-e', 'process.exit(1)'], {timeoutMs: 1000, maxBytes: 100});
  assert.equal(output.code, 1);
  assert.equal(output.failed, false);
  assert.equal(output.timedOut, false);
});

test('DoctorSystem passes literal arguments without shell and returns no stderr', async () => {
  const output = await new DoctorSystem().run(process.execPath, ['-e', 'process.stdout.write(process.argv[1]); process.stderr.write("SECRET");', 'space $VALUE `unexecuted`'], {timeoutMs: 1000, maxBytes: 65536});
  assert.deepEqual(output, {code: 0, stdout: 'space $VALUE `unexecuted`', timedOut: false, failed: false});
});

test('DoctorSystem checks executable regular files and rejects directories or unavailable paths', async t => {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'doctor executable ')));
  t.after(() => rm(directory, {force: true, recursive: true}));
  const file = path.join(directory, 'launcher');
  const subdirectory = path.join(directory, 'directory');
  await writeFile(file, '#!/bin/sh\nexit 0\n', {mode: 0o600});
  await mkdir(subdirectory);
  const actualSystem = new DoctorSystem();
  assert.equal(await actualSystem.isExecutable(file), false);
  await chmod(file, 0o700);
  assert.equal(await actualSystem.isExecutable(file), true);
  assert.equal(await actualSystem.isExecutable(subdirectory), false);
  assert.equal(await actualSystem.isExecutable(path.join(directory, 'missing')), false);
  assert.equal(await actualSystem.isTrustedFile(file, true), true);
  const link = path.join(directory, 'link');
  await symlink(file, link);
  assert.equal(await actualSystem.isTrustedFile(link, true), false);
  await chmod(file, 0o722);
  assert.equal(await actualSystem.isTrustedFile(file, true), false);
  const profileDirectory = path.join(directory, 'profile');
  await mkdir(profileDirectory);
  await symlink(`${hostname()}-123`, path.join(profileDirectory, 'SingletonLock'));
  assert.deepEqual(await actualSystem.profileLock(profileDirectory), {local: true, pid: 123});
});
