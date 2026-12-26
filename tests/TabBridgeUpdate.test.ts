// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {
  InstalledTabBridgeState,
  type BridgeUpdateAttempt,
} from '../src/agentChrome/bridge-state.mjs';
import {FileLocks} from '../src/ownership/FileLocks.js';
import {TabBridgeLease, TabBridgeUpdate} from '../src/TabBridgeUpdate.js';
import {TabSwitchBridge} from '../src/TabSwitchBridge.js';
import {
  BrowserConnection,
  CdpBrowser,
  CdpExtension,
  type ConnectionTransport,
} from '../src/third_party/browser.js';

import {
  createMockPuppeteerBrowser,
  createMockPuppeteerConnection,
} from './mocks.js';
import {createTempDir} from './utils.js';

const id = 'bfgpgdnbokiknlpbanikkdicainnhmja';
const verifiedPath = '/isolated/tab-switch/' + 'a'.repeat(64);
const endpoint =
  'ws://127.0.0.1:9333/devtools/browser/12345678-1234-4123-8123-123456789abc';

function updateFixture() {
  const state = sinon.createStubInstance(InstalledTabBridgeState);
  state.enabled.resolves(true);
  state.resolve.resolves(verifiedPath);
  state.assertCurrent.resolves();
  state.verified.resolves(false);
  state.legacyProcesses.resolves(false);
  let pending = false;
  const attempt: BridgeUpdateAttempt = {
    version: 1,
    attemptId: '00000000-0000-4000-8000-000000000001',
    releaseId: 'release-' + 'b'.repeat(64),
    payloadHash: 'a'.repeat(64),
    phase: 'pending',
  };
  state.pending.callsFake(async () => pending);
  state.pendingAttempt.callsFake(async () => (pending ? attempt : undefined));
  const fence = async () => {
    pending = true;
    return attempt;
  };
  state.fence.callsFake(fence);
  state.complete.callsFake(async () => {
    pending = false;
  });
  const locks = sinon.createStubInstance(FileLocks);
  const release = sinon.stub().resolves();
  locks.tryAcquire.resolves({release});
  const connection = createMockPuppeteerConnection();
  const browser = createMockPuppeteerBrowser(connection);
  browser.wsEndpoint.returns(endpoint);
  const extension = sinon.createStubInstance(CdpExtension);
  const metadata = {
    id,
    name: 'Agentic Browser Tab Switch',
    version: '1.2',
    path: verifiedPath,
    enabled: true,
  };
  sinon.stub(extension, 'id').get(() => id);
  sinon.stub(extension, 'version').get(() => metadata.version);
  sinon.stub(extension, 'path').get(() => metadata.path);
  sinon.stub(extension, 'enabled').get(() => metadata.enabled);
  sinon.stub(extension, 'name').get(() => 'Agentic Browser Tab Switch');
  const inventory = connection.send.withArgs('Extensions.getExtensions');
  inventory.onFirstCall().resolves({extensions: []});
  inventory.onSecondCall().resolves({extensions: []});
  inventory.callsFake(async () => ({extensions: [{...metadata}]}));
  const load = browser.installExtension.resolves(extension);
  connection.send.withArgs('Target.getTargets').resolves({targetInfos: []});
  const bridge = sinon.createStubInstance(TabSwitchBridge);
  bridge.withObservation.callsFake(async (_signal, action) => await action());
  const probe = sinon.stub().resolves({status: 'ready', endpoint});
  const disconnect = sinon.stub().resolves();
  const connect = sinon.stub().resolves({browser, disconnect});
  const make = (locking: Pick<FileLocks, 'tryAcquire'> = locks) =>
    new TabBridgeUpdate({
      state,
      locks: locking,
      probe,
      connect,
      bridge: () => bridge,
    });
  const signal = new AbortController().signal;
  return {
    state,
    attempt,
    fence,
    inventory,
    locks,
    release,
    browser,
    extension,
    metadata,
    load,
    connection,
    bridge,
    probe,
    disconnect,
    connect,
    make,
    run: () => make().sync(signal),
    apply: async () => {
      const lease = new TabBridgeLease({release});
      try {
        return await make().syncUnderLease(signal, lease);
      } finally {
        await lease.release();
      }
    },
    signal,
  };
}

describe('TabBridgeUpdate', () => {
  it('installs only the verified path and proves the hidden hello before success', async () => {
    const f = updateFixture();
    assert.equal((await f.run()).status, 'installed');
    sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
    sinon.assert.calledOnce(f.state.fence);
    sinon.assert.callOrder(
      f.state.fence,
      f.load,
      f.bridge.withObservation,
      f.disconnect,
      f.release,
      f.state.complete,
    );
  });

  for (const refusal of [
    'foreign listener',
    'disabled bridge',
    'stale actor',
    'newer version',
    'altered payload',
    'busy control',
    'unknown version',
    'unsupported inventory',
  ]) {
    it(`refuses ${refusal} without loading`, async () => {
      const f = updateFixture();
      if (refusal === 'foreign listener') {
        f.probe.resolves({status: 'blocked'});
      }
      if (refusal === 'unsupported inventory') {
        f.inventory.rejects(new Error('private unsupported protocol'));
      }
      if (refusal === 'stale actor') {
        f.state.assertCurrent.rejects(new Error('stale'));
      }
      if (refusal === 'altered payload') {
        f.state.resolve.rejects(new Error('altered'));
      }
      if (refusal === 'disabled bridge') {
        f.metadata.enabled = false;
        f.inventory.onFirstCall().resolves({extensions: [f.metadata]});
      }
      if (refusal === 'newer version' || refusal === 'unknown version') {
        f.metadata.version = refusal === 'newer version' ? '1.3' : '0.9';
        f.inventory.onFirstCall().resolves({extensions: [f.metadata]});
      }
      if (refusal === 'busy control') {
        f.connection.send.withArgs('Target.getTargets').resolves({
          targetInfos: [
            {
              targetId: 'old-control',
              type: 'other',
              url: `chrome-extension://${id}/control.html`,
              title: '',
              attached: true,
              canAccessOpener: false,
            },
          ],
        });
      }
      const result = await f.run();
      assert.equal(result.status, 'blocked');
      sinon.assert.notCalled(f.load);
    });
  }

  for (const reason of ['closed', 'legacy process']) {
    it(`defers ${reason} without loading`, async () => {
      const f = updateFixture();
      if (reason === 'closed') {
        f.probe.resolves({status: 'closed'});
      } else {
        f.state.legacyProcesses.resolves(true);
      }
      assert.equal((await f.run()).status, 'deferred');
      sinon.assert.notCalled(f.load);
    });
  }

  it('retains durable uncertainty after lease release fails, including after restart', async () => {
    const f = updateFixture();
    f.release.rejects(new Error('Lease release failed'));
    assert.equal((await f.run()).status, 'uncertain');
    sinon.assert.notCalled(f.state.complete);
    assert.equal((await f.run()).status, 'uncertain');
    sinon.assert.calledOnce(f.connect);
    sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
  });

  for (const scope of ['connected', 'activation']) {
    it(`retains the ${scope} scope barrier until its enclosing lease is released`, async () => {
      const f = updateFixture();
      const lease = new TabBridgeLease({release: f.release});
      const updater = f.make();
      const result =
        scope === 'connected'
          ? await updater.syncConnected(f.browser, f.signal, lease)
          : await updater.syncUnderLease(f.signal, lease);
      assert.equal(result.status, 'installed');
      sinon.assert.notCalled(f.state.complete);
      f.release.rejects(new Error('Enclosing cleanup failed'));
      await assert.rejects(lease.release());
      assert.equal(result.status, 'uncertain');
      assert.equal((await f.run()).status, 'uncertain');
      sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
      sinon.assert.notCalled(f.state.complete);
    });
  }

  for (const change of ['disabled', 'newer version']) {
    it(`blocks ${change} from fresh root inventory despite a real CdpBrowser cached extension`, async () => {
      const f = updateFixture();
      const old = {
        ...f.metadata,
        version: '1.1',
        path: '/isolated/manual-bridge',
      };
      const changed = {...old};
      if (change === 'disabled') {
        changed.enabled = false;
      } else {
        changed.version = '1.3';
      }
      let reads = 0;
      const transport: ConnectionTransport = {
        send(message) {
          const command = JSON.parse(message);
          let result: object = {targetInfos: []};
          if (command.method === 'Extensions.getExtensions') {
            reads++;
            result = {extensions: [reads < 3 ? old : changed]};
          }
          queueMicrotask(() =>
            transport.onmessage?.(JSON.stringify({id: command.id, result})),
          );
        },
        close() {},
      };
      const connection = new BrowserConnection(
        endpoint,
        transport,
        0,
        1000,
        false,
        undefined,
        () => undefined,
      );
      const browser = new CdpBrowser(
        connection,
        [],
        null,
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        true,
        true,
        false,
        undefined,
        undefined,
        () => undefined,
      );
      const load = sinon
        .stub(browser, 'installExtension')
        .resolves(f.extension);
      f.connect.resolves({browser, disconnect: f.disconnect});
      f.state.checkExisting.resolves();
      try {
        assert.equal((await browser.extensions()).get(id)?.version, '1.1');
        assert.equal((await f.run()).status, 'blocked');
        sinon.assert.notCalled(load);
        sinon.assert.notCalled(f.state.fence);
      } finally {
        connection.dispose();
      }
    });
  }

  it('refuses modified 1.1 control bytes despite an otherwise correct manifest', async () => {
    using directory = createTempDir('tab-bridge-altered-1.1-');
    const previous = path.join(await fs.realpath(directory.path), 'extension');
    await fs.cp('plugins/chrome-devtools/tab-switch-extension', previous, {
      recursive: true,
    });
    const manifest = path.join(previous, 'manifest.json');
    await fs.writeFile(
      manifest,
      (await fs.readFile(manifest, 'utf8')).replace(
        '"version": "1.2"',
        '"version": "1.1"',
      ),
    );
    await fs.writeFile(
      path.join(previous, 'control.js'),
      '// Изменённый нештатный control.\n',
    );
    const state = new InstalledTabBridgeState(directory.path, directory.path, {
      buildKind: 'development',
      pluginVersion: null,
      sourceCommit: null,
    });
    const f = updateFixture();
    f.metadata.version = '1.1';
    f.metadata.path = previous;
    f.inventory.onFirstCall().resolves({extensions: [f.metadata]});
    f.state.checkExisting.callsFake((directory, version) =>
      state.checkExisting(directory, version),
    );
    assert.equal((await f.run()).status, 'blocked');
    sinon.assert.notCalled(f.load);
  });

  it('lost response survives restart without granting a second load', async () => {
    const f = updateFixture();
    f.load.rejects(new Error('private lost response'));
    assert.equal((await f.run()).status, 'uncertain');
    assert.equal((await f.run()).status, 'uncertain');
    sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
    sinon.assert.notCalled(f.state.complete);
  });

  it('only explicit apply reconciles the exact pending attempt after a lost load response without a second load', async () => {
    const f = updateFixture();
    f.load.rejects(new Error('private lost response'));
    assert.equal((await f.run()).status, 'uncertain');
    assert.equal((await f.run()).status, 'uncertain');
    const ordinaryLease = new TabBridgeLease({release: f.release});
    assert.equal(
      (await f.make().syncConnected(f.browser, f.signal, ordinaryLease)).status,
      'uncertain',
    );
    await ordinaryLease.release();
    sinon.assert.notCalled(f.state.complete);
    assert.deepEqual(await f.apply(), {status: 'verified'});
    sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
    sinon.assert.calledOnce(f.state.fence);
    sinon.assert.calledOnceWithExactly(f.state.complete, f.attempt);
    sinon.assert.calledOnce(f.bridge.withObservation);
    assert.equal(await f.state.pending(), false);
  });

  for (const failure of [
    'payload mismatch',
    'payload bytes',
    'identity',
    'disabled',
    'path',
    'version',
    'generation',
    'hello',
    'cleanup',
  ]) {
    it(`keeps pending uncertainty when explicit recovery cannot prove ${failure}`, async () => {
      const f = updateFixture();
      f.load.rejects(new Error('private lost response'));
      assert.equal((await f.run()).status, 'uncertain');
      if (failure === 'payload mismatch') {
        f.state.pendingAttempt.rejects(new Error('private mismatch'));
      } else if (failure === 'payload bytes') {
        f.state.resolve.rejects(new Error('private changed bytes'));
      } else if (failure === 'identity') {
        f.metadata.id = 'other';
      } else if (failure === 'disabled') {
        f.metadata.enabled = false;
      } else if (failure === 'path') {
        f.metadata.path = '/isolated/other';
      } else if (failure === 'version') {
        f.metadata.version = '1.3';
      } else if (failure === 'generation') {
        f.probe
          .onCall(f.probe.callCount + 1)
          .resolves({status: 'ready', endpoint: endpoint + '-changed'});
      } else if (failure === 'hello') {
        f.bridge.withObservation.rejects(new Error('private hello'));
      } else {
        f.disconnect.rejects(new Error('private cleanup'));
      }
      const result = await f.apply();
      assert.equal(result.status, 'uncertain');
      assert.doesNotMatch(JSON.stringify(result), /private|isolated|devtools/);
      assert.equal(await f.state.pending(), true);
      sinon.assert.notCalled(f.state.complete);
      sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
      sinon.assert.calledOnce(f.state.fence);
    });
  }

  it('reconciles a completed load whose original disconnect failed only after new cleanup succeeds', async () => {
    const f = updateFixture();
    f.disconnect.onFirstCall().rejects(new Error('private cleanup'));
    assert.equal((await f.run()).status, 'uncertain');
    assert.equal(await f.state.pending(), true);
    sinon.assert.notCalled(f.state.complete);
    f.bridge.withObservation.resetHistory();
    f.disconnect.resetHistory();
    f.release.resetHistory();
    assert.deepEqual(await f.apply(), {status: 'verified'});
    sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
    sinon.assert.calledOnce(f.state.fence);
    sinon.assert.calledOnceWithExactly(f.state.complete, f.attempt);
    sinon.assert.callOrder(
      f.bridge.withObservation,
      f.disconnect,
      f.release,
      f.state.complete,
    );
  });

  it('keeps pending when recovery loses its exact nonce before hello', async () => {
    const f = updateFixture();
    f.load.rejects(new Error('private lost response'));
    assert.equal((await f.run()).status, 'uncertain');
    f.state.pendingAttempt.onSecondCall().resolves({
      ...f.attempt,
      attemptId: '00000000-0000-4000-8000-000000000002',
    });
    assert.equal((await f.apply()).status, 'uncertain');
    sinon.assert.notCalled(f.bridge.withObservation);
    sinon.assert.notCalled(f.state.complete);
    sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
  });

  it('does not complete recovered evidence before the enclosing lease cleanup succeeds', async () => {
    const f = updateFixture();
    f.load.rejects(new Error('private lost response'));
    assert.equal((await f.run()).status, 'uncertain');
    f.release.rejects(new Error('private lease cleanup'));
    await assert.rejects(f.apply());
    assert.equal(await f.state.pending(), true);
    sinon.assert.notCalled(f.state.complete);
    sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
  });

  it('verifies the same managed version without reinstallation', async () => {
    const f = updateFixture();
    f.state.verified.resolves(true);
    f.inventory.onFirstCall().resolves({extensions: [f.metadata]});
    f.inventory.onSecondCall().resolves({extensions: [f.metadata]});
    assert.equal((await f.run()).status, 'verified');
    sinon.assert.notCalled(f.load);
    sinon.assert.calledOnce(f.bridge.withObservation);
  });

  it('updates stock unpacked 1.1 without uninstalling it', async () => {
    const f = updateFixture();
    const previous = {
      id,
      name: 'Agentic Browser Tab Switch',
      version: '1.1',
      path: '/isolated/manual-bridge',
      enabled: true,
    };
    f.inventory.onFirstCall().resolves({extensions: [previous]});
    f.inventory.onSecondCall().resolves({extensions: [previous]});
    f.state.checkExisting.resolves();
    assert.equal((await f.run()).status, 'updated');
    sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
    sinon.assert.calledOnceWithExactly(
      f.state.checkExisting,
      '/isolated/manual-bridge',
      '1.1',
    );
    sinon.assert.notCalled(f.browser.uninstallExtension);
  });

  for (const failure of [
    'hello',
    'cleanup',
    'post-load inventory',
    'wrong load ID',
  ]) {
    it(`retains uncertainty after ${failure} and never retries`, async () => {
      const f = updateFixture();
      if (failure === 'hello') {
        f.bridge.withObservation.rejects(new Error('private hello'));
      }
      if (failure === 'cleanup') {
        f.disconnect.rejects(new Error('private cleanup'));
      }
      if (failure === 'post-load inventory') {
        f.inventory.onThirdCall().resolves({extensions: []});
      }
      if (failure === 'wrong load ID') {
        const other = sinon.createStubInstance(CdpExtension);
        sinon.stub(other, 'id').get(() => 'other');
        f.load.resolves(other);
      }
      const result = await f.run();
      assert.equal(result.status, 'uncertain');
      assert.doesNotMatch(JSON.stringify(result), /private|isolated|devtools/);
      assert.equal((await f.run()).status, 'uncertain');
      sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
    });
  }

  it('blocks a changed current release or changed payload at the final pre-write check', async () => {
    for (const change of ['current', 'payload']) {
      const f = updateFixture();
      if (change === 'current') {
        f.state.assertCurrent
          .onThirdCall()
          .rejects(new Error('current changed'));
      } else {
        f.state.resolve.onSecondCall().rejects(new Error('payload changed'));
      }
      assert.equal((await f.run()).status, 'blocked');
      sinon.assert.notCalled(f.load);
    }
  });

  it('refuses an occupied interprocess lease before inspecting Chrome', async () => {
    const f = updateFixture();
    f.locks.tryAcquire.resolves(undefined);
    assert.equal((await f.run()).status, 'blocked');
    sinon.assert.notCalled(f.probe);
    sinon.assert.notCalled(f.load);
  });

  it('cancellation after the final state check prevents loading', async () => {
    const f = updateFixture();
    const controller = new AbortController();
    f.state.fence.callsFake(async () => {
      const attempt = await f.fence();
      controller.abort();
      return attempt;
    });
    assert.equal((await f.make().sync(controller.signal)).status, 'uncertain');
    assert.equal(await f.state.pending(), true);
    sinon.assert.notCalled(f.state.complete);
    sinon.assert.notCalled(f.load);
  });

  it('keeps the lease during cleanup so a racing caller cannot reload', async () => {
    const f = updateFixture();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    f.disconnect.callsFake(async () => {
      entered.resolve();
      await finish.promise;
    });
    f.locks.tryAcquire.onSecondCall().resolves(undefined);
    const first = f.run();
    await entered.promise;
    assert.equal((await f.run()).status, 'blocked');
    sinon.assert.notCalled(f.release);
    finish.resolve();
    assert.equal((await first).status, 'installed');
    sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
  });

  it('serializes independent updater instances using the actual filesystem lease', async () => {
    using directory = createTempDir('tab-bridge-lease-');
    const f = updateFixture();
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    f.disconnect.callsFake(async () => {
      entered.resolve();
      await finish.promise;
    });
    const first = f.make(new FileLocks(directory.path)).sync(f.signal);
    await entered.promise;
    try {
      assert.equal(
        (await f.make(new FileLocks(directory.path)).sync(f.signal)).status,
        'blocked',
      );
      sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
    } finally {
      finish.resolve();
    }
    assert.equal((await first).status, 'installed');
  });

  it('keeps repeated synchronized opens read-only without a deployment fence or duplicate hello', async () => {
    const f = updateFixture();
    f.state.verified.resolves(true);
    f.inventory.onFirstCall().resolves({extensions: [f.metadata]});
    f.inventory.onSecondCall().resolves({extensions: [f.metadata]});
    for (let index = 0; index < 4; index++) {
      const lease = new TabBridgeLease({release: f.release});
      assert.deepEqual(
        await f.make().syncConnected(f.browser, f.signal, lease),
        {status: 'verified'},
      );
      await lease.release();
    }
    sinon.assert.notCalled(f.load);
    sinon.assert.notCalled(f.state.fence);
    sinon.assert.notCalled(f.state.complete);
    sinon.assert.notCalled(f.bridge.withObservation);
  });

  it('does not poison later opens when an already-synchronized open is cancelled', async () => {
    const f = updateFixture();
    const controller = new AbortController();
    f.inventory.onFirstCall().resolves({extensions: [f.metadata]});
    f.inventory.onSecondCall().resolves({extensions: [f.metadata]});
    f.state.verified.callsFake(async () => {
      controller.abort();
      return true;
    });
    const cancelledLease = new TabBridgeLease({release: f.release});
    assert.equal(
      (
        await f
          .make()
          .syncConnected(f.browser, controller.signal, cancelledLease)
      ).status,
      'blocked',
    );
    await cancelledLease.release();
    f.state.verified.resolves(true);
    const nextLease = new TabBridgeLease({release: f.release});
    assert.equal(
      (await f.make().syncConnected(f.browser, f.signal, nextLease)).status,
      'verified',
    );
    await nextLease.release();
    sinon.assert.notCalled(f.load);
    sinon.assert.notCalled(f.state.fence);
    sinon.assert.notCalled(f.state.complete);
    sinon.assert.notCalled(f.bridge.withObservation);
  });

  it('still strictly verifies a deferred sync without a completed current-release proof', async () => {
    const f = updateFixture();
    f.inventory.onFirstCall().resolves({extensions: [f.metadata]});
    f.inventory.onSecondCall().resolves({extensions: [f.metadata]});
    const lease = new TabBridgeLease({release: f.release});
    assert.equal(
      (await f.make().syncConnected(f.browser, f.signal, lease)).status,
      'verified',
    );
    sinon.assert.calledOnce(f.state.fence);
    sinon.assert.calledOnce(f.bridge.withObservation);
    sinon.assert.notCalled(f.state.complete);
    await lease.release();
    sinon.assert.calledOnce(f.state.complete);
    sinon.assert.notCalled(f.load);
  });

  it('reuses a verified connected browser without a second attach', async () => {
    const f = updateFixture();
    const lease = new TabBridgeLease({release: f.release});
    assert.equal(
      (await f.make().syncConnected(f.browser, f.signal, lease)).status,
      'installed',
    );
    sinon.assert.notCalled(f.connect);
    sinon.assert.notCalled(f.disconnect);
    sinon.assert.notCalled(f.state.complete);
    await lease.release();
    sinon.assert.calledOnce(f.state.complete);
    sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
  });

  it('leaves pre-opt-in operation passive', async () => {
    const f = updateFixture();
    f.state.enabled.resolves(false);
    assert.deepEqual(await f.run(), {
      status: 'deferred',
      stage: 'state',
      code: 'not-opted-in',
    });
    sinon.assert.notCalled(f.probe);
    sinon.assert.notCalled(f.load);
  });
});
