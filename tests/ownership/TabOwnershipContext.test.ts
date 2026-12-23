/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {FileLocks} from '../../src/ownership/FileLocks.js';
import {TabRegistry} from '../../src/ownership/TabRegistry.js';
import {TabSession} from '../../src/ownership/TabSession.js';
import {OwnershipError} from '../../src/ownership/types.js';
import {TabOwnershipContext} from '../../src/TabOwnershipContext.js';
import {createTestTabOwnership} from '../utils.js';

describe('TabOwnershipContext', () => {
  async function fixture() {
    const ownership = createTestTabOwnership('browser');
    return {
      ...ownership,
      adapter: ownership.tabOwnership,
    };
  }

  it(
    'guards both revisions in caller order and permits nested network requests',
    {timeout: 2000},
    async () => {
      await using f = await fixture();
      const aRev = await f.adapter.registerCreated('a', async () => {});
      const bRev = await f.adapter.registerCreated('b', async () => {});
      const browser = sinon
        .stub()
        .onFirstCall()
        .returns('browser')
        .returns('changed');
      const adapter = new TabOwnershipContext(f.session, f.registry, browser);
      assert.equal(
        await adapter.withOwnedPair('b', 'a', async revisions => {
          assert.deepEqual(revisions, [bRev, aRev]);
          await f.adapter.withOwnedNetworkRequest('a', async () => {});
          await f.adapter.withOwnedNetworkRequest('b', async () => {});
          return 42;
        }),
        42,
      );
      sinon.assert.calledOnce(browser);
      await f.adapter.manage('a', {action: 'release', confirm: true});
      const newRev = await f.adapter.registerCreated('a', async () => {});
      assert.notEqual(newRev, aRev);
      await f.adapter.withOwnedPair('a', 'b', async revisions =>
        assert.deepEqual(revisions, [newRev, bRev]),
      );
    },
  );

  it('never executes a pair effect with duplicate, missing, foreign or transferring targets', async () => {
    await using f = await fixture();
    await f.adapter.registerCreated('a', async () => {});
    await f.adapter.registerCreated('b', async () => {});
    const effect = sinon.stub().resolves();
    await assert.rejects(f.adapter.withOwnedPair('a', 'a', effect), {
      code: 'OWNERSHIP_BUSY',
    });
    await assert.rejects(f.adapter.withOwnedPair('a', 'missing', effect), {
      code: 'TAB_UNOWNED',
    });
    for (const target of ['a', 'b']) {
      await f.adapter.manage(target, {action: 'offer'});
      await assert.rejects(f.adapter.withOwnedPair('a', 'b', effect), {
        code: 'OWNERSHIP_BUSY',
      });
      await f.adapter.manage(target, {action: 'cancel'});
    }
    const otherSession = new TabSession(f.store);
    const otherRegistry = new TabRegistry(f.store, otherSession);
    try {
      await f.adapter.manage('b', {action: 'release', confirm: true});
      await otherRegistry.registerCreated({
        browserId: 'browser',
        targetId: 'b',
      });
      await assert.rejects(f.adapter.withOwnedPair('a', 'b', effect), {
        code: 'TAB_OWNED_BY_OTHER',
      });
      await f.adapter.withOwnedTab('a', async () => {});
      sinon.assert.notCalled(effect);
    } finally {
      await otherRegistry.close();
      await otherSession.close();
    }
  });

  it(
    'admits opposing pairs paused after the first real lease without lock inversion',
    {timeout: 2000},
    async () => {
      await using f = await fixture();
      await f.adapter.registerCreated('a', async () => {});
      await f.adapter.registerCreated('b', async () => {});
      const locks = new FileLocks(f.path, {
        waitTimeoutMs: 100,
        pollIntervalMs: 1,
      });
      const firstLocked = Promise.withResolvers<void>();
      const secondAttempted = Promise.withResolvers<void>();
      const releaseFirst = Promise.withResolvers<void>();
      let acquisitions = 0;
      let firstKey: string | undefined;
      sinon.stub(f.store.locks, 'acquire').callsFake(async key => {
        const position = ++acquisitions;
        if (position === 1) {
          const lease = await locks.acquire(key);
          firstKey = key;
          firstLocked.resolve();
          await releaseFirst.promise;
          return lease;
        }
        if (position === 2) {
          if (key === firstKey) {
            const waiting = locks.acquire(key);
            secondAttempted.resolve();
            return await waiting;
          }
          // При инверсии встречная пара уже держит другой первый lease.
          const lease = await locks.acquire(key);
          secondAttempted.resolve();
          return lease;
        }
        return await locks.acquire(key);
      });
      const first = f.adapter.withOwnedPair('b', 'a', async () => 'first');
      let second: Promise<string> | undefined;
      try {
        await firstLocked.promise;
        second = f.adapter.withOwnedPair('a', 'b', async () => 'second');
        const completed = Promise.allSettled([first, second]);
        await secondAttempted.promise;
        releaseFirst.resolve();
        assert.deepEqual(await completed, [
          {status: 'fulfilled', value: 'first'},
          {status: 'fulfilled', value: 'second'},
        ]);
        for (const key of ['tab:["browser","a"]', 'tab:["browser","b"]']) {
          const lease = await locks.tryAcquire(key);
          assert.ok(lease);
          await lease.release();
        }
      } finally {
        releaseFirst.resolve();
        await Promise.allSettled([first, second]);
      }
    },
  );

  it(
    'serializes opposing pairs and releases both guards after failure',
    {timeout: 2000},
    async () => {
      await using f = await fixture();
      await f.adapter.registerCreated('a', async () => {});
      await f.adapter.registerCreated('b', async () => {});
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const first = f.adapter.withOwnedPair('b', 'a', async () => {
        entered.resolve();
        await release.promise;
        throw new Error('effect failed');
      });
      const rejected = assert.rejects(first, /effect failed/);
      let second: Promise<number> | undefined;
      try {
        await entered.promise;
        const effect = sinon.stub().resolves(42);
        second = f.adapter.withOwnedPair('a', 'b', effect);
        await f.adapter.sessionInfo(false);
        sinon.assert.notCalled(effect);
        release.resolve();
        await rejected;
        assert.equal(await second, 42);
        await f.adapter.withOwnedTab('b', async () => {});
      } finally {
        release.resolve();
        await Promise.allSettled([first, second]);
      }
    },
  );

  it(
    'bounds second-guard admission and releases the first guard on timeout',
    {timeout: 2000},
    async () => {
      await using f = await fixture();
      await f.adapter.registerCreated('a', async () => {});
      await f.adapter.registerCreated('b', async () => {});
      const acquire = f.store.locks.acquire.bind(f.store.locks);
      sinon.stub(f.store.locks, 'acquire').callsFake(async key => {
        if (key === 'tab:["browser","b"]') {
          throw new OwnershipError('OWNERSHIP_BUSY');
        }
        return await acquire(key);
      });
      const effect = sinon.stub().resolves();
      await assert.rejects(f.adapter.withOwnedPair('b', 'a', effect), {
        code: 'OWNERSHIP_BUSY',
      });
      await f.adapter.withOwnedTab('a', async () => {});
      sinon.assert.notCalled(effect);
    },
  );

  it('rejects effects without a browser identity', async () => {
    await using f = await fixture();
    const adapter = new TabOwnershipContext(f.session, f.registry, undefined);
    const effect = sinon.stub().resolves();
    await assert.rejects(adapter.withOwnedTab('tab', effect), {
      code: 'BROWSER_ID_UNAVAILABLE',
    });
    await assert.rejects(adapter.withUnownedTab('tab', effect), {
      code: 'BROWSER_ID_UNAVAILABLE',
    });
    await assert.rejects(adapter.withOwnedPair('a', 'b', effect), {
      code: 'BROWSER_ID_UNAVAILABLE',
    });
    await assert.rejects(adapter.registerCreated('tab', effect), {
      code: 'BROWSER_ID_UNAVAILABLE',
    });
    sinon.assert.notCalled(effect);
  });

  it('guards the exact unowned browser target without registering ownership', async () => {
    await using f = await fixture();
    const lock = sinon.spy(f.registry, 'withUnownedTab');
    const effect = sinon.stub().resolves(7);
    assert.equal(await f.adapter.withUnownedTab('popup', effect), 7);
    sinon.assert.calledOnceWithExactly(
      lock,
      {browserId: 'browser', targetId: 'popup'},
      effect,
    );
    assert.deepEqual(await f.adapter.getOwnership('popup'), {state: 'unowned'});
    await f.adapter.manage('popup', {action: 'adopt', confirm: true});
    effect.resetHistory();
    await assert.rejects(f.adapter.withUnownedTab('popup', effect), {
      code: 'TAB_OWNED_BY_OTHER',
    });
    sinon.assert.notCalled(effect);
    const otherBrowser = new TabOwnershipContext(
      f.session,
      f.registry,
      'other-browser',
    );
    assert.equal(await otherBrowser.withUnownedTab('popup', effect), 7);
    assert.deepEqual(await otherBrowser.getOwnership('popup'), {
      state: 'unowned',
    });
  });

  it('opts network effects into the persistent transfer barrier without changing the general guard', async () => {
    await using f = await fixture();
    await f.adapter.registerCreated('tab', async () => {});
    const offer = await f.adapter.manage('tab', {action: 'offer'});
    assert.ok(offer.expiresAt);
    const effect = sinon.stub().resolves('effect');
    const replacement = new TabOwnershipContext(
      f.session,
      f.registry,
      'browser',
    );
    assert.equal(await replacement.withOwnedTab('tab', effect), 'effect');
    effect.resetHistory();
    const clock = sinon.stub(Date, 'now').returns(offer.expiresAt - 1);
    await assert.rejects(replacement.withOwnedNetworkTab('tab', effect), {
      code: 'OWNERSHIP_BUSY',
      message: /pending transfer.*cancel/i,
    });
    sinon.assert.notCalled(effect);
    clock.returns(offer.expiresAt);
    assert.equal(
      await replacement.withOwnedNetworkTab('tab', effect),
      'effect',
    );
    clock.restore();
    await f.adapter.manage('tab', {action: 'cancel'});
    assert.equal(
      await replacement.withOwnedNetworkTab('tab', effect),
      'effect',
    );
    sinon.assert.calledTwice(effect);
  });

  it('admits internal requests during lock acquisition only after proving the owner', async () => {
    await using f = await fixture();
    await f.adapter.registerCreated('tab', async () => {});
    const acquiring = Promise.withResolvers<void>();
    const allowLock = Promise.withResolvers<void>();
    const acquire = f.store.locks.acquire.bind(f.store.locks);
    const lock = sinon.stub(f.store.locks, 'acquire').callsFake(async key => {
      acquiring.resolve();
      await allowLock.promise;
      return await acquire(key);
    });
    const effect = sinon.stub().resolves('request');
    let request: Promise<string> | undefined;
    const outer = f.adapter.withOwnedTab('tab', async () => {
      assert.ok(request);
      return await request;
    });
    try {
      await acquiring.promise;
      request = f.adapter.withOwnedNetworkRequest('tab', effect);
      sinon.assert.notCalled(effect);
      allowLock.resolve();
      assert.equal(await outer, 'request');
      sinon.assert.calledOnceWithExactly(effect);
      sinon.assert.calledOnce(lock);
    } finally {
      allowLock.resolve();
      await Promise.allSettled([outer, request]);
      lock.restore();
    }
  });

  it('drains admitted internal requests before releasing the target guard', async () => {
    await using f = await fixture();
    await f.adapter.registerCreated('tab', async () => {});
    await f.adapter.registerCreated('independent', async () => {});
    const entered = Promise.withResolvers<void>();
    const callbackFinished = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let request: Promise<string> | undefined;
    let finished = false;
    const outer = f.adapter
      .withOwnedTab('tab', async () => {
        request = f.adapter.withOwnedNetworkRequest('tab', async () => {
          entered.resolve();
          await release.promise;
          return 'request';
        });
        await entered.promise;
        callbackFinished.resolve();
        return 'outer';
      })
      .then(result => {
        finished = true;
        return result;
      });
    try {
      await callbackFinished.promise;
      // An independent admitted guard supplies a deterministic scheduler barrier
      // after the outer callback has returned, without waiting on this target.
      assert.equal(
        await f.adapter.withOwnedTab('independent', async () => 7),
        7,
      );
      assert.equal(finished, false);
      release.resolve();
      assert.equal(await request, 'request');
      assert.equal(await outer, 'outer');
    } finally {
      release.resolve();
      await Promise.allSettled([outer, request]);
    }
  });

  it('keeps transfer exclusion for internal requests inside an ordinary owned guard', async () => {
    await using f = await fixture();
    await f.adapter.registerCreated('tab', async () => {});
    await f.adapter.manage('tab', {action: 'offer'});
    const effect = sinon.stub().resolves();
    await f.adapter.withOwnedTab('tab', async () => {
      await assert.rejects(f.adapter.withOwnedNetworkRequest('tab', effect), {
        code: 'OWNERSHIP_BUSY',
        message: /pending transfer.*cancel/i,
      });
    });
    sinon.assert.notCalled(effect);
    await f.adapter.manage('tab', {action: 'cancel'});
    await f.adapter.withOwnedTab('tab', async () => {
      await f.adapter.withOwnedNetworkRequest('tab', effect);
    });
    sinon.assert.calledOnceWithExactly(effect);
  });

  it('never borrows a matching target from another browser namespace', async () => {
    await using f = await fixture();
    await f.adapter.registerCreated('tab', async () => {});
    const other = new TabOwnershipContext(
      f.session,
      f.registry,
      'other-browser',
    );
    const effect = sinon.stub().resolves();
    await f.adapter.withOwnedTab('tab', async () => {
      await assert.rejects(other.withOwnedNetworkRequest('tab', effect), {
        code: 'TAB_UNOWNED',
      });
    });
    sinon.assert.notCalled(effect);
  });

  it('registers exact targets and preserves the session across adapters', async () => {
    await using f = await fixture();
    const rollback = sinon.stub().resolves();
    await f.adapter.registerCreated('tab', rollback);
    const second = new TabOwnershipContext(f.session, f.registry, 'browser');
    assert.deepEqual(await second.getOwnership('tab'), {
      state: 'owned',
      sessionId: f.session.sessionId,
    });
    assert.deepEqual(
      await second.sessionInfo(false),
      await f.adapter.sessionInfo(false),
    );
    sinon.assert.notCalled(rollback);
  });

  it('rolls back a failed registration only while the target is proven unowned', async () => {
    await using f = await fixture();
    sinon.stub(f.store, 'writeTab').rejects(new Error('disk failure'));
    const rollback = sinon.stub().resolves();
    await assert.rejects(
      f.adapter.registerCreated('created-tab', rollback),
      /created-tab/,
    );
    sinon.assert.calledOnceWithExactly(rollback);
  });

  it('never rolls back a target already adopted by another session', async () => {
    await using f = await fixture();
    const otherSession = new TabSession(f.store);
    const otherRegistry = new TabRegistry(f.store, otherSession);
    try {
      await otherRegistry.manage(
        {browserId: 'browser', targetId: 'tab'},
        {action: 'adopt', confirm: true},
      );
      const rollback = sinon.stub().resolves();
      await assert.rejects(f.adapter.registerCreated('tab', rollback), /tab/);
      sinon.assert.notCalled(rollback);
    } finally {
      await otherRegistry.close();
      await otherSession.close();
    }
  });

  it('does not roll back when the store cannot prove absence', async () => {
    await using f = await fixture();
    sinon.stub(f.store, 'readTab').rejects(new Error('unavailable'));
    const rollback = sinon.stub().resolves();
    await assert.rejects(f.adapter.registerCreated('tab', rollback), /tab/);
    sinon.assert.notCalled(rollback);
  });

  it('does not roll back when the target lock is unavailable', async () => {
    await using f = await fixture();
    await f.adapter.sessionInfo(false);
    sinon
      .stub(f.store.locks, 'acquire')
      .rejects(new OwnershipError('OWNERSHIP_BUSY'));
    const rollback = sinon.stub().resolves();
    await assert.rejects(f.adapter.registerCreated('tab', rollback), /tab/);
    sinon.assert.notCalled(rollback);
  });

  it('permits other target effects while the close gate is occupied', async () => {
    await using f = await fixture();
    await f.adapter.registerCreated('tab', async () => {});
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const gate = f.adapter.withCloseGate(async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    try {
      assert.equal(await f.adapter.withOwnedTab('tab', async () => 7), 7);
    } finally {
      release.resolve();
      await gate;
    }
  });

  it('serializes closes across independent sessions sharing a browser namespace', async () => {
    await using f = await fixture();
    const secondSession = new TabSession(f.store);
    const secondRegistry = new TabRegistry(f.store, secondSession);
    const second = new TabOwnershipContext(
      secondSession,
      secondRegistry,
      'browser',
    );
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const first = f.adapter.withCloseGate(async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const action = sinon.stub().resolves();
    const waiting = second.withCloseGate(action);
    try {
      await second.sessionInfo(false);
      sinon.assert.notCalled(action);
      release.resolve();
      await Promise.all([first, waiting]);
      sinon.assert.calledOnceWithExactly(action);
    } finally {
      release.resolve();
      await Promise.allSettled([first, waiting]);
      await secondRegistry.close();
      await secondSession.close();
    }
  });
});
