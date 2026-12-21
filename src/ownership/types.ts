/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {markToolError} from '../utils/errorHandling.js';

export interface TabKey {
  browserId: string;
  targetId: string;
}

export type TabOwnership =
  {state: 'unowned'} | {state: 'owned'; sessionId: string};

export interface OwnershipGuard {
  getOwnership(tab: TabKey): Promise<TabOwnership>;
  assertOwner(tab: TabKey): Promise<void>;
  withOwnedTab<T>(tab: TabKey, action: () => Promise<T>): Promise<T>;
}

export interface SessionInfo {
  sessionId: string;
  resumeToken?: string;
}

export interface SessionBootstrapResult {
  status: 'created' | 'existing' | 'resumed';
  sessionId: string;
}

export type OwnershipCommand =
  | {action: 'adopt' | 'release'; confirm: true}
  | {action: 'offer' | 'cancel'}
  | {action: 'accept'; transferToken: string};

export interface OwnershipResult {
  ownership: TabOwnership;
  transferToken?: string;
  expiresAt?: number;
}

export type OwnershipErrorCode =
  | 'TAB_UNOWNED'
  | 'TAB_OWNED_BY_OTHER'
  | 'TAB_NOT_FOUND'
  | 'OWNERSHIP_BUSY'
  | 'OWNERSHIP_STORE_UNAVAILABLE'
  | 'BROWSER_ID_UNAVAILABLE'
  | 'SESSION_IN_USE'
  | 'SESSION_RESUME_INVALID'
  | 'SESSION_ALREADY_USED'
  | 'SESSION_CLIENT_MISMATCH'
  | 'TAB_LIST_REQUIRED'
  | 'TRANSFER_INVALID';

export class OwnershipError extends Error {
  readonly code: OwnershipErrorCode;

  // message — шаблон сервера без данных страницы; динамические вставки скрывает safeDiagnostic.
  constructor(code: OwnershipErrorCode, message: string = code) {
    super(
      message === code || message.startsWith(`${code}:`)
        ? message
        : `${code}: ${message}`,
    );
    this.name = 'OwnershipError';
    this.code = code;
    markToolError(this, this.message, code);
  }
}

export interface TabRecord extends TabKey {
  version: 1;
  ownerSessionId: string;
  revision: string;
  createdAt: number;
  updatedAt: number;
  transfer?: {tokenHash: string; expiresAt: number};
}

export interface SessionRecord {
  version: 1;
  sessionId: string;
  resumeTokenHash: string;
  createdAt: number;
}
