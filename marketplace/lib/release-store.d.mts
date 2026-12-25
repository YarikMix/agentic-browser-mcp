/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ReleaseRecord {releaseId: string; pluginVersion: string; sourceCommit: string; contentHash: string; directory: string;}
export function inspectPlugin(pluginDir: string): Promise<{version: string; directory: string; contentHash: string}>;
export class ReleaseStore {
 constructor(stateDir: string);
 stateDir: string;
 ensureState(): Promise<void>;
 readCurrent(): Promise<ReleaseRecord|null>;
 readRelease(releaseId: string): Promise<ReleaseRecord>;
 checkPendingRelease(releaseId: string): Promise<{versions: string[]; pending: boolean}>;
 stage(pluginDir: string): Promise<ReleaseRecord>;
 publish(record: ReleaseRecord): Promise<ReleaseRecord>;
 activate(record: ReleaseRecord, expectedReleaseId?: string|null): Promise<void>;
 /** Под удерживаемым update.lock сохраняет current и previous, возвращает занятые ID; при неопределённости отклоняет без вывода процессов. */
 prune(currentId: string, previousId: string): Promise<string[]>;
 ensureLauncher(): Promise<boolean>;
 discardStage(record: ReleaseRecord): Promise<void>;
}
