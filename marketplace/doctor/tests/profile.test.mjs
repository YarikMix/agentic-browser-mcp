// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import {test} from 'node:test';
import * as recovery from '../../../src/agentChrome/recovery.mjs';
import {DoctorSystem} from '../../../src/agentChrome/system.mjs';

const home = '/Users/doctor test';
const executable = '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta';
const profile = `${home}/chrome-agents`;
const command = `${executable} --remote-debugging-port=9333 --user-data-dir=${profile} --enable-features=WebMCP --no-first-run`;
const output = (stdout, code = 0) => ({stdout, code, failed: false, timedOut: false});
function system(overrides = {}) {
  return Object.assign(new DoctorSystem(), {
    platform: () => 'darwin', uid: () => 501, home: () => home,
    canonicalPath: async value => value,
    profileLock: async () => null,
    processInfo: async () => ({uid: 501, executable, command}),
    run: async () => output('p123\ncGoogle Chrome Beta\nu501\nf59\nn127.0.0.1:9333\n'),
  }, overrides);
}

test('validates the actual macOS lsof field stream before accepting an agent listener', async () => {
  assert.equal(typeof recovery.assertAgentListener, 'function');
  const result = await recovery.assertAgentListener(system());
  assert.equal(result.available, true);
  assert.doesNotMatch(JSON.stringify(result), /123|Users|WebMCP/);
});

for (const [name, info] of [
  ['foreign uid', {uid: 502}],
  ['unknown uid', {uid: null}],
  ['wrong executable', {executable: `${executable} fake`}],
  ['wrong profile', {command: command.replace(profile, `${home}/other`)}],
  ['prefix profile', {command: command.replace(profile, `${profile}-other`)}],
  ['duplicate profile', {command: `${command} --user-data-dir=${profile}`}],
  ['duplicate port', {command: `${command} --remote-debugging-port=9333`}],
  ['hidden flag boundary', {command: command.replace(profile, `${profile} --unknown=value`)}],
  ['missing profile', {command: `${executable} --remote-debugging-port=9333`}],
  ['helper process', {command: `${command} --type=renderer`}],
]) {
  test(`rejects ${name} without disclosing process data`, async () => {
    assert.equal(typeof recovery.assertAgentListener, 'function');
    const result = await recovery.assertAgentListener(system({processInfo: async () => ({uid: 501, executable, command, ...info})}));
    assert.equal(result.available, false);
    assert.doesNotMatch(JSON.stringify(result), /Users|WebMCP/);
  });
}

for (const source of ['p123\nu502\nn127.0.0.1:9333\n', 'p123\nu501\nn*:9333\n', 'pSECRET\nu501\nn127.0.0.1:9333\n', 'p123\nu501\nn127.0.0.1:9333\np124\nu501\nn127.0.0.1:9333\n']) {
  test(`rejects ambiguous or foreign listener ${source.split('\n')[0]}`, async () => {
    assert.equal(typeof recovery.assertAgentListener, 'function');
    assert.equal((await recovery.assertAgentListener(system({run: async () => output(source)}))).available, false);
  });
}

for (const lock of [{pid: 124, local: true}, {pid: 123, local: false}, {pid: null, local: false}]) {
  test('rejects conflicting SingletonLock ownership', async () => {
    assert.equal(typeof recovery.assertAgentListener, 'function');
    assert.equal((await recovery.assertAgentListener(system({profileLock: async () => lock}))).available, false);
  });
}

for (const result of [output('', 1), {...output('SECRET'), timedOut: true}, {...output('SECRET'), failed: true}]) {
  test('listener refusal or timeout is never ownership evidence', async () => {
    assert.equal((await recovery.assertAgentListener(system({run: async () => result}))).available, false);
  });
}

test('process inspection reads bounded individual ps fields without a shell', async () => {
  const calls = [];
  const actual = Object.assign(new DoctorSystem(), {run: async (file, args) => {
    calls.push([file, args]);
    return output({'uid=': ' 501\n', 'comm=': `${executable}\n`, 'command=': `${command}\n`}[args.at(-1)]);
  }});
  assert.deepEqual(await actual.processInfo(123), {uid: 501, executable, command});
  assert.equal(calls.length, 3);
  assert.ok(calls.every(([file, args]) => file === '/bin/ps' && args.slice(0, 3).join(' ') === '-ww -p 123'));
});

test('accepts a matching hostname-pid SingletonLock', async () => {
  assert.equal(typeof recovery.assertAgentListener, 'function');
  assert.equal((await recovery.assertAgentListener(system({profileLock: async () => ({pid: 123, local: true})}))).available, true);
});
