/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import fs from 'node:fs/promises';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {FileLocks} from '../../src/ownership/FileLocks.js';
import {createTempDir} from '../utils.js';

import {createSessionPair, hash, startWorker, tabPath} from './utils.js';

const tab = {browserId: 'browser', targetId: 'target'};

describe('TabRegistry', () => {
  it('returns the committed registration revision and changes it on recreation', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const revision = await pair.ra.registerCreated(tab);
    assert.equal(typeof revision, 'string');
    assert.equal(revision, (await pair.store.readTab(tab))?.revision);
    await pair.ra.withOwnedTab(tab, async () => {
      assert.equal(await pair.ra.getOwnedRevisionLocked(tab), revision);
    });
    await pair.ra.manage(tab, {action: 'release', confirm: true});
    const replacement = await pair.ra.registerCreated(tab);
    assert.notEqual(replacement, revision);
  });

  it('refuses unowned effects for both self-owned and foreign-owned targets', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    await pair.ra.registerCreated(tab);
    const effect = sinon.stub().resolves();
    for (const registry of [pair.ra, pair.rb]) {
      await assert.rejects(registry.withUnownedTab(tab, effect), {
        code: 'TAB_OWNED_BY_OTHER',
      });
    }
    sinon.assert.notCalled(effect);
    assert.deepEqual(await pair.rb.getOwnership(tab), {
      state: 'owned',
      sessionId: pair.a.sessionId,
    });
  });

  it(
    'holds an independent unowned target lock inside an owned source scope without granting ownership',
    {timeout: 2000},
    async () => {
      using dir = createTempDir();
      await using pair = createSessionPair(dir.path);
      const source = {...tab, targetId: 'source'};
      await pair.ra.registerCreated(source);
      const {resumeToken} = await pair.a.info(true);
      assert.ok(resumeToken);
      const result = await pair.ra.withOwnedTab(
        source,
        async () =>
          await pair.ra.withUnownedTab(tab, async () => {
            assert.equal(await pair.store.readTab(tab), undefined);
            const contender = new FileLocks(dir.path);
            const lease = await contender.tryAcquire(
              'tab:["browser","target"]',
            );
            try {
              assert.equal(lease, undefined);
            } finally {
              await lease?.release();
            }
            await assert.rejects(pair.a.resume(resumeToken), {
              code: 'OWNERSHIP_BUSY',
            });
            return 42;
          }),
      );
      assert.equal(result, 42);
      assert.deepEqual(await pair.ra.getOwnership(tab), {state: 'unowned'});
      await pair.rb.manage(tab, {action: 'adopt', confirm: true});
      assert.deepEqual(await pair.ra.getOwnership(tab), {
        state: 'owned',
        sessionId: pair.b.sessionId,
      });
    },
  );

  it(
    'rechecks unowned state after acquiring a destination adopted while admission waits',
    {timeout: 2000},
    async () => {
      using dir = createTempDir();
      await using pair = createSessionPair(dir.path);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const acquire = pair.store.locks.acquire.bind(pair.store.locks);
      sinon.stub(pair.store.locks, 'acquire').callsFake(async key => {
        if (key === 'tab:["browser","target"]') {
          entered.resolve();
          await release.promise;
        }
        return await acquire(key);
      });
      const effect = sinon.stub().resolves();
      const operation = pair.ra.withUnownedTab(tab, effect);
      const rejected = assert.rejects(operation, {code: 'TAB_OWNED_BY_OTHER'});
      try {
        await entered.promise;
        await pair.rb.manage(tab, {action: 'adopt', confirm: true});
        release.resolve();
        await rejected;
        sinon.assert.notCalled(effect);
        assert.deepEqual(await pair.ra.getOwnership(tab), {
          state: 'owned',
          sessionId: pair.b.sessionId,
        });
      } finally {
        release.resolve();
        await operation.catch(() => {});
      }
    },
  );

  it('releases an unowned destination lock after its callback fails', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    await assert.rejects(
      pair.ra.withUnownedTab(tab, async () => {
        throw new Error('Navigation failed');
      }),
      /Navigation failed/,
    );
    await pair.rb.manage(tab, {action: 'adopt', confirm: true});
    assert.deepEqual(await pair.ra.getOwnership(tab), {
      state: 'owned',
      sessionId: pair.b.sessionId,
    });
  });

  it('registers creation, refuses overwrites and diagnoses unowned versus foreign ownership', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {a, b, ra, rb, store} = pair;
    assert.deepEqual(await ra.getOwnership(tab), {state: 'unowned'});
    await assert.rejects(ra.assertOwner(tab), {code: 'TAB_UNOWNED'});
    await ra.registerCreated(tab);
    await ra.assertOwner(tab);
    assert.deepEqual(await rb.getOwnership(tab), {
      state: 'owned',
      sessionId: a.sessionId,
    });
    await assert.rejects(rb.assertOwner(tab), {code: 'TAB_OWNED_BY_OTHER'});
    await assert.rejects(rb.registerCreated(tab), {code: 'TAB_OWNED_BY_OTHER'});
    await assert.rejects(ra.registerCreated(tab), {code: 'TAB_OWNED_BY_OTHER'});
    assert.equal((await store.readTab(tab))?.ownerSessionId, a.sessionId);
    assert.notEqual(a.sessionId, b.sessionId);
  });

  it('adopts atomically across processes', async () => {
    using dir = createTempDir();
    await using a = await startWorker(dir.path, '', 'adopt');
    await using b = await startWorker(dir.path, '', 'adopt');
    a.send();
    b.send();
    const results = await Promise.all([a.next(), b.next()]);
    assert.equal(
      results.filter(result => result.event === 'adopted').length,
      1,
    );
    assert.equal(
      results.filter(result => result.code === 'TAB_OWNED_BY_OTHER').length,
      1,
    );
  });

  it('requires ownership for release, offer and cancel and releases without closing', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {ra, rb} = pair;
    for (const registry of [ra, rb]) {
      await assert.rejects(
        registry.manage(tab, {action: 'release', confirm: true}),
        {code: 'TAB_UNOWNED'},
      );
      await assert.rejects(registry.manage(tab, {action: 'offer'}), {
        code: 'TAB_UNOWNED',
      });
      await assert.rejects(registry.manage(tab, {action: 'cancel'}), {
        code: 'TAB_UNOWNED',
      });
    }
    await ra.manage(tab, {action: 'adopt', confirm: true});
    await assert.rejects(rb.manage(tab, {action: 'release', confirm: true}), {
      code: 'TAB_OWNED_BY_OTHER',
    });
    await assert.rejects(rb.manage(tab, {action: 'offer'}), {
      code: 'TAB_OWNED_BY_OTHER',
    });
    await assert.rejects(rb.manage(tab, {action: 'cancel'}), {
      code: 'TAB_OWNED_BY_OTHER',
    });
    assert.deepEqual(await ra.manage(tab, {action: 'release', confirm: true}), {
      ownership: {state: 'unowned'},
    });
    await rb.manage(tab, {action: 'adopt', confirm: true});
  });

  it('offers a 256-bit token for exactly 600000ms and stores only its hash', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {ra, store, a} = pair;
    sinon.stub(Date, 'now').returns(1000);
    await ra.registerCreated(tab);
    const offer = await ra.manage(tab, {action: 'offer'});
    assert.ok(offer.transferToken);
    assert.match(offer.transferToken, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(offer.expiresAt, 601000);
    assert.deepEqual(offer.ownership, {state: 'owned', sessionId: a.sessionId});
    assert.deepEqual((await store.readTab(tab))?.transfer, {
      tokenHash: hash(offer.transferToken),
      expiresAt: 601000,
    });
    assert.equal(
      (await fs.readFile(tabPath(dir.path, tab), 'utf8')).includes(
        offer.transferToken,
      ),
      false,
    );
  });

  it('rejects invalid tokens, target/browser mismatches, self-transfer and reuse', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {ra, rb, a, b} = pair;
    await ra.registerCreated(tab);
    const {transferToken} = await ra.manage(tab, {action: 'offer'});
    assert.ok(transferToken);
    await assert.rejects(ra.manage(tab, {action: 'accept', transferToken}), {
      code: 'TRANSFER_INVALID',
    });
    for (const key of [
      tab,
      {...tab, targetId: 'wrong'},
      {...tab, browserId: 'wrong'},
    ]) {
      await assert.rejects(
        rb.manage(key, {
          action: 'accept',
          transferToken: key === tab ? 'wrong' : transferToken,
        }),
        {code: 'TRANSFER_INVALID'},
      );
    }
    assert.deepEqual(await rb.manage(tab, {action: 'accept', transferToken}), {
      ownership: {state: 'owned', sessionId: b.sessionId},
    });
    await assert.rejects(ra.manage(tab, {action: 'accept', transferToken}), {
      code: 'TRANSFER_INVALID',
    });
    await assert.rejects(ra.assertOwner(tab), {code: 'TAB_OWNED_BY_OTHER'});
    assert.notEqual(a.sessionId, b.sessionId);
  });

  for (const elapsed of [599999, 600000, 600001]) {
    it(`checks expiry at ${elapsed}ms without releasing the original owner`, async () => {
      using dir = createTempDir();
      await using pair = createSessionPair(dir.path);
      const {ra, rb, a} = pair;
      const clock = sinon.stub(Date, 'now').returns(1000);
      await ra.registerCreated(tab);
      const {transferToken} = await ra.manage(tab, {action: 'offer'});
      assert.ok(transferToken);
      clock.returns(1000 + elapsed);
      if (elapsed < 600000) {
        await rb.manage(tab, {action: 'accept', transferToken});
      } else {
        await assert.rejects(
          rb.manage(tab, {action: 'accept', transferToken}),
          {code: 'TRANSFER_INVALID'},
        );
        assert.deepEqual(await ra.getOwnership(tab), {
          state: 'owned',
          sessionId: a.sessionId,
        });
      }
    });
  }

  for (const invalidation of ['offer', 'cancel', 'release', 'close']) {
    it(`invalidates an outstanding offer after ${invalidation}`, async () => {
      using dir = createTempDir();
      await using pair = createSessionPair(dir.path);
      const {ra, rb} = pair;
      await ra.registerCreated(tab);
      const {transferToken} = await ra.manage(tab, {action: 'offer'});
      assert.ok(transferToken);
      switch (invalidation) {
        case 'offer':
          await ra.manage(tab, {action: 'offer'});
          break;
        case 'cancel':
          await ra.manage(tab, {action: 'cancel'});
          break;
        case 'release':
          await ra.manage(tab, {action: 'release', confirm: true});
          break;
        case 'close':
          await ra.forgetClosed(tab);
          break;
      }
      await assert.rejects(rb.manage(tab, {action: 'accept', transferToken}), {
        code: 'TRANSFER_INVALID',
      });
    });
  }

  it('accepts a transfer exactly once across processes', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {ra} = pair;
    await ra.registerCreated(tab);
    const {transferToken} = await ra.manage(tab, {action: 'offer'});
    assert.ok(transferToken);
    await using a = await startWorker(dir.path, transferToken, 'accept');
    await using b = await startWorker(dir.path, transferToken, 'accept');
    a.send();
    b.send();
    const results = await Promise.all([a.next(), b.next()]);
    assert.equal(
      results.filter(result => result.event === 'accepted').length,
      1,
    );
    assert.equal(
      results.filter(result => result.code === 'TRANSFER_INVALID').length,
      1,
    );
  });

  it('rechecks the owner after acquire so a queued stale owner cannot execute its effect', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {ra, rb, store} = pair;
    await ra.registerCreated(tab);
    const {transferToken} = await ra.manage(tab, {action: 'offer'});
    assert.ok(transferToken);
    const acquired = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const originalAcquire = store.locks.acquire.bind(store.locks);
    sinon.stub(store.locks, 'acquire').callsFake(async key => {
      acquired.resolve();
      await proceed.promise;
      return await originalAcquire(key);
    });
    const effect = sinon.stub().resolves();
    const rejected = assert.rejects(ra.withOwnedTab(tab, effect), {
      code: 'TAB_OWNED_BY_OTHER',
    });
    await acquired.promise;
    await rb.manage(tab, {action: 'accept', transferToken});
    proceed.resolve();
    await rejected;
    sinon.assert.notCalled(effect);
  });

  it('holds the lease through callback settlement and close drains while refusing new calls', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {ra, rb} = pair;
    await ra.registerCreated(tab);
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const pending = ra.withOwnedTab(tab, async () => {
      entered.resolve();
      await finish.promise;
      return 42;
    });
    await entered.promise;
    const locks = new FileLocks(dir.path, {waitTimeoutMs: 20});
    sinon
      .stub(pair.store.locks, 'acquire')
      .callsFake(key => locks.acquire(key));
    const effect = sinon.stub().resolves();
    await assert.rejects(ra.withOwnedTab(tab, effect), {
      code: 'OWNERSHIP_BUSY',
    });
    sinon.assert.notCalled(effect);
    await rb.registerCreated({...tab, targetId: 'independent'});
    let closed = false;
    const close = ra.close().then(() => {
      closed = true;
    });
    await assert.rejects(ra.getOwnership(tab), {code: 'OWNERSHIP_BUSY'});
    const waiting = rb.manage(tab, {action: 'adopt', confirm: true});
    assert.equal(closed, false);
    finish.resolve();
    assert.equal(await pending, 42);
    await close;
    await assert.rejects(waiting, {code: 'TAB_OWNED_BY_OTHER'});
    await ra.close();
  });

  it('releases the guard lease after a failing callback and supports locked adapter variants', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {ra} = pair;
    await ra.withTabLock(tab, async () => {
      await ra.registerCreatedLocked(tab);
      await ra.assertOwnerLocked(tab);
    });
    await assert.rejects(
      ra.withOwnedTab(tab, async () => {
        throw new Error('CDP failed');
      }),
      /CDP failed/,
    );
    await ra.withOwnedTab(tab, async () => {
      await ra.forgetClosedLocked(tab);
    });
    assert.deepEqual(await ra.getOwnership(tab), {state: 'unowned'});
  });

  it('cleans only unchanged missing candidates for the supplied browser', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {ra, rb, a, b, store} = pair;
    const live = {...tab, targetId: 'live'};
    const foreign = {...tab, browserId: 'other'};
    const newTab = {...tab, targetId: 'new'};
    await ra.registerCreated(tab);
    await ra.registerCreated(live);
    await ra.registerCreated(foreign);
    const original = await store.readTab(live);
    await ra.reconcile(tab.browserId, async () => {
      await ra.manage(tab, {action: 'release', confirm: true});
      await rb.manage(tab, {action: 'adopt', confirm: true});
      await rb.registerCreated(newTab);
      return new Set(['live']);
    });
    assert.deepEqual(await ra.getOwnership(tab), {
      state: 'owned',
      sessionId: b.sessionId,
    });
    assert.deepEqual(await ra.getOwnership(foreign), {
      state: 'owned',
      sessionId: a.sessionId,
    });
    assert.deepEqual(await ra.getOwnership(newTab), {
      state: 'owned',
      sessionId: b.sessionId,
    });
    assert.deepEqual(await store.readTab(live), original);
    await ra.reconcile(tab.browserId, async () => new Set());
    assert.deepEqual(await ra.getOwnership(tab), {state: 'unowned'});
    assert.deepEqual(await ra.getOwnership(live), {state: 'unowned'});
    assert.deepEqual(await ra.getOwnership(newTab), {state: 'unowned'});
    assert.deepEqual(await ra.getOwnership(foreign), {
      state: 'owned',
      sessionId: a.sessionId,
    });
  });

  it('does not delete candidates after a failed target snapshot', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {ra, store} = pair;
    await ra.registerCreated(tab);
    const before = await store.readTab(tab);
    await assert.rejects(
      ra.reconcile(tab.browserId, async () => {
        throw new Error('snapshot failed');
      }),
      /snapshot failed/,
    );
    assert.deepEqual(await store.readTab(tab), before);
  });

  it('creates a fresh revision for every record change including recreation', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {ra, rb, store} = pair;
    const revisions: string[] = [];
    async function collect() {
      const record = await store.readTab(tab);
      assert.ok(record);
      revisions.push(record.revision);
    }
    await ra.registerCreated(tab);
    await collect();
    const {transferToken} = await ra.manage(tab, {action: 'offer'});
    await collect();
    assert.ok(transferToken);
    await ra.manage(tab, {action: 'cancel'});
    await collect();
    const second = await ra.manage(tab, {action: 'offer'});
    await collect();
    assert.ok(second.transferToken);
    await rb.manage(tab, {
      action: 'accept',
      transferToken: second.transferToken,
    });
    await collect();
    await rb.manage(tab, {action: 'release', confirm: true});
    await rb.manage(tab, {action: 'adopt', confirm: true});
    await collect();
    assert.equal(revisions.length, 6);
    assert.equal(new Set(revisions).size, 6);
  });

  it('throws store corruption rather than treating it as unowned', async () => {
    using dir = createTempDir();
    await using pair = createSessionPair(dir.path);
    const {ra, rb} = pair;
    await ra.registerCreated(tab);
    await fs.writeFile(tabPath(dir.path, tab), '{}');
    await assert.rejects(rb.getOwnership(tab), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
    await assert.rejects(rb.manage(tab, {action: 'adopt', confirm: true}), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
    const effect = sinon.stub().resolves();
    await assert.rejects(ra.withOwnedTab(tab, effect), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
    sinon.assert.notCalled(effect);
  });
});
