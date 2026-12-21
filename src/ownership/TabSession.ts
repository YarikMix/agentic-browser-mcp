/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {randomBytes, randomUUID} from 'node:crypto';

import {markToolError} from '../utils/errorHandling.js';

import {
  ownershipHash,
  ownershipStoreError,
  type FileLease,
} from './FileLocks.js';
import type {OwnershipStore} from './OwnershipStore.js';
import {
  defaultStateDirectory,
  loadState,
  resolveClientKey,
  saveState,
  SessionStateError,
  type ClientKey,
} from './session-state.mjs';
import {
  OwnershipError,
  type SessionBootstrapResult,
  type SessionInfo,
  type SessionRecord,
} from './types.js';

interface PreviousSession {
  record: SessionRecord;
  lease: FileLease;
  metadataRemovalStarted: boolean;
  releaseStarted: boolean;
}

function createDeferred(): {promise: Promise<void>; resolve: () => void} {
  let resolve = (): void => {};
  const promise = new Promise<void>(fulfill => {
    resolve = fulfill;
  });
  return {promise, resolve};
}

export class TabSession {
  readonly #store: OwnershipStore;
  #sessionId: string = randomUUID();
  #token = randomBytes(32).toString('base64url');
  #lease: FileLease | undefined;
  readonly #uncertainLeases = new Set<FileLease>();
  #unavailable = false;
  #temporary = true;
  #used = false;
  #closed = false;
  #identityChanges = 0;
  #operations = 0;
  #idle = createDeferred();
  #pending = Promise.resolve();
  #closePromise: Promise<void> | undefined;
  readonly #stateDirectory: string;
  #clientKey: ClientKey | undefined;
  #bootstrapped = false;

  constructor(
    store: OwnershipStore,
    stateDirectory: string = defaultStateDirectory(),
  ) {
    this.#store = store;
    this.#stateDirectory = stateDirectory;
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  get isOmp(): boolean {
    return this.#bootstrapped && this.#clientKey?.client === 'omp';
  }

  #run<T>(action: () => Promise<T>): Promise<T> {
    if (this.#closed) {
      return Promise.reject(
        new OwnershipError('OWNERSHIP_BUSY', 'Session is closing.'),
      );
    }
    const result = this.#pending.then(() => {
      if (this.#unavailable) {
        throw ownershipStoreError();
      }
      return action();
    });
    this.#pending = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  #info(includeResumeToken = false): SessionInfo {
    return includeResumeToken
      ? {sessionId: this.#sessionId, resumeToken: this.#token}
      : {sessionId: this.#sessionId};
  }

  async #activate(): Promise<void> {
    if (this.#lease) {
      return;
    }
    const lease = await this.#store.locks.acquire(`session:${this.#sessionId}`);
    try {
      await this.#store.writeSession({
        version: 1,
        sessionId: this.#sessionId,
        resumeTokenHash: ownershipHash(this.#token),
        createdAt: Date.now(),
      });
      this.#lease = lease;
    } catch (error: unknown) {
      await lease.release();
      throw error;
    }
  }

  info(includeResumeToken = false): Promise<SessionInfo> {
    return this.#run(async () => {
      await this.#activate();
      return this.#info(includeResumeToken);
    });
  }

  ensureActive(): Promise<void> {
    return this.#run(() => this.#activate());
  }

  async #releaseLease(lease: FileLease): Promise<void> {
    this.#uncertainLeases.add(lease);
    await lease.release();
    this.#uncertainLeases.delete(lease);
  }

  async #restorePrevious(
    previous: PreviousSession,
    targetReleased: boolean,
  ): Promise<void> {
    if (previous.metadataRemovalStarted) {
      await this.#store.writeSession(previous.record);
    }
    if (previous.releaseStarted) {
      if (!targetReleased) {
        throw ownershipStoreError();
      }
      // A failed release may already have removed the lock. Only a new atomic
      // acquire can prove that this object still controls its previous session.
      this.#lease = await this.#store.locks.tryAcquire(
        `session:${previous.record.sessionId}`,
      );
      if (!this.#lease) {
        throw ownershipStoreError();
      }
      this.#uncertainLeases.delete(previous.lease);
    }
  }

  // Scopes may nest: adapter locked variants run inside withTabLock's scope.
  // Counting operations prevents identity changes without serializing tabs.
  async withActiveSession<T>(action: () => Promise<T>): Promise<T> {
    if (this.#closed || this.#identityChanges > 0) {
      throw new OwnershipError(
        'OWNERSHIP_BUSY',
        'Session is closing or resuming.',
      );
    }
    if (this.#operations === 0) {
      this.#idle = createDeferred();
    }
    this.#operations++;
    try {
      await this.ensureActive();
      return await action();
    } finally {
      this.#operations--;
      if (this.#operations === 0) {
        this.#idle.resolve();
      }
    }
  }

  resume(token: string): Promise<SessionInfo> {
    if (this.#operations > 0 || this.#identityChanges > 0) {
      return Promise.reject(
        new OwnershipError(
          'OWNERSHIP_BUSY',
          'Session has unfinished operations.',
        ),
      );
    }
    this.#identityChanges++;
    return this.#run(() => this.#resume(token)).finally(() => {
      this.#identityChanges--;
    });
  }

  async #resume(
    token: string,
    expectedSessionId?: string,
  ): Promise<SessionInfo> {
    if (this.#used) {
      throw new OwnershipError('SESSION_ALREADY_USED');
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
      throw new OwnershipError('SESSION_RESUME_INVALID');
    }
    const tokenHash = ownershipHash(token);
    const target = await this.#store.readSession(tokenHash);
    if (
      !target ||
      (expectedSessionId !== undefined &&
        target.sessionId !== expectedSessionId)
    ) {
      throw new OwnershipError('SESSION_RESUME_INVALID');
    }
    if (target.sessionId === this.#sessionId && this.#lease) {
      return this.#info();
    }
    // Do not wait while holding another session's lease during a transition.
    const lease = await this.#store.locks.tryAcquire(
      `session:${target.sessionId}`,
    );
    if (!lease) {
      throw new OwnershipError('SESSION_IN_USE');
    }
    let previous: PreviousSession | undefined;
    try {
      const current = await this.#store.readSession(tokenHash);
      if (
        !current ||
        current.sessionId !== target.sessionId ||
        (expectedSessionId !== undefined &&
          current.sessionId !== expectedSessionId)
      ) {
        throw new OwnershipError('SESSION_RESUME_INVALID');
      }
      if (this.#lease) {
        const record = await this.#store.readSession(
          ownershipHash(this.#token),
        );
        if (!record || record.sessionId !== this.#sessionId) {
          this.#unavailable = true;
          throw ownershipStoreError();
        }
        previous = {
          record,
          lease: this.#lease,
          metadataRemovalStarted: false,
          releaseStarted: false,
        };
        if (this.#temporary) {
          previous.metadataRemovalStarted = true;
          await this.#store.deleteSession(ownershipHash(this.#token));
        }
        previous.releaseStarted = true;
        this.#lease = undefined;
        await this.#releaseLease(previous.lease);
      }
      this.#sessionId = target.sessionId;
      this.#token = token;
      this.#temporary = false;
      this.#lease = lease;
      return this.#info();
    } catch (error: unknown) {
      let failure = error;
      let targetReleased = false;
      try {
        await this.#releaseLease(lease);
        targetReleased = true;
      } catch (releaseError: unknown) {
        this.#unavailable = true;
        failure = releaseError;
      }
      if (previous) {
        try {
          await this.#restorePrevious(previous, targetReleased);
        } catch (restoreError: unknown) {
          this.#unavailable = true;
          const rollbackError = ownershipStoreError();
          rollbackError.cause = new AggregateError([failure, restoreError]);
          failure = rollbackError;
        }
      }
      throw failure;
    }
  }

  bootstrap(
    client: string,
    conversationId: string,
  ): Promise<SessionBootstrapResult> {
    if (this.#operations > 0) {
      return Promise.reject(new OwnershipError('OWNERSHIP_BUSY'));
    }
    this.#identityChanges++;
    return this.#run(async () => {
      try {
        const key = resolveClientKey({
          client,
          conversationId,
        });
        if (
          this.#clientKey &&
          (this.#clientKey.client !== key.client ||
            this.#clientKey.conversationId !== key.conversationId)
        ) {
          throw new OwnershipError('SESSION_CLIENT_MISMATCH');
        }
        const location = {...key, stateDir: this.#stateDirectory};
        let loaded = await loadState(location);
        let status: SessionBootstrapResult['status'] = 'existing';
        if (loaded.status === 'missing') {
          await this.#activate();
          // Publication may succeed before its acknowledgement fails.
          this.#clientKey = key;
          this.#temporary = false;
          try {
            const saved = await saveState(location, {
              sessionId: this.#sessionId,
              resumeToken: this.#token,
            });
            status = saved.status === 'saved' ? 'created' : 'existing';
          } catch (error) {
            if (
              !(error instanceof SessionStateError) ||
              error.code !== 'STATE_CONFLICT'
            ) {
              throw error;
            }
            loaded = await loadState(location);
            if (loaded.status !== 'found') {
              throw new SessionStateError('STATE_CONFLICT');
            }
          }
        }
        if (loaded.status === 'found') {
          const {record} = loaded;
          if (
            record.sessionId === this.#sessionId &&
            record.resumeToken === this.#token
          ) {
            await this.#activate();
            status = 'existing';
          } else {
            await this.#resume(record.resumeToken, record.sessionId);
            status = 'resumed';
          }
        }
        this.#temporary = false;
        this.#clientKey = key;
        this.#bootstrapped = true;
        return {status, sessionId: this.#sessionId};
      } catch (error) {
        if (error instanceof SessionStateError) {
          const safe = new SessionStateError(error.code);
          safe.message = `${safe.code}: ${safe.message}`;
          throw markToolError(safe, safe.message, safe.code);
        }
        throw new OwnershipError(
          error instanceof OwnershipError
            ? error.code
            : 'OWNERSHIP_STORE_UNAVAILABLE',
        );
      }
    }).finally(() => {
      this.#identityChanges--;
    });
  }

  markUsed(): void {
    this.#used = true;
  }

  close(): Promise<void> {
    if (!this.#closePromise) {
      this.#closed = true;
      const idle =
        this.#operations === 0 ? Promise.resolve() : this.#idle.promise;
      this.#closePromise = Promise.all([this.#pending, idle]).then(async () => {
        const leases = new Set(this.#uncertainLeases);
        if (this.#lease) {
          leases.add(this.#lease);
        }
        this.#lease = undefined;
        const results = await Promise.allSettled(
          [...leases].map(lease => this.#releaseLease(lease)),
        );
        for (const result of results) {
          if (result.status === 'rejected') {
            throw result.reason;
          }
        }
      });
    }
    return this.#closePromise;
  }
}
