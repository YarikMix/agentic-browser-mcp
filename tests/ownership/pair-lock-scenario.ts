// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert/strict';

import type {FileLocks} from '../../src/ownership/FileLocks.js';
import type {TabOwnershipContext} from '../../src/TabOwnershipContext.js';

export async function assertOpposingPairLockOrder(
  adapter: Pick<TabOwnershipContext, 'withOwnedPair'>,
  storeLocks: FileLocks,
  locks: FileLocks,
): Promise<void> {
  const firstLocked = Promise.withResolvers<void>();
  const secondAttempted = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const acquire = storeLocks.acquire;
  let acquisitions = 0;
  let firstKey: string | undefined;
  let first: Promise<string> | undefined;
  let second: Promise<string> | undefined;
  try {
    storeLocks.acquire = async key => {
      const position = ++acquisitions;
      if (position === 1) {
        const lease = await locks.acquire(key);
        firstKey = key;
        firstLocked.resolve();
        await releaseFirst.promise;
        return lease;
      }
      if (position === 2) {
        assert.equal(
          key,
          firstKey,
          'Opposing pairs must request the same first key',
        );
        const lease = await locks.tryAcquire(key);
        try {
          assert.equal(
            lease,
            undefined,
            'The first pair must hold the real lease',
          );
        } finally {
          await lease?.release();
        }
        secondAttempted.resolve();
        assert.ok(first);
        await first;
        return await locks.acquire(key);
      }
      return await locks.acquire(key);
    };
    first = adapter.withOwnedPair('b', 'a', async () => 'first');
    await Promise.race([
      firstLocked.promise,
      first.then(() =>
        assert.fail('The first pair completed before its pause'),
      ),
    ]);
    second = adapter.withOwnedPair('a', 'b', async () => 'second');
    const completed = Promise.allSettled([first, second]);
    await Promise.race([
      secondAttempted.promise,
      first.then(() =>
        assert.fail('The first pair completed before contention'),
      ),
      second.then(() =>
        assert.fail('The second pair completed without contention'),
      ),
    ]);
    releaseFirst.resolve();
    assert.deepEqual(await completed, [
      {status: 'fulfilled', value: 'first'},
      {status: 'fulfilled', value: 'second'},
    ]);
    for (const key of ['tab:["browser","a"]', 'tab:["browser","b"]']) {
      const lease = await locks.tryAcquire(key);
      try {
        assert.ok(lease);
      } finally {
        await lease?.release();
      }
    }
  } finally {
    releaseFirst.resolve();
    await Promise.allSettled([first, second]);
    storeLocks.acquire = acquire;
  }
}
