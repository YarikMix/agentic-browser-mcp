// Тесты используют только изолированный loopback и подставные системные команды.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';

import * as startup from '../../../src/agentChrome/startup.mjs';
import {DoctorSystem} from '../../../src/agentChrome/system.mjs';

import {agentSystem, listenerOutput, deferredService, httpService} from './fixtures.mjs';

const {ensureAgentChrome, isNativeAgentChrome, probeAgentChrome} = startup;

const wsPath = '/devtools/browser/12345678-1234-4123-8123-123456789abc';
const result = (stdout = '', code = 0) => ({stdout, code, failed: false, timedOut: false});
const deferred = () => Promise.withResolvers();

async function startupFixture(t, options = {}) {
  let ready = options.ready ?? false;
  const service = await deferredService(t, (_req, res) => res.end(JSON.stringify({
    Browser: 'Chrome/159.0', webSocketDebuggerUrl: `ws://127.0.0.1:${new URL(service.browserUrl).port}${wsPath}`,
  })));
  if (ready) {await service.start();}
  const system = new DoctorSystem();
  const home = '/Users/isolated fixture';
  agentSystem(t, system, home);
  t.mock.method(system, 'platform', () => 'darwin');
  t.mock.method(system, 'uid', () => 501);
  t.mock.method(system, 'home', () => home);
  t.mock.method(system, 'isExecutable', async () => true);
  t.mock.method(system, 'profileLock', async () => ready ? {local: true, pid: 123} : null);
  const commands = [];
  const launcher = `${home}/bin/chrome-agents`;
  const target = 'gui/501/local.chrome-agents';
  t.mock.method(system, 'run', async (file, args) => {
    commands.push([file, args]);
    if (args[0] === 'kickstart') {
      if (options.kickstart) {return await options.kickstart();}
      ready = true;
      await service.start();
      return result();
    }
    if (file === '/usr/sbin/lsof') {
      await options.onListener?.();
      return options.foreign ? result('', 1) : listenerOutput;
    }
    if (file === '/usr/bin/plutil') {return result(JSON.stringify({Label: 'local.chrome-agents', ProgramArguments: [launcher], AbandonProcessGroup: true}));}
    if (file === '/bin/launchctl') {
      await options.onInspect?.();
      return result(`${target} = {\n path = ${home}/Library/LaunchAgents/local.chrome-agents.plist\n program = ${options.foreignJob ? '/tmp/foreign' : launcher}\n arguments = {\n ${launcher}\n }\n state = ${options.running ? 'running' : 'not running'}\n}`);
    }
    if (file === '/usr/bin/pgrep') {return result('', 1);}
    throw new Error('PRIVATE_UNEXPECTED_COMMAND');
  });
  let held = false;
  let record;
  let acquired = 0;
  const locks = {async tryAcquire() {
    acquired++;
    if (held) {return;}
    held = true;
    return {async release() {held = false;}};
  }};
  const files = {async directory() {return '/isolated';}, async read() {return record;}, async write(_file, value) {record = value;}};
  const run = overrides => ensureAgentChrome({system, locks, files, deadline: performance.now() + 800, readinessMs: 150, pollMs: 5, probeOptions: {browserUrl: service.browserUrl}, ...overrides});
  return {run, system, commands, locks, files, service, get acquired() {return acquired;}, kicks: () => commands.filter(([, args]) => args[0] === 'kickstart'), start: async () => {ready = true; await service.start();}};
}

test('passive bridge probe proves a closed port without launch or locks', async t => {
  const f = await startupFixture(t);
  assert.deepEqual(await probeAgentChrome({system: f.system, probeOptions: {browserUrl: f.service.browserUrl}}), {status: 'closed'});
  assert.equal(f.kicks().length, 0);
  assert.equal(f.acquired, 0);
});

test('passive bridge probe refuses foreign listeners and never schedules recovery', async t => {
  const f = await startupFixture(t, {ready: true, foreign: true});
  assert.deepEqual(await probeAgentChrome({system: f.system, probeOptions: {browserUrl: f.service.browserUrl}}), {status: 'blocked'});
  assert.equal(f.kicks().length, 0);
});

test('passive bridge probe returns only the verified browser generation', async t => {
  const f = await startupFixture(t, {ready: true});
  assert.deepEqual(await probeAgentChrome({system: f.system, probeOptions: {browserUrl: f.service.browserUrl}}), {status: 'ready', endpoint: f.service.browserUrl.replace('http:', 'ws:') + wsPath});
  assert.equal(f.kicks().length, 0);
});

test('native route is exact and excludes Doctor, probe, ws and other endpoints', () => {
  const options = {platform: 'darwin', marker: 'omp-stdio', browserUrl: 'http://127.0.0.1:9333'};
  assert.equal(isNativeAgentChrome(options), true);
  assert.equal(isNativeAgentChrome({...options, browserUrl: options.browserUrl + '/'}), true);
  for (const change of [{platform: 'linux'}, {marker: undefined}, {marker: 'doctor'}, {marker: 'probe'}, {wsEndpoint: 'ws://127.0.0.1:9333/private'}, {autoConnect: true}, ...['http://localhost:9333', 'http://127.0.0.1:9334', 'http://127.0.0.1:9333/?x', 'http://127.0.0.1:9333/other'].map(browserUrl => ({browserUrl}))]) {
    assert.equal(isNativeAgentChrome({...options, ...change}), false);
  }
});

test('verified healthy browser returns private WS without taking a lease', async t => {
  const f = await startupFixture(t, {ready: true});
  const urls = await Promise.all([f.run(), f.run()]);
  assert.deepEqual(urls, [f.service.browserUrl.replace('http:', 'ws:') + wsPath, f.service.browserUrl.replace('http:', 'ws:') + wsPath]);
  assert.equal(f.acquired, 0);
  assert.equal(f.kicks().length, 0);
});

test('foreign listener refuses attach and launch with sanitized reason', async t => {
  const f = await startupFixture(t, {ready: true, foreign: true});
  await assert.rejects(f.run(), error => {
    assert.equal(error.message, 'AGENT_CHROME_LISTENER_UNVERIFIED');
    assert.equal(startup.getAgentChromeDiagnostic?.(error), 'AGENT_CHROME_LISTENER_UNVERIFIED: Не удалось подтвердить, что порт 9333 принадлежит агентскому Chrome Beta.');
    assert.equal(startup.getAgentChromeDiagnostic?.(new Error(error.message)), undefined);
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(f.kicks().length, 0);
});

test('dependency impostors are sanitized even when they use a startup code', async t => {
  const f = await startupFixture(t);
  const impostor = new Error('AGENT_CHROME_TIMEOUT');
  await assert.rejects(f.run({locks: {async tryAcquire() {throw impostor;}}}), error => {
    assert.equal(error.message, 'AGENT_CHROME_CHECK_FAILED');
    assert.match(startup.getAgentChromeDiagnostic?.(error) ?? '', /^AGENT_CHROME_CHECK_FAILED: .+/);
    assert.equal(startup.getAgentChromeDiagnostic?.(impostor), undefined);
    return true;
  });
  assert.equal(f.kicks().length, 0);
});

for (const [options, overrides, code] of [
  [{foreignJob: true}, {}, 'JOB_UNSAFE'],
  [{}, {deadline: 0}, 'TIMEOUT'],
  [{}, {isAborted: () => true}, 'CANCELLED'],
  [{kickstart: async () => result('PRIVATE_FAILURE', 1)}, {}, 'KICKSTART_FAILED'],
]) {
  test(`verified ${code} refusal exposes only a safe diagnostic`, async t => {
    const f = await startupFixture(t, options);
    await assert.rejects(f.run(overrides), error => {
      assert.equal(error.message, `AGENT_CHROME_${code}`);
      const diagnostic = startup.getAgentChromeDiagnostic?.(error);
      assert.ok(diagnostic?.startsWith(`AGENT_CHROME_${code}: `));
      assert.doesNotMatch(diagnostic, /PRIVATE|Users|devtools/);
      assert.equal(error.cause, undefined);
      return true;
    });
  });
}

test('cold refusal rechecks under lease and kicks exactly once', async t => {
  const f = await startupFixture(t);
  assert.match(await f.run(), /\/devtools\/browser\//);
  assert.equal(f.kicks().length, 1);
  assert.deepEqual(f.kicks()[0], ['/bin/launchctl', ['kickstart', 'gui/501/local.chrome-agents']]);
});

test('browser appearing during recovery is used without kickstart', async t => {
  const f = await startupFixture(t, {onInspect: async () => {await f.start();}});
  assert.match(await f.run(), /\/devtools\/browser\//);
  assert.equal(f.kicks().length, 0);
});

test('foreign job and running job never kickstart', async t => {
  for (const options of [{foreignJob: true}, {running: true}]) {
    const f = await startupFixture(t, options);
    await assert.rejects(f.run());
    assert.equal(f.kicks().length, 0);
  }
});

test('cancellation during inspection prevents command and late result', async t => {
  const gate = deferred();
  const entered = deferred();
  let aborted = false;
  const f = await startupFixture(t, {onInspect: async () => {entered.resolve(); await gate.promise;}});
  const pending = f.run({isAborted: () => aborted});
  await entered.promise;
  aborted = true;
  gate.resolve();
  await assert.rejects(pending, /AGENT_CHROME_CANCELLED/);
  assert.equal(f.kicks().length, 0);
});

test('aborted and expired callers perform no commands', async t => {
  const f = await startupFixture(t);
  await assert.rejects(f.run({isAborted: () => true}), /AGENT_CHROME_CANCELLED/);
  await assert.rejects(f.run({deadline: performance.now() - 1}), /AGENT_CHROME_TIMEOUT/);
  assert.equal(f.commands.length, 0);
});

test('accepted launch without readiness is bounded and never retried', async t => {
  const f = await startupFixture(t, {kickstart: async () => result()});
  await assert.rejects(f.run(), /AGENT_CHROME_TIMEOUT/);
  assert.equal(f.kicks().length, 1);
});

test('failed overlapping leader never causes waiter to kickstart', async t => {
  const gate = deferred();
  const entered = deferred();
  const f = await startupFixture(t, {kickstart: async () => {entered.resolve(); await gate.promise; return result('PRIVATE_SECRET', 1);}});
  const first = assert.rejects(f.run(), /AGENT_CHROME_KICKSTART_FAILED/);
  await entered.promise;
  const second = assert.rejects(f.run(), /AGENT_CHROME_TIMEOUT/);
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(f.kicks().length, 1);
});

test('overlapping success waits for verified readiness without second launch', async t => {
  const gate = deferred();
  const entered = deferred();
  const f = await startupFixture(t, {kickstart: async () => {entered.resolve(); await gate.promise; await f.start(); return result();}});
  const first = f.run();
  await entered.promise;
  const second = f.run();
  gate.resolve();
  assert.equal(await first, await second);
  assert.equal(f.kicks().length, 1);
});

test('late ownership check cannot hand out WS after cancellation or deadline', async t => {
  for (const cancelled of [true, false]) {
    const gate = deferred();
    const entered = deferred();
    let aborted = false;
    const f = await startupFixture(t, {ready: true, onListener: async () => {entered.resolve(); await gate.promise;}});
    const pending = f.run({isAborted: () => aborted, deadline: performance.now() + 30});
    await entered.promise;
    if (cancelled) {aborted = true;}
    else {await delay(35);}
    gate.resolve();
    await assert.rejects(pending, cancelled ? /AGENT_CHROME_CANCELLED/ : /AGENT_CHROME_TIMEOUT/);
    assert.equal(f.kicks().length, 0);
  }
});

test('cancellation while publishing the launch fence cannot issue kickstart', async t => {
  const f = await startupFixture(t);
  const entered = deferred();
  const gate = deferred();
  const write = f.files.write;
  let aborted = false;
  f.files.write = async (...args) => {entered.resolve(); await gate.promise; await write(...args);};
  const pending = f.run({isAborted: () => aborted});
  await entered.promise;
  aborted = true;
  gate.resolve();
  await assert.rejects(pending, /AGENT_CHROME_CANCELLED/);
  assert.equal(f.kicks().length, 0);
});

test('browser becoming ready during launch-fence persistence avoids kickstart', async t => {
  const f = await startupFixture(t);
  const write = f.files.write;
  f.files.write = async (...args) => {await write(...args); await f.start();};
  assert.match(await f.run(), /\/devtools\/browser\//);
  assert.equal(f.kicks().length, 0);
});

test('expiry during launch-fence publication prevents a late kickstart', async t => {
  const f = await startupFixture(t);
  let timestamp = 1000000000n;
  const write = f.files.write;
  f.files.write = async (...args) => {await write(...args); timestamp += 150000001n;};
  await assert.rejects(f.run({clock: () => timestamp}), /AGENT_CHROME_TIMEOUT/);
  assert.equal(f.kicks().length, 0);
});

test('publication consumes the fixed wave budget before readiness verification', async t => {
  let elapsed = 0;
  const f = await startupFixture(t, {
    kickstart: async () => {
      assert.equal(elapsed, 9000);
      await f.start();
      return result();
    },
    onListener: async () => {elapsed = 10001;},
  });
  t.mock.method(performance, 'now', () => elapsed);
  const write = f.files.write;
  f.files.write = async (...args) => {await write(...args); elapsed = 9000;};
  await assert.rejects(f.run({
    deadline: 30000,
    readinessMs: 10000,
    clock: () => BigInt(elapsed) * 1000000n,
  }), /AGENT_CHROME_TIMEOUT/);
  assert.equal(f.kicks().length, 1);
});

for (const [startedAt, launches] of [[999999999n, false], [1000000000n, true], [1000000001n, true]]) {
  test(`free lease at ${startedAt} respects the exclusive wave expiry`, async t => {
    const f = await startupFixture(t);
    await f.files.write('', {scheduledAt: '900000000', expiresAt: '1000000000'});
    const pending = f.run({clock: () => startedAt});
    if (launches) {assert.match(await pending, /\/devtools\/browser\//);}
    else {await assert.rejects(pending, /AGENT_CHROME_TIMEOUT/);}
    assert.equal(f.kicks().length, launches ? 1 : 0);
  });
}

test('unsafe coordination record refuses without repairing it', async t => {
  const f = await startupFixture(t);
  await f.files.write('', {finishedAt: 'PRIVATE_CORRUPT'});
  await assert.rejects(f.run(), /AGENT_CHROME_STATE_UNSAFE/);
  assert.deepEqual(await f.files.read(), {finishedAt: 'PRIVATE_CORRUPT'});
  assert.equal(f.kicks().length, 0);
});

test('redirect and invalid protocol never permit launch or expose response', async t => {
  for (const status of [302, 200]) {
    const service = await httpService(t, (_req, res) => {res.writeHead(status, {Location: 'http://127.0.0.1:9333'}); res.end('PRIVATE_RESPONSE');});
    const f = await startupFixture(t);
    await assert.rejects(f.run({probeOptions: {browserUrl: service.browserUrl}}), error => !/PRIVATE_RESPONSE|devtools/.test(error.message));
    assert.equal(f.kicks().length, 0);
  }
});
