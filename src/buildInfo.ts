/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {VERSION} from './version.js';

export interface BuildInfo {
  upstreamVersion: string;
  pluginVersion: string | null;
  sourceCommit: string | null;
  buildKind: 'release' | 'development';
}

export const BUILD_INFO: Readonly<BuildInfo> = Object.freeze({
  upstreamVersion: VERSION,
  pluginVersion: null,
  sourceCommit: null,
  buildKind: 'development',
});
