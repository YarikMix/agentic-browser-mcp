/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import {
  FileLocks,
  hasErrorCode,
  OwnershipFiles,
  ownershipHash,
  ownershipStoreError,
} from './FileLocks.js';
import type {SessionRecord, TabKey, TabRecord} from './types.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function onlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key));
}

function isTabRecord(value: unknown): value is TabRecord {
  if (
    !isObject(value) ||
    !onlyKeys(value, [
      'version',
      'browserId',
      'targetId',
      'ownerSessionId',
      'revision',
      'createdAt',
      'updatedAt',
      'transfer',
    ])
  ) {
    return false;
  }
  const transfer = value.transfer;
  return (
    value.version === 1 &&
    isString(value.browserId) &&
    isString(value.targetId) &&
    isString(value.ownerSessionId) &&
    isString(value.revision) &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(
      value.revision,
    ) &&
    isTime(value.createdAt) &&
    isTime(value.updatedAt) &&
    (transfer === undefined ||
      (isObject(transfer) &&
        onlyKeys(transfer, ['tokenHash', 'expiresAt']) &&
        isHash(transfer.tokenHash) &&
        isTime(transfer.expiresAt)))
  );
}

function isSessionRecord(value: unknown): value is SessionRecord {
  return (
    isObject(value) &&
    onlyKeys(value, ['version', 'sessionId', 'resumeTokenHash', 'createdAt']) &&
    value.version === 1 &&
    isString(value.sessionId) &&
    isHash(value.resumeTokenHash) &&
    isTime(value.createdAt)
  );
}

function tabFilename(tab: TabKey): string {
  return `${ownershipHash(JSON.stringify([tab.browserId, tab.targetId]))}.json`;
}

export class OwnershipStore {
  readonly locks: FileLocks;
  readonly #files: OwnershipFiles;

  constructor(root: string) {
    this.locks = new FileLocks(root);
    this.#files = new OwnershipFiles(root);
  }

  async #tabDirectory(browserId: string): Promise<string> {
    if (!browserId) {
      throw ownershipStoreError();
    }
    return await this.#files.directory(['tabs', ownershipHash(browserId)]);
  }

  async #tabPath(tab: TabKey): Promise<string> {
    if (!tab.targetId) {
      throw ownershipStoreError();
    }
    return path.join(await this.#tabDirectory(tab.browserId), tabFilename(tab));
  }

  async #sessionPath(tokenHash: string): Promise<string> {
    if (!isHash(tokenHash)) {
      throw ownershipStoreError();
    }
    return path.join(
      await this.#files.directory(['sessions']),
      `${tokenHash}.json`,
    );
  }

  async readTab(tab: TabKey): Promise<TabRecord | undefined> {
    const value = await this.#files.read(await this.#tabPath(tab));
    if (value === undefined) {
      return undefined;
    }
    if (
      !isTabRecord(value) ||
      value.browserId !== tab.browserId ||
      value.targetId !== tab.targetId
    ) {
      throw ownershipStoreError();
    }
    return value;
  }

  async writeTab(record: TabRecord): Promise<void> {
    if (!isTabRecord(record)) {
      throw ownershipStoreError();
    }
    await this.#files.write(await this.#tabPath(record), record);
  }

  async deleteTab(tab: TabKey): Promise<void> {
    await this.#files.delete(await this.#tabPath(tab));
  }

  async listTabs(browserId: string): Promise<TabRecord[]> {
    const directory = await this.#tabDirectory(browserId);
    try {
      const records: TabRecord[] = [];
      for (const filename of await fs.readdir(directory)) {
        const location = path.join(directory, filename);
        const stat = await fs.lstat(location).catch((error: unknown) => {
          if (hasErrorCode(error, 'ENOENT')) {
            return undefined;
          }
          throw error;
        });
        if (!stat) {
          continue;
        }
        if (stat.isSymbolicLink()) {
          throw ownershipStoreError();
        }
        if (filename.endsWith('.tmp')) {
          continue;
        }
        if (!/^[a-f0-9]{64}\.json$/.test(filename)) {
          throw ownershipStoreError();
        }
        const value = await this.#files.read(location);
        if (value === undefined) {
          continue;
        }
        if (
          !isTabRecord(value) ||
          value.browserId !== browserId ||
          filename !== tabFilename(value)
        ) {
          throw ownershipStoreError();
        }
        records.push(value);
      }
      return records;
    } catch {
      throw ownershipStoreError();
    }
  }

  async readSession(tokenHash: string): Promise<SessionRecord | undefined> {
    const value = await this.#files.read(await this.#sessionPath(tokenHash));
    if (value === undefined) {
      return undefined;
    }
    if (!isSessionRecord(value) || value.resumeTokenHash !== tokenHash) {
      throw ownershipStoreError();
    }
    return value;
  }

  async writeSession(record: SessionRecord): Promise<void> {
    if (!isSessionRecord(record)) {
      throw ownershipStoreError();
    }
    await this.#files.write(
      await this.#sessionPath(record.resumeTokenHash),
      record,
    );
  }

  async deleteSession(tokenHash: string): Promise<void> {
    await this.#files.delete(await this.#sessionPath(tokenHash));
  }
}
