// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {InstalledTabBridgeState} from './agentChrome/bridge-state.mjs';
import {
  probeAgentChrome,
  type AgentChromeProbeResult,
} from './agentChrome/startup.mjs';
import {BUILD_INFO} from './buildInfo.js';
import {BrowserManager} from './BrowserManager.js';
import {readBrowserTargetSnapshot} from './BrowserTargetSnapshot.js';
import {DEFAULT_TAB_OWNERSHIP_DIR} from './config/mcp-options.js';
import {FileLocks, type FileLease} from './ownership/FileLocks.js';
import {TabSwitchBridge} from './TabSwitchBridge.js';
import type {Browser} from './third_party/browser.js';
import {loadBrowser} from './third_party/index.js';
import {isCookieProtocolLoggingEnabled} from './utils/logger.js';
import {raceWithTimeout} from './utils/raceWithTimeout.js';
import {
  TAB_SWITCH_CONTROL_URL,
  TAB_SWITCH_EXTENSION_ID,
  TAB_SWITCH_VERSION,
} from './utils/tabSwitchOrigin.js';

export interface BridgeUpdateResult {
  status:
    'installed' | 'updated' | 'verified' | 'deferred' | 'blocked' | 'uncertain';
  stage?:
    | 'state'
    | 'lease'
    | 'listener'
    | 'processes'
    | 'payload'
    | 'inventory'
    | 'load'
    | 'hello'
    | 'cleanup';
  code?:
    | 'not-opted-in'
    | 'busy'
    | 'closed'
    | 'legacy-process'
    | 'unverified'
    | 'pending'
    | 'cancelled'
    | 'failed';
}

interface BridgeConnection {
  browser: Browser;
  disconnect(): Promise<void>;
}

interface UpdateOptions {
  state: InstalledTabBridgeState;
  locks: Pick<FileLocks, 'tryAcquire'>;
  probe(signal: AbortSignal): Promise<AgentChromeProbeResult>;
  connect(endpoint: string): Promise<BridgeConnection>;
  bridge(browser: Browser): TabSwitchBridge | Promise<TabSwitchBridge>;
}

// Порядок: update.lock установщика → этот lease → guards пары; обратного захвата нет.
const leaseKey = 'tab-switch:127.0.0.1:9333';

export async function acquireTabBridgeLease(
  signal: AbortSignal,
): Promise<FileLease> {
  signal.throwIfAborted();
  const lease = await new FileLocks(DEFAULT_TAB_OWNERSHIP_DIR).tryAcquire(
    leaseKey,
  );
  if (!lease) {
    throw new Error('Tab bridge operation is busy');
  }
  if (signal.aborted) {
    await lease.release();
    signal.throwIfAborted();
  }
  return lease;
}

export class TabBridgeUpdate {
  readonly #options: UpdateOptions;

  constructor(options: UpdateOptions) {
    this.#options = options;
  }

  async sync(signal: AbortSignal): Promise<BridgeUpdateResult> {
    let lease: FileLease | undefined;
    let result: BridgeUpdateResult;
    try {
      if (!(await this.#options.state.enabled())) {
        return {status: 'deferred', stage: 'state', code: 'not-opted-in'};
      }
      signal.throwIfAborted();
      lease = await this.#options.locks.tryAcquire(leaseKey);
      if (!lease) {
        return {status: 'blocked', stage: 'lease', code: 'busy'};
      }
      result = await this.#sync(signal);
    } catch {
      result = {
        status: 'blocked',
        stage: 'state',
        code: signal.aborted ? 'cancelled' : 'unverified',
      };
    }
    if (lease) {
      try {
        await lease.release();
      } catch {
        return {status: 'uncertain', stage: 'cleanup', code: 'failed'};
      }
    }
    return result;
  }

  // Вызывается только под уже удерживаемым общим lease, в том числе до эффектов open_tab_pair.
  async syncConnected(
    browser: Browser,
    signal: AbortSignal,
  ): Promise<BridgeUpdateResult> {
    return await this.#sync(signal, browser);
  }

  async syncUnderLease(signal: AbortSignal): Promise<BridgeUpdateResult> {
    return await this.#sync(signal);
  }

  async #sync(
    signal: AbortSignal,
    suppliedBrowser?: Browser,
  ): Promise<BridgeUpdateResult> {
    const {state} = this.#options;
    let stage: BridgeUpdateResult['stage'] = 'state';
    let fenced = false;
    let connection: BridgeConnection | undefined;
    let result: BridgeUpdateResult = {
      status: 'blocked',
      stage,
      code: 'unverified',
    };
    let verified = false;
    let refusalCode: BridgeUpdateResult['code'] = 'unverified';
    const bounded = <T>(value: Promise<T>): Promise<T> =>
      raceWithTimeout(value, {
        timeoutMs: 5000,
        signal,
        createError: () => new Error('Tab bridge update timed out'),
      });
    const current = async (
      browser: Browser,
      endpoint: string,
    ): Promise<void> => {
      signal.throwIfAborted();
      await state.assertCurrent();
      signal.throwIfAborted();
      if (!browser.connected || browser.wsEndpoint() !== endpoint) {
        throw new Error('Browser generation changed');
      }
    };
    try {
      if (!(await state.enabled())) {
        return {status: 'deferred', stage: 'state', code: 'not-opted-in'};
      }
      signal.throwIfAborted();
      await state.assertCurrent();
      if (await state.pending()) {
        return {status: 'uncertain', stage: 'state', code: 'pending'};
      }
      stage = 'payload';
      const verifiedPath = await state.resolve();
      signal.throwIfAborted();
      stage = 'processes';
      if (await state.legacyProcesses()) {
        return {status: 'deferred', stage, code: 'legacy-process'};
      }
      signal.throwIfAborted();
      stage = 'listener';
      const proof = await this.#options.probe(signal);
      signal.throwIfAborted();
      if (proof.status === 'closed') {
        return {status: 'deferred', stage, code: 'closed'};
      }
      if (proof.status !== 'ready') {
        return {status: 'blocked', stage, code: 'unverified'};
      }
      let browser = suppliedBrowser;
      if (!browser) {
        connection = await this.#options.connect(proof.endpoint);
        browser = connection.browser;
      }
      await current(browser, proof.endpoint);
      stage = 'inventory';
      const targets = await bounded(readBrowserTargetSnapshot(browser));
      signal.throwIfAborted();
      if (
        targets.some(
          target => target.url.split(/[?#]/, 1)[0] === TAB_SWITCH_CONTROL_URL,
        )
      ) {
        refusalCode = 'busy';
        throw new Error('Tab bridge control is busy');
      }
      const extensions = await bounded(browser.extensions());
      const installed = extensions.get(TAB_SWITCH_EXTENSION_ID);
      let success: BridgeUpdateResult['status'] = 'installed';
      let needsLoad = true;
      if (installed) {
        if (
          !installed.enabled ||
          installed.id !== TAB_SWITCH_EXTENSION_ID ||
          installed.name !== 'Agentic Browser Tab Switch' ||
          !['1.1', TAB_SWITCH_VERSION].includes(installed.version) ||
          !path.isAbsolute(installed.path)
        ) {
          throw new Error('Installed bridge is not eligible');
        }
        success = 'updated';
        if (
          installed.path === verifiedPath &&
          installed.version === TAB_SWITCH_VERSION
        ) {
          needsLoad = false;
          success = 'verified';
        } else {
          await state.checkExisting(installed.path, installed.version);
        }
      }
      await current(browser, proof.endpoint);
      // Проверяем байты повторно непосредственно перед публикацией необратимого барьера.
      if ((await state.resolve()) !== verifiedPath) {
        throw new Error('Payload changed');
      }
      const rechecked = await this.#options.probe(signal);
      if (
        rechecked.status !== 'ready' ||
        rechecked.endpoint !== proof.endpoint
      ) {
        throw new Error('Listener changed');
      }
      await current(browser, proof.endpoint);
      if (await state.legacyProcesses()) {
        refusalCode = 'legacy-process';
        throw new Error('An old runtime appeared');
      }
      const finalTargets = await bounded(readBrowserTargetSnapshot(browser));
      if (
        finalTargets.some(
          target => target.url.split(/[?#]/, 1)[0] === TAB_SWITCH_CONTROL_URL,
        )
      ) {
        refusalCode = 'busy';
        throw new Error('Tab bridge control appeared');
      }
      signal.throwIfAborted();
      fenced = true;
      await state.fence();
      signal.throwIfAborted();
      await current(browser, proof.endpoint);
      if (needsLoad) {
        stage = 'load';
        const loaded = await bounded(browser.installExtension(verifiedPath));
        if (loaded.id !== TAB_SWITCH_EXTENSION_ID) {
          throw new Error('Load returned a different identity');
        }
      }
      stage = 'inventory';
      await current(browser, proof.endpoint);
      const confirmed = (await bounded(browser.extensions())).get(
        TAB_SWITCH_EXTENSION_ID,
      );
      if (
        !confirmed ||
        confirmed.id !== TAB_SWITCH_EXTENSION_ID ||
        confirmed.name !== 'Agentic Browser Tab Switch' ||
        confirmed.version !== TAB_SWITCH_VERSION ||
        !confirmed.enabled ||
        confirmed.path !== verifiedPath
      ) {
        throw new Error('Installed bridge was not confirmed');
      }
      stage = 'hello';
      await (
        await this.#options.bridge(browser)
      ).withObservation(signal, async () => {});
      await current(browser, proof.endpoint);
      verified = true;
      result = {status: success};
    } catch {
      result = {
        status: fenced ? 'uncertain' : 'blocked',
        stage,
        code: signal.aborted ? 'cancelled' : refusalCode,
      };
    } finally {
      if (connection) {
        try {
          await connection.disconnect();
        } catch {
          verified = false;
          result = {
            status: fenced ? 'uncertain' : 'blocked',
            stage: 'cleanup',
            code: 'failed',
          };
        }
      }
    }
    if (verified) {
      try {
        signal.throwIfAborted();
        await state.complete();
      } catch {
        result = {
          status: 'uncertain',
          stage: 'state',
          code: signal.aborted ? 'cancelled' : 'failed',
        };
      }
    }
    return result;
  }
}

async function installedState(): Promise<InstalledTabBridgeState> {
  const root = path.join(
    await fs.realpath(os.homedir()),
    '.local/share/agentic-browser-omp',
  );
  const release = fileURLToPath(new URL('../../../../../', import.meta.url));
  return new InstalledTabBridgeState(root, path.resolve(release), BUILD_INFO);
}

function installedUpdater(state: InstalledTabBridgeState): TabBridgeUpdate {
  return new TabBridgeUpdate({
    state,
    locks: new FileLocks(DEFAULT_TAB_OWNERSHIP_DIR),
    probe: signal => {
      if (os.platform() !== 'darwin' || isCookieProtocolLoggingEnabled()) {
        return Promise.resolve({status: 'blocked'});
      }
      return probeAgentChrome({signal});
    },
    connect: async endpoint => {
      const {puppeteer} = await loadBrowser();
      puppeteer.setFollowSymlinks(false);
      const browser = await puppeteer.connect({
        browserWSEndpoint: endpoint,
        defaultViewport: null,
        targetFilter: BrowserManager.makeTargetFilter(true),
        logger: undefined,
        wsOptions: {handshakeTimeout: 5000},
      });
      return {
        browser,
        disconnect: async () => {
          await browser.disconnect();
        },
      };
    },
    bridge: async browser => {
      const {CdpBrowser} = await loadBrowser();
      return new TabSwitchBridge(
        browser instanceof CdpBrowser ? browser._connection : undefined,
      );
    },
  });
}

export async function syncInstalledTabBridge(): Promise<BridgeUpdateResult> {
  try {
    return await installedUpdater(await installedState()).sync(
      new AbortController().signal,
    );
  } catch {
    return {status: 'blocked', stage: 'state', code: 'unverified'};
  }
}

export async function installedTabBridgeOptIn(): Promise<boolean> {
  return await (await installedState()).enabled();
}

export async function syncConnectedTabBridge(
  browser: Browser,
  signal: AbortSignal,
): Promise<BridgeUpdateResult> {
  try {
    return await installedUpdater(await installedState()).syncConnected(
      browser,
      signal,
    );
  } catch {
    return {status: 'blocked', stage: 'state', code: 'unverified'};
  }
}

export interface InstalledTabBridgeActivation {
  prepare(): Promise<void>;
  sync(): Promise<BridgeUpdateResult>;
}

// Установщик держит update.lock до входа и вызывает activate внутри callback перед prepare.
export async function withInstalledTabBridgeUpdate<T>(
  action: (activation: InstalledTabBridgeActivation) => Promise<T>,
): Promise<T> {
  const signal = new AbortController().signal;
  const state = await installedState();
  await state.assertUpdateLock();
  const lease = await acquireTabBridgeLease(signal);
  let active = true;
  try {
    const updater = installedUpdater(state);
    const assertActive = (): void => {
      if (!active) {
        throw new Error('Tab bridge activation scope ended');
      }
    };
    return await action({
      prepare: async () => {
        assertActive();
        await state.prepare();
      },
      sync: async () => {
        assertActive();
        return await updater.syncUnderLease(signal);
      },
    });
  } finally {
    active = false;
    await lease.release();
  }
}
