/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';

import {isNativeAgentChrome} from './agentChrome/startup.mjs';
import {readBrowserTargetSnapshot} from './BrowserTargetSnapshot.js';
import type {ClickDiagnostic} from './ClickDiagnostic.js';
import type {UncaughtError} from './collectors/PageCollector.js';
import {ServiceWorkerCollector} from './collectors/ServiceWorkerCollector.js';
import type {ParsedArguments} from './config/mcp-options.js';
import type {ReadonlyServerConfig} from './config/ServerConfig.js';
import {overrideDevToolsGlobals} from './devtools/DevtoolsUtils.js';
import {McpPage} from './McpPage.js';
import {McpWorker} from './McpWorker.js';
import type {NavigationDiagnostic} from './NavigationDiagnostic.js';
import {
  listCookies,
  deleteCookies,
  type CookieListInput,
  type CookieDeleteInput,
  type CookieListing,
  type CookieDeletion,
} from './network/Cookies.js';
import type {
  NetworkOverrideInput,
  NetworkOverrideMeasurementState,
  OverrideAddResult,
  OverrideListing,
  OverrideRemoveResult,
  OverrideClearResult,
} from './network/NetworkOverrideRule.js';
import {NetworkOverrides} from './network/NetworkOverrides.js';
import {
  OwnershipError,
  type OwnershipCommand,
  type OwnershipResult,
  type SessionInfo,
  type SessionBootstrapResult,
} from './ownership/types.js';
import type {
  HeapSnapshotManager,
  HeapSnapshotAggregateData,
  HeapSnapshotDiff,
  HeapSnapshotDetailedClassDiff,
  DuplicateStringGroup,
  HeapEdgesQueryOptions,
  HeapQueryOptions,
} from './processors/HeapSnapshotManager.js';
import type {TraceResult} from './processors/PerformanceTrace.js';
import {
  acquireTabBridgeLease,
  assertInstalledTabBridgeReady,
  syncConnectedTabBridge,
} from './TabBridgeUpdate.js';
import type {TabOwnershipContext} from './TabOwnershipContext.js';
import {TabPairs} from './TabPairs.js';
import {TabSwitchBridge} from './TabSwitchBridge.js';
import {
  CdpBrowser,
  Locator,
  type Browser,
  type BrowserContext,
  type Connection,
  type ConsoleMessage,
  type HTTPRequest,
  type GetPWAStateOptions,
  type InstallPWAOptions,
  type LaunchPWAOptions,
  type Page,
  type Protocol,
  type PWAState,
  type Target,
  type UninstallPWAOptions,
  type Extension,
  type DevTools,
} from './third_party/browser.js';
import {Mutex, type Root} from './third_party/index.js';
import {ToolCategory} from './tools/categories.js';
import {
  CLOSE_PAGE_ERROR,
  isCapabilityEnabled,
  type BrowserlessContext,
  type CapabilityGate,
  type Context,
  type PageOwnershipView,
  type DevToolsData,
  type SupportedExtensions,
  type TabPairReceipt,
  type TabSwitchReceipt,
} from './tools/ToolDefinition.js';
import type {Logger} from './types.js';
import {validateCapturedPopupUrl} from './utils/backgroundPopup.js';
import {
  fileUrlToPathWithPosixFallback,
  getTempFilePath,
  resolveCanonicalPath,
} from './utils/files.js';
import {escapeForLog, redactUrlForLogging} from './utils/logger.js';
import {
  fetchWithValidatedRedirects,
  validateUrlNotBlocked,
  validateNetworkUrl,
} from './utils/network.js';
import {raceWithTimeout} from './utils/raceWithTimeout.js';
import type {TaskQueue, TaskRunner} from './utils/TaskRunner.js';
import {isAllowedUrl, validateUrl} from './utils/url.js';

export interface McpContextOptions {
  config: ReadonlyServerConfig;
  tabOwnership: TabOwnershipContext;
  // Custom navigation timeout in milliseconds to override default.
  navigationTimeout?: number;
  // Shared heap snapshot manager to preserve loaded snapshots across browser reconnects.
  heapSnapshotManager: HeapSnapshotManager;
  // Creates the context queue and the page queues.
  taskRunner: TaskRunner;
  // Returns the browser to use. Called by ensureBrowser(), so the browser
  // connection is only established once a tool needs it.
  getBrowser: (deadline?: number, signal?: AbortSignal) => Promise<Browser>;
  assertTabPairBrowser?: (
    browser: Browser,
    signal: AbortSignal,
  ) => Promise<void>;
}

interface OptionGate {
  options: ReadonlyArray<keyof ParsedArguments>;
}

type FeatureController =
  | {
      gate: OptionGate;
      onChange(context: McpContext): Promise<unknown> | void;
    }
  | {
      gate: CapabilityGate;
      onDisable(context: McpContext): Promise<void> | void;
    };

function hasOptionChanged(
  gate: OptionGate,
  previousArgs: ParsedArguments,
  nextArgs: ParsedArguments,
): boolean {
  return gate.options.some(
    option => !isDeepStrictEqual(nextArgs[option], previousArgs[option]),
  );
}

const FEATURE_CONTROLLERS: readonly FeatureController[] = [
  {
    gate: {options: ['blockedUrlPattern', 'allowedUrlPattern']},
    onChange: context => context.syncNetworkRestrictions(),
  },
  {
    gate: {options: ['sourceMaps']},
    onChange: context => context.syncSourceMaps(),
  },
  {
    gate: {options: ['experimentalIncludeAllPages']},
    onChange: context => context.createPagesSnapshot(),
  },
  {
    gate: {category: ToolCategory.DEBUGGING},
    onDisable: context => context.releaseScreencasts(),
  },
  {
    gate: {category: ToolCategory.MEMORY, conditions: ['memoryDebugging']},
    onDisable: context => context.releaseHeapSnapshots(),
  },
  {
    gate: {category: ToolCategory.PERFORMANCE},
    onDisable: context => context.releasePerformanceTrace(),
  },
  {
    gate: {category: ToolCategory.DEBUGGING, conditions: ['devtoolsComments']},
    onDisable: context => context.releaseDevToolsComments(),
  },
];

// Page ids are handed out from a process-wide counter so they stay unique
// across all contexts, in particular across browser reconnects. An id issued
// before a reconnect then fails to resolve instead of hitting an unrelated
// page of the reconnected browser.
let nextPageId = 1;

// Chrome cannot cancel an extension install or uninstall, so this bounds only
// how long we wait.
const EXTENSION_OPERATION_TIMEOUT_MS = 30_000;

function extensionTimeoutError(
  action: 'install' | 'uninstall',
  timeoutMs: number,
): Error {
  if (action === 'install') {
    return new Error(
      `Timed out after ${timeoutMs}ms waiting for Chrome to install the ` +
        `extension. Chrome cannot cancel an in-flight install, so it may ` +
        `still complete. Check list_extensions before retrying.`,
    );
  }
  return new Error(
    `Timed out after ${timeoutMs}ms waiting for Chrome to uninstall the ` +
      `extension. Chrome cannot cancel an in-flight uninstall, so it may ` +
      `still complete. Check list_extensions before retrying: if the ` +
      `extension is already gone, a retry fails with "could not find ` +
      `extension".`,
  );
}

function raceExtensionOperation<T>(
  operation: Promise<T>,
  action: 'install' | 'uninstall',
): Promise<T> {
  return raceWithTimeout(operation, {
    timeoutMs: EXTENSION_OPERATION_TIMEOUT_MS,
    createError: () =>
      extensionTimeoutError(action, EXTENSION_OPERATION_TIMEOUT_MS),
  });
}

export class McpContext implements Context, BrowserlessContext {
  logger: Logger;

  #browser?: Browser;
  // Initialization of #browser, settles once its browser-dependent state is
  // ready.
  #browserReady?: Promise<void>;
  // Whether a browser connection was established before, so that switching to
  // a new browser surfaces a reconnect notice.
  #hasConnected = false;

  // Maps LLM-provided isolatedContext name → Puppeteer BrowserContext.
  #isolatedContexts = new Map<string, BrowserContext>();
  // Auto-generated name counter for when no name is provided.
  #nextIsolatedContextId = 1;

  // Cached McpWorker per target, reused across snapshots (mirrors #mcpPages) so
  // referential identity holds and workers can carry per-worker state later.
  #workers = new Map<Target, McpWorker>();

  #mcpPages = new Map<Target, McpPage>();
  #nativePairPages = new Map<Target, McpPage>();
  #pendingPairPages = new Set<Target>();
  #tabPairs?: TabPairs;
  /**
   * Queue for the browser-wide state (page list, selected page, trace
   * state). Every page queue is a child of it, so a task on it waits for
   * every page task and blocks later page tasks.
   */
  readonly taskQueue: TaskQueue;
  #taskRunner: TaskRunner;
  #pageTaskQueues = new Map<number, TaskQueue>();
  /**
   * Serializes `createPagesSnapshot()`. Two tasks on different page queues
   * can call it at the same time.
   */
  #pagesSnapshotMutex = new Mutex();
  #selectedPage?: McpPage;
  #selectedPageFallback?: {wasClosed: boolean};
  #selectedPageFallbackRead = false;

  #serviceWorkerCollector?: ServiceWorkerCollector;

  #reconnectNotice = false;
  #listedBrowser: Browser | undefined;

  #traceResults: TraceResult[] = [];

  #locatorClass: typeof Locator;
  #config: ReadonlyServerConfig;
  #options: McpContextOptions;
  #heapSnapshotManager: HeapSnapshotManager;
  #roots: Root[] | undefined = undefined;
  #networkOverrides: NetworkOverrides;
  #disposed = false;
  #ownedPageEffects = new Map<McpPage, number>();

  private constructor(
    logger: Logger,
    options: McpContextOptions,
    locatorClass: typeof Locator,
  ) {
    overrideDevToolsGlobals({
      loadResource: (url: string) => {
        return this.loadResource(url);
      },
    });

    this.logger = logger;
    this.#locatorClass = locatorClass;
    this.#taskRunner = options.taskRunner;
    this.taskQueue = options.taskRunner.createQueue();
    this.#config = options.config;
    this.#options = options;
    this.#networkOverrides = this.#createNetworkOverrides();
    this.#heapSnapshotManager = options.heapSnapshotManager;
  }

  #createNetworkOverrides(): NetworkOverrides {
    const context = this;
    return new NetworkOverrides({
      withOwnedPage: (page, action, internalRequest) =>
        this.#withOwnedPage(
          page.id,
          action,
          true,
          internalRequest ? page : undefined,
        ),
      get hasNetworkRestrictions() {
        return context.#hasNetworkBlockOrAllowlist;
      },
    });
  }

  /**
   * The browser of the current connection. Throws if no browser connection was
   * established yet, see {@link McpContext.ensureBrowser}.
   */
  get browser(): Browser {
    if (!this.#browser) {
      throw new Error('Not connected to a browser.');
    }
    return this.#browser;
  }

  #allMcpPages(): Set<McpPage> {
    const pages = new Set(this.#mcpPages.values());
    for (const page of this.#nativePairPages.values()) {
      pages.add(page);
    }
    if (this.#selectedPage) {
      pages.add(this.#selectedPage);
    }
    return pages;
  }

  /**
   * Synchronizes browser/page state and releases state of capabilities that
   * transitioned from enabled to disabled after a config reload.
   */
  async onConfigChanged(previousArgs: ParsedArguments): Promise<void> {
    const nextArgs = this.#config.resolved;
    for (const controller of FEATURE_CONTROLLERS) {
      if ('onChange' in controller) {
        if (hasOptionChanged(controller.gate, previousArgs, nextArgs)) {
          await controller.onChange(this);
        }
      } else if (
        isCapabilityEnabled(controller.gate, previousArgs) &&
        !isCapabilityEnabled(controller.gate, nextArgs)
      ) {
        await controller.onDisable(this);
      }
    }
  }

  /**
   * Applies updated URL allowlist/blocklist rules to the connected browser and
   * clears incompatible page network throttling state.
   */
  async syncNetworkRestrictions(): Promise<void> {
    const {blockedUrlPattern, allowedUrlPattern} = this.#config.resolved;
    if (blockedUrlPattern || allowedUrlPattern) {
      for (const mcpPage of this.#allMcpPages()) {
        await mcpPage.clearNetworkConditions();
      }
    }
    if (this.#browser) {
      await this.#browser.restrictNetwork({
        blocklist: blockedUrlPattern,
        allowlist: allowedUrlPattern,
      });
    }
  }

  /**
   * Synchronizes the DevTools source maps setting across all pages.
   */
  syncSourceMaps(): void {
    for (const mcpPage of this.#allMcpPages()) {
      mcpPage.syncSourceMaps();
    }
  }

  /**
   * Stops and saves active screencast recordings across all pages.
   */
  async releaseScreencasts(
    reason = 'screencast tools were disabled',
  ): Promise<void> {
    for (const mcpPage of this.#allMcpPages()) {
      const screenRecorderData = mcpPage.getScreenRecorder();
      if (!screenRecorderData) {
        continue;
      }
      const {recorder, filePath} = screenRecorderData;
      try {
        await recorder.stop();
        mcpPage.setScreenRecorder(null);
        this.logger?.(
          `The screencast recording was stopped and saved to ${filePath} because ${reason}.`,
        );
      } catch (err) {
        this.logger?.('Failed to stop the screencast recording');
        throw err;
      }
    }
  }

  /**
   * Closes all loaded heap snapshots when memory tools are disabled.
   */
  releaseHeapSnapshots(): void {
    if (this.#heapSnapshotManager.hasSnapshots()) {
      this.#heapSnapshotManager.dispose();
      this.logger?.(
        'Loaded heap snapshots were closed because memory tools were disabled.',
      );
    }
  }

  /**
   * Discards recorded performance traces and stops any running trace.
   */
  async releasePerformanceTrace(
    reason = 'performance tools were disabled',
  ): Promise<void> {
    for (const mcpPage of this.#allMcpPages()) {
      if (!mcpPage.isRunningPerformanceTrace()) {
        continue;
      }
      try {
        await mcpPage.pptrPage.tracing.stop();
        mcpPage.setIsRunningPerformanceTrace(false);
      } catch (err) {
        this.logger?.('Failed to stop the performance trace');
        throw err;
      }
      this.logger?.(
        `The running performance trace was discarded because ${reason}.`,
      );
    }
    this.#traceResults = [];
  }

  /**
   * Disposes DevTools comment bridges across all pages when DevTools comment
   * tools are disabled.
   */
  releaseDevToolsComments(): void {
    for (const mcpPage of this.#allMcpPages()) {
      mcpPage.disposeCommentBridge();
    }
  }

  /**
   * Returns the browser, establishing the connection if needed. If the browser
   * changed since the last call (e.g. after a reconnect), all
   * browser-dependent state is rebuilt for the new browser.
   */
  async ensureBrowser(
    deadline?: number,
    signal?: AbortSignal,
  ): Promise<Browser> {
    if (this.#disposed) {
      throw new Error('MCP context is disposed');
    }
    if (this.#browser && !this.#browser.connected) {
      await this.disposeNetworkOverrides();
    }
    const browser = await this.#options.getBrowser(deadline, signal);
    signal?.throwIfAborted();
    if (this.#disposed) {
      throw new Error('MCP context is disposed');
    }
    if (browser === this.#browser && this.#browserReady) {
      // Joins a still pending initialization instead of handing out
      // half-initialized state.
      await this.#browserReady;
      return browser;
    }

    await this.disposeNetworkOverrides();
    if (this.#disposed) {
      throw new Error('MCP context is disposed');
    }
    if (browser === this.#browser && this.#browserReady) {
      await this.#browserReady;
      return browser;
    }
    this.#networkOverrides = this.#createNetworkOverrides();
    this.#resetBrowserState();
    this.#browser = browser;
    const ready = this.#initBrowserState(browser);
    this.#browserReady = ready;
    try {
      await ready;
      return browser;
    } catch (err) {
      // Leave no half-initialized state behind, the next call starts over. If
      // a later call already installed another browser, its state is left
      // intact.
      if (this.#browserReady === ready) {
        this.#resetBrowserState();
      }
      throw err;
    }
  }

  async #initBrowserState(browser: Browser): Promise<void> {
    const collector = new ServiceWorkerCollector(browser);
    this.#serviceWorkerCollector = collector;
    // All listeners are registered synchronously, before the first await. If
    // this call hangs and is abandoned by the tool-call timeout, a later call
    // that installs a different browser removes them in #resetBrowserState().
    browser.on('targetcreated', this.#onTargetCreated);
    browser.on('targetdestroyed', this.#onTargetDestroyed);
    browser.on('disconnected', this.#onDisconnected);
    await Promise.all([
      collector.init(this.createWorkersSnapshot()),
      this.createPagesSnapshot(),
    ]);
    // The state now belongs to the browser of a later call, leave it intact.
    if (this.#browser !== browser) {
      throw new Error('Browser was replaced while initializing.');
    }

    if (this.#hasConnected) {
      this.#reconnectNotice = true;
    }
    this.#hasConnected = true;
  }

  #resetBrowserState(): void {
    this.#tabPairs?.dispose();
    this.#tabPairs = undefined;
    this.#listedBrowser = undefined;
    this.#browser?.off('targetcreated', this.#onTargetCreated);
    this.#browser?.off('targetdestroyed', this.#onTargetDestroyed);
    this.#browser?.off('disconnected', this.#onDisconnected);

    this.#serviceWorkerCollector?.dispose();
    for (const mcpPage of this.#allMcpPages()) {
      this.#disposeMcpPage(mcpPage);
    }
    this.#mcpPages.clear();
    this.#nativePairPages.clear();
    this.#pendingPairPages.clear();
    this.#workers.clear();
    // Isolated contexts are intentionally not closed here.
    // Either the entire browser will be closed or we disconnect
    // without destroying browser state.
    this.#isolatedContexts.clear();
    this.#nextIsolatedContextId = 1;
    this.#selectedPage = undefined;
    this.#selectedPageFallback = undefined;
    this.#selectedPageFallbackRead = false;
    this.#traceResults = [];
    this.#serviceWorkerCollector = undefined;
    this.#browser = undefined;
    this.#browserReady = undefined;
  }

  /**
   * Releases all state bound to the current browser connection before the
   * browser is closed or disconnected, while preserving `#hasConnected` so the
   * next connection surfaces a reconnect notice.
   */
  async onBrowserClosed(): Promise<void> {
    if (!this.#browser) {
      return;
    }
    await this.disposeNetworkOverrides();
    this.#resetBrowserState();
  }

  dispose(): void {
    this.#disposed = true;
    void this.disposeNetworkOverrides().catch(() => {
      this.logger?.('Failed to dispose network overrides');
    });
    this.#resetBrowserState();
  }

  #onTargetCreated = (target: Target): void => {
    try {
      if (!this.#isPageTarget(target)) {
        return;
      }
      this.#createMcpPage(target);
    } catch {
      this.logger?.('Error handling targetcreated');
    }
  };

  #onTargetDestroyed = (target: Target): void => {
    try {
      const mcpPage =
        this.#mcpPages.get(target) ??
        this.#nativePairPages.get(target) ??
        (this.#selectedPage?.target === target
          ? this.#selectedPage
          : undefined);
      if (mcpPage) {
        this.#networkOverrides.targetDestroyed(mcpPage);
        this.#disposeMcpPage(mcpPage);
        this.#mcpPages.delete(target);
      }
      this.#workers.delete(target);
    } catch {
      this.logger?.('Error handling targetdestroyed');
    }
  };

  #onDisconnected = (): void => {
    for (const page of this.#allMcpPages()) {
      page.invalidateClickDiagnostic();
    }
    this.#tabPairs?.dispose();
    this.#tabPairs = undefined;
    void this.disposeNetworkOverrides().catch(() => {
      this.logger?.('Failed to dispose network overrides after disconnect');
    });
  };

  static create(
    logger: Logger,
    opts: McpContextOptions,
    /* Let tests use unbundled Locator class to avoid overly strict checks within puppeteer that fail when mixing bundled and unbundled class instances */
    locatorClass: typeof Locator = Locator,
  ): McpContext {
    return new McpContext(logger, opts, locatorClass);
  }

  static resetPageIdsForTesting(): void {
    nextPageId = 1;
  }

  static resetWorkerIdsForTesting(): void {
    McpWorker.resetIdsForTesting();
  }

  roots(): Root[] {
    return [
      ...(this.#roots ?? []),
      {
        uri: pathToFileURL(os.tmpdir()).href,
        name: 'temp',
      },
    ];
  }

  setRoots(roots: Root[] | undefined): void {
    this.#roots = roots;
  }

  /**
   * Validates that the filePath is allowed according to the roots configuration.
   * Tolerates if parts of the filePath do not exist yet but the file access to
   * the resolved should only be allowed without following symlinks.
   */
  async validatePath(filePath: string): Promise<string>;
  async validatePath(filePath?: undefined): Promise<undefined>;
  async validatePath(filePath?: string): Promise<string | undefined>;
  async validatePath(filePath?: string): Promise<string | undefined> {
    if (filePath === undefined) {
      return undefined;
    }

    let canonicalPath: string;

    try {
      canonicalPath = await resolveCanonicalPath(filePath);
    } catch (err) {
      console.error('[MCP Context] Error resolving real path');
      throw new Error(
        `Access denied: Cannot resolve base path for ${escapeForLog(filePath)}.`,
        {cause: err},
      );
    }

    // roots() always returns at least the temp directory, even if the
    // connecting client never negotiated the optional `roots` capability.
    // Path validation must not be skipped just because no workspace roots
    // were configured.
    const roots = this.roots();

    let allowed = false;
    const resolvedRoots = await Promise.allSettled(
      roots.map(async root => {
        const rootPathUri = root.uri;
        const rootPath = path.resolve(
          fileUrlToPathWithPosixFallback(rootPathUri),
        );
        return await fs.realpath(rootPath);
      }),
    );

    for (const result of resolvedRoots) {
      if (result.status === 'fulfilled') {
        const canonicalRoot = result.value;
        // A filesystem root such as `/` or `C:\` already ends with the
        // separator; appending another one would match no path below it.
        const rootPrefix = canonicalRoot.endsWith(path.sep)
          ? canonicalRoot
          : canonicalRoot + path.sep;
        if (
          canonicalPath === canonicalRoot ||
          canonicalPath.startsWith(rootPrefix)
        ) {
          allowed = true;
          break;
        }
      } else {
        console.warn('[MCP Context] Could not resolve configured root');
        // Skip this root if it cannot be resolved.
      }
    }

    if (!allowed) {
      throw new Error(
        `Access denied: path ${escapeForLog(filePath)} (canonical: ${escapeForLog(canonicalPath)}) is not within any of the configured workspace roots.`,
      );
    }

    return canonicalPath || path.resolve(filePath);
  }

  async ensureExtension<Extension extends `.${string}`>(
    filePath: string,
    extension: Extension,
  ): Promise<`${string}${Extension}`> {
    const resolved = await this.validatePath(filePath);
    const currentExtension = path.extname(resolved);
    const outputPath: `${string}${Extension}` = `${resolved.slice(
      0,
      resolved.length - currentExtension.length,
    )}${extension}`;
    return outputPath;
  }

  async newPage(
    background?: boolean,
    isolatedContextName?: string,
  ): Promise<McpPage> {
    return await this.#options.tabOwnership.withActiveSession(async () => {
      let page: Page;
      if (isolatedContextName !== undefined) {
        let ctx = this.#isolatedContexts.get(isolatedContextName);
        if (!ctx) {
          ctx = await this.browser.createBrowserContext();
          this.#isolatedContexts.set(isolatedContextName, ctx);
        }
        page = await ctx.newPage({background});
      } else {
        page = await this.browser.newPage({background});
      }
      const mcpPage = this.#createMcpPage(page.target());
      await this.#options.tabOwnership.registerCreated(mcpPage.targetId, () =>
        page.close({runBeforeUnload: false}),
      );
      await mcpPage.init({emulateFocus: true});
      this.selectPage(mcpPage);
      await this.createPagesSnapshot();
      return mcpPage;
    });
  }

  async #assertTabPairBrowser(
    browser: Browser,
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.#options.assertTabPairBrowser) {
      throw new Error('Tab pair browser identity verification is unavailable.');
    }
    await this.#options.assertTabPairBrowser(browser, signal);
    signal.throwIfAborted();
    if (this.#disposed || this.#browser !== browser || !browser.connected) {
      throw new Error('Tab pair browser changed during identity verification.');
    }
  }

  async #getTabPairs(signal: AbortSignal): Promise<TabPairs> {
    if (!this.#tabPairs) {
      const browser = this.browser;
      await this.#assertTabPairBrowser(browser, signal);
      if (this.#tabPairs) {
        return this.#tabPairs;
      }
      this.#tabPairs = new TabPairs({
        acquireLease: acquireTabBridgeLease,
        assertNoPending: async (signal, lease) => {
          if (
            isNativeAgentChrome({
              platform: os.platform(),
              marker: process.env['CHROME_DEVTOOLS_MCP_NATIVE_TRANSPORT'],
              ...this.#config.resolved,
            })
          ) {
            await assertInstalledTabBridgeReady(signal, lease);
          }
        },
        beforeOpen: async (signal, lease) => {
          if (
            !isNativeAgentChrome({
              platform: os.platform(),
              marker: process.env['CHROME_DEVTOOLS_MCP_NATIVE_TRANSPORT'],
              ...this.#config.resolved,
            })
          ) {
            return;
          }
          const result = await syncConnectedTabBridge(browser, signal, lease);
          if (
            result.status === 'installed' ||
            result.status === 'updated' ||
            result.status === 'verified' ||
            result.code === 'not-opted-in'
          ) {
            return;
          }
          throw new Error(`Tab bridge update ${result.status}: ${result.code}`);
        },
        assertEligible: signal => this.#assertTabPairBrowser(browser, signal),
        browser,
        ownership: this.#options.tabOwnership,
        config: this.#config,
        bridge: new TabSwitchBridge(
          browser instanceof CdpBrowser ? browser._connection : undefined,
        ),
        createPage: target => {
          if (
            this.#mcpPages.has(target) ||
            this.#nativePairPages.has(target) ||
            this.#selectedPage?.target === target
          ) {
            throw new Error('Tab pair cannot reuse an existing page wrapper');
          }
          const page = new McpPage(target, nextPageId++, {
            config: this.#config,
            locatorClass: this.#locatorClass,
            navigationTimeout: this.#options.navigationTimeout,
            nativeVisibility: true,
          });
          this.#nativePairPages.set(target, page);
          this.#pendingPairPages.add(target);
          return page;
        },
        isCurrent: page =>
          !this.#disposed &&
          this.#browser === browser &&
          (this.#nativePairPages.get(page.target) === page ||
            this.#mcpPages.get(page.target) === page),
        publish: page => {
          if (this.#isVisiblePage(page.target.type(), page.url())) {
            this.#mcpPages.set(page.target, page);
          }
        },
        finishCreation: page => {
          this.#pendingPairPages.delete(page.target);
          if (page.isClosed()) {
            this.#nativePairPages.delete(page.target);
          }
        },
        select: page => this.selectPage(page),
        isVisible: info => this.#isVisiblePage(info.type, info.url),
      });
    }
    return this.#tabPairs;
  }

  async openTabPair(
    input: {firstUrl: string; secondUrl: string},
    signal: AbortSignal,
  ): Promise<TabPairReceipt> {
    return await (await this.#getTabPairs(signal)).open(input, signal);
  }

  async switchTab(
    input: {fromPageId: number; pageId: number},
    signal: AbortSignal,
  ): Promise<TabSwitchReceipt> {
    return await (await this.#getTabPairs(signal)).switch(input, signal);
  }

  async openBackgroundPopup(
    sourcePageId: number,
    capturedUrl: string,
    expectedUrl: string,
  ): Promise<number> {
    const source = this.getPageById(sourcePageId);
    const browser = this.browser;
    const assertSource = (): void => {
      if (!this.#ownedPageEffects.has(source)) {
        throw new Error(
          'Background popup requires the existing source ownership scope.',
        );
      }
      if (
        this.#disposed ||
        this.#browser !== browser ||
        !browser.connected ||
        source.isClosed() ||
        this.#mcpPages.get(source.target) !== source
      ) {
        throw new Error(
          'The background popup source document is no longer current.',
        );
      }
    };
    assertSource();
    using sourceDocument = source.takePopupCapture(capturedUrl);
    const destination = validateCapturedPopupUrl(capturedUrl, expectedUrl);
    try {
      const {javascriptEvaluation, categoryExtensions, fileNavigations} =
        this.#config.resolved;
      validateUrl(destination.href, {
        javascriptEvaluation,
        categoryExtensions,
        fileNavigations,
      });
      validateNetworkUrl(destination, this.#config.resolved);
    } catch (error) {
      throw new Error(
        'The background popup destination is blocked by server URL policy.',
        {cause: error},
      );
    }
    const assertDocument = async (): Promise<void> => {
      assertSource();
      let current = false;
      try {
        current = await sourceDocument.evaluate(
          source => source === window.document && source.defaultView === window,
        );
      } catch {
        // A destroyed execution context is a replaced source, never a replay.
      }
      assertSource();
      if (!current) {
        throw new Error('The background popup source document changed.');
      }
    };
    await assertDocument();
    const browserContext = source.pptrPage.browserContext();
    let popupId: number | undefined;
    try {
      const popup = await browserContext.newPage({background: true});
      assertSource();
      const tracked = this.#createMcpPage(popup.target());
      popupId = tracked.id;
      if (tracked === source) {
        throw new Error(
          'Background popup target changed. Inspect tabs; do not repeat the click.',
        );
      }
      return await this.#options.tabOwnership.withUnownedTab(
        tracked.targetId,
        async () => {
          await assertDocument();
          if (
            popup.isClosed() ||
            popup.browserContext() !== browserContext ||
            popup.url() !== 'about:blank' ||
            this.#mcpPages.get(popup.target()) !== tracked
          ) {
            throw new Error(
              'Background popup target changed. Inspect tabs; do not repeat the click.',
            );
          }
          await popup.goto(destination.href, {
            timeout: source.pptrPage.getDefaultNavigationTimeout(),
          });
          await assertDocument();
          if (
            popup.isClosed() ||
            this.#mcpPages.get(popup.target()) !== tracked
          ) {
            throw new Error(
              'Background popup target changed. Inspect tabs; do not repeat the click.',
            );
          }
          return tracked.id;
        },
      );
    } catch (error) {
      throw new Error(
        `Background popup outcome is uncertain${popupId === undefined ? '' : ` for page ${popupId}`}. Inspect tabs; do not repeat the click.`,
        {cause: error},
      );
    }
  }

  async closePage(pageId: number): Promise<void> {
    const page = this.getPageById(pageId);
    await this.#options.tabOwnership.withOwnedTab(page.targetId, () =>
      this.#options.tabOwnership.withCloseGate(async () => {
        const targets = await readBrowserTargetSnapshot(this.browser);
        if (!targets.some(target => target.targetId === page.targetId)) {
          throw new OwnershipError('TAB_NOT_FOUND');
        }
        if (
          targets.filter(target => this.#isVisiblePage(target.type, target.url))
            .length <= 1
        ) {
          throw new Error(CLOSE_PAGE_ERROR);
        }
        await this.releaseNetworkOverridePage(page);
        await page.close();
        this.#disposeMcpPage(page);
        this.#mcpPages.delete(page.target);
        await this.#options.tabOwnership.forgetClosedLocked(page.targetId);
      }),
    );
  }

  async listCookies(input: CookieListInput): Promise<CookieListing> {
    return await this.withOwnedPage(input.pageId, async () => {
      const page = this.getPageById(input.pageId);
      if (page.isClosed() || !this.browser.connected) {
        throw new OwnershipError('TAB_NOT_FOUND');
      }
      return await listCookies(page.pptrPage.browserContext(), input);
    });
  }

  async deleteCookies(
    input: CookieDeleteInput,
    signal?: AbortSignal,
  ): Promise<CookieDeletion> {
    return await this.withOwnedPage(input.pageId, async () => {
      const page = this.getPageById(input.pageId);
      const browser = this.browser;
      if (page.isClosed() || !browser.connected) {
        throw new OwnershipError('TAB_NOT_FOUND');
      }
      return await deleteCookies(
        page.pptrPage.browserContext(),
        input,
        signal,
        async () => {
          // Блокировка владельца уже взята; повторно проверяем только живую цель.
          const targets = await readBrowserTargetSnapshot(browser);
          if (
            this.#browser !== browser ||
            !browser.connected ||
            page.isClosed() ||
            !targets.some(target => target.targetId === page.targetId)
          ) {
            throw new OwnershipError('TAB_NOT_FOUND');
          }
        },
      );
    });
  }

  async assertPageOwner(pageId: number): Promise<void> {
    await this.withOwnedPage(pageId, async () => {});
  }

  async withOwnedPage<T>(pageId: number, action: () => Promise<T>): Promise<T> {
    return await this.#withOwnedPage(pageId, action, false);
  }

  async #withOwnedPage<T>(
    pageId: number,
    action: () => Promise<T>,
    network: boolean,
    networkRequest?: McpPage,
  ): Promise<T> {
    const page = this.getPageById(pageId);
    const browser = this.browser;
    if (networkRequest && networkRequest.target !== page.target) {
      throw new OwnershipError('TAB_NOT_FOUND');
    }
    const effect = async (): Promise<T> => {
      const targets = await readBrowserTargetSnapshot(browser);
      if (
        this.#browser !== browser ||
        !targets.some(target => target.targetId === page.targetId)
      ) {
        throw new OwnershipError('TAB_NOT_FOUND');
      }
      this.#ownedPageEffects.set(
        page,
        (this.#ownedPageEffects.get(page) ?? 0) + 1,
      );
      try {
        return await action();
      } finally {
        const remaining = (this.#ownedPageEffects.get(page) ?? 0) - 1;
        if (remaining > 0) {
          this.#ownedPageEffects.set(page, remaining);
        } else {
          this.#ownedPageEffects.delete(page);
        }
      }
    };
    return network
      ? networkRequest
        ? await this.#options.tabOwnership.withOwnedNetworkRequest(
            page.targetId,
            effect,
          )
        : await this.#options.tabOwnership.withOwnedNetworkTab(
            page.targetId,
            effect,
          )
      : await this.#options.tabOwnership.withOwnedTab(page.targetId, effect);
  }

  async getNavigationOwnershipRevision(
    pageId: number,
  ): Promise<string | undefined> {
    const page = this.getPageById(pageId);
    try {
      const read = (): Promise<string> =>
        this.#options.tabOwnership.getOwnedRevisionLocked(page.targetId);
      if (this.#ownedPageEffects.has(page)) {
        return await read();
      }
      return await this.#options.tabOwnership.withOwnedTab(page.targetId, read);
    } catch {
      page.invalidateNavigationDiagnostic();
      page.invalidateClickDiagnostic();
      return undefined;
    }
  }

  async getLateClickDiagnostic(
    pageId: number,
  ): Promise<ClickDiagnostic | undefined> {
    let page: McpPage | undefined;
    try {
      page = this.getPageById(pageId);
      const browser = this.browser;
      const currentPage = page;
      return await this.#options.tabOwnership.withOwnedTab(
        currentPage.targetId,
        async () => {
          const revision =
            await this.#options.tabOwnership.getOwnedRevisionLocked(
              currentPage.targetId,
            );
          const targets = await readBrowserTargetSnapshot(browser);
          if (
            this.#disposed ||
            this.#browser !== browser ||
            !browser.connected ||
            this.getPageById(pageId) !== currentPage ||
            currentPage.isClosed() ||
            !targets.some(target => target.targetId === currentPage.targetId)
          ) {
            currentPage.invalidateClickDiagnostic();
            return undefined;
          }
          return currentPage.readClickDiagnostic(revision);
        },
      );
    } catch {
      page?.invalidateClickDiagnostic();
      return undefined;
    }
  }

  async getLateNavigationDiagnostic(
    pageId: number,
  ): Promise<NavigationDiagnostic | undefined> {
    let page: McpPage | undefined;
    try {
      page = this.getPageById(pageId);
      const browser = this.browser;
      const currentPage = page;
      return await this.#options.tabOwnership.withOwnedTab(
        currentPage.targetId,
        async () => {
          const revision =
            await this.#options.tabOwnership.getOwnedRevisionLocked(
              currentPage.targetId,
            );
          if (
            this.#disposed ||
            this.#browser !== browser ||
            !browser.connected ||
            this.getPageById(pageId) !== currentPage ||
            currentPage.isClosed()
          ) {
            currentPage.invalidateNavigationDiagnostic();
            return undefined;
          }
          return currentPage.readNavigationDiagnostic(revision);
        },
      );
    } catch {
      page?.invalidateNavigationDiagnostic();
      return undefined;
    }
  }

  async getPageOwnership(pageId: number): Promise<PageOwnershipView> {
    try {
      const ownership = await this.#options.tabOwnership.getOwnership(
        this.getPageById(pageId).targetId,
      );
      if (ownership.state === 'unowned') {
        this.getPageById(pageId).invalidateNavigationDiagnostic();
        return {state: 'unowned', canClose: false};
      }
      const {sessionId} = await this.#options.tabOwnership.sessionInfo();
      const self = ownership.sessionId === sessionId;
      if (!self) {
        this.getPageById(pageId).invalidateNavigationDiagnostic();
      }
      return {
        state: self ? 'self' : 'other',
        ownerSessionId: ownership.sessionId,
        canClose: self,
      };
    } catch (error: unknown) {
      return {
        state: 'unknown',
        canClose: false,
        errorCode:
          error instanceof OwnershipError
            ? error.code
            : 'OWNERSHIP_STORE_UNAVAILABLE',
      };
    }
  }

  getTabSessionInfo(): Promise<SessionInfo> {
    return this.#options.tabOwnership.sessionInfo();
  }

  async bootstrapTabSession(
    client: string,
    conversationId: string,
  ): Promise<SessionBootstrapResult> {
    const wasOmp = this.#options.tabOwnership.isOmp;
    const result = await this.#options.tabOwnership.bootstrap(
      client,
      conversationId,
    );
    if (!wasOmp && this.#options.tabOwnership.isOmp) {
      this.#listedBrowser = undefined;
    }
    return result;
  }

  captureTabListAdmission(): Browser | undefined {
    return this.#options.tabOwnership.isOmp &&
      this.#browser?.connected &&
      this.#listedBrowser === this.#browser
      ? this.#browser
      : undefined;
  }

  assertTabListCurrent(admission: Browser | undefined): void {
    if (
      this.#options.tabOwnership.isOmp &&
      (!this.#browser?.connected ||
        this.#listedBrowser !== this.#browser ||
        admission !== this.#browser)
    ) {
      throw new OwnershipError(
        'TAB_LIST_REQUIRED',
        'Call list_pages for a fresh page list before using page references.',
      );
    }
  }

  confirmTabList(browser: Browser): void {
    if (browser === this.#browser && browser.connected) {
      this.#listedBrowser = browser;
    }
  }

  managePageOwnership(
    pageId: number,
    command: OwnershipCommand,
  ): Promise<OwnershipResult> {
    return this.#options.tabOwnership.manage(
      this.getPageById(pageId).targetId,
      command,
      async () => {
        const page = this.getPageById(pageId);
        page.invalidateNavigationDiagnostic();
        page.invalidateClickDiagnostic();
        await this.releaseNetworkOverridePage(page);
      },
    );
  }

  addNetworkOverride(
    pageId: number,
    input: NetworkOverrideInput,
  ): Promise<OverrideAddResult> {
    return this.#networkOverrides.add(this.getPageById(pageId), input);
  }

  networkOverrideMeasurementState(
    pageId: number,
  ): NetworkOverrideMeasurementState {
    const page = this.#findPageById(pageId);
    if (this.#disposed || !page || !this.#ownedPageEffects.has(page)) {
      return 'unknown';
    }
    return this.#networkOverrides.measurementState(page);
  }

  listNetworkOverrides(pageId: number): Promise<OverrideListing> {
    return this.#networkOverrides.list(this.getPageById(pageId));
  }

  removeNetworkOverride(
    pageId: number,
    ruleId: string,
  ): Promise<OverrideRemoveResult> {
    return this.#networkOverrides.remove(this.getPageById(pageId), ruleId);
  }

  clearNetworkOverrides(pageId: number): Promise<OverrideClearResult> {
    return this.#networkOverrides.clear(this.getPageById(pageId));
  }

  releaseNetworkOverridePage(page: McpPage): Promise<void> {
    return this.#networkOverrides.releasePage(page);
  }

  clearNetworkOverridesForConfigChange(): Promise<void> {
    return this.#networkOverrides.clearAll();
  }

  disposeNetworkOverrides(): Promise<void> {
    return this.#networkOverrides.dispose();
  }

  get #hasNetworkBlockOrAllowlist(): boolean {
    return !!(
      this.#config.resolved.allowedUrlPattern ||
      this.#config.resolved.blockedUrlPattern
    );
  }

  async installPWA(options: InstallPWAOptions): Promise<string> {
    try {
      return await this.browser.installPWA(options);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes("Couldn't fetch install info")
      ) {
        return await this.browser.installPWA(options);
      }
      throw error;
    }
  }

  uninstallPWA(options: UninstallPWAOptions): Promise<void> {
    return this.browser.uninstallPWA(options);
  }

  async launchPWA(options: LaunchPWAOptions): Promise<Page> {
    const page = await this.browser.launchPWA(options);
    if (!page.url() || page.url() === 'about:blank') {
      await page
        .waitForNavigation({
          timeout: this.#options.navigationTimeout ?? 10_000,
        })
        .catch(() => {
          // Ignore timeout if navigation already completed or failed.
        });
    }
    return page;
  }

  getPWAState(options: GetPWAStateOptions): Promise<PWAState> {
    return this.browser.getPWAState(options);
  }

  isRunningPerformanceTrace(): boolean {
    for (const mcpPage of this.#allMcpPages()) {
      if (mcpPage.isRunningPerformanceTrace()) {
        return true;
      }
    }
    return false;
  }

  isCruxEnabled(): boolean {
    return this.#config.resolved.performanceCrux;
  }

  getPages(): McpPage[] {
    return Array.from(this.#mcpPages.values());
  }

  /**
   * Fetches current target info for all targets from the browser, keyed by
   * target id. Unlike Puppeteer's cached target info, this reflects title
   * changes, which Chrome does not report via `Target.targetInfoChanged`.
   * Returns an empty map if the browser cannot be queried.
   */
  async getTargetInfos(): Promise<Map<string, Protocol.Target.TargetInfo>> {
    try {
      // @ts-expect-error use existing browser connection (internal Puppeteer API).
      const connection: Connection = this.browser._connection;
      const {targetInfos} = await connection.send('Target.getTargets');
      return new Map(targetInfos.map(info => [info.targetId, info]));
    } catch {
      this.logger?.('Failed to fetch target infos');
      return new Map();
    }
  }

  getSelectedMcpPage(): McpPage {
    const page = this.#selectedPage;
    if (!page) {
      throw new Error('No page selected');
    }
    if (page.isClosed()) {
      throw new Error(
        'The selected page has been closed. Call list_pages to see open pages.',
      );
    }
    return page;
  }

  getSelectedMcpPageUrl(page?: McpPage): string | undefined {
    let targetPage = page;
    if (!targetPage) {
      try {
        targetPage = this.getSelectedMcpPage();
      } catch {
        return undefined;
      }
    }
    if (targetPage && !targetPage.isClosed()) {
      return targetPage.url();
    }
    return undefined;
  }

  async getDevToolsData(page?: McpPage): Promise<DevToolsData | undefined> {
    const targetPage = page ?? this.#selectedPage;
    if (!targetPage) {
      return undefined;
    }
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<undefined>(resolve => {
      timeoutId = setTimeout(() => resolve(undefined), 500);
    });
    const dataPromise = targetPage.getDevToolsData();
    try {
      return await Promise.race([dataPromise, timeoutPromise]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Returns true once after the browser connection was re-established with a
   * new browser, so the next response can surface a note. Cleared on first
   * call.
   */
  consumeReconnectNotice(): boolean {
    const notice = this.#reconnectNotice;
    this.#reconnectNotice = false;
    return notice;
  }

  #findPageById(pageId: number): McpPage | undefined {
    return this.#mcpPages.values().find(mcpPage => mcpPage.id === pageId);
  }

  getPageById(pageId: number): McpPage {
    const page = this.#findPageById(pageId);
    if (!page) {
      throw new Error('No page found');
    }
    return page;
  }

  /**
   * The queue for tasks on page `pageId`, a child of {@link taskQueue}.
   * Returns {@link taskQueue} when no page has this id, for example before
   * the browser connects. No queue is stored for such an id.
   */
  pageTaskQueue(pageId: number): TaskQueue {
    let queue = this.#pageTaskQueues.get(pageId);
    if (!queue) {
      if (!this.#findPageById(pageId)) {
        return this.taskQueue;
      }
      queue = this.#taskRunner.createQueue(this.taskQueue);
      this.#pageTaskQueues.set(pageId, queue);
    }
    return queue;
  }

  #disposeMcpPage(mcpPage: McpPage): void {
    this.#tabPairs?.invalidate(mcpPage);
    this.#nativePairPages.delete(mcpPage.target);
    this.#pendingPairPages.delete(mcpPage.target);
    mcpPage.dispose();
    this.#pageTaskQueues
      .get(mcpPage.id)
      ?.dispose(new Error(`Page ${mcpPage.id} is closed.`));
    this.#pageTaskQueues.delete(mcpPage.id);
  }

  isPageSelected(page: McpPage): boolean {
    return this.#selectedPage === page;
  }

  selectPage(newPage: McpPage): void {
    this.#selectedPageFallback = undefined;
    this.#selectedPageFallbackRead = false;
    this.#selectPage(newPage);
  }

  #selectPage(newPage: McpPage): void {
    if (
      this.#selectedPage &&
      this.#selectedPage !== newPage &&
      !this.#mcpPages.has(this.#selectedPage.target)
    ) {
      const orphan = this.#selectedPage;
      void this.releaseNetworkOverridePage(orphan)
        .catch(() => {
          this.logger?.('Failed to release network overrides for orphan');
        })
        .finally(() => this.#disposeMcpPage(orphan));
    }
    this.#selectedPage = newPage;
    newPage.updateTimeouts();
  }

  /**
   * Returns details about the last page snapshot automatically replacing the
   * selection because the selected page disappeared from the page list, or
   * `undefined` if the snapshot left the selection intact. Cleared on the next
   * createPagesSnapshot() call after it has been read, or when selectPage() is
   * called explicitly.
   */
  getSelectedPageFallback(): {wasClosed: boolean} | undefined {
    this.#selectedPageFallbackRead = true;
    return this.#selectedPageFallback;
  }

  /**
   * Creates a snapshot of the tracked workers. Today this is limited to
   * extension service workers; the McpWorker abstraction lets dedicated and
   * shared workers join the same snapshot later without changing consumers.
   */
  createWorkersSnapshot(): McpWorker[] {
    const serviceWorkers = this.browser.targets().filter(target => {
      return (
        target.type() === 'service_worker' &&
        target.url().includes('chrome-extension://')
      );
    });

    // Reuse the existing McpWorker for a target; only mint one (and an id) for
    // targets seen for the first time.
    for (const target of serviceWorkers) {
      if (!this.#workers.has(target)) {
        this.#workers.set(target, McpWorker.create('service_worker', target));
      }
    }

    // Prune workers whose target is gone (mirrors #mcpPages pruning).
    const currentTargets = new Set(serviceWorkers);
    for (const target of this.#workers.keys()) {
      if (!currentTargets.has(target)) {
        this.#workers.delete(target);
      }
    }

    return Array.from(this.#workers.values());
  }

  #getServiceWorkerExtensionId(serviceWorkerId: string): string {
    const worker = this.getWorkerById(serviceWorkerId);
    if (worker?.type !== 'service_worker') {
      throw new Error(
        `Service worker ${serviceWorkerId} not found. Call list_pages to get the current sw-N IDs.`,
      );
    }
    return new URL(worker.url).hostname;
  }

  getServiceWorkerConsoleData(
    serviceWorkerId: string,
  ): Array<ConsoleMessage | UncaughtError> {
    const extensionId = this.#getServiceWorkerExtensionId(serviceWorkerId);
    return this.#serviceWorkerCollector?.console.getData(extensionId) ?? [];
  }

  getServiceWorkerConsoleMessageById(
    serviceWorkerId: string,
    msgid: number,
  ): ConsoleMessage | UncaughtError {
    const extensionId = this.#getServiceWorkerExtensionId(serviceWorkerId);
    if (!this.#serviceWorkerCollector) {
      throw new Error('Service worker console data is not available.');
    }
    return this.#serviceWorkerCollector.console.getById(extensionId, msgid);
  }

  getServiceWorkerNetworkData(serviceWorkerId: string): HTTPRequest[] {
    const extensionId = this.#getServiceWorkerExtensionId(serviceWorkerId);
    return this.#serviceWorkerCollector?.network.getData(extensionId) ?? [];
  }

  getServiceWorkerNetworkRequestById(
    serviceWorkerId: string,
    reqid: number,
  ): HTTPRequest {
    const extensionId = this.#getServiceWorkerExtensionId(serviceWorkerId);
    if (!this.#serviceWorkerCollector) {
      throw new Error('Service worker network data is not available.');
    }
    return this.#serviceWorkerCollector.network.getById(extensionId, reqid);
  }

  #getBrowserContextToNameMap(): Map<BrowserContext, string> {
    // Build a reverse lookup from BrowserContext instance → name.
    const contextToName = new Map<BrowserContext, string>();
    for (const [name, ctx] of this.#isolatedContexts) {
      contextToName.set(ctx, name);
    }
    const defaultCtx = this.browser.defaultBrowserContext();
    // Auto-discover BrowserContexts not in our mapping (e.g., externally
    // created incognito contexts) and assign generated names.
    const knownContexts = new Set(this.#isolatedContexts.values());
    for (const ctx of this.browser.browserContexts()) {
      if (ctx !== defaultCtx && !ctx.closed && !knownContexts.has(ctx)) {
        const name = `isolated-context-${this.#nextIsolatedContextId++}`;
        this.#isolatedContexts.set(name, ctx);
        contextToName.set(ctx, name);
      }
    }
    return contextToName;
  }

  #createMcpPage(target: Target): McpPage {
    let mcpPage =
      this.#mcpPages.get(target) ??
      this.#nativePairPages.get(target) ??
      (this.#selectedPage?.target === target ? this.#selectedPage : undefined);
    if (!mcpPage) {
      mcpPage = new McpPage(target, nextPageId++, {
        config: this.#config,
        locatorClass: this.#locatorClass,
        isolatedContextName: this.#getBrowserContextToNameMap().get(
          target.browserContext(),
        ),
        navigationTimeout: this.#options.navigationTimeout,
      });
    }
    this.#mcpPages.set(target, mcpPage);
    return mcpPage;
  }

  async createPagesSnapshot(): Promise<McpPage[]> {
    if (!this.#browser) {
      return [];
    }
    using guard = await this.#pagesSnapshotMutex.acquire();
    const allTargets = this.#fetchPageTargets();

    for (const target of allTargets) {
      this.#createMcpPage(target);
    }

    // Prune orphaned #mcpPages entries (targets that no longer exist).
    const currentTargets = new Set(allTargets);
    for (const [target, mcpPage] of this.#mcpPages) {
      if (!currentTargets.has(target)) {
        if (mcpPage !== this.#selectedPage || mcpPage.isClosed()) {
          await this.releaseNetworkOverridePage(mcpPage);
          this.#disposeMcpPage(mcpPage);
        }
        this.#mcpPages.delete(target);
      }
    }

    const pages = Array.from(this.#mcpPages.values());

    // Only fall back when the selected page is actually gone or no longer
    // counts as a page, e.g. a background page after
    // experimentalIncludeAllPages was turned off. Gating on `isClosed()`
    // instead of `pages` membership avoids silently swapping a live page that
    // is momentarily missing from the snapshot.
    if (this.#selectedPageFallbackRead) {
      this.#selectedPageFallback = undefined;
      this.#selectedPageFallbackRead = false;
    }
    if (
      !this.#selectedPage ||
      this.#selectedPage.isClosed() ||
      !this.#isPageTarget(this.#selectedPage.target)
    ) {
      if (pages[0]) {
        // Record the automatic change so the response can surface it. Skipped on
        // first connect, when there was no prior selection to replace.
        if (this.#selectedPage) {
          this.#selectedPageFallback = {
            wasClosed: this.#selectedPage.isClosed(),
          };
        }
        this.#selectPage(pages[0]);
      } else if (this.#selectedPage) {
        const wasClosed = Boolean(this.#selectedPage.isClosed());
        if (!wasClosed) {
          this.#disposeMcpPage(this.#selectedPage);
        }
        this.#selectedPage = undefined;
        this.#selectedPageFallback = {wasClosed};
      }
    }

    if (this.#selectedPage && !this.#selectedPage.isClosed()) {
      // Automatic page snapshots must preserve real focus on untouched tabs.
      await this.#selectedPage.init({emulateFocus: false});
    }

    try {
      await this.#options.tabOwnership.reconcile(
        async () =>
          new Set(
            (await readBrowserTargetSnapshot(this.browser)).map(
              target => target.targetId,
            ),
          ),
      );
    } catch {
      this.logger?.('Failed to reconcile tab ownership');
    }
    return pages;
  }

  #isPageTarget(target: Target): boolean {
    if (this.#pendingPairPages.has(target) || target.subtype()) {
      return false;
    }
    const existingMcpPage =
      this.#mcpPages.get(target) ??
      (this.#selectedPage?.target === target ? this.#selectedPage : undefined);
    const url = existingMcpPage ? existingMcpPage.url() : target.url();
    return this.#isVisiblePage(target.type(), url);
  }

  #isVisiblePage(type: string, url: string): boolean {
    if (
      !this.#config.resolved.experimentalDevtools &&
      url.startsWith('devtools://')
    ) {
      return false;
    }
    if (
      !isAllowedUrl(url, {
        categoryExtensions: this.#config.resolved.categoryExtensions,
      })
    ) {
      return false;
    }
    if (type === 'page') {
      return true;
    }
    if (
      this.#config.resolved.experimentalIncludeAllPages &&
      (type === 'background_page' || type === 'webview')
    ) {
      return true;
    }
    if (
      this.#config.resolved.experimentalDevtools &&
      type === 'other' &&
      url.startsWith('devtools://')
    ) {
      return true;
    }
    return false;
  }

  #fetchPageTargets(): Target[] {
    return this.browser.targets().filter(target => this.#isPageTarget(target));
  }

  getWorkers(): McpWorker[] {
    return Array.from(this.#workers.values());
  }

  getWorkerById(id: string): McpWorker | undefined {
    return this.#workers.values().find(worker => worker.id === id);
  }

  async #writeFile(
    filepath: string,
    data: Uint8Array<ArrayBufferLike>,
  ): Promise<void> {
    const resolved = await this.validatePath(filepath);

    try {
      await fs.mkdir(path.dirname(resolved), {recursive: true});
      // Open the file with flags to:
      // - O_WRONLY: Write-only
      // - O_CREAT: Create if it doesn't exist
      // - O_TRUNC: Truncate to zero length if it exists
      // - O_NOFOLLOW: DO NOT follow symlinks.
      // - 0o600: Permissions: read/write for owner, no permissions for others.
      await fs.writeFile(resolved, data, {
        flag:
          fs.constants.O_WRONLY |
          fs.constants.O_CREAT |
          fs.constants.O_TRUNC |
          fs.constants.O_NOFOLLOW,
        mode: 0o600,
      });
    } catch (err) {
      throw new Error(`Could not write ${escapeForLog(filepath)}`, {
        cause: err,
      });
    }
  }

  async saveTemporaryFile(
    data: Uint8Array<ArrayBufferLike>,
    filename: string,
  ): Promise<{filepath: string}> {
    const filepath = await getTempFilePath(filename);
    await this.#writeFile(filepath, data);
    return {filepath};
  }

  async saveFile(
    data: Uint8Array<ArrayBufferLike>,
    clientProvidedFilePath: string,
    extension: SupportedExtensions,
  ): Promise<{filename: string}> {
    const filePath = await this.ensureExtension(
      clientProvidedFilePath,
      extension,
    );
    await this.#writeFile(filePath, data);
    return {filename: filePath};
  }

  storeTraceRecording(result: TraceResult): void {
    // Clear the trace results because we only consume the latest trace currently.
    this.#traceResults = [];
    this.#traceResults.push(result);
  }

  recordedTraces(): TraceResult[] {
    return this.#traceResults;
  }

  async installExtension(extensionPath: string): Promise<string> {
    const extension = await raceExtensionOperation(
      this.browser.installExtension(extensionPath),
      'install',
    );
    return extension.id;
  }

  async uninstallExtension(id: string): Promise<void> {
    await raceExtensionOperation(
      this.browser.uninstallExtension(id),
      'uninstall',
    );
  }

  async triggerExtensionAction(id: string): Promise<void> {
    const extensions = await this.browser.extensions();
    const extension = extensions.get(id);
    if (!extension) {
      throw new Error(`Extension with ID ${id} not found.`);
    }
    const page = this.getSelectedMcpPage().pptrPage;
    await extension.triggerAction(page);
  }

  listExtensions(): Promise<Map<string, Extension>> {
    return this.browser.extensions();
  }

  async getExtension(id: string): Promise<Extension | undefined> {
    const pptrExtensions = await this.browser.extensions();
    return pptrExtensions.get(id);
  }

  async getHeapSnapshotAggregates(
    filePath: string,
    filterName?: string,
    objectId?: number,
  ): Promise<HeapSnapshotAggregateData> {
    return await this.#heapSnapshotManager.getAggregates(
      filePath,
      filterName,
      objectId,
    );
  }

  async getHeapSnapshotDuplicateStrings(
    filePath: string,
  ): Promise<DuplicateStringGroup[]> {
    return await this.#heapSnapshotManager.getDuplicateStrings(filePath);
  }

  async queryHeapSnapshotObjects(
    filePath: string,
    options: HeapQueryOptions,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.ItemsRange> {
    return await this.#heapSnapshotManager.queryObjects(filePath, options);
  }

  async getHeapSnapshotStats(
    filePath: string,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.Statistics> {
    return await this.#heapSnapshotManager.getStats(filePath);
  }

  async getHeapSnapshotStaticData(
    filePath: string,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.StaticData | null> {
    return await this.#heapSnapshotManager.getStaticData(filePath);
  }

  async getHeapSnapshotNativeContextSizes(
    filePath: string,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.NativeContextSizes> {
    return await this.#heapSnapshotManager.getNativeContextSizes(filePath);
  }

  async getHeapSnapshotRetainedByContextSummary(
    filePath: string,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.RetainedByContextSummary> {
    return await this.#heapSnapshotManager.getRetainedByContextSummary(
      filePath,
    );
  }

  async getHeapSnapshotNodesById(
    filePath: string,
    id: number,
    filterName?: string,
    objectId?: number,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.ItemsRange> {
    return await this.#heapSnapshotManager.getNodesById(
      filePath,
      id,
      filterName,
      objectId,
    );
  }

  async getHeapSnapshotRetainers(
    filePath: string,
    nodeId: number,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.ItemsRange> {
    return await this.#heapSnapshotManager.getRetainers(filePath, nodeId);
  }

  async getHeapSnapshotObjectDetails(
    filePath: string,
    nodeId: number,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.ObjectInfo> {
    return await this.#heapSnapshotManager.getObjectInfo(filePath, nodeId);
  }

  async analyzeHeapSnapshotContexts(
    filePath: string,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.ContextAnalysisResult> {
    return await this.#heapSnapshotManager.analyzeContexts(filePath);
  }

  async closeHeapSnapshot(filePath: string): Promise<boolean> {
    return await this.#heapSnapshotManager.disposeSnapshot(filePath);
  }

  async getHeapSnapshotRetainingPaths(
    filePath: string,
    nodeId: number,
    maxDepth?: number,
    maxNodes?: number,
    maxSiblings?: number,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.RetainingPaths> {
    return await this.#heapSnapshotManager.getRetainingPaths(
      filePath,
      nodeId,
      maxDepth,
      maxNodes,
      maxSiblings,
    );
  }

  async getHeapSnapshotDominators(
    filePath: string,
    nodeId: number,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.DominatorChain> {
    return await this.#heapSnapshotManager.getDominatorsOf(filePath, nodeId);
  }

  async #loadNetworkResource(url: URL): Promise<string> {
    const response = await fetchWithValidatedRedirects(url, {
      policy: this.#config.resolved,
    });
    if (!response.ok) {
      throw new Error(
        'Failed to load resource: ' +
          redactUrlForLogging(response.url || url.href),
      );
    }
    return await response.text();
  }

  async loadResource(path: string): Promise<string> {
    const url = new URL(path);

    validateUrlNotBlocked(url, this.#config.resolved.blockedUrlPattern);

    switch (url.protocol) {
      case 'https:':
      case 'http:': {
        return await this.#loadNetworkResource(url);
      }

      case 'file:': {
        const resolved = await this.validatePath(fileURLToPath(url));
        return await fs.readFile(resolved, 'utf-8');
      }

      default:
        throw new Error(`Unsupported protocol for: ${url}`);
    }
  }

  async getHeapSnapshotEdges(
    filePath: string,
    nodeId: number,
    options?: HeapEdgesQueryOptions,
  ): Promise<DevTools.HeapSnapshotModel.HeapSnapshotModel.ItemsRange> {
    return await this.#heapSnapshotManager.getEdges(filePath, nodeId, options);
  }

  async getHeapSnapshotClassDiffs(
    baseFilePath: string,
    currentFilePath: string,
  ): Promise<HeapSnapshotDiff> {
    return await this.#heapSnapshotManager.getClassDiffs(
      baseFilePath,
      currentFilePath,
    );
  }

  async getHeapSnapshotDetailedClassDiff(
    baseFilePath: string,
    currentFilePath: string,
    classIndex: number,
  ): Promise<HeapSnapshotDetailedClassDiff> {
    return await this.#heapSnapshotManager.getDetailedClassDiff(
      baseFilePath,
      currentFilePath,
      classIndex,
    );
  }
}
