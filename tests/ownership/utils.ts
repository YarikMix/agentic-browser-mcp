/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {fork, type ChildProcess} from 'node:child_process';
import {createHash} from 'node:crypto';
import path from 'node:path';

import type {TabKey} from '../../src/ownership/types.js';
import {OwnershipStore} from '../../src/ownership/OwnershipStore.js';
import {TabSession} from '../../src/ownership/TabSession.js';
import {TabRegistry} from '../../src/ownership/TabRegistry.js';

export interface SessionPair extends AsyncDisposable {
  store: OwnershipStore;
  a: TabSession;
  b: TabSession;
  ra: TabRegistry;
  rb: TabRegistry;
}

export function createSessionPair(root: string): SessionPair {
  const store = new OwnershipStore(root);
  const stateDir = path.join(root, 'client-sessions');
  const a = new TabSession(store, stateDir);
  const b = new TabSession(new OwnershipStore(root), stateDir);
  const ra = new TabRegistry(store, a);
  const rb = new TabRegistry(new OwnershipStore(root), b);
  return {
    store,
    a,
    b,
    ra,
    rb,
    async [Symbol.asyncDispose]() {
      await Promise.all([ra.close(), rb.close()]);
      await Promise.all([a.close(), b.close()]);
    },
  };
}

export function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function tabPath(root: string, tab: TabKey): string {
  return path.join(
    root,
    'tabs',
    hash(tab.browserId),
    `${hash(JSON.stringify([tab.browserId, tab.targetId]))}.json`,
  );
}

export function lockPath(root: string, key: string): string {
  return path.join(root, 'locks', `${hash(key)}.lock`);
}

interface WorkerMessage {
  event: string;
  code?: string;
  pid?: number;
  resumeToken?: string;
  sessionId?: string;
}

function isWorkerMessage(value: unknown): value is WorkerMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'event' in value &&
    typeof value.event === 'string'
  );
}

export interface OwnershipWorker extends AsyncDisposable {
  child: ChildProcess;
  exited: Promise<void>;
  send(command?: string): void;
  next(): Promise<WorkerMessage>;
}

export async function startWorker(
  root: string,
  key: string,
  mode: string = 'hold',
): Promise<OwnershipWorker> {
  const child = fork(
    new URL('./fixtures/worker.js', import.meta.url),
    [root, key, mode],
    {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    },
  );
  const messages: WorkerMessage[] = [];
  let notify: (() => void) | undefined;
  const exited = new Promise<void>((resolve, reject) => {
    child.once('exit', () => resolve());
    child.once('error', reject);
  });
  child.on('message', (message: unknown) => {
    assert.ok(isWorkerMessage(message));
    messages.push(message);
    notify?.();
  });
  const worker: OwnershipWorker = {
    child,
    exited,
    send(command = 'continue') {
      child.send(command);
    },
    async next(): Promise<WorkerMessage> {
      while (messages.length === 0) {
        await new Promise<void>((resolve, reject) => {
          const timeout = setTimeout(
            () => reject(new Error('Ownership worker response timed out')),
            10000,
          );
          notify = () => {
            clearTimeout(timeout);
            resolve();
          };
        });
      }
      const message = messages.shift();
      assert.ok(message);
      return message;
    },
    async [Symbol.asyncDispose]() {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await exited;
    },
  };
  assert.equal((await worker.next()).event, 'ready');
  return worker;
}
