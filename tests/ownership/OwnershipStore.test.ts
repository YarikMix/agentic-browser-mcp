/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {describe, it} from 'node:test';

import sinon from 'sinon';

import {OwnershipStore} from '../../src/ownership/OwnershipStore.js';
import type {TabRecord} from '../../src/ownership/types.js';
import {createTempDir} from '../utils.js';

import {hash, tabPath} from './utils.js';

const tab = {browserId: 'browser/../one', targetId: 'target/../../two'};
const record: TabRecord = {
  version: 1,
  ...tab,
  ownerSessionId: 'session',
  revision: 'c87a37c8-c139-4972-8262-3ddcc151d516',
  createdAt: 1,
  updatedAt: 2,
};

describe('OwnershipStore', () => {
  it('rejects relative paths and the filesystem root before creating directories', async () => {
    const mkdir = sinon.stub(fs, 'mkdir').rejects(new Error('unexpected I/O'));
    await assert.rejects(new OwnershipStore('relative').readTab(tab), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
    await assert.rejects(new OwnershipStore('/').readTab(tab), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
    sinon.assert.notCalled(mkdir);
  });

  it('rejects a managed root symlink even with a trailing dot component', async () => {
    using dir = createTempDir();
    using outside = createTempDir();
    const root = path.join(dir.path, 'store');
    await fs.symlink(outside.path, root);
    await assert.rejects(new OwnershipStore(`${root}/.`).readTab(tab), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
    assert.deepEqual(await fs.readdir(outside.path), []);
  });

  it('initializes lazily and round-trips private tab/session files with hashed paths', async () => {
    using dir = createTempDir();
    const root = path.join(dir.path, 'store');
    const store = new OwnershipStore(root);
    assert.deepEqual(await fs.readdir(dir.path), []);
    assert.equal(await store.readTab(tab), undefined);
    await store.writeTab(record);
    assert.deepEqual(await store.readTab(tab), record);
    const recordPath = tabPath(root, tab);
    assert.equal((await fs.stat(recordPath)).mode & 0o777, 0o600);
    for (const location of [
      root,
      path.join(root, 'tabs'),
      path.dirname(recordPath),
    ]) {
      assert.equal((await fs.stat(location)).mode & 0o777, 0o700);
    }
    const session = {
      version: 1,
      sessionId: 'session',
      resumeTokenHash: hash('secret'),
      createdAt: 1,
    };
    assert.equal(await store.readSession(session.resumeTokenHash), undefined);
    await store.writeSession({...session, version: 1});
    assert.deepEqual(await store.readSession(session.resumeTokenHash), session);
    assert.equal(
      (
        await fs.stat(
          path.join(root, 'sessions', `${session.resumeTokenHash}.json`),
        )
      ).mode & 0o777,
      0o600,
    );
    await store.deleteSession(session.resumeTokenHash);
    await store.deleteSession(session.resumeTokenHash);
    assert.equal(await store.readSession(session.resumeTokenHash), undefined);
    await store.deleteTab(tab);
    await store.deleteTab(tab);
    assert.equal(await store.readTab(tab), undefined);
  });

  it('lists only the selected browser and ignores interrupted temporary writes', async () => {
    using dir = createTempDir();
    const store = new OwnershipStore(dir.path);
    await store.writeTab(record);
    await store.writeTab({...record, browserId: 'another-browser'});
    await fs.writeFile(`${tabPath(dir.path, tab)}.abandoned.tmp`, '{');
    assert.deepEqual(await store.listTabs(tab.browserId), [record]);
    assert.deepEqual(await store.listTabs('missing-browser'), []);
  });

  it('ignores a temporary file renamed after readdir before its first lstat', async () => {
    using dir = createTempDir();
    const store = new OwnershipStore(dir.path);
    await store.writeTab(record);
    const recordPath = await fs.realpath(tabPath(dir.path, tab));
    const temporaryPath = `${recordPath}.pending.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify(record));
    const lstat = fs.lstat;
    sinon
      .stub(fs, 'lstat')
      .callThrough()
      .withArgs(temporaryPath)
      .callsFake(async () => {
        await fs.rename(temporaryPath, recordPath);
        return await lstat(temporaryPath);
      });

    assert.deepEqual(await store.listTabs(tab.browserId), [record]);
    await assert.rejects(fs.stat(temporaryPath), {code: 'ENOENT'});
    assert.deepEqual(await store.readTab(tab), record);
  });

  it('ignores a record deleted after readdir before its first lstat', async () => {
    using dir = createTempDir();
    const store = new OwnershipStore(dir.path);
    const remaining = {...record, targetId: 'remaining-target'};
    await store.writeTab(record);
    await store.writeTab(remaining);
    const recordPath = await fs.realpath(tabPath(dir.path, tab));
    const lstat = fs.lstat;
    sinon
      .stub(fs, 'lstat')
      .callThrough()
      .withArgs(recordPath)
      .callThrough()
      .onFirstCall()
      .callsFake(async () => {
        await fs.unlink(recordPath);
        return await lstat(recordPath);
      });

    assert.deepEqual(await store.listTabs(tab.browserId), [remaining]);
    assert.equal(await store.readTab(tab), undefined);
  });

  it('rejects per-entry lstat errors other than ENOENT', async () => {
    using dir = createTempDir();
    const store = new OwnershipStore(dir.path);
    await store.writeTab(record);
    const recordPath = await fs.realpath(tabPath(dir.path, tab));
    sinon
      .stub(fs, 'lstat')
      .callThrough()
      .withArgs(recordPath)
      .rejects(Object.assign(new Error('denied'), {code: 'EACCES'}));
    await assert.rejects(store.listTabs(tab.browserId), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
  });

  for (const suffix of ['', '.pending.tmp']) {
    it(`rejects existing symlinks when listing ${suffix ? 'temporary files' : 'records'}`, async () => {
      using dir = createTempDir();
      using outside = createTempDir();
      const store = new OwnershipStore(dir.path);
      await store.writeTab(record);
      const location = `${tabPath(dir.path, tab)}${suffix}`;
      if (!suffix) {
        await fs.unlink(location);
      }
      await fs.symlink(outside.path, location);
      await assert.rejects(store.listTabs(tab.browserId), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
    });
  }

  it('preserves the previous JSON when an atomic rename fails and cleans the temporary file', async () => {
    using dir = createTempDir();
    const store = new OwnershipStore(dir.path);
    await store.writeTab(record);
    sinon
      .stub(fs, 'rename')
      .rejects(Object.assign(new Error('disk failure'), {code: 'EIO'}));
    await assert.rejects(store.writeTab({...record, revision: randomUUID()}), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
    assert.deepEqual(await store.readTab(tab), record);
    assert.deepEqual(await fs.readdir(path.dirname(tabPath(dir.path, tab))), [
      path.basename(tabPath(dir.path, tab)),
    ]);
  });

  for (const contents of [
    '{',
    '{}',
    JSON.stringify({...record, version: 2}),
    JSON.stringify({...record, targetId: 'different'}),
    JSON.stringify({...record, updatedAt: null}),
    JSON.stringify({
      ...record,
      transfer: {tokenHash: 'plain-secret', expiresAt: 2},
    }),
    JSON.stringify({...record, url: 'https://private.example'}),
  ]) {
    it(`fails closed for malformed or mismatched tab record ${contents.slice(0, 24)}`, async () => {
      using dir = createTempDir();
      const store = new OwnershipStore(dir.path);
      await store.writeTab(record);
      await fs.writeFile(tabPath(dir.path, tab), contents);
      await assert.rejects(store.readTab(tab), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
      await assert.rejects(store.listTabs(tab.browserId), {
        code: 'OWNERSHIP_STORE_UNAVAILABLE',
      });
    });
  }

  it('validates session schema and hash/path identity', async () => {
    using dir = createTempDir();
    const store = new OwnershipStore(dir.path);
    const tokenHash = hash('secret');
    await store.writeSession({
      version: 1,
      sessionId: 'session',
      resumeTokenHash: tokenHash,
      createdAt: 1,
    });
    const location = path.join(dir.path, 'sessions', `${tokenHash}.json`);
    await fs.writeFile(
      location,
      JSON.stringify({
        version: 1,
        sessionId: 'session',
        resumeTokenHash: hash('different'),
        createdAt: 1,
      }),
    );
    await assert.rejects(store.readSession(tokenHash), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
    await assert.rejects(store.readSession('../../escape'), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
  });

  for (const component of [
    'root',
    'tabs',
    'browser',
    'tab',
    'sessions',
    'session',
  ]) {
    it(`rejects a symlink at managed ${component}`, async () => {
      using dir = createTempDir();
      using outside = createTempDir();
      const root = path.join(dir.path, 'store');
      const store = new OwnershipStore(root);
      await store.writeTab(record);
      const tokenHash = hash('secret');
      await store.writeSession({
        version: 1,
        sessionId: 'session',
        resumeTokenHash: tokenHash,
        createdAt: 1,
      });
      const components: Record<string, string> = {
        root,
        tabs: path.join(root, 'tabs'),
        browser: path.dirname(tabPath(root, tab)),
        tab: tabPath(root, tab),
        sessions: path.join(root, 'sessions'),
        session: path.join(root, 'sessions', `${tokenHash}.json`),
      };
      const location = components[component];
      await fs.rm(location, {recursive: true, force: true});
      await fs.symlink(outside.path, location);
      const read = component.startsWith('session')
        ? store.readSession(tokenHash)
        : store.readTab(tab);
      await assert.rejects(read, {code: 'OWNERSHIP_STORE_UNAVAILABLE'});
      assert.deepEqual(await fs.readdir(outside.path), []);
    });
  }

  it('does not translate permission/read errors into missing records', async () => {
    using dir = createTempDir();
    const store = new OwnershipStore(dir.path);
    await store.writeTab(record);
    sinon
      .stub(fs, 'open')
      .rejects(Object.assign(new Error('denied'), {code: 'EACCES'}));
    await assert.rejects(store.readTab(tab), {
      code: 'OWNERSHIP_STORE_UNAVAILABLE',
    });
  });

  it('keeps independent browser/target pairs distinct and preserves fresh caller revisions after recreation', async () => {
    using dir = createTempDir();
    const store = new OwnershipStore(dir.path);
    const a: TabRecord = {...record, browserId: 'a,b', targetId: 'c'};
    const b: TabRecord = {...record, browserId: 'a', targetId: 'b,c'};
    await store.writeTab(a);
    await store.writeTab(b);
    await store.deleteTab(a);
    const recreated = {...a, revision: randomUUID()};
    await store.writeTab(recreated);
    assert.deepEqual(await store.readTab(a), recreated);
    assert.deepEqual(await store.readTab(b), b);
    assert.notEqual(recreated.revision, a.revision);
  });
});
