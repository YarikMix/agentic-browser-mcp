// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';

import {runForkLint} from '../scripts/lint-fork.mjs';

import {createTempDir} from './utils.js';

function lintFixture(root: string) {
  const sourceDir = path.join(root, 'source');
  const fixtureDir = path.join(root, 'fixture');
  fs.mkdirSync(sourceDir);
  fs.mkdirSync(fixtureDir);
  const sourceFile = path.join(sourceDir, 'example.ts');
  const fixtureFile = path.join(fixtureDir, 'example.ts');
  fs.writeFileSync(sourceFile, 'current source\n');
  fs.writeFileSync(fixtureFile, 'stale fixture\n');
  return {
    sourceDir,
    fixtureDir,
    sourceFile,
    fixtureFile,
    files: ['example.ts'],
  };
}

describe('fork lint source synchronization', () => {
  it('refreshes stale fixture contents before linting', () => {
    using directory = createTempDir('fork-lint-');
    const fixture = lintFixture(directory.path);
    runForkLint({
      ...fixture,
      fix: false,
      runLint: () => {
        assert.equal(
          fs.readFileSync(fixture.fixtureFile, 'utf8'),
          'current source\n',
        );
      },
    });
  });

  it('does not write fixture edits back in check mode', () => {
    using directory = createTempDir('fork-lint-');
    const fixture = lintFixture(directory.path);
    runForkLint({
      ...fixture,
      fix: false,
      runLint: () => fs.writeFileSync(fixture.fixtureFile, 'lint edit\n'),
    });
    assert.equal(
      fs.readFileSync(fixture.sourceFile, 'utf8'),
      'current source\n',
    );
    assert.equal(fs.readFileSync(fixture.fixtureFile, 'utf8'), 'lint edit\n');
  });

  it('returns fixes after successful linting', () => {
    using directory = createTempDir('fork-lint-');
    const fixture = lintFixture(directory.path);
    runForkLint({
      ...fixture,
      fix: true,
      runLint: () => fs.writeFileSync(fixture.fixtureFile, 'fixed source\n'),
    });
    assert.equal(fs.readFileSync(fixture.sourceFile, 'utf8'), 'fixed source\n');
  });

  it('returns fixes even when linting reports an error', () => {
    using directory = createTempDir('fork-lint-');
    const fixture = lintFixture(directory.path);
    const failure = new Error('lint failed');
    assert.throws(
      () =>
        runForkLint({
          ...fixture,
          fix: true,
          runLint: () => {
            fs.writeFileSync(fixture.fixtureFile, 'fixed source\n');
            throw failure;
          },
        }),
      failure,
    );
    assert.equal(fs.readFileSync(fixture.sourceFile, 'utf8'), 'fixed source\n');
  });

  it('preserves concurrent developer edits instead of overwriting them', () => {
    using directory = createTempDir('fork-lint-');
    const fixture = lintFixture(directory.path);
    assert.throws(
      () =>
        runForkLint({
          ...fixture,
          fix: true,
          runLint: () => {
            fs.writeFileSync(fixture.fixtureFile, 'fixed source\n');
            fs.writeFileSync(fixture.sourceFile, 'developer edit\n');
          },
        }),
      /Source changed while linting: example\.ts/,
    );
    assert.equal(
      fs.readFileSync(fixture.sourceFile, 'utf8'),
      'developer edit\n',
    );
  });
});
