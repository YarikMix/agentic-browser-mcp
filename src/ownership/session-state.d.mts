/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ClientKey {
  client: 'omp';
  conversationId: string;
}

export interface StateLocation extends ClientKey {
  stateDir: string;
}

export interface SessionCredentials {
  sessionId: string;
  resumeToken: string;
}

export interface SessionRecord extends ClientKey, SessionCredentials {
  schemaVersion: 1;
  createdAt: string;
}

export class SessionStateError extends Error {
  code: string;
  constructor(code: string);
}

export function resolveClientKey(input: {
  client: string;
  conversationId?: string;
}): ClientKey;

export function defaultStateDirectory(): string;

export function loadState(
  location: StateLocation,
): Promise<
  | {status: 'missing'; path: string; record: null}
  | {status: 'found'; path: string; record: SessionRecord}
>;

export function saveState(
  location: StateLocation,
  credentials: SessionCredentials,
): Promise<{
  status: 'saved' | 'unchanged';
  path: string;
  sessionId: string;
}>;
