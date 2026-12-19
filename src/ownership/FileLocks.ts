/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {setTimeout} from 'node:timers/promises';

import {OwnershipError} from './types.js';

export interface FileLease {
  release(): Promise<void>;
}

interface LockIdentity {
  instanceId: string;
  pid: number;
  host: string;
}

export function ownershipHash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hasErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

export function ownershipStoreError(): OwnershipError {
  return new OwnershipError(
    'OWNERSHIP_STORE_UNAVAILABLE',
    'Tab ownership store is unavailable or invalid.',
  );
}

function isIdentity(value: unknown): value is LockIdentity {
  return (
    typeof value === 'object' &&
    value !== null &&
    'instanceId' in value &&
    typeof value.instanceId === 'string' &&
    value.instanceId.length > 0 &&
    'pid' in value &&
    typeof value.pid === 'number' &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 0 &&
    'host' in value &&
    typeof value.host === 'string' &&
    value.host.length > 0
  );
}

// Shared filesystem boundary: OS ancestors may be aliases (e.g. /var on macOS),
// but every component inside the managed root must be a real private directory.
export class OwnershipFiles {
  readonly #root: string;

  constructor(root: string) {
    this.#root = path.isAbsolute(root) ? path.resolve(root) : root;
  }

  async directory(parts: string[] = []): Promise<string> {
    try {
      if (
        !path.isAbsolute(this.#root) ||
        this.#root === path.dirname(this.#root)
      ) {
        throw ownershipStoreError();
      }
      await fs.mkdir(path.dirname(this.#root), {recursive: true, mode: 0o700});
      const parent = await fs.realpath(path.dirname(this.#root));
      let directory = path.join(parent, path.basename(this.#root));
      await this.#ensureDirectory(directory);
      for (const part of parts) {
        directory = path.join(directory, part);
        await this.#ensureDirectory(directory);
      }
      return directory;
    } catch {
      throw ownershipStoreError();
    }
  }

  async #ensureDirectory(directory: string): Promise<void> {
    try {
      await fs.mkdir(directory, {mode: 0o700});
    } catch (error: unknown) {
      if (!hasErrorCode(error, 'EEXIST')) {
        throw error;
      }
    }
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw ownershipStoreError();
    }
    await fs.chmod(directory, 0o700);
  }

  async checkFile(location: string): Promise<boolean> {
    try {
      const stat = await fs.lstat(location);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw ownershipStoreError();
      }
      return true;
    } catch (error: unknown) {
      if (hasErrorCode(error, 'ENOENT')) {
        return false;
      }
      throw ownershipStoreError();
    }
  }

  async read(location: string): Promise<unknown> {
    if (!(await this.checkFile(location))) {
      return undefined;
    }
    try {
      const file = await fs.open(
        location,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        return JSON.parse(await file.readFile('utf8'));
      } finally {
        await file.close();
      }
    } catch (error: unknown) {
      // An atomic delete between lstat and open is a missing record, too.
      if (hasErrorCode(error, 'ENOENT')) {
        return undefined;
      }
      throw ownershipStoreError();
    }
  }

  async write(location: string, value: unknown): Promise<void> {
    const temporary = `${location}.${randomUUID()}.tmp`;
    try {
      await this.checkFile(location);
      const file = await fs.open(
        temporary,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await file.chmod(0o600);
        await file.writeFile(JSON.stringify(value));
        await file.sync();
      } finally {
        await file.close();
      }
      await this.checkFile(location);
      await fs.rename(temporary, location);
    } catch {
      throw ownershipStoreError();
    } finally {
      await fs.unlink(temporary).catch((error: unknown) => {
        if (!hasErrorCode(error, 'ENOENT')) {
          throw ownershipStoreError();
        }
      });
    }
  }

  async delete(location: string): Promise<void> {
    try {
      if (await this.checkFile(location)) {
        await fs.unlink(location);
      }
    } catch (error: unknown) {
      if (!hasErrorCode(error, 'ENOENT')) {
        throw ownershipStoreError();
      }
    }
  }
}

export class FileLocks {
  readonly #files: OwnershipFiles;
  readonly #waitTimeoutMs: number;
  readonly #pollIntervalMs: number;

  constructor(
    root: string,
    options: {waitTimeoutMs?: number; pollIntervalMs?: number} = {},
  ) {
    this.#files = new OwnershipFiles(root);
    this.#waitTimeoutMs = options.waitTimeoutMs ?? 5000;
    this.#pollIntervalMs = options.pollIntervalMs ?? 25;
  }

  async tryAcquire(key: string): Promise<FileLease | undefined> {
    const directory = await this.#files.directory(['locks']);
    const location = path.join(directory, `${ownershipHash(key)}.lock`);
    const lease = await this.#createLease(location);
    if (lease) {
      return lease;
    }
    await this.#reclaim(location);
    return await this.#createLease(location);
  }

  async acquire(key: string): Promise<FileLease> {
    const deadline = performance.now() + this.#waitTimeoutMs;
    while (true) {
      const lease = await this.tryAcquire(key);
      if (lease) {
        return lease;
      }
      if (performance.now() >= deadline) {
        throw new OwnershipError(
          'OWNERSHIP_BUSY',
          'Tab ownership operation is busy; retry after its owner finishes.',
        );
      }
      await setTimeout(
        Math.min(
          this.#pollIntervalMs,
          Math.max(0, deadline - performance.now()),
        ),
      );
    }
  }

  async #createLease(location: string): Promise<FileLease | undefined> {
    const identity = {
      instanceId: randomUUID(),
      pid: process.pid,
      host: os.hostname(),
    };
    try {
      await fs.mkdir(location, {mode: 0o700});
    } catch (error: unknown) {
      if (hasErrorCode(error, 'EEXIST')) {
        return undefined;
      }
      throw ownershipStoreError();
    }
    await this.#files.write(path.join(location, 'owner.json'), identity);
    let releasePromise: Promise<void> | undefined;
    return {
      release: () => {
        if (!releasePromise) {
          releasePromise = (async () => {
            const current = await this.#readIdentity(location);
            if (current?.instanceId === identity.instanceId) {
              await this.#removeLock(location);
            }
          })();
        }
        return releasePromise;
      },
    };
  }

  async withLock<T>(key: string, action: () => Promise<T>): Promise<T> {
    const lease = await this.acquire(key);
    try {
      return await action();
    } finally {
      await lease.release();
    }
  }

  async #readIdentity(location: string): Promise<LockIdentity | undefined> {
    try {
      const stat = await fs.lstat(location);
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw ownershipStoreError();
      }
      let value: unknown;
      try {
        value = await this.#files.read(path.join(location, 'owner.json'));
      } catch (error: unknown) {
        // Incomplete/corrupt identity cannot prove that a lease is abandoned.
        // Symlinks still fail closed as store errors via checkFile below.
        await this.#files.checkFile(path.join(location, 'owner.json'));
        if (error instanceof OwnershipError) {
          return undefined;
        }
        throw error;
      }
      return isIdentity(value) ? value : undefined;
    } catch (error: unknown) {
      if (hasErrorCode(error, 'ENOENT')) {
        return undefined;
      }
      throw ownershipStoreError();
    }
  }

  #isDead(identity: LockIdentity): boolean {
    if (identity.host !== os.hostname()) {
      return false;
    }
    try {
      process.kill(identity.pid, 0);
      return false;
    } catch (error: unknown) {
      return hasErrorCode(error, 'ESRCH');
    }
  }

  async #reclaim(location: string): Promise<void> {
    const candidate = await this.#readIdentity(location);
    if (!candidate || !this.#isDead(candidate)) {
      return;
    }
    const gate = `${location}.recovery`;
    try {
      await fs.mkdir(gate, {mode: 0o700});
    } catch (error: unknown) {
      if (hasErrorCode(error, 'EEXIST')) {
        try {
          const stat = await fs.lstat(gate);
          if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw ownershipStoreError();
          }
        } catch (error: unknown) {
          if (!hasErrorCode(error, 'ENOENT')) {
            throw ownershipStoreError();
          }
        }
        return;
      }
      throw ownershipStoreError();
    }
    try {
      const current = await this.#readIdentity(location);
      if (
        current?.instanceId === candidate.instanceId &&
        this.#isDead(current)
      ) {
        await this.#removeLock(location);
      }
    } finally {
      try {
        await fs.rmdir(gate);
      } catch {
        throw ownershipStoreError();
      }
    }
  }

  async #removeLock(location: string): Promise<void> {
    try {
      await this.#files.delete(path.join(location, 'owner.json'));
      await fs.rmdir(location);
    } catch {
      throw ownershipStoreError();
    }
  }
}
