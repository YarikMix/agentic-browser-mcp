// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

export interface BridgeBuildIdentity {
  buildKind: 'release' | 'development';
  pluginVersion: string | null;
  sourceCommit: string | null;
}
export interface BridgeUpdateAttempt {
  readonly version: 1;
  readonly attemptId: string;
  readonly releaseId: string;
  readonly payloadHash: string;
  readonly phase: 'pending';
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
  pendingAttempt(): Promise<BridgeUpdateAttempt | undefined>;
  verified(): Promise<boolean>;
  fence(): Promise<BridgeUpdateAttempt>;
  complete(attempt: BridgeUpdateAttempt): Promise<void>;
  legacyProcesses(): Promise<boolean>;
}
