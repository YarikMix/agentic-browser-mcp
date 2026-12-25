/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {
  defaultStateDirectory,
  loadState,
  resolveClientKey,
  saveState,
  type StateLocation,
} from '../../src/ownership/session-state.mjs';
import {createTempDir} from '../utils.js';

const posix = {
  skip:
    process.platform === 'win32'
      ? 'Requires POSIX owner and private mode semantics'
      : false,
};

const credentials = {
  sessionId: '11111111-1111-4111-8111-111111111111',
  resumeToken: 'A'.repeat(43),
};

describe('private client session state', () => {
  it(
    'round-trips one identity without persisting page IDs',
    posix,
    async () => {
      using dir = createTempDir('client-state-');
      const fixture = dir.path;
      const location: StateLocation = {
        client: 'omp',
        conversationId: 'fork_2',
        stateDir: path.join(fixture, 'state'),
      };
      assert.equal((await loadState(location)).status, 'missing');
      assert.equal((await saveState(location, credentials)).status, 'saved');
      const loaded = await loadState(location);
      assert.equal(loaded.status, 'found');
      assert.equal(loaded.record?.sessionId, credentials.sessionId);
      assert.equal(loaded.record?.resumeToken, credentials.resumeToken);
      assert.equal(loaded.record?.schemaVersion, 1);
      assert.equal('pageId' in (loaded.record ?? {}), false);
      assert.equal(
        new Date(loaded.record?.createdAt ?? '').toISOString(),
        loaded.record?.createdAt,
      );
      assert.equal(
        (await saveState(location, credentials)).status,
        'unchanged',
      );
      for (const entry of [
        location.stateDir,
        path.join(location.stateDir, 'omp'),
        path.dirname(loaded.path),
      ]) {
        assert.equal((await fs.lstat(entry)).mode & 0o7777, 0o700);
      }
      assert.equal((await fs.lstat(loaded.path)).mode & 0o7777, 0o600);
    },
  );

  it('rejects other namespaces and never falls back to the environment', () => {
    for (const client of ['codex', 'claude-code', '', 'unknown']) {
      assert.throws(
        () => resolveClientKey({client, conversationId: 'fixture-root'}),
        {code: 'IDENTITY_INVALID'},
      );
    }
    assert.deepEqual(
      resolveClientKey({client: 'omp', conversationId: 'fixture-root'}),
      {client: 'omp', conversationId: 'fixture-root'},
    );
    const previous = process.env.PI_SESSION_ID;
    process.env.PI_SESSION_ID = 'inherited-parent';
    try {
      for (const conversationId of [
        undefined,
        '',
        '${PI_SESSION_ID}',
        '../root',
      ]) {
        assert.throws(() => resolveClientKey({client: 'omp', conversationId}), {
          code: 'IDENTITY_INVALID',
        });
      }
    } finally {
      if (previous === undefined) {
        delete process.env.PI_SESSION_ID;
      } else {
        process.env.PI_SESSION_ID = previous;
      }
    }
  });

  it(
    'starts a new identity without reading or importing the old private root',
    posix,
    async () => {
      using home = createTempDir('omp-home-');
      sinon.stub(os, 'homedir').returns(home.path);
      const oldRoot = path.join(
        home.path,
        '.local/share/chrome-devtools-mcp/client-sessions',
      );
      const oldDirectory = path.join(
        oldRoot,
        'omp',
        createHash('sha256').update('omp\0fixture-root').digest('hex'),
      );
      await fs.mkdir(oldDirectory, {recursive: true, mode: 0o700});
      const oldFile = path.join(oldDirectory, 'record.json');
      const bytes =
        JSON.stringify({
          schemaVersion: 1,
          client: 'omp',
          conversationId: 'fixture-root',
          ...credentials,
          createdAt: '2026-12-25T00:00:00.000Z',
        }) + '\n';
      await fs.writeFile(oldFile, bytes, {mode: 0o600});
      const location: StateLocation = {
        client: 'omp',
        conversationId: 'fixture-root',
        stateDir: defaultStateDirectory(),
      };
      const reads = sinon.spy(fs, 'readFile');
      assert.equal((await loadState(location)).status, 'missing');
      const fresh = {
        ...credentials,
        sessionId: '22222222-2222-4222-8222-222222222222',
      };
      const saved = await saveState(location, fresh);
      assert.ok(
        saved.path.startsWith(
          path.join(
            home.path,
            '.local/share/agentic-browser-omp/client-sessions',
          ) + path.sep,
        ),
      );
      assert.equal(
        (await loadState(location)).record?.sessionId,
        fresh.sessionId,
      );
      assert.equal(
        reads.getCalls().some(call => String(call.args[0]).startsWith(oldRoot)),
        false,
      );
      reads.restore();
      assert.equal(await fs.readFile(oldFile, 'utf8'), bytes);
    },
  );

  it('separates OMP dialogs in one state root', posix, async () => {
    using dir = createTempDir('client-state-');
    const fixture = dir.path;
    const location: StateLocation = {
      client: 'omp',
      conversationId: 'fork_2',
      stateDir: path.join(fixture, 'state'),
    };
    const locations: StateLocation[] = [
      location,
      {...location, conversationId: 'other'},
    ];
    const paths = new Set<string>();
    for (const entry of locations) {
      const saved = await saveState(entry, credentials);
      paths.add(saved.path);
      const loaded = await loadState(entry);
      assert.equal(loaded.record?.client, entry.client);
      assert.equal(loaded.record?.conversationId, entry.conversationId);
    }
    assert.equal(paths.size, 2);
  });

  it('rejects unsafe managed entries', posix, async () => {
    using dir = createTempDir('client-state-');
    const fixture = dir.path;
    const location: StateLocation = {
      client: 'omp',
      conversationId: 'fork_2',
      stateDir: path.join(fixture, 'state'),
    };
    const saved = await saveState(location, credentials);
    const bytes = await fs.readFile(saved.path);
    const entries = [
      location.stateDir,
      path.join(location.stateDir, 'omp'),
      path.dirname(saved.path),
      saved.path,
    ];
    for (const entry of entries) {
      const moved = `${entry}-original`;
      await fs.rename(entry, moved);
      await fs.symlink(moved, entry);
      await assert.rejects(loadState(location), {code: 'STATE_UNSAFE'});
      await assert.rejects(saveState(location, credentials), {
        code: 'STATE_UNSAFE',
      });
      await fs.unlink(entry);
      await fs.rename(moved, entry);
      const mode = (await fs.lstat(entry)).mode & 0o7777;
      await fs.chmod(entry, mode | 0o040);
      await assert.rejects(loadState(location), {code: 'STATE_UNSAFE'});
      await assert.rejects(saveState(location, credentials), {
        code: 'STATE_UNSAFE',
      });
      await fs.chmod(entry, mode);
      assert.deepEqual(await fs.readFile(saved.path), bytes);
    }
    const original = fs.lstat.bind(fs);
    const stub = sinon.stub(fs, 'lstat');
    for (const entry of entries) {
      stub.callsFake(async (...args: Parameters<typeof fs.lstat>) => {
        const stats = await original(...args);
        if (args[0] === entry) {
          Object.defineProperty(stats, 'uid', {value: Number(stats.uid) + 1});
        }
        return stats;
      });
      await assert.rejects(loadState(location), {code: 'STATE_UNSAFE'});
      await assert.rejects(saveState(location, credentials), {
        code: 'STATE_UNSAFE',
      });
    }
  });

  it('rejects corrupt state without modifying bytes', posix, async () => {
    using dir = createTempDir('client-state-');
    const fixture = dir.path;
    const location: StateLocation = {
      client: 'omp',
      conversationId: 'fork_2',
      stateDir: path.join(fixture, 'state'),
    };
    const saved = await saveState(location, credentials);
    const valid = JSON.parse(await fs.readFile(saved.path, 'utf8'));
    for (const bytes of [
      '{',
      JSON.stringify({...valid, schemaVersion: 2}),
      JSON.stringify({...valid, conversationId: 'other'}),
      ' '.repeat(8193),
      JSON.stringify({...valid, pageId: 7}),
      JSON.stringify({...valid, createdAt: 'yesterday'}),
    ]) {
      await fs.writeFile(saved.path, bytes);
      await assert.rejects(loadState(location), {code: 'STATE_CORRUPT'});
      await assert.rejects(saveState(location, credentials), {
        code: 'STATE_CORRUPT',
      });
      assert.equal(await fs.readFile(saved.path, 'utf8'), bytes);
    }
    await fs.unlink(saved.path);
    await fs.mkdir(saved.path, {mode: 0o700});
    await assert.rejects(loadState(location), {code: 'STATE_CORRUPT'});
    assert.deepEqual(await fs.readdir(saved.path), []);
  });

  it('preserves a conflicting identity', posix, async () => {
    using dir = createTempDir('client-state-');
    const fixture = dir.path;
    const location: StateLocation = {
      client: 'omp',
      conversationId: 'fork_2',
      stateDir: path.join(fixture, 'state'),
    };
    const saved = await saveState(location, credentials);
    const before = await fs.readFile(saved.path);
    await assert.rejects(
      saveState(location, {...credentials, resumeToken: 'B'.repeat(43)}),
      {code: 'STATE_CONFLICT'},
    );
    assert.deepEqual(await fs.readFile(saved.path), before);
    assert.deepEqual(await fs.readdir(path.dirname(saved.path)), [
      'record.json',
    ]);
  });

  it('does not create state during load', posix, async () => {
    using dir = createTempDir('client-state-');
    const fixture = dir.path;
    const location: StateLocation = {
      client: 'omp',
      conversationId: 'fork_2',
      stateDir: path.join(fixture, 'state'),
    };
    assert.deepEqual(await fs.readdir(fixture), []);
    assert.equal((await loadState(location)).status, 'missing');
    assert.deepEqual(await fs.readdir(fixture), []);
    await fs.mkdir(location.stateDir, {mode: 0o700});
    assert.equal((await loadState(location)).status, 'missing');
    assert.deepEqual(await fs.readdir(location.stateDir), []);
  });

  it('reports denied publication without success', posix, async () => {
    using dir = createTempDir('client-state-');
    const fixture = dir.path;
    const location: StateLocation = {
      client: 'omp',
      conversationId: 'fork_2',
      stateDir: path.join(fixture, 'state'),
    };
    const saved = await saveState(location, credentials);
    await fs.unlink(saved.path);
    const before = await fs.readdir(path.dirname(saved.path));
    const denied = Object.assign(new Error('denied'), {code: 'EACCES'});
    sinon.stub(fs, 'link').rejects(denied);
    await assert.rejects(saveState(location, credentials), {code: 'STATE_IO'});
    assert.deepEqual(await fs.readdir(path.dirname(saved.path)), before);
    assert.equal((await loadState(location)).status, 'missing');
  });

  it('detects directory replacement before publication', posix, async () => {
    using dir = createTempDir('client-state-');
    const fixture = dir.path;
    const location: StateLocation = {
      client: 'omp',
      conversationId: 'fork_2',
      stateDir: path.join(fixture, 'state'),
    };
    const recordPath = (await saveState(location, credentials)).path;
    await fs.unlink(recordPath);
    const open = fs.open.bind(fs);
    const moved = path.join(fixture, 'moved');
    sinon
      .stub(fs, 'open')
      .callsFake(async (...args: Parameters<typeof fs.open>) => {
        const handle = await open(...args);
        if (String(args[0]).endsWith('.tmp')) {
          const sync = handle.sync.bind(handle);
          sinon.stub(handle, 'sync').callsFake(async () => {
            await sync();
            await fs.rename(location.stateDir, moved);
            await fs.mkdir(path.dirname(recordPath), {
              recursive: true,
              mode: 0o700,
            });
          });
        }
        return handle;
      });
    const publication = sinon.spy(fs, 'link');
    await assert.rejects(saveState(location, credentials), {
      code: 'STATE_UNSAFE',
    });
    sinon.assert.notCalled(publication);
    assert.deepEqual(await fs.readdir(path.dirname(recordPath)), []);
  });

  it(
    'rejects a different object opened after the file check',
    posix,
    async () => {
      using dir = createTempDir('client-state-');
      const fixture = dir.path;
      const location: StateLocation = {
        client: 'omp',
        conversationId: 'fork_2',
        stateDir: path.join(fixture, 'state'),
      };
      const saved = await saveState(location, credentials);
      const bytes = await fs.readFile(saved.path);
      const open = fs.open.bind(fs);
      sinon
        .stub(fs, 'open')
        .callsFake(async (...args: Parameters<typeof fs.open>) => {
          if (args[0] === saved.path) {
            await fs.rename(saved.path, `${saved.path}.original`);
            await fs.writeFile(saved.path, bytes, {mode: 0o600});
          }
          return await open(...args);
        });
      await assert.rejects(loadState(location), {code: 'STATE_UNSAFE'});
      assert.deepEqual(await fs.readFile(saved.path), bytes);
    },
  );

  it(
    'does not report missing after a checked parent is replaced',
    posix,
    async () => {
      using dir = createTempDir('client-state-');
      const location: StateLocation = {
        client: 'omp',
        conversationId: 'fork_2',
        stateDir: path.join(dir.path, 'state'),
      };
      await fs.mkdir(location.stateDir, {mode: 0o700});
      const lstat = fs.lstat.bind(fs);
      sinon
        .stub(fs, 'lstat')
        .callsFake(async (...args: Parameters<typeof fs.lstat>) => {
          if (args[0] === path.join(location.stateDir, 'omp')) {
            await fs.rename(location.stateDir, path.join(dir.path, 'moved'));
            await fs.mkdir(location.stateDir, {mode: 0o700});
          }
          return await lstat(...args);
        });
      await assert.rejects(loadState(location), {code: 'STATE_UNSAFE'});
      assert.deepEqual(await fs.readdir(location.stateDir), []);
    },
  );

  it(
    'reports directory close failures through the public IO error',
    posix,
    async () => {
      using dir = createTempDir('client-state-');
      const location: StateLocation = {
        client: 'omp',
        conversationId: 'fork_2',
        stateDir: path.join(dir.path, 'state'),
      };
      await fs.mkdir(location.stateDir, {mode: 0o700});
      const open = fs.open.bind(fs);
      sinon
        .stub(fs, 'open')
        .callsFake(async (...args: Parameters<typeof fs.open>) => {
          const handle = await open(...args);
          const close = handle.close.bind(handle);
          sinon.stub(handle, 'close').callsFake(async () => {
            await close();
            throw Object.assign(new Error('close failed'), {code: 'EIO'});
          });
          return handle;
        });
      await assert.rejects(loadState(location), {code: 'STATE_IO'});
    },
  );

  it('rejects invalid identities, locations and credentials before writing', async () => {
    using dir = createTempDir('client-state-');
    const fixture = dir.path;
    const location: StateLocation = {
      client: 'omp',
      conversationId: 'fork_2',
      stateDir: path.join(fixture, 'state'),
    };
    for (const conversationId of ['', '../escape', 'x'.repeat(129), 'a b']) {
      assert.throws(() => resolveClientKey({client: 'omp', conversationId}), {
        code: 'IDENTITY_INVALID',
      });
    }
    for (const client of ['codex', 'claude-code']) {
      await assert.rejects(
        saveState(
          {...location, client: client as StateLocation['client']},
          credentials,
        ),
        {code: 'IDENTITY_INVALID'},
      );
    }
    await assert.rejects(
      saveState({...location, stateDir: 'relative'}, credentials),
      {code: 'INPUT_INVALID'},
    );
    for (const value of [
      {...credentials, sessionId: 'invalid'},
      {...credentials, resumeToken: 'short'},
      {...credentials, pageId: 7},
    ]) {
      await assert.rejects(saveState(location, value), {code: 'INPUT_INVALID'});
    }
    assert.deepEqual(await fs.readdir(fixture), []);
  });

  it('rejects trailing line terminators in identities and credentials', async () => {
    using dir = createTempDir('client-state-');
    const location: StateLocation = {
      client: 'omp',
      conversationId: 'fork_2',
      stateDir: path.join(dir.path, 'state'),
    };
    for (const suffix of [
      '\n',
      '\r',
      '\r\n',
      String.fromCharCode(0x2028),
      String.fromCharCode(0x2029),
    ]) {
      assert.throws(
        () =>
          resolveClientKey({
            client: 'omp',
            conversationId: `fork_2${suffix}`,
          }),
        {code: 'IDENTITY_INVALID'},
      );
      for (const value of [
        {...credentials, sessionId: credentials.sessionId + suffix},
        {...credentials, resumeToken: credentials.resumeToken + suffix},
      ]) {
        await assert.rejects(saveState(location, value), {
          code: 'INPUT_INVALID',
        });
      }
    }
    assert.deepEqual(await fs.readdir(dir.path), []);
  });
});
