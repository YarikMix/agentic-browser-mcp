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

/** @typedef {{client:'omp', conversationId:string}} ClientKey */
/** @typedef {ClientKey & {stateDir:string}} StateLocation */
/** @typedef {{sessionId:string, resumeToken:string}} SessionCredentials */
/** @typedef {ClientKey & SessionCredentials & {schemaVersion:1, createdAt:string}} SessionRecord */

export class SessionStateError extends Error {
  constructor(code) {
    const messages = {
      IDENTITY_INVALID: 'A valid client conversation identity is required.',
      INPUT_INVALID: 'Invalid state arguments or credentials.',
      STATE_UNSAFE:
        'State ownership, permissions or object identity is unsafe.',
      STATE_CORRUPT: 'The existing state record is invalid.',
      STATE_CONFLICT:
        'Different credentials already exist for this conversation.',
      STATE_IO: 'The state operation could not be completed.',
    };
    super(messages[code]);
    this.name = 'SessionStateError';
    this.code = code;
  }
}

const fail = code => {
  throw new SessionStateError(code);
};

/**
 * @param {{client:string, conversationId?:string}} input
 * @returns {ClientKey}
 */
export function resolveClientKey({client, conversationId}) {
  if (client !== 'omp') {
    fail('IDENTITY_INVALID');
  }
  const id = conversationId;
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) {
    fail('IDENTITY_INVALID');
  }
  return {client, conversationId: id};
}

function exactKeys(value, keys) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === [...keys].sort().join(',')
  );
}

function validCredentials(value) {
  return (
    typeof value.sessionId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
      value.sessionId,
    ) &&
    typeof value.resumeToken === 'string' &&
    /^[A-Za-z0-9_-]{43}$/.test(value.resumeToken)
  );
}

function locate(location) {
  const key = resolveClientKey(location);
  if (
    typeof location.stateDir !== 'string' ||
    !path.isAbsolute(location.stateDir)
  ) {
    fail('INPUT_INVALID');
  }
  const root = path.resolve(location.stateDir);
  const hash = createHash('sha256')
    .update(`${key.client}\0${key.conversationId}`)
    .digest('hex');
  const dirs = [
    root,
    path.join(root, key.client),
    path.join(root, key.client, hash),
  ];
  return {key, dirs, recordPath: path.join(dirs[2], 'record.json')};
}

function sameObject(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function checkPrivate(stats, directory) {
  if (
    stats.isSymbolicLink() ||
    stats.uid !== process.getuid?.() ||
    (stats.mode & 0o7777) !== (directory ? 0o700 : 0o600) ||
    (directory ? !stats.isDirectory() : !stats.isFile())
  ) {
    fail('STATE_UNSAFE');
  }
}

async function statOrMissing(entry) {
  try {
    return await fs.lstat(entry);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function verifyDirectories(entries) {
  for (const {entry, stats, handle} of entries) {
    const current = await statOrMissing(entry);
    if (!current || !sameObject(stats, current)) {
      fail('STATE_UNSAFE');
    }
    checkPrivate(current, true);
    const opened = await handle.stat();
    checkPrivate(opened, true);
    if (!sameObject(stats, opened)) {
      fail('STATE_UNSAFE');
    }
  }
}

async function openDirectories(dirs, entries, create) {
  for (const entry of dirs) {
    await verifyDirectories(entries);
    let stats = await statOrMissing(entry);
    if (!stats && create) {
      try {
        await fs.mkdir(entry, {mode: 0o700, recursive: entries.length === 0});
      } catch (error) {
        if (error.code !== 'EEXIST') {
          throw error;
        }
      }
      stats = await statOrMissing(entry);
    }
    if (!stats) {
      await verifyDirectories(entries);
      return false;
    }
    checkPrivate(stats, true);
    const handle = await fs.open(
      entry,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    entries.push({entry, stats, handle});
    await verifyDirectories(entries);
  }
  return true;
}

async function readRecord(recordPath, key, entries) {
  await verifyDirectories(entries);
  const stats = await statOrMissing(recordPath);
  if (!stats) {
    await verifyDirectories(entries);
    return null;
  }
  if (stats.isDirectory()) {
    fail('STATE_CORRUPT');
  }
  checkPrivate(stats, false);
  const handle = await fs.open(
    recordPath,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const opened = await handle.stat();
    checkPrivate(opened, false);
    if (!sameObject(stats, opened)) {
      fail('STATE_UNSAFE');
    }
    if (opened.size > 8192) {
      fail('STATE_CORRUPT');
    }
    const buffer = Buffer.alloc(8193);
    let size = 0;
    while (size < buffer.length) {
      const {bytesRead} = await handle.read(
        buffer,
        size,
        buffer.length - size,
        null,
      );
      if (!bytesRead) {
        break;
      }
      size += bytesRead;
    }
    await verifyDirectories(entries);
    const current = await statOrMissing(recordPath);
    if (!current || !sameObject(stats, current)) {
      fail('STATE_UNSAFE');
    }
    checkPrivate(current, false);
    if (size > 8192) {
      fail('STATE_CORRUPT');
    }
    let value;
    try {
      value = JSON.parse(buffer.subarray(0, size).toString('utf8'));
    } catch {
      fail('STATE_CORRUPT');
    }
    if (
      !exactKeys(value, [
        'schemaVersion',
        'client',
        'conversationId',
        'sessionId',
        'resumeToken',
        'createdAt',
      ]) ||
      value.schemaVersion !== 1 ||
      value.client !== key.client ||
      value.conversationId !== key.conversationId ||
      !validCredentials(value) ||
      typeof value.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(value.createdAt)) ||
      new Date(value.createdAt).toISOString() !== value.createdAt
    ) {
      fail('STATE_CORRUPT');
    }
    return value;
  } finally {
    await handle.close();
  }
}

async function guarded(operation) {
  const entries = [];
  try {
    try {
      return await operation(entries);
    } finally {
      let closeFailed = false;
      for (const {handle} of entries.reverse()) {
        try {
          await handle.close();
        } catch {
          closeFailed = true;
        }
      }
      if (closeFailed) {
        fail('STATE_IO');
      }
    }
  } catch (error) {
    if (error instanceof SessionStateError) {
      throw error;
    }
    fail(
      ['ELOOP', 'ENOTDIR'].includes(error.code) ? 'STATE_UNSAFE' : 'STATE_IO',
    );
  }
}

/**
 * @param {StateLocation} location
 * @returns {Promise<{status:'missing',path:string,record:null}|{status:'found',path:string,record:SessionRecord}>}
 */
export async function loadState(location) {
  const {key, dirs, recordPath} = locate(location);
  return await guarded(async entries => {
    const complete = await openDirectories(dirs, entries, false);
    const record = complete ? await readRecord(recordPath, key, entries) : null;
    return record
      ? {status: 'found', path: recordPath, record}
      : {status: 'missing', path: recordPath, record: null};
  });
}

function existingResult(record, credentials, recordPath) {
  if (
    record.sessionId !== credentials.sessionId ||
    record.resumeToken !== credentials.resumeToken
  ) {
    fail('STATE_CONFLICT');
  }
  return {status: 'unchanged', path: recordPath, sessionId: record.sessionId};
}

/**
 * @param {StateLocation} location
 * @param {SessionCredentials} credentials
 * @returns {Promise<{status:'saved'|'unchanged',path:string,sessionId:string}>}
 */
export async function saveState(location, credentials) {
  const {key, dirs, recordPath} = locate(location);
  if (
    !exactKeys(credentials, ['sessionId', 'resumeToken']) ||
    !validCredentials(credentials)
  ) {
    fail('INPUT_INVALID');
  }
  return await guarded(async entries => {
    await openDirectories(dirs, entries, true);
    const existing = await readRecord(recordPath, key, entries);
    if (existing) {
      return existingResult(existing, credentials, recordPath);
    }
    const tempPath = path.join(dirs[2], `.record-${randomUUID()}.tmp`);
    const handle = await fs.open(
      tempPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    const tempStats = await handle.stat();
    try {
      checkPrivate(tempStats, false);
      await handle.writeFile(
        JSON.stringify({
          schemaVersion: 1,
          ...key,
          ...credentials,
          createdAt: new Date().toISOString(),
        }) + '\n',
      );
      await handle.sync();
      await verifyDirectories(entries);
      const current = await statOrMissing(tempPath);
      if (!current || !sameObject(current, tempStats)) {
        fail('STATE_UNSAFE');
      }
      checkPrivate(current, false);
      try {
        await fs.link(tempPath, recordPath);
      } catch (error) {
        if (error.code !== 'EEXIST') {
          throw error;
        }
        const winner = await readRecord(recordPath, key, entries);
        if (!winner) {
          fail('STATE_UNSAFE');
        }
        return existingResult(winner, credentials, recordPath);
      }
      await verifyDirectories(entries);
      const published = await statOrMissing(recordPath);
      if (!published || !sameObject(tempStats, published)) {
        fail('STATE_UNSAFE');
      }
      checkPrivate(published, false);
      return {
        status: 'saved',
        path: recordPath,
        sessionId: credentials.sessionId,
      };
    } finally {
      await handle.close();
      await verifyDirectories(entries);
      const current = await statOrMissing(tempPath);
      if (!current || !sameObject(current, tempStats)) {
        fail('STATE_UNSAFE');
      }
      await fs.unlink(tempPath);
      await entries[2].handle.sync();
    }
  });
}

export function defaultStateDirectory() {
  return path.join(
    os.homedir(),
    '.local/share/agentic-browser-omp/client-sessions',
  );
}
