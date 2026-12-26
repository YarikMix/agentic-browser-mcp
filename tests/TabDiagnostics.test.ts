// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  TabDiagnostics,
  readBridgeEvidence,
  readVisibilityEvidence,
  getTabDiagnostic,
} from '../src/TabDiagnostics.js';

describe('TabDiagnostics', () => {
  it('retains the primary failure and last phase when the thirty-third phase is truncated', () => {
    const d = new TabDiagnostics('open');
    for (let index = 0; index < 32; index++) {
      d.phase('bind');
    }
    const primary = new Error('PRIVATE');
    d.fail(primary, 'document-changed');
    d.phase('cleanup');
    d.cleanup(new TypeError('PRIVATE'), 'marker');
    const report = d.attach(primary, 'uncertain');
    assert.equal(report.stage, 'bind');
    assert.equal(report.reason, 'document-changed');
    assert.equal(report.phases?.length, 32);
    assert.equal(report.truncated, true);
    assert.equal(report.cleanup?.errors[0].type, 'type');
    assert.equal(getTabDiagnostic(primary)?.reason, 'document-changed');
    assert.ok(
      report.phases?.every(
        phase =>
          Number.isInteger(phase.atMs) &&
          Number.isInteger(phase.durationMs) &&
          phase.atMs >= 0 &&
          phase.durationMs >= 0,
      ),
    );
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE/);
  });

  it('retains marker and pair observation order without inventing a combined event clock', () => {
    const d = new TabDiagnostics('open');
    const created = readBridgeEvidence(
      {
        method: 'create',
        chromeCall: true,
        effect: true,
        events: [
          {
            scope: 'markers',
            type: 'loading',
            side: 'first',
            order: 1,
            afterDispatch: true,
          },
        ],
        eventsTruncated: false,
      },
      'create',
    );
    d.receiveBridge(created, 'create');
    const verified = readBridgeEvidence(
      {
        method: 'verify',
        chromeCall: false,
        effect: false,
        events: [
          {
            scope: 'pair',
            type: 'created',
            side: 'other',
            order: 1,
            afterDispatch: false,
          },
        ],
        eventsTruncated: false,
      },
      'verify',
    );
    d.receiveBridge(verified, 'verify');
    d.receiveTeardown({
      method: 'finish',
      chromeCall: false,
      effect: false,
      events: [],
      eventsTruncated: false,
    });
    assert.deepEqual(d.finish('uncertain').bridge?.events, [
      {
        scope: 'markers',
        type: 'loading',
        side: 'first',
        order: 1,
        afterDispatch: true,
      },
      {
        scope: 'pair',
        type: 'created',
        side: 'other',
        order: 1,
        afterDispatch: false,
      },
    ]);
  });

  it('saturates cleanup counts while retaining safe categories', () => {
    const d = new TabDiagnostics('switch');
    for (let index = 0; index < 300; index++) {
      d.cleanup(new Error('PRIVATE'), 'observer');
    }
    const report = d.finish('refused');
    assert.equal(report.cleanup?.count, 255);
    assert.equal(report.cleanup?.errors[0].count, 255);
    assert.equal(report.truncated, true);
  });

  it('does not accept inherited, accessor, incompatible or oversized browser observations', () => {
    let reads = 0;
    const hostile = Object.create({method: 'activate'});
    Object.defineProperty(hostile, 'snapshot', {
      get() {
        reads++;
        throw new Error('PRIVATE');
      },
    });
    assert.equal(readBridgeEvidence(hostile, 'activate'), undefined);
    assert.equal(
      readBridgeEvidence(
        {method: 'create', chromeCall: true, effect: true},
        'activate',
      ),
      undefined,
    );
    assert.equal(
      readBridgeEvidence(
        {method: 'verify', chromeCall: true, effect: true},
        'verify',
      ),
      undefined,
    );
    assert.equal(
      readBridgeEvidence(
        {method: 'activate', chromeCall: false, effect: true},
        'activate',
      ),
      undefined,
    );
    assert.equal(
      readBridgeEvidence(
        {method: 'activate', chromeCall: true, effect: 'unknown'},
        'activate',
      ),
      undefined,
    );
    const events = Array.from({length: 17}, (_, index) => ({
      order: index + 1,
      state: 'hidden',
      trusted: true,
      armed: true,
    }));
    const evidence = readVisibilityEvidence({
      initial: 'visible',
      expected: 'hidden',
      current: 'hidden',
      armed: true,
      confirmed: false,
      count: 17,
      events,
      truncated: false,
    });
    assert.ok(evidence);
    assert.equal(evidence.events.length, 16);
    assert.equal(evidence.truncated, true);
    assert.equal(readVisibilityEvidence({initial: 'url:PRIVATE'}), undefined);
    assert.equal(
      readVisibilityEvidence({
        initial: 'visible',
        expected: 'hidden',
        current: 'visible',
        armed: false,
        confirmed: false,
        count: 0,
        truncated: false,
      }),
      undefined,
    );
    assert.equal(
      readVisibilityEvidence({
        initial: 'visible',
        expected: 'visible',
        current: 'visible',
        armed: false,
        confirmed: false,
        count: 0,
        events: [],
        truncated: false,
      }),
      undefined,
    );
    assert.equal(
      readVisibilityEvidence({
        initial: 'visible',
        expected: 'hidden',
        current: 'hidden',
        armed: true,
        confirmed: true,
        count: Infinity,
        events: [],
        truncated: false,
      }),
      undefined,
    );
    assert.equal(reads, 0);
  });
});
