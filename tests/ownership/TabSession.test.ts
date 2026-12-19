/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {describe, it} from 'node:test';
import {promisify} from 'node:util';

import sinon from 'sinon';

import {OwnershipStore} from '../../src/ownership/OwnershipStore.js';
import {TabSession} from '../../src/ownership/TabSession.js';
import {OwnershipError} from '../../src/ownership/types.js';
import {
  loadState,
  resolveClientKey,
  saveState,
} from '../../src/ownership/session-state.mjs';
import {createTempDir} from '../utils.js';

import {createSessionPair, hash, startWorker} from './utils.js';

describe('TabSession', () => {
  function location(root: string, conversationId = 'fixture-root') {
    return {
      ...resolveClientKey({client: 'omp', conversationId}),
      stateDir: path.join(root, 'client-sessions'),
    };
  }

  it('bootstraps the used identity and rechecks state rather than caching success', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const original = await pair.a.info(true);
    await pair.ra.registerCreated({browserId: 'browser', targetId: 'tab'});
    assert.deepEqual(await pair.a.bootstrap('omp', 'fixture-root'), {
      status: 'created',
      sessionId: original.sessionId,
    });
    assert.deepEqual(await pair.a.bootstrap('omp', 'fixture-root'), {
      status: 'existing',
      sessionId: original.sessionId,
    });
    const saved = await loadState(location(dir.path));
    assert.ok(saved.record);
    await fs.writeFile(saved.path, '{');
    await assert.rejects(pair.a.bootstrap('omp', 'fixture-root'), {
      code: 'STATE_CORRUPT',
    });
    assert.equal(await fs.readFile(saved.path, 'utf8'), '{');
    await fs.writeFile(saved.path, JSON.stringify(saved.record));
    assert.equal(
      (await pair.a.bootstrap('omp', 'fixture-root')).status,
      'existing',
    );
    assert.deepEqual(await pair.a.info(true), original);
  });

  it('resumes a persisted 1.14 OMP identity without changing its bytes', async () => {
    using dir = createTempDir('omp-home-');
    await using pair = createSessionPair(dir.path);
    const original = await pair.a.info(true);
    await pair.a.bootstrap('omp', 'fixture-root');
    const directory = path.join(
      dir.path,
      'client-sessions',
      'omp',
      hash('omp\0fixture-root'),
    );
    const recordPath = path.join(directory, 'record.json');
    const bytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        client: 'omp',
        conversationId: 'fixture-root',
        sessionId: original.sessionId,
        resumeToken: original.resumeToken,
        createdAt: '2026-01-14T00:00:00.000Z',
      }) + '\n',
    );
    await fs.writeFile(recordPath, bytes, {mode: 0o600});
    await pair.a.close();
    const resumed = await pair.b.bootstrap('omp', 'fixture-root');
    assert.equal(resumed.status, 'resumed');
    assert.equal(resumed.sessionId, original.sessionId);
    assert.deepEqual(await fs.readFile(recordPath), bytes);
    assert.equal((await fs.lstat(directory)).mode & 0o7777, 0o700);
    assert.equal((await fs.lstat(recordPath)).mode & 0o7777, 0o600);
  });

  it('rejects a valid token from another session before switching identity', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const first = await pair.a.info(true);
    const second = await pair.b.info(true);
    assert.ok(second.resumeToken);
    const saved = await saveState(location(dir.path), {
      sessionId: first.sessionId,
      resumeToken: second.resumeToken,
    });
    const bytes = await fs.readFile(saved.path);
    await assert.rejects(pair.a.bootstrap('omp', 'fixture-root'), {
      code: 'SESSION_RESUME_INVALID',
    });
    assert.deepEqual(await pair.a.info(true), first);
    assert.deepEqual(await fs.readFile(saved.path), bytes);
  });

  it('retains published metadata across manual resume and restores the bound pair', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const first = await pair.a.info(true);
    const second = await pair.b.info(true);
    assert.ok(first.resumeToken);
    assert.ok(second.resumeToken);
    await pair.a.bootstrap('omp', 'fixture-root');
    await pair.b.close();
    await pair.a.resume(second.resumeToken);
    assert.equal(
      (await pair.store.readSession(hash(first.resumeToken)))?.sessionId,
      first.sessionId,
    );
    assert.deepEqual(await pair.a.bootstrap('omp', 'fixture-root'), {
      status: 'resumed',
      sessionId: first.sessionId,
    });
    await assert.rejects(pair.a.bootstrap('omp', 'fixture-other'), {
      code: 'SESSION_CLIENT_MISMATCH',
    });
    assert.equal(
      (await loadState(location(dir.path, 'fixture-other'))).status,
      'missing',
    );
  });

  it('reserves uncertain post-link publication without leaking errors or deleting metadata', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const original = await pair.a.info(true);
    const other = await pair.b.info(true);
    assert.ok(original.resumeToken);
    assert.ok(other.resumeToken);
    const link = fs.link.bind(fs);
    const publication = sinon.stub(fs, 'link').callsFake(async (...args) => {
      await link(...args);
      throw Object.assign(new Error(`private ${original.resumeToken}`), {
        code: 'EIO',
      });
    });
    await assert.rejects(pair.a.bootstrap('omp', 'fixture-root'), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /STATE_IO/);
      assert.ok(original.resumeToken);
      assert.equal(error.message.includes(original.resumeToken), false);
      assert.equal(error.cause, undefined);
      return true;
    });
    publication.restore();
    await assert.rejects(pair.a.bootstrap('omp', 'fixture-other'), {
      code: 'SESSION_CLIENT_MISMATCH',
    });
    assert.equal(
      (await loadState(location(dir.path, 'fixture-other'))).status,
      'missing',
    );
    await pair.b.close();
    await pair.a.resume(other.resumeToken);
    assert.equal(
      (await pair.store.readSession(hash(original.resumeToken)))?.sessionId,
      original.sessionId,
    );
    assert.deepEqual(await pair.a.bootstrap('omp', 'fixture-root'), {
      status: 'resumed',
      sessionId: original.sessionId,
    });
  });

  it('does not reserve a pair before any publication attempt', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const write = sinon
      .stub(pair.store, 'writeSession')
      .rejects(new Error('activation failed'));
    await assert.rejects(pair.a.bootstrap('omp', 'fixture-root'), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
    write.restore();
    assert.equal(
      (await pair.a.bootstrap('omp', 'fixture-other')).status,
      'created',
    );
    assert.equal((await loadState(location(dir.path))).status, 'missing');
  });

  it(
    'serializes first-save races without taking the winner live lease',
    {timeout: 10000},
    async () => {
      using dir = createTempDir();
      await using pair = createSessionPair(dir.path);
      const both = Promise.withResolvers<void>();
      let publishing = 0;
      const link = fs.link.bind(fs);
      sinon.stub(fs, 'link').callsFake(async (...args) => {
        if (++publishing === 2) {
          both.resolve();
        }
        await both.promise;
        await link(...args);
      });
      const results = await Promise.allSettled([
        pair.a.bootstrap('omp', 'fixture-root'),
        pair.b.bootstrap('omp', 'fixture-root'),
      ]);
      const succeeded = results.filter(result => result.status === 'fulfilled');
      const failed = results.filter(result => result.status === 'rejected');
      assert.equal(succeeded.length, 1);
      assert.equal(failed.length, 1);
      const winner = succeeded[0];
      const loser = failed[0];
      assert.ok(winner?.status === 'fulfilled');
      assert.ok(loser?.status === 'rejected');
      assert.equal(winner.value.status, 'created');
      assert.ok(loser.reason instanceof OwnershipError);
      assert.equal(loser.reason.code, 'SESSION_IN_USE');
      assert.equal(
        (await loadState(location(dir.path))).record?.sessionId,
        winner.value.sessionId,
      );
    },
  );

  it(
    'drains admitted bootstrap before shutdown and blocks ownership admission',
    {timeout: 10000},
    async () => {
      using dir = createTempDir();
      await using pair = createSessionPair(dir.path);
      const original = await pair.a.info(true);
      assert.ok(original.resumeToken);
      const started = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const link = fs.link.bind(fs);
      sinon.stub(fs, 'link').callsFake(async (...args) => {
        started.resolve();
        await finish.promise;
        await link(...args);
      });
      const pending = pair.a.bootstrap('omp', 'fixture-root');
      await started.promise;
      await assert.rejects(
        pair.a.withActiveSession(async () => {}),
        {
          code: 'OWNERSHIP_BUSY',
        },
      );
      await assert.rejects(pair.b.resume(original.resumeToken), {
        code: 'SESSION_IN_USE',
      });
      const closed = sinon.spy();
      const closing = pair.a.close().then(closed);
      await Promise.resolve();
      sinon.assert.notCalled(closed);
      finish.resolve();
      assert.equal((await pending).status, 'created');
      await closing;
      assert.equal(
        (await pair.b.bootstrap('omp', 'fixture-root')).sessionId,
        original.sessionId,
      );
    },
  );

  it('supports direct imports and session drain without Promise.withResolvers', async () => {
    using dir = createTempDir();
    const script = `
      import assert from 'node:assert/strict';
      delete Promise.withResolvers;
      const {TabSession} = await import(${JSON.stringify(new URL('../../src/ownership/TabSession.js', import.meta.url).href)});
      const {OwnershipStore} = await import(${JSON.stringify(new URL('../../src/ownership/OwnershipStore.js', import.meta.url).href)});
      const store = new OwnershipStore(${JSON.stringify(dir.path)});
      const session = new TabSession(store);
      const info = await session.info(true);
      let finish;
      const effect = new Promise(resolve => { finish = resolve; });
      const operation = session.withActiveSession(() => effect);
      await assert.rejects(session.resume(info.resumeToken), {code: 'OWNERSHIP_BUSY'});
      const drain = session.close();
      const contender = new TabSession(store);
      await assert.rejects(contender.resume(info.resumeToken), {code: 'SESSION_IN_USE'});
      finish();
      await operation;
      await drain;
      assert.equal((await contender.resume(info.resumeToken)).sessionId, info.sessionId);
      await contender.close();
      assert.equal(Promise.withResolvers, undefined);
    `;
    await promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      script,
    ]);
  });

  it('creates independent IDs without I/O and activates lazily with a private hashed token', async () => {
    using dir = createTempDir();
    const root = path.join(dir.path, 'lazy');
    await using pair = createSessionPair(root);
    await assert.rejects(fs.stat(root), {code: 'ENOENT'});
    assert.notEqual(pair.a.sessionId, pair.b.sessionId);
    const info = await pair.a.info(true);
    assert.ok(info.resumeToken);
    assert.match(info.resumeToken, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(info.resumeToken, info.sessionId);
    assert.deepEqual(await pair.a.info(), {sessionId: info.sessionId});
    const record = await pair.store.readSession(hash(info.resumeToken));
    assert.equal(record?.sessionId, info.sessionId);
    const text = await fs.readFile(
      path.join(root, 'sessions', `${hash(info.resumeToken)}.json`),
      'utf8',
    );
    assert.equal(text.includes(info.resumeToken), false);
  });

  it('coalesces concurrent activation and closes idempotently', async () => {
    using dir = createTempDir();
    const store = new OwnershipStore(dir.path);
    const session = new TabSession(store);
    const write = sinon.spy(store, 'writeSession');
    await Promise.all([
      session.ensureActive(),
      session.ensureActive(),
      session.info(),
    ]);
    sinon.assert.calledOnce(write);
    await Promise.all([session.close(), session.close()]);
    await assert.rejects(session.ensureActive(), {code: 'OWNERSHIP_BUSY'});
  });

  it('preserves the current session on invalid resume and rejects public IDs', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const before = await pair.b.info(true);
    for (const token of ['', 'invalid', pair.a.sessionId]) {
      await assert.rejects(pair.b.resume(token), {
        code: 'SESSION_RESUME_INVALID',
      });
      assert.deepEqual(await pair.b.info(true), before);
    }
  });

  it('rejects live resume then resumes after shutdown without exposing the token by default', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const old = await pair.a.info(true);
    assert.ok(old.resumeToken);
    const temporary = await pair.b.info(true);
    await assert.rejects(pair.b.resume(old.resumeToken), {
      code: 'SESSION_IN_USE',
    });
    assert.deepEqual(await pair.b.info(true), temporary);
    await pair.a.close();
    assert.deepEqual(await pair.b.resume(old.resumeToken), {
      sessionId: old.sessionId,
    });
    assert.deepEqual(await pair.b.info(true), old);
    assert.ok(temporary.resumeToken);
    assert.equal(
      await pair.store.readSession(hash(temporary.resumeToken)),
      undefined,
    );
  });

  it('allows resume after reads or failed changes but refuses it after the first successful change', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const old = await pair.a.info(true);
    assert.ok(old.resumeToken);
    await pair.ra.registerCreated({browserId: 'browser', targetId: 'target'});
    await pair.a.close();
    await pair.b.info();
    await pair.rb.getOwnership({browserId: 'browser', targetId: 'target'});
    await assert.rejects(
      pair.rb.manage(
        {browserId: 'browser', targetId: 'target'},
        {action: 'adopt', confirm: true},
      ),
      {code: 'TAB_OWNED_BY_OTHER'},
    );
    await pair.b.resume(old.resumeToken);
    await pair.rb.manage(
      {browserId: 'browser', targetId: 'target'},
      {action: 'release', confirm: true},
    );
    await assert.rejects(pair.b.resume(old.resumeToken), {
      code: 'SESSION_ALREADY_USED',
    });
  });

  it('propagates store failures and permits retry after activation fails', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const write = sinon.stub(pair.store, 'writeSession').callThrough();
    write.onFirstCall().rejects(new Error('write failed'));
    await assert.rejects(pair.a.info(), /write failed/);
    await pair.a.ensureActive();
    assert.ok((await pair.a.info(true)).resumeToken);
  });

  it('refuses two reciprocal resumes without waiting while retaining both temporary sessions', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {a, b} = pair;
    const first = await a.info(true);
    const second = await b.info(true);
    assert.ok(first.resumeToken);
    assert.ok(second.resumeToken);
    await Promise.all([
      assert.rejects(a.resume(second.resumeToken), {code: 'SESSION_IN_USE'}),
      assert.rejects(b.resume(first.resumeToken), {code: 'SESSION_IN_USE'}),
    ]);
    assert.deepEqual(await a.info(true), first);
    assert.deepEqual(await b.info(true), second);
  });

  it('resumes after worker death and gives only one of two processes the session', async () => {
    using dir = createTempDir();
    await using owner = await startWorker(dir.path, '', 'session');
    owner.send();
    const original = await owner.next();
    assert.ok(original.resumeToken);
    assert.ok(original.sessionId);
    owner.send('crash');
    await owner.exited;
    await using a = await startWorker(dir.path, original.resumeToken, 'resume');
    await using b = await startWorker(dir.path, original.resumeToken, 'resume');
    a.send();
    b.send();
    const results = await Promise.all([a.next(), b.next()]);
    assert.equal(
      results.filter(result => result.event === 'resumed').length,
      1,
    );
    assert.equal(
      results.filter(result => result.code === 'SESSION_IN_USE').length,
      1,
    );
    const winner = results[0].event === 'resumed' ? a : b;
    assert.equal(
      results.find(result => result.event === 'resumed')?.sessionId,
      original.sessionId,
    );
    winner.send();
    assert.equal((await winner.next()).event, 'released');
  });

  it('refuses resume during an in-flight registry write without changing the active owner', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const before = await pair.a.info();
    const target = await pair.b.info(true);
    assert.ok(target.resumeToken);
    await pair.b.close();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const originalWrite = pair.store.writeTab.bind(pair.store);
    sinon.stub(pair.store, 'writeTab').callsFake(async record => {
      entered.resolve();
      await finish.promise;
      await originalWrite(record);
    });
    const tab = {browserId: 'browser', targetId: 'target'};
    const pending = pair.ra.registerCreated(tab);
    await entered.promise;
    try {
      await assert.rejects(pair.a.resume(target.resumeToken), {
        code: 'OWNERSHIP_BUSY',
      });
      assert.deepEqual(await pair.a.info(), before);
    } finally {
      finish.resolve();
      await pending;
    }
    assert.equal(
      (await pair.store.readTab(tab))?.ownerSessionId,
      before.sessionId,
    );
    await assert.rejects(pair.a.resume(target.resumeToken), {
      code: 'SESSION_ALREADY_USED',
    });
  });

  it('allows resume after a failed in-flight write and releases its temporary busy state', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const target = await pair.b.info(true);
    assert.ok(target.resumeToken);
    await pair.b.close();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    sinon.stub(pair.store, 'writeTab').callsFake(async () => {
      entered.resolve();
      await finish.promise;
      throw new Error('write failed');
    });
    const pending = assert.rejects(
      pair.ra.registerCreated({browserId: 'browser', targetId: 'target'}),
      /write failed/,
    );
    await entered.promise;
    try {
      await assert.rejects(pair.a.resume(target.resumeToken), {
        code: 'OWNERSHIP_BUSY',
      });
    } finally {
      finish.resolve();
      await pending;
    }
    assert.deepEqual(await pair.a.resume(target.resumeToken), {
      sessionId: target.sessionId,
    });
  });

  it('retains the session lease until an admitted guard callback settles during close', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const tab = {browserId: 'browser', targetId: 'target'};
    await pair.ra.registerCreated(tab);
    const info = await pair.a.info(true);
    assert.ok(info.resumeToken);
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const callback = pair.ra.withOwnedTab(tab, async () => {
      entered.resolve();
      await finish.promise;
      throw new Error('callback failed');
    });
    const pending = assert.rejects(callback, /callback failed/);
    await entered.promise;
    let closed = false;
    const closing = pair.a.close().then(() => {
      closed = true;
    });
    try {
      await assert.rejects(pair.b.resume(info.resumeToken), {
        code: 'SESSION_IN_USE',
      });
      assert.equal(closed, false);
    } finally {
      finish.resolve();
      await pending;
      await closing;
    }
    assert.deepEqual(await pair.b.resume(info.resumeToken), {
      sessionId: info.sessionId,
    });
  });

  for (const releaseEffect of ['released', 'retained']) {
    it(`restores old resume metadata after release fails with its lock ${releaseEffect}`, async () => {
      using dir = createTempDir();
      await using pair = createSessionPair(dir.path);
      await using recovery = createSessionPair(dir.path);
      const acquire = sinon.spy(pair.store.locks, 'acquire');
      const before = await pair.a.info(true);
      assert.ok(before.resumeToken);
      const previousRecord = await pair.store.readSession(
        hash(before.resumeToken),
      );
      assert.ok(previousRecord);
      const previousLease = await acquire.firstCall.returnValue;
      const release = previousLease.release.bind(previousLease);
      const failingRelease = sinon
        .stub(previousLease, 'release')
        .callsFake(async () => {
          if (releaseEffect === 'released') {
            await release();
          }
          throw new OwnershipError(
            'OWNERSHIP_STORE_UNAVAILABLE',
            'release failed',
          );
        });
      const target = await pair.b.info(true);
      assert.ok(target.resumeToken);
      await pair.b.close();
      await assert.rejects(pair.a.resume(target.resumeToken), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      try {
        assert.deepEqual(
          await pair.store.readSession(hash(before.resumeToken)),
          previousRecord,
        );
        await recovery.a.resume(target.resumeToken);
        if (releaseEffect === 'released') {
          assert.deepEqual(await pair.a.info(true), before);
          await pair.ra.registerCreated({
            browserId: 'browser',
            targetId: 'target',
          });
          assert.equal(
            (
              await pair.store.readTab({
                browserId: 'browser',
                targetId: 'target',
              })
            )?.ownerSessionId,
            before.sessionId,
          );
          await pair.a.close();
        } else {
          await assert.rejects(pair.a.info(true), {
            code: 'OWNERSHIP_STORE_UNAVAILABLE',
          });
          await assert.rejects(
            pair.ra.registerCreated({browserId: 'browser', targetId: 'target'}),
            {code: 'OWNERSHIP_STORE_UNAVAILABLE'},
          );
          failingRelease.restore();
          await pair.a.close();
        }
        assert.deepEqual(await recovery.b.resume(before.resumeToken), {
          sessionId: before.sessionId,
        });
      } finally {
        await release();
        failingRelease.restore();
      }
    });
  }

  it('fails closed if restoring metadata after a failed release is unavailable and frees the target lease', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    await using recovery = createSessionPair(dir.path);
    const acquire = sinon.spy(pair.store.locks, 'acquire');
    const before = await pair.a.info(true);
    assert.ok(before.resumeToken);
    const previousLease = await acquire.firstCall.returnValue;
    const release = previousLease.release.bind(previousLease);
    const failingRelease = sinon
      .stub(previousLease, 'release')
      .callsFake(async () => {
        await release();
        throw new OwnershipError(
          'OWNERSHIP_STORE_UNAVAILABLE',
          'release failed',
        );
      });
    const target = await pair.b.info(true);
    assert.ok(target.resumeToken);
    await pair.b.close();
    const write = sinon.stub(pair.store, 'writeSession').callThrough();
    write
      .onFirstCall()
      .rejects(
        new OwnershipError('OWNERSHIP_STORE_UNAVAILABLE', 'restore failed'),
      );
    try {
      await assert.rejects(pair.a.resume(target.resumeToken), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      await assert.rejects(pair.a.info(), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      await assert.rejects(pair.a.ensureActive(), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      await assert.rejects(
        pair.ra.registerCreated({browserId: 'browser', targetId: 'target'}),
        {code: 'OWNERSHIP_STORE_UNAVAILABLE'},
      );
      assert.deepEqual(await recovery.a.resume(target.resumeToken), {
        sessionId: target.sessionId,
      });
    } finally {
      failingRelease.restore();
      await release();
    }
  });
});
