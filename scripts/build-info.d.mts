/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {BuildInfo} from '../src/buildInfo.js';

export function resolveBuildInfo(options: {
  upstreamVersion: string;
  sourceCommit: string | null;
  releaseVersion: string | null;
  releaseCommit: string | null;
}): Readonly<BuildInfo>;

export function renderBuildInfoModule(info: Readonly<BuildInfo>): string;
