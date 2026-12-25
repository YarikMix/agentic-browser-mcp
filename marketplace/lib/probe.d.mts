/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {ServerRuntimeInfo} from '../../src/serverInfo.js';
import type {ReleaseRecord} from './release-store.mjs';
export function probeRelease(record: ReleaseRecord): Promise<{runtime: ServerRuntimeInfo}>;
export function probePlugin(pluginDir: string, timeoutMs?: number): Promise<{runtime: ServerRuntimeInfo}>;
