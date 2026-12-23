/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {TabRegistry} from './ownership/TabRegistry.js';
import type {TabSession} from './ownership/TabSession.js';
import {
  OwnershipError,
  type OwnershipCommand,
  type OwnershipResult,
  type SessionInfo,
  type SessionBootstrapResult,
  type TabKey,
  type TabOwnership,
} from './ownership/types.js';

export class TabOwnershipContext {
  readonly #session: TabSession;
  readonly #registry: TabRegistry;
  readonly #browserId: string | undefined | (() => string | undefined);

  constructor(
    session: TabSession,
    registry: TabRegistry,
    browserId: string | undefined | (() => string | undefined),
  ) {
    this.#session = session;
    this.#registry = registry;
    this.#browserId = browserId;
  }

  #key(targetId: string): TabKey {
    const browserId =
      typeof this.#browserId === 'function'
        ? this.#browserId()
        : this.#browserId;
    if (!browserId) {
      throw new OwnershipError('BROWSER_ID_UNAVAILABLE');
    }
    return {browserId, targetId};
  }

  sessionInfo(includeResumeToken: boolean): Promise<SessionInfo> {
    return this.#session.info(includeResumeToken);
  }

  resume(token: string): Promise<SessionInfo> {
    return this.#session.resume(token);
  }

  get isOmp(): boolean {
    return this.#session.isOmp;
  }

  bootstrap(
    client: string,
    conversationId: string,
  ): Promise<SessionBootstrapResult> {
    return this.#session.bootstrap(client, conversationId);
  }

  withActiveSession<T>(action: () => Promise<T>): Promise<T> {
    return this.#registry.withActiveSession(action);
  }

  async getOwnership(targetId: string): Promise<TabOwnership> {
    return await this.#registry.getOwnership(this.#key(targetId));
  }

  async assertOwner(targetId: string): Promise<void> {
    await this.#registry.assertOwner(this.#key(targetId));
  }

  async withOwnedTab<T>(
    targetId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    return await this.#registry.withOwnedTab(this.#key(targetId), action);
  }

  async withOwnedPair<T>(
    firstTargetId: string,
    secondTargetId: string,
    action: (revisions: readonly [string, string]) => Promise<T>,
  ): Promise<T> {
    if (firstTargetId === secondTargetId) {
      throw new OwnershipError(
        'OWNERSHIP_BUSY',
        'A tab pair requires distinct targets.',
      );
    }
    const first = this.#key(firstTargetId);
    const second = {...first, targetId: secondTargetId};
    const [lower, upper] =
      firstTargetId < secondTargetId ? [first, second] : [second, first];
    const options = {rejectPendingTransfer: true};
    return await this.#registry.withOwnedTab(
      lower,
      async () => {
        return await this.#registry.withOwnedTab(
          upper,
          async () => {
            const firstRevision =
              await this.#registry.getOwnedRevisionLocked(first);
            const secondRevision =
              await this.#registry.getOwnedRevisionLocked(second);
            return await action([firstRevision, secondRevision]);
          },
          options,
        );
      },
      options,
    );
  }

  async withUnownedTab<T>(
    targetId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    return await this.#registry.withUnownedTab(this.#key(targetId), action);
  }

  async withOwnedNetworkTab<T>(
    targetId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    return await this.#registry.withOwnedTab(this.#key(targetId), action, {
      rejectPendingTransfer: true,
    });
  }

  async withOwnedNetworkRequest<T>(
    targetId: string,
    action: () => Promise<T>,
  ): Promise<T> {
    return await this.#registry.withOwnedNetworkRequest(
      this.#key(targetId),
      action,
    );
  }

  async registerCreated(
    targetId: string,
    rollback: () => Promise<void>,
  ): Promise<string> {
    try {
      const key = this.#key(targetId);
      return await this.#registry.withTabLock(key, async () => {
        try {
          return await this.#registry.registerCreatedLocked(key);
        } catch (error: unknown) {
          // Still holding the exact target's lock: only a proven missing record
          // permits deleting the page created by this call.
          if ((await this.#registry.getOwnership(key)).state === 'unowned') {
            await rollback();
          }
          throw error;
        }
      });
    } catch (cause: unknown) {
      const code =
        cause instanceof OwnershipError
          ? cause.code
          : 'OWNERSHIP_STORE_UNAVAILABLE';
      const error = new OwnershipError(
        code,
        `${code}: Could not register ownership for the created target.`,
      );
      // Прямому вызывающему нужен targetId, а в диагностике остаётся только шаблон.
      error.message = `${code}: Could not register ownership for created target ${targetId}.`;
      error.cause = cause;
      throw error;
    }
  }

  async manage(
    targetId: string,
    command: OwnershipCommand,
    beforeOwnershipChange?: () => Promise<void>,
  ): Promise<OwnershipResult> {
    return await this.#registry.manage(
      this.#key(targetId),
      command,
      beforeOwnershipChange,
    );
  }

  async forgetClosedLocked(targetId: string): Promise<void> {
    await this.#registry.forgetClosedLocked(this.#key(targetId));
  }

  async withCloseGate<T>(action: () => Promise<T>): Promise<T> {
    const {browserId} = this.#key('');
    return await this.#registry.withCloseGate(browserId, action);
  }

  async reconcile(
    readLiveTargets: () => Promise<ReadonlySet<string>>,
  ): Promise<void> {
    const {browserId} = this.#key('');
    await this.#registry.reconcile(browserId, readLiveTargets);
  }
}
