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
import {
  loadState,
  resolveClientKey,
  saveState,
} from '../../src/ownership/session-state.mjs';
import {TabSession} from '../../src/ownership/TabSession.js';
import {OwnershipError} from '../../src/ownership/types.js';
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
    const original = await pair.a.info();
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
    assert.deepEqual(await pair.a.info(), original);
  });

  it('resumes its private persisted identity without changing its bytes or permissions', async () => {
    using dir = createTempDir('omp-home-');
    await using pair = createSessionPair(dir.path);
    const original = await pair.a.bootstrap('omp', 'fixture-root');
    const saved = await loadState(location(dir.path));
    assert.ok(saved.record);
    const bytes = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        client: 'omp',
        conversationId: 'fixture-root',
        sessionId: original.sessionId,
        resumeToken: saved.record.resumeToken,
        createdAt: '2026-01-14T00:00:00.000Z',
      }) + '\n',
    );
    await fs.writeFile(saved.path, bytes, {mode: 0o600});
    await pair.a.close();
    assert.deepEqual(await pair.b.bootstrap('omp', 'fixture-root'), {
      status: 'resumed',
      sessionId: original.sessionId,
    });
    assert.deepEqual(await fs.readFile(saved.path), bytes);
    assert.equal(
      (await fs.lstat(path.dirname(saved.path))).mode & 0o7777,
      0o700,
    );
    assert.equal((await fs.lstat(saved.path)).mode & 0o7777, 0o600);
  });

  it('rejects a valid private token from another session before switching identity', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const first = await pair.a.info();
    await pair.b.bootstrap('omp', 'fixture-other');
    const other = await loadState(location(dir.path, 'fixture-other'));
    assert.ok(other.record);
    const saved = await saveState(location(dir.path), {
      sessionId: first.sessionId,
      resumeToken: other.record.resumeToken,
    });
    const bytes = await fs.readFile(saved.path);
    await assert.rejects(pair.a.bootstrap('omp', 'fixture-root'), {
      code: 'SESSION_RESUME_INVALID',
    });
    assert.deepEqual(await pair.a.info(), first);
    assert.deepEqual(await fs.readFile(saved.path), bytes);
  });

  it('retains published metadata and refuses another host pair without creating an alias', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const first = await pair.a.bootstrap('omp', 'fixture-root');
    const saved = await loadState(location(dir.path));
    assert.ok(saved.record);
    await assert.rejects(pair.a.bootstrap('omp', 'fixture-other'), {
      code: 'SESSION_CLIENT_MISMATCH',
    });
    assert.equal(
      (await loadState(location(dir.path, 'fixture-other'))).status,
      'missing',
    );
    assert.equal(
      (await pair.store.readSession(hash(saved.record.resumeToken)))?.sessionId,
      first.sessionId,
    );
    assert.deepEqual(await pair.a.info(), {sessionId: first.sessionId});
  });

  it('reserves uncertain post-link publication without leaking errors or deleting metadata', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const original = await pair.a.info();
    const link = fs.link.bind(fs);
    const publication = sinon.stub(fs, 'link').callsFake(async (...args) => {
      await link(...args);
      throw Object.assign(new Error('PRIVATE_PUBLICATION_SECRET'), {
        code: 'EIO',
      });
    });
    await assert.rejects(pair.a.bootstrap('omp', 'fixture-root'), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /STATE_IO/);
      assert.doesNotMatch(error.message, /PRIVATE_PUBLICATION_SECRET/);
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
    const saved = await loadState(location(dir.path));
    assert.ok(saved.record);
    assert.equal(
      (await pair.store.readSession(hash(saved.record.resumeToken)))?.sessionId,
      original.sessionId,
    );
    assert.deepEqual(await pair.a.bootstrap('omp', 'fixture-root'), {
      status: 'existing',
      sessionId: original.sessionId,
    });
    await pair.a.close();
    assert.deepEqual(await pair.b.bootstrap('omp', 'fixture-root'), {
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
      const original = await pair.a.info();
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
        {code: 'OWNERSHIP_BUSY'},
      );
      const lease = await pair.store.locks.tryAcquire(
        `session:${original.sessionId}`,
      );
      assert.equal(lease, undefined);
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
      const stateDir = ${JSON.stringify(path.join(dir.path, 'client-sessions'))};
      const session = new TabSession(store, stateDir);
      const info = await session.bootstrap('omp', 'fixture-root');
      let finish;
      const effect = new Promise(resolve => { finish = resolve; });
      const operation = session.withActiveSession(() => effect);
      await assert.rejects(session.bootstrap('omp', 'fixture-root'), {code: 'OWNERSHIP_BUSY'});
      const drain = session.close();
      const contender = new TabSession(store, stateDir);
      await assert.rejects(contender.bootstrap('omp', 'fixture-root'), {code: 'SESSION_IN_USE'});
      finish();
      await operation;
      await drain;
      assert.equal((await contender.bootstrap('omp', 'fixture-root')).sessionId, info.sessionId);
      await contender.close();
      assert.equal(Promise.withResolvers, undefined);
    `;
    await promisify(execFile)(process.execPath, [
      '--input-type=module',
      '-e',
      script,
    ]);
  });

  it('creates independent IDs without I/O and keeps its secret only in private persistence', async () => {
    using dir = createTempDir();
    const root = path.join(dir.path, 'lazy');
    await using pair = createSessionPair(root);
    await assert.rejects(fs.stat(root), {code: 'ENOENT'});
    assert.notEqual(pair.a.sessionId, pair.b.sessionId);
    const info = await pair.a.info();
    assert.deepEqual(info, {sessionId: pair.a.sessionId});
    await pair.a.bootstrap('omp', 'fixture-root');
    const saved = await loadState(location(root));
    assert.ok(saved.record);
    assert.match(saved.record.resumeToken, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(saved.record.resumeToken, info.sessionId);
    const record = await pair.store.readSession(hash(saved.record.resumeToken));
    assert.equal(record?.sessionId, info.sessionId);
    const text = await fs.readFile(
      path.join(root, 'sessions', `${hash(saved.record.resumeToken)}.json`),
      'utf8',
    );
    assert.equal(text.includes(saved.record.resumeToken), false);
    assert.equal(
      JSON.stringify(info).includes(saved.record.resumeToken),
      false,
    );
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

  it('preserves the current identity and private bytes on invalid persisted credentials', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    await pair.a.bootstrap('omp', 'fixture-root');
    const saved = await loadState(location(dir.path));
    assert.ok(saved.record);
    const before = await pair.b.info();
    for (const token of ['', 'invalid', pair.a.sessionId, 'B'.repeat(43)]) {
      const bytes = JSON.stringify({...saved.record, resumeToken: token});
      await fs.writeFile(saved.path, bytes);
      await assert.rejects(pair.b.bootstrap('omp', 'fixture-root'), {
        code: token.length === 43 ? 'SESSION_RESUME_INVALID' : 'STATE_CORRUPT',
      });
      assert.deepEqual(await pair.b.info(), before);
      assert.equal(await fs.readFile(saved.path, 'utf8'), bytes);
    }
  });

  it('rejects live bootstrap then restores after shutdown and removes temporary metadata', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const old = await pair.a.bootstrap('omp', 'fixture-root');
    const write = sinon.spy(OwnershipStore.prototype, 'writeSession');
    const temporary = await pair.b.info();
    await assert.rejects(pair.b.bootstrap('omp', 'fixture-root'), {
      code: 'SESSION_IN_USE',
    });
    assert.deepEqual(await pair.b.info(), temporary);
    await pair.a.close();
    assert.deepEqual(await pair.b.bootstrap('omp', 'fixture-root'), {
      status: 'resumed',
      sessionId: old.sessionId,
    });
    assert.deepEqual(await pair.b.info(), {sessionId: old.sessionId});
    const previous = write
      .getCalls()
      .map(call => call.args[0])
      .find(record => record.sessionId === temporary.sessionId);
    assert.ok(previous);
    assert.equal(
      await pair.store.readSession(previous.resumeTokenHash),
      undefined,
    );
  });

  it('allows bootstrap after reads or failed changes but never switches a used identity', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const old = await pair.a.bootstrap('omp', 'fixture-root');
    const tab = {browserId: 'browser', targetId: 'target'};
    await pair.ra.registerCreated(tab);
    await pair.a.close();
    await pair.b.info();
    await pair.rb.getOwnership(tab);
    await assert.rejects(
      pair.rb.manage(tab, {action: 'adopt', confirm: true}),
      {code: 'TAB_OWNED_BY_OTHER'},
    );
    assert.equal(
      (await pair.b.bootstrap('omp', 'fixture-root')).sessionId,
      old.sessionId,
    );
    await pair.rb.manage(tab, {action: 'release', confirm: true});
    assert.equal(
      (await pair.b.bootstrap('omp', 'fixture-root')).status,
      'existing',
    );
    await assert.rejects(pair.b.bootstrap('omp', 'fixture-other'), {
      code: 'SESSION_CLIENT_MISMATCH',
    });
  });

  it('propagates store failures and permits retry after activation fails', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const write = sinon.stub(pair.store, 'writeSession').callThrough();
    write.onFirstCall().rejects(new Error('write failed'));
    await assert.rejects(pair.a.info(), /write failed/);
    await pair.a.ensureActive();
    assert.deepEqual(await pair.a.info(), {sessionId: pair.a.sessionId});
  });

  it('refuses reciprocal host identity switches while retaining both bound sessions', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const first = await pair.a.bootstrap('omp', 'fixture-root');
    const second = await pair.b.bootstrap('omp', 'fixture-other');
    await Promise.all([
      assert.rejects(pair.a.bootstrap('omp', 'fixture-other'), {
        code: 'SESSION_CLIENT_MISMATCH',
      }),
      assert.rejects(pair.b.bootstrap('omp', 'fixture-root'), {
        code: 'SESSION_CLIENT_MISMATCH',
      }),
    ]);
    assert.deepEqual(await pair.a.info(), {sessionId: first.sessionId});
    assert.deepEqual(await pair.b.info(), {sessionId: second.sessionId});
  });

  it('restores after worker death and gives only one of two processes the session', async () => {
    using dir = createTempDir();
    await using owner = await startWorker(
      dir.path,
      'fixture-root',
      'bootstrap',
    );
    owner.send();
    const original = await owner.next();
    assert.ok(original.sessionId);
    assert.equal(original.event, 'created');
    owner.send('crash');
    await owner.exited;
    await using a = await startWorker(dir.path, 'fixture-root', 'bootstrap');
    await using b = await startWorker(dir.path, 'fixture-root', 'bootstrap');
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
    assert.equal(
      results.find(result => result.event === 'resumed')?.sessionId,
      original.sessionId,
    );
    assert.doesNotMatch(JSON.stringify(results), /resumeToken/);
    const winner = results[0].event === 'resumed' ? a : b;
    winner.send();
    assert.equal((await winner.next()).event, 'released');
  });

  it('refuses bootstrap during an in-flight registry write without changing the active owner', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const before = await pair.a.info();
    await pair.b.bootstrap('omp', 'fixture-root');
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
      await assert.rejects(pair.a.bootstrap('omp', 'fixture-root'), {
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
    await assert.rejects(pair.a.bootstrap('omp', 'fixture-root'), {
      code: 'SESSION_ALREADY_USED',
    });
  });

  it('allows bootstrap after a failed in-flight write and releases its temporary busy state', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const target = await pair.b.bootstrap('omp', 'fixture-root');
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
      await assert.rejects(pair.a.bootstrap('omp', 'fixture-root'), {
        code: 'OWNERSHIP_BUSY',
      });
    } finally {
      finish.resolve();
      await pending;
    }
    assert.deepEqual(await pair.a.bootstrap('omp', 'fixture-root'), {
      status: 'resumed',
      sessionId: target.sessionId,
    });
  });

  it('retains the session lease until an admitted guard callback settles during close', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const info = await pair.a.bootstrap('omp', 'fixture-root');
    const tab = {browserId: 'browser', targetId: 'target'};
    await pair.ra.registerCreated(tab);
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const pending = assert.rejects(
      pair.ra.withOwnedTab(tab, async () => {
        entered.resolve();
        await finish.promise;
        throw new Error('callback failed');
      }),
      /callback failed/,
    );
    await entered.promise;
    let closed = false;
    const closing = pair.a.close().then(() => {
      closed = true;
    });
    try {
      await assert.rejects(pair.b.bootstrap('omp', 'fixture-root'), {
        code: 'SESSION_IN_USE',
      });
      assert.equal(closed, false);
    } finally {
      finish.resolve();
      await pending;
      await closing;
    }
    assert.deepEqual(await pair.b.bootstrap('omp', 'fixture-root'), {
      status: 'resumed',
      sessionId: info.sessionId,
    });
  });

  for (const releaseEffect of ['released', 'retained']) {
    it(`restores old private metadata after release fails with its lock ${releaseEffect}`, async () => {
      using dir = createTempDir();
      await using pair = createSessionPair(dir.path);
      await using recovery = createSessionPair(dir.path);
      const acquire = sinon.spy(pair.store.locks, 'acquire');
      const write = sinon.spy(pair.store, 'writeSession');
      const before = await pair.a.info();
      const previousRecord = write.firstCall.args[0];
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
      const target = await pair.b.bootstrap('omp', 'fixture-root');
      await pair.b.close();
      await assert.rejects(pair.a.bootstrap('omp', 'fixture-root'), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      try {
        assert.deepEqual(
          await pair.store.readSession(previousRecord.resumeTokenHash),
          previousRecord,
        );
        assert.equal(
          (await recovery.a.bootstrap('omp', 'fixture-root')).sessionId,
          target.sessionId,
        );
        if (releaseEffect === 'released') {
          assert.deepEqual(await pair.a.info(), before);
          const tab = {browserId: 'browser', targetId: 'target'};
          await pair.ra.registerCreated(tab);
          assert.equal(
            (await pair.store.readTab(tab))?.ownerSessionId,
            before.sessionId,
          );
          await pair.a.close();
        } else {
          await assert.rejects(pair.a.info(), {
            code: 'OWNERSHIP_STORE_UNAVAILABLE',
          });
          await assert.rejects(
            pair.ra.registerCreated({browserId: 'browser', targetId: 'target'}),
            {code: 'OWNERSHIP_STORE_UNAVAILABLE'},
          );
          failingRelease.restore();
          await pair.a.close();
        }
        const lease = await pair.store.locks.tryAcquire(
          `session:${before.sessionId}`,
        );
        assert.ok(lease);
        await lease.release();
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
    await pair.a.info();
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
    const target = await pair.b.bootstrap('omp', 'fixture-root');
    await pair.b.close();
    const write = sinon.stub(pair.store, 'writeSession').callThrough();
    write
      .onFirstCall()
      .rejects(
        new OwnershipError('OWNERSHIP_STORE_UNAVAILABLE', 'restore failed'),
      );
    try {
      await assert.rejects(pair.a.bootstrap('omp', 'fixture-root'), {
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
      assert.deepEqual(await recovery.a.bootstrap('omp', 'fixture-root'), {
        status: 'resumed',
        sessionId: target.sessionId,
      });
    } finally {
      failingRelease.restore();
      await release();
    }
  });
});
