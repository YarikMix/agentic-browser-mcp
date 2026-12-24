// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';

import {prepareEvalPrompt} from '../scripts/eval-prompt.mjs';

import {createTempDir} from './utils.js';

describe('eval prompt skills', () => {
  it('keeps the default prompt without a supplied skill', () => {
    assert.equal(prepareEvalPrompt('Inspect this page.'), 'Inspect this page.');
  });

  it('prepends only the explicitly supplied skill file', () => {
    using directory = createTempDir('eval-prompt-');
    const skill = path.join(directory.path, 'explicit.md');
    fs.writeFileSync(skill, 'Explicit instructions.');
    assert.equal(
      prepareEvalPrompt('Inspect this page.', skill),
      'Explicit instructions.\n\n---\n\nInspect this page.',
    );
  });

  it('fails rather than silently ignoring a missing explicit skill', () => {
    using directory = createTempDir('eval-prompt-');
    assert.throws(
      () =>
        prepareEvalPrompt(
          'Inspect this page.',
          path.join(directory.path, 'missing.md'),
        ),
      {code: 'ENOENT'},
    );
  });
});
