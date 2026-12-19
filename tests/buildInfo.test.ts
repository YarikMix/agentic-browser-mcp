/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {BUILD_INFO} from '../src/buildInfo.js';
import {VERSION} from '../src/version.js';

import {
  resolveBuildInfo,
  renderBuildInfoModule,
} from '../scripts/build-info.mjs';

const sourceCommit = 'abcdef0123456789abcdef0123456789abcdef01';
const development = {
  upstreamVersion: '1.11.0',
  sourceCommit,
  releaseVersion: null,
  releaseCommit: null,
};

describe('build identity', () => {
  it('keeps normal GN output development-only regardless of release packaging', () => {
    assert.equal(BUILD_INFO.buildKind, 'development');
    assert.equal(BUILD_INFO.upstreamVersion, VERSION);
    assert.equal(BUILD_INFO.pluginVersion, null);
    assert.equal(BUILD_INFO.sourceCommit, null);
    assert.ok(Object.isFrozen(BUILD_INFO));
  });
  it('keeps development builds distinct from releases with or without git', () => {
    for (const commit of [sourceCommit, null]) {
      const info = resolveBuildInfo({...development, sourceCommit: commit});
      assert.deepStrictEqual(info, {
        upstreamVersion: '1.11.0',
        pluginVersion: null,
        sourceCommit: commit,
        buildKind: 'development',
      });
      assert.ok(Object.isFrozen(info));
    }
  });

  it('accepts a release only when its version and full commit match HEAD', () => {
    const info = resolveBuildInfo({
      ...development,
      releaseVersion: '1.11.0-y.abcdef0',
      releaseCommit: sourceCommit,
    });
    assert.equal(info.buildKind, 'release');
    assert.equal(info.pluginVersion, '1.11.0-y.abcdef0');
    assert.equal(info.sourceCommit, sourceCommit);
  });

  it('rejects partial, malformed or mismatched release identity', () => {
    const release = {
      ...development,
      releaseVersion: '1.11.0-y.abcdef0',
      releaseCommit: sourceCommit,
    };
    for (const input of [
      {...release, releaseVersion: null},
      {...release, releaseCommit: null},
      {...release, releaseVersion: ''},
      {...release, releaseCommit: 'abcdef0'},
      {...release, releaseCommit: '0'.repeat(40)},
      {...release, sourceCommit: null},
      {...release, sourceCommit: 'abcdef0'},
      {...release, releaseVersion: '1.10.0-y.abcdef0'},
      {...release, releaseVersion: '1.11.0-y.0000000'},
    ]) {
      assert.throws(() => resolveBuildInfo(input));
    }
  });

  it('emits a frozen literal module without runtime metadata lookups', async () => {
    const info = resolveBuildInfo(development);
    const moduleText = renderBuildInfoModule(info);
    assert.doesNotMatch(moduleText, /process|manifest|readFile|import /);
    const moduleUrl = `data:text/javascript,${encodeURIComponent(moduleText)}`;
    const emitted = await import(moduleUrl);
    assert.deepStrictEqual(emitted.BUILD_INFO, {
      upstreamVersion: '1.11.0',
      pluginVersion: null,
      sourceCommit,
      buildKind: 'development',
    });
    assert.ok(Object.isFrozen(emitted.BUILD_INFO));
  });
});
