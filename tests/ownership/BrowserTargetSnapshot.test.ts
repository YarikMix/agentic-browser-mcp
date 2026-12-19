/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {Browser} from 'puppeteer-core';
import sinon from 'sinon';

import {readBrowserTargetSnapshot} from '../../src/BrowserTargetSnapshot.js';
import {
  createMockPuppeteerBrowser,
  createMockPuppeteerConnection,
  createMockPuppeteerTarget,
} from '../mocks.js';

describe('readBrowserTargetSnapshot', () => {
  it('reads the live root connection without attaching to a stale peer browser target', async () => {
    const connection = createMockPuppeteerConnection();
    const browser = createMockPuppeteerBrowser(connection);
    const ghost = createMockPuppeteerTarget();
    browser.target.returns(ghost);
    ghost.createCDPSession.rejects(new Error('No target with given id found'));
    const page = createMockPuppeteerTarget({targetId: 'live-page'});
    const hidden = createMockPuppeteerTarget({targetId: 'hidden-target'});
    const targetInfos = [page._getTargetInfo(), hidden._getTargetInfo()];
    connection.send.resolves({targetInfos});

    assert.deepEqual(await readBrowserTargetSnapshot(browser), targetInfos);
    sinon.assert.calledOnceWithExactly(connection.send, 'Target.getTargets');
    sinon.assert.notCalled(browser.target);
    sinon.assert.notCalled(ghost.createCDPSession);
    sinon.assert.notCalled(browser.pages);
  });

  it('propagates a failed full snapshot without retrying or detaching the live root', async () => {
    const connection = createMockPuppeteerConnection();
    const browser = createMockPuppeteerBrowser(connection);
    const failure = new Error('CDP snapshot failed');
    connection.send.rejects(failure);

    await assert.rejects(readBrowserTargetSnapshot(browser), failure);
    sinon.assert.calledOnceWithExactly(connection.send, 'Target.getTargets');
    sinon.assert.notCalled(browser.target);
    sinon.assert.notCalled(browser.disconnect);
  });

  it('fails closed for a browser without a supported root connection', async () => {
    const browser = sinon.createStubInstance(Browser);
    await assert.rejects(
      readBrowserTargetSnapshot(browser),
      /BROWSER_ID_UNAVAILABLE/,
    );
  });
});
