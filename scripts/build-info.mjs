/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import semver from 'semver';

/**
 * @param {{upstreamVersion: string, sourceCommit: string|null, releaseVersion: string|null, releaseCommit: string|null}} options
 * @returns {Readonly<import('../src/buildInfo.js').BuildInfo>}
 */
export function resolveBuildInfo({
  upstreamVersion,
  sourceCommit,
  releaseVersion,
  releaseCommit,
}) {
  if (!semver.valid(upstreamVersion)) {
    throw new Error('Invalid upstream version');
  }
  if (sourceCommit !== null && !/^[a-f0-9]{40}$/.test(sourceCommit)) {
    throw new Error('Invalid source HEAD');
  }
  const release = releaseVersion !== null || releaseCommit !== null;
  if (
    release &&
    (releaseVersion === null ||
      releaseCommit === null ||
      sourceCommit === null ||
      releaseCommit !== sourceCommit ||
      releaseVersion !== `${upstreamVersion}-y.${sourceCommit.slice(0, 7)}`)
  ) {
    throw new Error('Release version and commit must both match source HEAD');
  }
  return Object.freeze({
    upstreamVersion,
    pluginVersion: releaseVersion,
    sourceCommit,
    buildKind: release ? 'release' : 'development',
  });
}

/**
 * @param {Readonly<import('../src/buildInfo.js').BuildInfo>} info
 * @returns {string}
 */
export function renderBuildInfoModule(info) {
  return `export const BUILD_INFO = Object.freeze(${JSON.stringify(info, null, 2)});\n`;
}
