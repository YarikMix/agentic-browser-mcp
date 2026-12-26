// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

export interface BridgeBuildIdentity {
  buildKind: 'release' | 'development';
  pluginVersion: string | null;
  sourceCommit: string | null;
}
export function contentHash(root: string): Promise<string>;
export function runningCommands(): Promise<string>;
export function mentionsPath(
  commands: string,
  file: string,
  directory?: boolean,
): boolean;
export function readTabBridgePayload(
  root: string,
  version?: string,
  privateCopy?: boolean,
): Promise<{
  files: Record<string, string>;
  bytes: Map<string, Buffer>;
  payloadHash: string;
}>;
export function validateTabBridgeState(root: string): Promise<void>;
export class InstalledTabBridgeState {
  constructor(
    root: string,
    releaseDirectory: string,
    build: BridgeBuildIdentity,
  );
  enabled(): Promise<boolean>;
  assertCurrent(): Promise<void>;
  assertUpdateLock(): Promise<void>;
  prepare(): Promise<void>;
  resolve(): Promise<string>;
  checkExisting(directory: string, version: string): Promise<void>;
  pending(): Promise<boolean>;
  fence(): Promise<void>;
  complete(): Promise<void>;
  legacyProcesses(): Promise<boolean>;
}
