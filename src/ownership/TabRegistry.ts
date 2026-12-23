/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {randomBytes, randomUUID} from 'node:crypto';

import {ownershipHash} from './FileLocks.js';
import type {OwnershipStore} from './OwnershipStore.js';
import type {TabSession} from './TabSession.js';
import {
  OwnershipError,
  type OwnershipCommand,
  type OwnershipGuard,
  type OwnershipResult,
  type TabKey,
  type TabOwnership,
  type TabRecord,
} from './types.js';

interface OwnedTabScope {
  accepting: boolean;
  pending: Set<Promise<unknown>>;
}

interface OwnedTabScopes {
  pending: number;
  active?: OwnedTabScope;
  changed?: PromiseWithResolvers<void>;
}

function tabLockKey(tab: TabKey): string {
  return `tab:${JSON.stringify([tab.browserId, tab.targetId])}`;
}

export class TabRegistry implements OwnershipGuard {
  readonly #store: OwnershipStore;
  readonly #session: TabSession;
  readonly #pending = new Set<Promise<unknown>>();
  readonly #ownedScopes = new Map<string, OwnedTabScopes>();
  #closed = false;
  #closePromise: Promise<void> | undefined;

  constructor(store: OwnershipStore, session: TabSession) {
    this.#store = store;
    this.#session = session;
  }

  #run<T>(action: () => Promise<T>): Promise<T> {
    if (this.#closed) {
      return Promise.reject(
        new OwnershipError('OWNERSHIP_BUSY', 'Tab registry is closing.'),
      );
    }
    const result = action();
    this.#pending.add(result);
    void result.then(
      () => this.#pending.delete(result),
      () => this.#pending.delete(result),
    );
    return result;
  }

  #ownership(record: TabRecord | undefined): TabOwnership {
    return record
      ? {state: 'owned', sessionId: record.ownerSessionId}
      : {state: 'unowned'};
  }

  getOwnership(tab: TabKey): Promise<TabOwnership> {
    return this.#run(async () =>
      this.#ownership(await this.#store.readTab(tab)),
    );
  }

  assertOwner(tab: TabKey): Promise<void> {
    return this.withTabLock(tab, () => this.assertOwnerLocked(tab));
  }

  async #ownerRecord(tab: TabKey): Promise<TabRecord> {
    const record = await this.#store.readTab(tab);
    if (!record) {
      throw new OwnershipError('TAB_UNOWNED');
    }
    if (record.ownerSessionId !== this.#session.sessionId) {
      throw new OwnershipError('TAB_OWNED_BY_OTHER');
    }
    return record;
  }

  // Locked adapter helpers require withTabLock/withOwnedTab's lease and scope.
  async assertOwnerLocked(
    tab: TabKey,
    options?: {rejectPendingTransfer?: boolean},
  ): Promise<void> {
    await this.#session.ensureActive();
    const record = await this.#ownerRecord(tab);
    if (
      options?.rejectPendingTransfer &&
      record.transfer &&
      record.transfer.expiresAt > Date.now()
    ) {
      throw new OwnershipError(
        'OWNERSHIP_BUSY',
        'This tab has a pending transfer; explicitly cancel it before using network overrides.',
      );
    }
  }

  // Только под уже захваченным guard: повторного захвата файловой блокировки нет.
  async getOwnedRevisionLocked(tab: TabKey): Promise<string> {
    await this.#session.ensureActive();
    return (await this.#ownerRecord(tab)).revision;
  }

  withTabLock<T>(tab: TabKey, action: () => Promise<T>): Promise<T> {
    return this.#run(() =>
      this.#session.withActiveSession(() =>
        this.#store.locks.withLock(tabLockKey(tab), action),
      ),
    );
  }

  withUnownedTab<T>(tab: TabKey, action: () => Promise<T>): Promise<T> {
    return this.withTabLock(tab, async () => {
      if (await this.#store.readTab(tab)) {
        throw new OwnershipError('TAB_OWNED_BY_OTHER');
      }
      return await action();
    });
  }

  withActiveSession<T>(action: () => Promise<T>): Promise<T> {
    return this.#run(() => this.#session.withActiveSession(action));
  }

  withOwnedTab<T>(
    tab: TabKey,
    action: () => Promise<T>,
    options?: {rejectPendingTransfer?: boolean},
  ): Promise<T> {
    return this.#run(() =>
      this.#session.withActiveSession(async () => {
        const key = tabLockKey(tab);
        const state: OwnedTabScopes = this.#ownedScopes.get(key) ?? {
          pending: 0,
        };
        if (state.pending === 0) {
          this.#ownedScopes.set(key, state);
        }
        // Publish waiting guards without replacing FileLocks' bounded admission.
        // A paused request can then wait for whichever guard actually gets the lock.
        state.pending++;
        try {
          return await this.#store.locks.withLock(key, async () => {
            await this.assertOwnerLocked(tab, options);
            const scope: OwnedTabScope = {
              accepting: true,
              pending: new Set(),
            };
            state.active = scope;
            this.#notifyScope(state);
            try {
              return await action();
            } finally {
              scope.accepting = false;
              await Promise.allSettled(scope.pending);
              state.active = undefined;
              this.#notifyScope(state);
            }
          });
        } finally {
          state.pending--;
          if (state.pending === 0) {
            this.#ownedScopes.delete(key);
          }
          this.#notifyScope(state);
        }
      }),
    );
  }

  #notifyScope(state: OwnedTabScopes): void {
    state.changed?.resolve();
    state.changed = undefined;
  }

  // Only the internal Fetch.requestPaused path may borrow an admitted scope.
  // Ordinary tools and ownership changes still acquire the target file lock.
  withOwnedNetworkRequest<T>(
    tab: TabKey,
    action: () => Promise<T>,
  ): Promise<T> {
    const key = tabLockKey(tab);
    return this.#run(async () => {
      for (;;) {
        const state = this.#ownedScopes.get(key);
        if (!state) {
          return await this.withOwnedTab(tab, action, {
            rejectPendingTransfer: true,
          });
        }
        const scope = state.active;
        if (scope?.accepting) {
          const effect = (async () => {
            await this.assertOwnerLocked(tab, {rejectPendingTransfer: true});
            return await action();
          })();
          scope.pending.add(effect);
          try {
            return await effect;
          } finally {
            scope.pending.delete(effect);
          }
        }
        state.changed ??= Promise.withResolvers<void>();
        await state.changed.promise;
      }
    });
  }

  registerCreated(tab: TabKey): Promise<string> {
    return this.withTabLock(tab, () => this.registerCreatedLocked(tab));
  }

  withCloseGate<T>(browserId: string, action: () => Promise<T>): Promise<T> {
    return this.#run(() =>
      this.#session.withActiveSession(() =>
        this.#store.locks.withLock(`close:${browserId}`, action),
      ),
    );
  }

  async registerCreatedLocked(tab: TabKey): Promise<string> {
    await this.#session.ensureActive();
    if (await this.#store.readTab(tab)) {
      throw new OwnershipError('TAB_OWNED_BY_OTHER');
    }
    const now = Date.now();
    const revision = randomUUID();
    await this.#store.writeTab({
      version: 1,
      ...tab,
      ownerSessionId: this.#session.sessionId,
      revision,
      createdAt: now,
      updatedAt: now,
    });
    this.#session.markUsed();
    return revision;
  }

  manage(
    tab: TabKey,
    command: OwnershipCommand,
    beforeOwnershipChange?: () => Promise<void>,
  ): Promise<OwnershipResult> {
    return this.withTabLock(tab, async () => {
      await this.#session.ensureActive();
      if (command.action === 'adopt') {
        await this.registerCreatedLocked(tab);
        return {
          ownership: {state: 'owned', sessionId: this.#session.sessionId},
        };
      }
      let record: TabRecord;
      if (command.action === 'accept') {
        const current = await this.#store.readTab(tab);
        if (
          !current ||
          current.ownerSessionId === this.#session.sessionId ||
          !current.transfer ||
          current.transfer.expiresAt <= Date.now() ||
          current.transfer.tokenHash !== ownershipHash(command.transferToken)
        ) {
          throw new OwnershipError('TRANSFER_INVALID');
        }
        record = current;
      } else {
        record = await this.#ownerRecord(tab);
      }
      if (command.action === 'release' || command.action === 'offer') {
        await beforeOwnershipChange?.();
      }
      if (command.action === 'release') {
        await this.#store.deleteTab(tab);
        this.#session.markUsed();
        return {ownership: {state: 'unowned'}};
      }
      const next: TabRecord = {
        ...record,
        revision: randomUUID(),
        updatedAt: Date.now(),
      };
      delete next.transfer;
      let offer: {transferToken: string; expiresAt: number} | undefined;
      if (command.action === 'offer') {
        const transferToken = randomBytes(32).toString('base64url');
        const expiresAt = Date.now() + 600000;
        next.transfer = {tokenHash: ownershipHash(transferToken), expiresAt};
        offer = {transferToken, expiresAt};
      } else if (command.action === 'accept') {
        next.ownerSessionId = this.#session.sessionId;
      }
      await this.#store.writeTab(next);
      this.#session.markUsed();
      return {ownership: this.#ownership(next), ...offer};
    });
  }

  forgetClosed(tab: TabKey): Promise<void> {
    return this.withTabLock(tab, () => this.forgetClosedLocked(tab));
  }

  async forgetClosedLocked(tab: TabKey): Promise<void> {
    await this.#store.deleteTab(tab);
    this.#session.markUsed();
  }

  reconcile(
    browserId: string,
    readLiveTargets: () => Promise<ReadonlySet<string>>,
  ): Promise<void> {
    return this.#run(async () => {
      const candidates = await this.#store.listTabs(browserId);
      const live = await readLiveTargets();
      for (const candidate of candidates) {
        if (live.has(candidate.targetId)) {
          continue;
        }
        // Finish work admitted before close without entering the close gate again.
        await this.#store.locks.withLock(
          `tab:${JSON.stringify([candidate.browserId, candidate.targetId])}`,
          async () => {
            const current = await this.#store.readTab(candidate);
            if (current?.revision === candidate.revision) {
              await this.#store.deleteTab(candidate);
            }
          },
        );
      }
    });
  }

  close(): Promise<void> {
    if (!this.#closePromise) {
      this.#closed = true;
      this.#closePromise = Promise.allSettled([...this.#pending]).then(
        () => {},
      );
    }
    return this.#closePromise;
  }
}
