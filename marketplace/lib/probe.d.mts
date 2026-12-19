/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {ServerRuntimeInfo} from '../../src/serverInfo.js';
export function probePlugin(pluginDir: string, kind: string, timeoutMs?: number): Promise<{runtime: ServerRuntimeInfo; checks: string[]}>;
