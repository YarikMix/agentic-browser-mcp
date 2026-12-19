// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert';
import crypto from 'node:crypto';
import {describe, it, afterEach, beforeEach} from 'node:test';

import {
  createCliPage,
  runCli,
  startCli,
  stopDaemonForCleanup,
} from '../utils.js';

describe('chrome-devtools', () => {
  let sessionId: string;

  beforeEach(() => {
    sessionId = crypto.randomUUID();
  });

  afterEach(async () => {
    await stopDaemonForCleanup(sessionId);
  });

  it('can record a performance trace', async () => {
    const startResult = await startCli(sessionId, ['--performanceCrux=false']);
    assert.strictEqual(
      startResult.status,
      0,
      `start command failed: ${startResult.stderr}`,
    );
    const pageId = await createCliPage(sessionId);

    const emulateResult = await runCli(
      ['emulate', pageId, '--cpuThrottlingRate', '2'],
      sessionId,
    );
    assert.strictEqual(
      emulateResult.status,
      0,
      `emulate command failed: ${emulateResult.stderr}`,
    );

    const startTraceResult = await runCli(
      ['performance_start_trace', pageId, '--reload=false', '--autoStop=false'],
      sessionId,
    );
    assert.strictEqual(startTraceResult.status, 0, startTraceResult.stderr);

    const measureResult = await runCli(
      [
        'evaluate_script',
        `() => {
          performance.mark('cli-start');
          performance.measure('CLI render', {
            start: 'cli-start',
            detail: {
              devtools: {
                dataType: 'track-entry',
                track: 'CLI Runtime',
                trackGroup: 'CLI',
              },
            },
          });
        }`,
        '--pageId',
        pageId,
      ],
      sessionId,
    );
    assert.strictEqual(measureResult.status, 0, measureResult.stderr);

    const result = await runCli(['performance_stop_trace', pageId], sessionId);
    assert.strictEqual(
      result.status,
      0,
      `performance_stop_trace command failed: ${result.stderr}`,
    );
    assert(
      result.stdout.includes('The performance trace has been stopped.'),
      'performance_stop_trace output is unexpected: ' + result.stdout,
    );
    assert(
      result.stdout.includes('CPU throttling: 2x'),
      'performance_stop_trace output is unexpected: ' + result.stdout,
    );

    const customTrack = await runCli(
      [
        'performance_analyze_custom_track',
        pageId,
        '--trackName',
        'CLI Runtime',
        '--trackGroup',
        'CLI',
      ],
      sessionId,
    );
    assert.strictEqual(customTrack.status, 0, customTrack.stderr);
    assert.ok(customTrack.stdout.includes('CLI render'), customTrack.stdout);
    assert.ok(
      customTrack.stdout.includes('Track: CLI Runtime'),
      customTrack.stdout,
    );
  });
});
