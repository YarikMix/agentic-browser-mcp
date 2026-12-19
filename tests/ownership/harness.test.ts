/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {Client} from '@modelcontextprotocol/client';
import sinon from 'sinon';

import {OwnershipResources} from './harness.js';

describe('ownership harness cleanup', () => {
  it('keeps a rejected client close tracked for cleanup retry and forgets it after success', async () => {
    const client = sinon.createStubInstance(Client);
    const failure = new Error('client close failed');
    client.close.onFirstCall().rejects(failure);
    client.close.onSecondCall().resolves();
    const relay = sinon.stub().resolves();
    const browser = sinon.stub().resolves();
    const resources = new OwnershipResources(relay, browser);
    const handle = resources.track(client, 1, () => '');

    await assert.rejects(handle.close(), failure);
    await resources.run(async () => {});
    await handle.close();

    sinon.assert.calledTwice(client.close);
    sinon.assert.calledWithExactly(client.close.firstCall);
    sinon.assert.calledWithExactly(client.close.secondCall);
    sinon.assert.calledOnceWithExactly(relay);
    sinon.assert.calledOnceWithExactly(browser);
  });

  it('reports a client cleanup failure instead of passing and leaves it retryable', async () => {
    const client = sinon.createStubInstance(Client);
    const failure = new Error('client cleanup failed');
    client.close.rejects(failure);
    const relay = sinon.stub().resolves();
    const browser = sinon.stub().resolves();
    const resources = new OwnershipResources(relay, browser);
    const handle = resources.track(client, 1, () => '');

    await assert.rejects(
      resources.run(async () => {}),
      error => error === failure,
    );
    sinon.assert.calledOnceWithExactly(client.close);
    sinon.assert.calledOnceWithExactly(relay);
    sinon.assert.calledOnceWithExactly(browser);

    client.close.resolves();
    await handle.close();
    sinon.assert.calledTwice(client.close);
    sinon.assert.calledWithExactly(client.close.secondCall);
  });

  it('waits for the same in-flight client close during concurrent cleanup', async () => {
    const client = sinon.createStubInstance(Client);
    const second = sinon.createStubInstance(Client);
    const pending = Promise.withResolvers<void>();
    client.close.returns(pending.promise);
    second.close.resolves();
    const relay = sinon.stub().resolves();
    const browser = sinon.stub().resolves();
    const resources = new OwnershipResources(relay, browser);
    const handle = resources.track(client, 1, () => '');
    resources.track(second, 2, () => '');
    const closing = handle.close();
    const callbackEntered = Promise.withResolvers<void>();
    const cleanup = resources.run(async () => {
      callbackEntered.resolve();
    });
    await callbackEntered.promise;
    sinon.assert.calledOnceWithExactly(client.close);
    sinon.assert.calledOnceWithExactly(second.close);
    sinon.assert.notCalled(relay);
    sinon.assert.notCalled(browser);

    pending.resolve();
    await Promise.all([closing, cleanup]);
    sinon.assert.calledOnceWithExactly(client.close);
    sinon.assert.calledOnceWithExactly(relay);
    sinon.assert.calledOnceWithExactly(browser);
  });

  it('preserves callback and cleanup errors while attempting every resource cleanup', async () => {
    const callbackFailure = new Error('callback failed');
    const clientFailure = new Error('first client failed');
    const relayFailure = new Error('relay failed');
    const browserFailure = new Error('browser failed');
    const first = sinon.createStubInstance(Client);
    const second = sinon.createStubInstance(Client);
    first.close.rejects(clientFailure);
    second.close.resolves();
    const relay = sinon.stub().rejects(relayFailure);
    const browser = sinon.stub().rejects(browserFailure);
    const resources = new OwnershipResources(relay, browser);
    resources.track(first, 1, () => '');
    resources.track(second, 2, () => '');

    await assert.rejects(
      resources.run(async () => {
        throw callbackFailure;
      }),
      error => {
        assert.ok(error instanceof AggregateError);
        assert.deepEqual(error.errors, [
          callbackFailure,
          clientFailure,
          relayFailure,
          browserFailure,
        ]);
        return true;
      },
    );

    sinon.assert.calledOnceWithExactly(first.close);
    sinon.assert.calledOnceWithExactly(second.close);
    sinon.assert.calledOnceWithExactly(relay);
    sinon.assert.calledOnceWithExactly(browser);
    sinon.assert.callOrder(relay, browser);
  });

  it('preserves the original callback error when every cleanup succeeds', async () => {
    const failure = new Error('callback failed');
    const client = sinon.createStubInstance(Client);
    client.close.resolves();
    const relay = sinon.stub().resolves();
    const browser = sinon.stub().resolves();
    const resources = new OwnershipResources(relay, browser);
    resources.track(client, 1, () => '');

    await assert.rejects(
      resources.run(async () => {
        throw failure;
      }),
      error => error === failure,
    );
    sinon.assert.calledOnceWithExactly(client.close);
    sinon.assert.calledOnceWithExactly(relay);
    sinon.assert.calledOnceWithExactly(browser);
  });
});
