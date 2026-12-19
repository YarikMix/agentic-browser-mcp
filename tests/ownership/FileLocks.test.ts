/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import sinon from 'sinon';

import {FileLocks} from '../../src/ownership/FileLocks.js';
import {OwnershipStore} from '../../src/ownership/OwnershipStore.js';
import {createTempDir} from '../utils.js';

import {lockPath, startWorker} from './utils.js';

describe('FileLocks', () => {
  it('tries an occupied lease without waiting and acquires it after release', async () => {
    using dir = createTempDir();
    const locks = new FileLocks(dir.path);
    const lease = await locks.tryAcquire('session');
    assert.ok(lease);
    assert.equal(await locks.tryAcquire('session'), undefined);
    await lease.release();
    const next = await locks.tryAcquire('session');
    assert.ok(next);
    await next.release();
  });

  it('reclaims a dead process in a nonblocking attempt and propagates unsafe paths', async () => {
    using dir = createTempDir();
    await using crashed = await startWorker(dir.path, 'session');
    crashed.send();
    assert.equal((await crashed.next()).event, 'acquired');
    crashed.send('crash');
    await crashed.exited;
    const lease = await new FileLocks(dir.path).tryAcquire('session');
    assert.ok(lease);
    await lease.release();
    using outside = createTempDir();
    using unsafe = createTempDir();
    await fs.symlink(outside.path, path.join(unsafe.path, 'locks'));
    await assert.rejects(new FileLocks(unsafe.path).tryAcquire('session'), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
  });

  it('creates private leases and releases idempotently without deleting a replacement', async () => {
    using dir = createTempDir();
    const locks = new FileLocks(dir.path);
    const lease = await locks.acquire('../tab');
    const location = lockPath(dir.path, '../tab');
    assert.equal((await fs.stat(location)).mode & 0o777, 0o700);
    assert.equal(
      (await fs.stat(path.join(location, 'owner.json'))).mode & 0o777,
      0o600,
    );
    await lease.release();
    const replacement = await locks.acquire('../tab');
    await lease.release();
    await assert.rejects(
      new FileLocks(dir.path, {waitTimeoutMs: 20}).acquire('../tab'),
      {code: 'OWNERSHIP_BUSY'},
    );
    await replacement.release();
  });

  it('does not release a lock whose instance identity changed', async () => {
    using dir = createTempDir();
    const lease = await new FileLocks(dir.path).acquire('tab');
    const ownerPath = path.join(lockPath(dir.path, 'tab'), 'owner.json');
    const identity = {
      instanceId: randomUUID(),
      pid: process.pid,
      host: os.hostname(),
    };
    await fs.writeFile(ownerPath, JSON.stringify(identity));
    await lease.release();
    assert.deepEqual(
      JSON.parse(await fs.readFile(ownerPath, 'utf8')),
      identity,
    );
  });

  it('coalesces concurrent releases of the same lease', async () => {
    using dir = createTempDir();
    const locks = new FileLocks(dir.path);
    const lease = await locks.acquire('tab');
    await Promise.all([lease.release(), lease.release(), lease.release()]);
    await (await locks.acquire('tab')).release();
  });

  for (const key of ['tab:browser:target', 'session:owner', 'close:browser']) {
    it(`retains a failed unlink lease for ${key} until its owner is dead`, async () => {
      using dir = createTempDir();
      const root = await fs.realpath(dir.path);
      const locks = new FileLocks(root);
      const lease = await locks.acquire(key);
      const ownerPath = path.join(lockPath(root, key), 'owner.json');
      const identity = await fs.readFile(ownerPath, 'utf8');
      const unlink = sinon.stub(fs, 'unlink').callThrough();
      unlink.withArgs(ownerPath).rejects(
        Object.assign(new Error('temporary unlink failure'), {
          code: 'EACCES',
        }),
      );
      await assert.rejects(lease.release(), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      sinon.assert.calledOnceWithExactly(unlink, ownerPath);
      unlink.restore();

      await assert.rejects(lease.release(), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      assert.equal(await fs.readFile(ownerPath, 'utf8'), identity);
      assert.equal(await locks.tryAcquire(key), undefined);
      await (await locks.acquire('unrelated')).release();
      sinon
        .stub(process, 'kill')
        .throws(Object.assign(new Error('dead owner'), {code: 'ESRCH'}));
      const replacement = await locks.tryAcquire(key);
      assert.ok(replacement);
      const replacementIdentity = await fs.readFile(ownerPath, 'utf8');
      assert.notEqual(replacementIdentity, identity);
      await assert.rejects(lease.release(), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      assert.equal(await fs.readFile(ownerPath, 'utf8'), replacementIdentity);
      await replacement.release();
    });

    it(`leaves an identityless lock after rmdir failure for ${key} requiring manual cleanup`, async () => {
      using dir = createTempDir();
      const root = await fs.realpath(dir.path);
      const locks = new FileLocks(root);
      const lease = await locks.acquire(key);
      const location = lockPath(root, key);
      const rmdir = sinon.stub(fs, 'rmdir').callThrough();
      rmdir
        .withArgs(location)
        .rejects(
          Object.assign(new Error('temporary rmdir failure'), {code: 'EACCES'}),
        );
      await assert.rejects(lease.release(), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      sinon.assert.calledOnceWithExactly(rmdir, location);
      rmdir.restore();

      await assert.rejects(lease.release(), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      await assert.rejects(fs.stat(path.join(location, 'owner.json')), {
        code: 'ENOENT',
      });
      const kill = sinon
        .stub(process, 'kill')
        .throws(Object.assign(new Error('dead owner'), {code: 'ESRCH'}));
      assert.equal(await new FileLocks(root).tryAcquire(key), undefined);
      sinon.assert.notCalled(kill);
      assert.equal((await fs.stat(location)).isDirectory(), true);
      await (await locks.acquire('unrelated')).release();
      await fs.rmdir(location);
      const replacement = await locks.acquire(key);
      await assert.rejects(lease.release(), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      assert.equal((await fs.stat(location)).isDirectory(), true);
      await replacement.release();
    });
  }

  it('checks the PID again inside the recovery gate before removing a lock', async () => {
    using dir = createTempDir();
    const location = lockPath(dir.path, 'tab');
    await fs.mkdir(location, {recursive: true, mode: 0o700});
    await fs.writeFile(
      path.join(location, 'owner.json'),
      JSON.stringify({
        instanceId: randomUUID(),
        pid: process.pid,
        host: os.hostname(),
      }),
    );
    const check = sinon.stub(process, 'kill').returns(true);
    check
      .onFirstCall()
      .throws(Object.assign(new Error('dead'), {code: 'ESRCH'}));
    await assert.rejects(
      new FileLocks(dir.path, {waitTimeoutMs: 20, pollIntervalMs: 2}).acquire(
        'tab',
      ),
      {code: 'OWNERSHIP_BUSY'},
    );
    assert.equal((await fs.stat(location)).isDirectory(), true);
    await assert.rejects(fs.stat(`${location}.recovery`), {code: 'ENOENT'});
  });

  it('keeps the lease until the action settles even after another waiter times out', async () => {
    using dir = createTempDir();
    const action = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const locks = new FileLocks(dir.path, {
      waitTimeoutMs: 20,
      pollIntervalMs: 2,
    });
    const pending = locks.withLock('tab', async () => {
      entered.resolve();
      await action.promise;
      return 42;
    });
    await entered.promise;
    await assert.rejects(locks.acquire('tab'), {code: 'OWNERSHIP_BUSY'});
    let unrelatedOperationCompleted = false;
    await locks.withLock('different-tab', async () => {
      unrelatedOperationCompleted = true;
    });
    assert.equal(unrelatedOperationCompleted, true);
    await assert.rejects(locks.acquire('tab'), {code: 'OWNERSHIP_BUSY'});
    action.resolve();
    assert.equal(await pending, 42);
    await (await locks.acquire('tab')).release();
  });

  it('retries when another reclaimer removes its gate before it can be inspected', async () => {
    using dir = createTempDir();
    const location = lockPath(await fs.realpath(dir.path), 'tab');
    await fs.mkdir(location, {recursive: true, mode: 0o700});
    await fs.writeFile(
      path.join(location, 'owner.json'),
      JSON.stringify({
        instanceId: randomUUID(),
        pid: process.pid,
        host: os.hostname(),
      }),
    );
    sinon
      .stub(process, 'kill')
      .throws(Object.assign(new Error('dead'), {code: 'ESRCH'}));
    const mkdir = sinon.stub(fs, 'mkdir').callThrough();
    mkdir
      .withArgs(`${location}.recovery`, {mode: 0o700})
      .callThrough()
      .onFirstCall()
      .rejects(Object.assign(new Error('gate existed'), {code: 'EEXIST'}));
    const lease = await new FileLocks(dir.path, {
      waitTimeoutMs: 500,
      pollIntervalMs: 2,
    }).acquire('tab');
    await lease.release();
    await assert.rejects(fs.stat(location), {code: 'ENOENT'});
  });

  it('releases after a rejected action', async () => {
    using dir = createTempDir();
    const locks = new FileLocks(dir.path);
    await assert.rejects(
      locks.withLock('tab', async () => {
        throw new Error('action failed');
      }),
      /action failed/,
    );
    await (await locks.acquire('tab')).release();
  });

  it('allows exactly one of two processes to hold a key', async () => {
    using dir = createTempDir();
    await using a = await startWorker(dir.path, 'tab');
    await using b = await startWorker(dir.path, 'tab');
    a.send();
    b.send();
    const results = await Promise.all([a.next(), b.next()]);
    const winners = results.filter(result => result.event === 'acquired');
    assert.equal(winners.length, 1);
    assert.equal(
      results.filter(result => result.code === 'OWNERSHIP_BUSY').length,
      1,
    );
    const winner = results[0].event === 'acquired' ? a : b;
    winner.send();
    assert.equal((await winner.next()).event, 'released');
  });

  it('reclaims a crashed process once and preserves the new live lock against a second reclaimer', async () => {
    using dir = createTempDir();
    await using crashed = await startWorker(dir.path, 'tab');
    crashed.send();
    assert.equal((await crashed.next()).event, 'acquired');
    crashed.send('crash');
    await crashed.exited;
    await using a = await startWorker(dir.path, 'tab');
    await using b = await startWorker(dir.path, 'tab');
    a.send();
    b.send();
    const results = await Promise.all([a.next(), b.next()]);
    assert.equal(
      results.filter(result => result.event === 'acquired').length,
      1,
    );
    const winnerIndex = results[0].event === 'acquired' ? 0 : 1;
    const identity: unknown = JSON.parse(
      await fs.readFile(
        path.join(lockPath(dir.path, 'tab'), 'owner.json'),
        'utf8',
      ),
    );
    const newLiveLeaseStillPresent =
      typeof identity === 'object' &&
      identity !== null &&
      'pid' in identity &&
      identity.pid === results[winnerIndex].pid;
    assert.equal(newLiveLeaseStillPresent, true);
    const winner = winnerIndex === 0 ? a : b;
    winner.send();
    assert.equal((await winner.next()).event, 'released');
  });

  for (const scenario of [
    'live PID',
    'reused PID',
    'other host',
    'EPERM',
    'missing identity',
    'recovery gate',
  ]) {
    it(`leaves ${scenario} for its owner or manual recovery`, async () => {
      using dir = createTempDir();
      const location = lockPath(dir.path, 'tab');
      await fs.mkdir(location, {recursive: true, mode: 0o700});
      if (scenario !== 'missing identity') {
        await fs.writeFile(
          path.join(location, 'owner.json'),
          JSON.stringify({
            instanceId: randomUUID(),
            pid: process.pid,
            host:
              scenario === 'other host'
                ? `${os.hostname()}-other`
                : os.hostname(),
          }),
        );
      }
      if (scenario === 'EPERM') {
        sinon
          .stub(process, 'kill')
          .throws(Object.assign(new Error('denied'), {code: 'EPERM'}));
      }
      if (scenario === 'recovery gate') {
        await fs.mkdir(`${location}.recovery`);
        sinon
          .stub(process, 'kill')
          .throws(Object.assign(new Error('missing'), {code: 'ESRCH'}));
      }
      await assert.rejects(
        new FileLocks(dir.path, {waitTimeoutMs: 20, pollIntervalMs: 2}).acquire(
          'tab',
        ),
        {code: 'OWNERSHIP_BUSY'},
      );
      assert.equal((await fs.stat(location)).isDirectory(), true);
    });
  }

  it('rejects a symlink in the locks directory', async () => {
    using dir = createTempDir();
    using outside = createTempDir();
    await fs.symlink(outside.path, path.join(dir.path, 'locks'));
    await assert.rejects(new FileLocks(dir.path).acquire('tab'), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
    assert.deepEqual(await fs.readdir(outside.path), []);
  });

  it('runs a store command from two processes without overwriting the winner', async () => {
    using dir = createTempDir();
    await using a = await startWorker(dir.path, 'tab', 'write');
    await using b = await startWorker(dir.path, 'tab', 'write');
    a.send();
    b.send();
    const results = await Promise.all([a.next(), b.next()]);
    assert.deepEqual(results.map(result => result.event).sort(), [
      'existing',
      'written',
    ]);
    const record = await new OwnershipStore(dir.path).readTab({
      browserId: 'browser',
      targetId: 'target',
    });
    assert.ok(record);
    assert.ok(
      [String(a.child.pid), String(b.child.pid)].includes(
        record.ownerSessionId,
      ),
    );
  });
});
