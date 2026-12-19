/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export function checkPrivateState(stateDir: string): Promise<void>;
export function acquireUpdateLock(stateDir: string): Promise<{release(): Promise<void>}>;
