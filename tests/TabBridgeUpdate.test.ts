// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {InstalledTabBridgeState} from '../src/agentChrome/bridge-state.mjs';
import {FileLocks} from '../src/ownership/FileLocks.js';
import {TabBridgeUpdate} from '../src/TabBridgeUpdate.js';
import {TabSwitchBridge} from '../src/TabSwitchBridge.js';
import {CdpExtension} from '../src/third_party/browser.js';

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
  state.legacyProcesses.resolves(false);
  let pending = false;
  state.pending.callsFake(async () => pending);
  state.fence.callsFake(async () => {
    pending = true;
  });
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
  const metadata = {version: '1.2', path: verifiedPath, enabled: true};
  sinon.stub(extension, 'id').get(() => id);
  sinon.stub(extension, 'version').get(() => metadata.version);
  sinon.stub(extension, 'path').get(() => metadata.path);
  sinon.stub(extension, 'enabled').get(() => metadata.enabled);
  sinon.stub(extension, 'name').get(() => 'Agentic Browser Tab Switch');
  browser.extensions.onFirstCall().resolves(new Map());
  browser.extensions.resolves(new Map([[id, extension]]));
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
      f.state.complete,
      f.release,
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
  ]) {
    it(`refuses ${refusal} without loading`, async () => {
      const f = updateFixture();
      if (refusal === 'foreign listener') {
        f.probe.resolves({status: 'blocked'});
      }
      if (refusal === 'stale actor') {
        f.state.assertCurrent.rejects(new Error('stale'));
      }
      if (refusal === 'altered payload') {
        f.state.resolve.rejects(new Error('altered'));
      }
      if (refusal === 'disabled bridge') {
        f.metadata.enabled = false;
        f.browser.extensions
          .onFirstCall()
          .resolves(new Map([[id, f.extension]]));
      }
      if (refusal === 'newer version' || refusal === 'unknown version') {
        f.metadata.version = refusal === 'newer version' ? '1.3' : '0.9';
        f.browser.extensions
          .onFirstCall()
          .resolves(new Map([[id, f.extension]]));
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

  it('lost response survives restart without granting a second load', async () => {
    const f = updateFixture();
    f.load.rejects(new Error('private lost response'));
    assert.equal((await f.run()).status, 'uncertain');
    assert.equal((await f.run()).status, 'uncertain');
    sinon.assert.calledOnceWithExactly(f.load, verifiedPath);
    sinon.assert.notCalled(f.state.complete);
  });

  it('verifies the same managed version without reinstallation', async () => {
    const f = updateFixture();
    f.browser.extensions.onFirstCall().resolves(new Map([[id, f.extension]]));
    assert.equal((await f.run()).status, 'verified');
    sinon.assert.notCalled(f.load);
    sinon.assert.calledOnce(f.bridge.withObservation);
  });

  it('updates stock unpacked 1.1 without uninstalling it', async () => {
    const f = updateFixture();
    const old = sinon.createStubInstance(CdpExtension);
    sinon.stub(old, 'id').get(() => id);
    sinon.stub(old, 'version').get(() => '1.1');
    sinon.stub(old, 'path').get(() => '/isolated/manual-bridge');
    sinon.stub(old, 'enabled').get(() => true);
    sinon.stub(old, 'name').get(() => 'Agentic Browser Tab Switch');
    f.browser.extensions.onFirstCall().resolves(new Map([[id, old]]));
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
        f.browser.extensions.onSecondCall().resolves(new Map());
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
      controller.abort();
    });
    assert.equal((await f.make().sync(controller.signal)).status, 'uncertain');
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

  it('reuses a verified connected browser without a second attach', async () => {
    const f = updateFixture();
    assert.equal(
      (await f.make().syncConnected(f.browser, f.signal)).status,
      'installed',
    );
    sinon.assert.notCalled(f.connect);
    sinon.assert.notCalled(f.disconnect);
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
