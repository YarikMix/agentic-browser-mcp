/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {redactOwnershipTokens} from '../../src/ownership/redactTokens.js';

describe('redactOwnershipTokens', () => {
  it('copies parameters and redacts both token fields without changing the input', () => {
    const original = {
      action: 'resume',
      pageId: 2,
      resumeToken: 'resume-secret',
      transferToken: 'transfer-secret',
    };
    const redacted = redactOwnershipTokens(original);
    assert.notStrictEqual(redacted, original);
    assert.deepStrictEqual(redacted, {
      action: 'resume',
      pageId: 2,
      resumeToken: '[redacted]',
      transferToken: '[redacted]',
    });
    assert.deepStrictEqual(original, {
      action: 'resume',
      pageId: 2,
      resumeToken: 'resume-secret',
      transferToken: 'transfer-secret',
    });
  });

  it('does not add absent token fields', () => {
    assert.deepStrictEqual(redactOwnershipTokens({action: 'info'}), {
      action: 'info',
    });
  });
});
