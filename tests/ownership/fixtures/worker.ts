/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {randomUUID} from 'node:crypto';
import {once} from 'node:events';

import {FileLocks} from '../../../src/ownership/FileLocks.js';
import {OwnershipStore} from '../../../src/ownership/OwnershipStore.js';
import {TabRegistry} from '../../../src/ownership/TabRegistry.js';
import {TabSession} from '../../../src/ownership/TabSession.js';
import {OwnershipError} from '../../../src/ownership/types.js';

const [root, key, mode] = process.argv.slice(2);
const locks = new FileLocks(root, {waitTimeoutMs: 150, pollIntervalMs: 5});
const start = once(process, 'message');
process.send?.({event: 'ready'});
await start;
try {
  if (['session', 'resume', 'adopt', 'accept'].includes(mode)) {
    const store = new OwnershipStore(root);
    const session = new TabSession(store);
    const registry = new TabRegistry(store, session);
    try {
      const tab = {browserId: 'browser', targetId: 'target'};
      if (mode === 'adopt' || mode === 'accept') {
        await registry.manage(
          tab,
          mode === 'adopt'
            ? {action: 'adopt', confirm: true}
            : {action: 'accept', transferToken: key},
        );
        process.send?.({event: mode === 'adopt' ? 'adopted' : 'accepted'});
      } else {
        const info =
          mode === 'resume'
            ? await session.resume(key)
            : await session.info(true);
        const next = once(process, 'message');
        process.send?.({
          event: mode === 'resume' ? 'resumed' : 'session',
          ...info,
        });
        const [command] = await next;
        if (command === 'crash') {
          process.exit(0);
        }
        await session.close();
        process.send?.({event: 'released'});
      }
    } finally {
      await registry.close();
      await session.close();
    }
  } else {
    const lease = await locks.acquire(key);
    if (mode === 'write') {
      const store = new OwnershipStore(root);
      const tab = {browserId: 'browser', targetId: 'target'};
      const existing = await store.readTab(tab);
      if (!existing) {
        await store.writeTab({
          version: 1,
          ...tab,
          ownerSessionId: String(process.pid),
          revision: randomUUID(),
          createdAt: 1,
          updatedAt: 1,
        });
      }
      await lease.release();
      process.send?.({event: existing ? 'existing' : 'written'});
    } else {
      const next = once(process, 'message');
      process.send?.({event: 'acquired', pid: process.pid});
      const [command] = await next;
      if (command === 'crash') {
        process.exit(0);
      }
      await lease.release();
      process.send?.({event: 'released'});
    }
  }
} catch (error: unknown) {
  if (!(error instanceof OwnershipError)) {
    throw error;
  }
  process.send?.({event: 'error', code: error.code});
}
process.disconnect?.();
