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
    profileLock: async () => ({pid: 123, local: true}),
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

for (const [name, proxyCommand] of [
  ['after profile', command.replace(' --enable-features', ' --proxy-server=http://127.0.0.1:9090 --enable-features')],
  ['before port', command.replace(' --remote-debugging-port', ' --proxy-server=http://127.0.0.1:9090 --remote-debugging-port')],
  ['canonical profile alias', command.replace(profile, '/tmp/agent-alias') + ' --proxy-server=http://127.0.0.1:9090'],
]) {
  test(`accepts only the agent loopback proxy: ${name}`, async () => {
    const accepted = await recovery.assertAgentListener(system({
      processInfo: async () => ({uid: 501, executable, command: proxyCommand}),
      canonicalPath: async value => value === '/tmp/agent-alias' ? profile : value,
    }));
    assert.equal(accepted.available, true);
    assert.doesNotMatch(JSON.stringify(accepted), /PRIVATE|Users|proxy-server/);
  });
}

for (const [name, proxyCommand, info, lock] of [
  ['different port', `${command} --proxy-server=http://127.0.0.1:9091`],
  ['different host', `${command} --proxy-server=http://localhost:9090`],
  ['different scheme', `${command} --proxy-server=https://127.0.0.1:9090`],
  ['userinfo', `${command} --proxy-server=http://PRIVATE@127.0.0.1:9090`],
  ['host suffix', `${command} --proxy-server=http://127.0.0.1:9090.PRIVATE`],
  ['path suffix', `${command} --proxy-server=http://127.0.0.1:9090/PRIVATE`],
  ['duplicate', `${command} --proxy-server=http://127.0.0.1:9090 --proxy-server=http://127.0.0.1:9090`],
  ['unknown extra flag', `${command} --proxy-server=http://127.0.0.1:9090 --PRIVATE=value`],
  ['wrong CDP port', `${command.replace('9333', '9334')} --proxy-server=http://127.0.0.1:9090`],
  ['missing CDP port', `${command.replace(' --remote-debugging-port=9333', '')} --proxy-server=http://127.0.0.1:9090`],
  ['foreign profile', `${command.replace(profile, `${home}/PRIVATE`)} --proxy-server=http://127.0.0.1:9090`],
  ['foreign uid', `${command} --proxy-server=http://127.0.0.1:9090`, {uid: 502}],
  ['foreign executable', `${command} --proxy-server=http://127.0.0.1:9090`, {executable: '/PRIVATE/Beta'}],
  ['conflicting lock', `${command} --proxy-server=http://127.0.0.1:9090`, {}, {pid: 124, local: true}],
  ['nonlocal lock', `${command} --proxy-server=http://127.0.0.1:9090`, {}, {pid: 123, local: false}],
]) {
  test(`rejects altered, duplicate and foreign proxy configurations: ${name}`, async () => {
    const rejected = await recovery.assertAgentListener(system({
      processInfo: async () => ({uid: 501, executable, command: proxyCommand, ...info}),
      profileLock: async () => lock ?? {pid: 123, local: true},
    }));
    assert.equal(rejected.available, false);
    assert.equal(rejected.check.code, 'cdp_listener_unverified');
    assert.doesNotMatch(JSON.stringify(rejected), /PRIVATE|Users|proxy-server/);
  });
}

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

for (const [name, mapping, available] of [
  ['real Beta executable', `p123\nftxt\nn${executable}\nftxt\nn/other/mapping\n`, true],
  ['spoofed argv zero with Beta mapped later', `p123\nftxt\nn/tmp/foreign\nftxt\nn${executable}\n`, false],
  ['missing executable identity', '', false],
  ['wrong process identity', `p124\nftxt\nn${executable}\n`, false],
]) {
  test(`checks actual executable independently of argv: ${name}`, async () => {
    const calls = [];
    const actual = system({processInfo: DoctorSystem.prototype.processInfo, run: async (file, args) => {
      calls.push([file, args]);
      if (file === '/bin/ps') {
        return output({'uid=': '501\n', 'comm=': `${executable}\n`, 'command=': `${command}\n`}[args.at(-1)]);
      }
      if (args.includes('txt')) {return output(mapping);}
      return output('p123\ncGoogle Chrome Beta\nu501\nf59\nn127.0.0.1:9333\n');
    }});
    assert.equal((await recovery.assertAgentListener(actual)).available, available);
    if (available) {
      assert.ok(calls.some(([file, args]) => file === '/usr/sbin/lsof' && args.join(' ') === '-nP -a -p 123 -d txt -Ffn'));
      assert.equal(calls.some(([, args]) => args.includes('comm=')), false);
    }
  });
}

for (const actualProfile of [profile, '/Users/doctor']) {
  test(`identical flattened ps text requires independent profile ownership: ${actualProfile}`, async () => {
    const genuineArgv = [executable, '--remote-debugging-port=9333', `--user-data-dir=${profile}`, '--enable-features=WebMCP', '--no-first-run'];
    const foreignArgv = [executable, '--remote-debugging-port=9333', '--user-data-dir=/Users/doctor', 'test/chrome-agents', '--enable-features=WebMCP', '--no-first-run'];
    assert.equal(genuineArgv.join(' '), foreignArgv.join(' '));
    const inspected = await recovery.assertAgentListener(system({
      processInfo: async () => ({uid: 501, executable, command: (actualProfile === profile ? genuineArgv : foreignArgv).join(' ')}),
      profileLock: async candidate => candidate === actualProfile ? {pid: 123, local: true} : null,
    }));
    assert.equal(inspected.available, actualProfile === profile);
  });
}

test('IPv6-only listener does not prove the fixed IPv4 endpoint', async () => {
  const inspected = await recovery.assertAgentListener(system({run: async () => output('p123\nu501\nn[::1]:9333\n')}));
  assert.equal(inspected.available, false);
});

test('accepts a matching hostname-pid SingletonLock', async () => {
  assert.equal(typeof recovery.assertAgentListener, 'function');
  assert.equal((await recovery.assertAgentListener(system({profileLock: async () => ({pid: 123, local: true})}))).available, true);
});
