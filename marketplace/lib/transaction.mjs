/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';

async function privateEntry(file, directory) {
  const info = await fs.lstat(file);
  if (
    info.isSymbolicLink() ||
    (directory ? !info.isDirectory() : !info.isFile()) ||
    info.mode & 0o077 || (!directory && info.nlink !== 1) ||
    (process.getuid && info.uid !== process.getuid())
  )
    {throw new Error('Unsafe private transaction path');}
  return info;
}

export async function checkPrivateState(stateDir) {
  await privateEntry(stateDir, true);
  const marker = path.join(stateDir, '.release-store.json');
  await privateEntry(marker, false);
  if (
    (await fs.readFile(marker, 'utf8')) !==
    '{"format":"agentic-browser-omp-release-store","version":1}\n'
  )
    {throw new Error('Foreign release state');}
  for (const name of ['releases', '.records', '.staging', '.publications'])
    {await privateEntry(path.join(stateDir, name), true);}
}

async function syncPath(file, directory = false) {
  if (directory && !(await fs.lstat(file)).isDirectory())
    {throw new Error('Expected sync directory');}
  const handle = await fs.open(file, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** @param {string} stateDir */
export async function acquireUpdateLock(stateDir) {
  await checkPrivateState(stateDir);
  const file = path.join(stateDir, 'update.lock');
  let handle;
  try {
    handle = await fs.open(file, 'wx', 0o600);
  } catch {
    throw new Error(
      'Update lock занят или повреждён. После подтверждённого завершения прежнего updater проверьте незавершённую публикацию и вручную удалите только update.lock.',
    );
  }
  const identity = await handle.stat();
  try {
    await handle.writeFile(
      JSON.stringify({schemaVersion: 1, pid: process.pid}) + '\n',
    );
    await handle.sync();
    await syncPath(stateDir, true);
  } catch (error) {
    await handle.close();
    await fs.rm(file, {force: true});
    throw error;
  }
  await handle.close();
  let released = false;
  return {
    async release() {
      if (released) {return;}
      const current = await fs.lstat(file);
      if (
        !current.isFile() ||
        current.isSymbolicLink() ||
        current.ino !== identity.ino ||
        current.dev !== identity.dev
      )
        {throw new Error('Update lock ownership changed');}
      await fs.unlink(file);
      await syncPath(stateDir, true);
      released = true;
    },
  };
}
