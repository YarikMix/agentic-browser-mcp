// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {readBrowserTargetSnapshot} from './BrowserTargetSnapshot.js';
import type {ReadonlyServerConfig} from './config/ServerConfig.js';
import type {McpPage} from './McpPage.js';
import type {TabBridgeLease} from './TabBridgeUpdate.js';
import {
  TabDiagnostics,
  markTabFailure,
  tabFailureReason,
  type TabSide,
} from './TabDiagnostics.js';
import type {TabOwnershipContext} from './TabOwnershipContext.js';
import {
  TabSwitchBridgeError,
  type NativePair,
  type TabSwitchBridge,
} from './TabSwitchBridge.js';
import {
  observeTabVisibility,
  type TabVisibilityObservation,
} from './TabVisibility.js';
import {
  TimeoutError,
  type Browser,
  type Frame,
  type Protocol,
  type Target,
} from './third_party/browser.js';
import {
  TabOperationError,
  type TabPairReceipt,
  type TabPairStage,
  type TabSwitchReceipt,
  CLOSE_PAGE_ERROR,
} from './tools/ToolDefinition.js';
import {validateNetworkUrl} from './utils/network.js';
import {TAB_SWITCH_MARKER_URL} from './utils/tabSwitchOrigin.js';
import {validateUrl} from './utils/url.js';

function frameUrl(frame: Protocol.Page.Frame): string {
  return frame.url + (frame.urlFragment ?? '');
}

interface Member {
  side: TabSide;
  page: McpPage;
  marker: Protocol.Page.Frame;
  revision?: string;
  navigationStarted: boolean;
  closeStarted: boolean;
  closed: boolean;
}

interface Pair {
  native: NativePair;
  first: Member;
  second: Member;
  origins: readonly [string, string];
}

type SwitchResult = TabSwitchReceipt | TabSwitchBridgeError;

interface TabPairsOptions {
  acquireLease(signal: AbortSignal): Promise<TabBridgeLease>;
  assertNoPending(signal: AbortSignal, lease: TabBridgeLease): Promise<void>;
  beforeOpen(signal: AbortSignal, lease: TabBridgeLease): Promise<void>;
  browser: Browser;
  assertEligible(signal: AbortSignal): Promise<void>;
  ownership: TabOwnershipContext;
  config: ReadonlyServerConfig;
  bridge: TabSwitchBridge;
  createPage(target: Target): McpPage;
  isCurrent(page: McpPage): boolean;
  publish(page: McpPage): void;
  finishCreation(page: McpPage): void;
  select(page: McpPage): void;
  isVisible(info: Protocol.Target.TargetInfo): boolean;
}

export class TabPairs {
  readonly #options: TabPairsOptions;
  readonly #pairs = new Map<number, Pair>();
  readonly #operations = new Set<AbortController>();
  #tail: Promise<void> = Promise.resolve();
  #disposed = false;

  constructor(options: TabPairsOptions) {
    this.#options = options;
  }

  async #diagnose<T>(
    diagnostic: TabDiagnostics,
    signal: AbortSignal,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      return await action();
    } catch (cause) {
      const error =
        cause instanceof Error
          ? cause
          : new Error('Tab pair operation failed', {cause});
      diagnostic.fail(
        error,
        signal.aborted
          ? (tabFailureReason(signal.reason) ?? 'cancelled')
          : undefined,
      );
      diagnostic.attach(
        error,
        error instanceof TabOperationError ? 'uncertain' : 'refused',
      );
      throw error;
    }
  }

  async #run<T>(
    signal: AbortSignal,
    diagnostic: TabDiagnostics,
    action: (signal: AbortSignal, lease: TabBridgeLease) => Promise<T>,
  ): Promise<T> {
    const previous = this.#tail;
    const finished = Promise.withResolvers<void>();
    this.#tail = finished.promise;
    diagnostic.phase('queue');
    await previous;
    diagnostic.passed('queue');
    const controller = new AbortController();
    const abort = (): void => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, {once: true});
    this.#operations.add(controller);
    let lease: TabBridgeLease | undefined;
    let failed = false;
    try {
      signal.throwIfAborted();
      if (this.#disposed) {
        throw new Error('Tab pair context is disposed');
      }
      lease = await this.#options.acquireLease(controller.signal);
      controller.signal.throwIfAborted();
      diagnostic.phase('eligibility');
      await this.#options.assertNoPending(controller.signal, lease);
      controller.signal.throwIfAborted();
      await this.#options.assertEligible(controller.signal);
      controller.signal.throwIfAborted();
      diagnostic.passed('eligibility');
      diagnostic.phase('ownership');
      return await action(controller.signal, lease);
    } catch (error) {
      failed = true;
      const abortReason: unknown = controller.signal.reason ?? signal.reason;
      diagnostic.fail(
        error,
        controller.signal.aborted || signal.aborted
          ? (tabFailureReason(abortReason) ?? 'cancelled')
          : undefined,
      );
      throw error;
    } finally {
      diagnostic.phase('release');
      signal.removeEventListener('abort', abort);
      this.#operations.delete(controller);
      try {
        await lease?.release();
      } catch (error) {
        diagnostic.cleanup(error, 'release');
        this.#pairs.clear();
        diagnostic.data.pair = 'invalidated';
        if (!failed) {
          throw new TabOperationError(
            'Tab pair lease cleanup is uncertain; inspect surviving pages.',
            {
              cause: error,
              survivingPageIds: [],
              unresolvedMarkers: 0,
              cleanupErrors: [error],
            },
          );
        }
      } finally {
        finished.resolve();
      }
    }
  }

  async #live(
    members: readonly Member[],
    signal: AbortSignal,
    diagnostic?: TabDiagnostics,
  ): Promise<Protocol.Target.TargetInfo[]> {
    signal.throwIfAborted();
    const browser = this.#options.browser;
    const targets = await readBrowserTargetSnapshot(browser);
    signal.throwIfAborted();
    for (const member of members) {
      const page = member.page;
      const matches = targets.filter(
        info =>
          info.targetId === page.targetId &&
          info.type === 'page' &&
          !info.subtype,
      );
      if (
        this.#disposed ||
        !browser.connected ||
        page.isClosed() ||
        !this.#options.isCurrent(page) ||
        page.target.browser() !== browser ||
        !browser.targets().includes(page.target) ||
        matches.length !== 1
      ) {
        diagnostic?.check('live', member.side, false);
        throw markTabFailure(
          new Error('A tab pair target or browser identity changed'),
          'target-unavailable',
        );
      }
      diagnostic?.check('live', member.side, true);
      try {
        page.throwIfDialogOpen();
      } catch (error) {
        if (error instanceof Error) {
          markTabFailure(error, 'dialog');
        }
        throw error;
      }
    }
    return targets;
  }

  async #survivingIds(
    members: readonly Member[],
  ): Promise<number[] | undefined> {
    const browser = this.#options.browser;
    if (this.#disposed || !browser.connected) {
      return undefined;
    }
    const targets = await readBrowserTargetSnapshot(browser);
    return members
      .filter(
        member =>
          member.navigationStarted &&
          !member.closed &&
          !member.page.isClosed() &&
          this.#options.isCurrent(member.page) &&
          browser.targets().includes(member.page.target) &&
          targets.some(
            info =>
              info.targetId === member.page.targetId &&
              this.#options.isVisible(info),
          ),
      )
      .map(member => member.page.id);
  }

  async #document(
    page: McpPage,
    diagnostic?: TabDiagnostics,
  ): Promise<Protocol.Page.Frame> {
    const session = await page.pptrPage.createCDPSession();
    let failed = false;
    try {
      const {frameTree} = await session.send('Page.getFrameTree', undefined, {
        timeout: 1000,
      });
      if (!frameTree.frame.loaderId) {
        throw markTabFailure(
          new Error('Tab pair document identity is unavailable'),
          'document-changed',
        );
      }
      return frameTree.frame;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      try {
        await session.detach();
      } catch (error) {
        diagnostic?.cleanup(error, 'release');
        if (!failed) {
          throw error;
        }
      }
    }
  }

  #watchDocuments(
    members: readonly Member[],
    onInvalid: (error: Error) => void,
  ): () => void {
    const onNavigation = (frame: Frame): void => {
      if (members.some(member => member.page.pptrPage.mainFrame() === frame)) {
        onInvalid(
          markTabFailure(
            new Error('Tab pair document changed during operation'),
            'document-changed',
          ),
        );
      }
    };
    const onClose = (): void =>
      onInvalid(
        markTabFailure(
          new Error('Tab pair target closed during operation'),
          'target-unavailable',
        ),
      );
    for (const member of members) {
      member.page.pptrPage.on('framenavigatednewdocument', onNavigation);
      member.page.pptrPage.on('close', onClose);
    }
    return () => {
      for (const member of members) {
        member.page.pptrPage.off('framenavigatednewdocument', onNavigation);
        member.page.pptrPage.off('close', onClose);
      }
    };
  }

  async #checkDocuments(
    members: readonly Member[],
    originals: readonly Protocol.Page.Frame[],
    signal: AbortSignal,
    diagnostic?: TabDiagnostics,
  ): Promise<void> {
    for (const [index, member] of members.entries()) {
      signal.throwIfAborted();
      const current = await this.#document(member.page, diagnostic);
      signal.throwIfAborted();
      if (
        current.id !== originals[index].id ||
        current.loaderId !== originals[index].loaderId
      ) {
        diagnostic?.check('document', member.side, false);
        throw markTabFailure(
          new Error('Tab pair document changed during switching'),
          'document-changed',
        );
      }
      diagnostic?.check('document', member.side, true);
    }
  }

  async #assertMarker(
    member: Member,
    diagnostic?: TabDiagnostics,
  ): Promise<void> {
    const frame = await this.#document(member.page, diagnostic);
    const markerUrl = frameUrl(member.marker);
    if (
      frame.id !== member.marker.id ||
      frame.loaderId !== member.marker.loaderId ||
      frameUrl(frame) !== markerUrl ||
      member.page.url() !== markerUrl
    ) {
      throw markTabFailure(
        new Error('The original tab pair marker document changed'),
        'marker-changed',
      );
    }
  }

  #checkPair(pair: Pair): void {
    if (
      this.#pairs.get(pair.first.page.id) !== pair ||
      this.#pairs.get(pair.second.page.id) !== pair
    ) {
      throw markTabFailure(
        new Error('Tab pair was invalidated during switching'),
        'pair-unavailable',
      );
    }
  }

  #checkRevisions(
    members: readonly Member[],
    revisions: readonly [string, string],
    diagnostic: TabDiagnostics,
  ): void {
    if (
      members[0]?.revision !== revisions[0] ||
      members[1]?.revision !== revisions[1]
    ) {
      diagnostic.owned('revision', false);
      throw markTabFailure(
        new Error('Tab pair ownership revision changed'),
        'revision-changed',
      );
    }
    diagnostic.owned('revision', true);
    diagnostic.passed('revision');
  }

  async #checkOrigins(
    members: readonly Member[],
    origins: readonly string[],
    signal: AbortSignal,
    diagnostic: TabDiagnostics,
  ): Promise<void> {
    const targets = await this.#live(members, signal, diagnostic);
    for (const [index, member] of members.entries()) {
      const info = targets.find(info => info.targetId === member.page.targetId);
      if (
        !info ||
        new URL(info.url).origin !== origins[index] ||
        new URL(member.page.url()).origin !== origins[index]
      ) {
        diagnostic.check('origin', member.side, false);
        throw markTabFailure(
          new Error('Tab pair origin changed'),
          'origin-changed',
        );
      }
      diagnostic.check('origin', member.side, true);
      this.#validateUrl(new URL(info.url));
    }
  }

  #validateUrl(url: URL): void {
    if (
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.username ||
      url.password
    ) {
      throw new Error(
        'Tab pair URLs must be absolute http(s) URLs without credentials',
      );
    }
    const {javascriptEvaluation, categoryExtensions, fileNavigations} =
      this.#options.config.resolved;
    validateUrl(url.href, {
      javascriptEvaluation,
      categoryExtensions,
      fileNavigations,
    });
    validateNetworkUrl(url, this.#options.config.resolved);
  }

  async #navigate(
    member: Member,
    url: URL,
    signal: AbortSignal,
    diagnostic: TabDiagnostics,
  ): Promise<void> {
    signal.throwIfAborted();
    const page = member.page.pptrPage;
    const timeout = page.getDefaultNavigationTimeout();
    member.navigationStarted = true;
    const limitMs = timeout === 0 ? 0 : Math.max(20000, timeout);
    diagnostic.phase(
      member.side === 'first' ? 'navigate-first' : 'navigate-second',
      limitMs,
    );
    diagnostic.navigate(member.side, 'started', limitMs);
    try {
      await page.goto(url.href, {
        waitUntil: 'domcontentloaded',
        timeout: limitMs,
        signal,
      });
    } catch (error) {
      if (error instanceof TimeoutError) {
        markTabFailure(error, 'deadline');
      }
      throw error;
    }
    diagnostic.navigate(member.side, 'dom-ready', limitMs);
    diagnostic.passed(
      member.side === 'first' ? 'navigate-first' : 'navigate-second',
    );
  }

  async #disposeObservations(
    observations: readonly TabVisibilityObservation[],
    errors: unknown[],
    diagnostic: TabDiagnostics,
  ): Promise<void> {
    diagnostic.phase('cleanup');
    for (const observation of observations) {
      try {
        await observation.dispose();
      } catch (error) {
        diagnostic.cleanup(error, 'observer');
        errors.push(error);
      }
    }
  }

  async #cleanupMarker(
    member: Member,
    members: readonly Member[],
    diagnostic?: TabDiagnostics,
  ): Promise<void> {
    await this.#options.ownership.withCloseGate(async () => {
      const targets = await this.#live(
        [member],
        new AbortController().signal,
        diagnostic,
      );
      await this.#assertMarker(member, diagnostic);
      const closable = targets.filter(
        info =>
          this.#options.isVisible(info) ||
          members.some(
            candidate =>
              !candidate.closed &&
              !candidate.navigationStarted &&
              info.targetId === candidate.page.targetId &&
              info.url === frameUrl(candidate.marker),
          ),
      );
      if (closable.length <= 1) {
        throw new Error(CLOSE_PAGE_ERROR);
      }
      member.closeStarted = true;
      await member.page.close();
      member.closed = true;
      if (member.revision) {
        await this.#options.ownership.forgetClosedLocked(member.page.targetId);
      }
    });
  }

  async open(
    input: {firstUrl: string; secondUrl: string},
    signal: AbortSignal,
  ): Promise<TabPairReceipt> {
    const diagnostic = new TabDiagnostics('open');
    diagnostic.data.expected = {
      active: 'first',
      first: 'visible',
      second: 'hidden',
    };
    return await this.#diagnose(diagnostic, signal, () =>
      this.#open(input, signal, diagnostic),
    );
  }

  async #open(
    input: {firstUrl: string; secondUrl: string},
    signal: AbortSignal,
    diagnostic: TabDiagnostics,
  ): Promise<TabPairReceipt> {
    diagnostic.phase('validation');
    const urls: readonly [URL, URL] = [
      new URL(input.firstUrl),
      new URL(input.secondUrl),
    ];
    for (const url of urls) {
      this.#validateUrl(url);
    }
    diagnostic.passed('validation');
    return await this.#run(signal, diagnostic, async (runSignal, lease) => {
      await this.#options.beforeOpen(runSignal, lease);
      runSignal.throwIfAborted();
      return await this.#options.ownership.withActiveSession(async () => {
        diagnostic.owned('ownership', true);
        diagnostic.passed('ownership');
        const members: Member[] = [];
        let effectPossible = false;
        let stage: TabPairStage = 'create';
        let cleanupAttempted = false;
        const cleanupErrors: unknown[] = [];
        let survivingPageIds: number[] | undefined;
        const cleanup = async (): Promise<void> => {
          diagnostic.phase('cleanup');
          cleanupAttempted = true;
          for (let index = members.length - 1; index >= 0; index--) {
            const member = members[index];
            if (
              !member.navigationStarted &&
              !member.closeStarted &&
              !member.closed
            ) {
              try {
                await this.#cleanupMarker(member, members, diagnostic);
              } catch (error) {
                diagnostic.cleanup(error, 'marker');
                cleanupErrors.push(error);
              }
            }
          }
        };
        try {
          runSignal.throwIfAborted();
          diagnostic.phase('bridge', 5000);
          const receipt = await this.#options.bridge.withObservation(
            runSignal,
            async () => {
              diagnostic.passed('bridge');
              diagnostic.phase('create', 5000);
              let native: NativePair;
              try {
                native = await this.#options.bridge.createPair(runSignal);
              } catch (cause) {
                if (cause instanceof TabSwitchBridgeError) {
                  if (cause.stage === 'bind-marker') {
                    stage = 'bind';
                  } else if (
                    cause.stage === 'verify' ||
                    cause.stage === 'inspect-pair'
                  ) {
                    stage = 'verify';
                  }
                }
                throw cause;
              }
              diagnostic.data.dispatch = true;
              diagnostic.data.chromeCall = true;
              diagnostic.data.effect = true;
              diagnostic.data.pair = 'unknown';
              diagnostic.passed('create');
              effectPossible = true;
              stage = 'bind';
              diagnostic.phase('bind');
              const infos = await readBrowserTargetSnapshot(
                this.#options.browser,
              );
              for (const nativeMember of [native.first, native.second]) {
                const info = infos.find(
                  info =>
                    info.targetId === nativeMember.targetId &&
                    info.type === 'page' &&
                    !info.subtype,
                );
                const targets = this.#options.browser
                  .targets()
                  .filter(
                    target =>
                      '_targetId' in target &&
                      target._targetId === nativeMember.targetId,
                  );
                const [target] = targets;
                if (
                  !info ||
                  !target ||
                  targets.length !== 1 ||
                  !info.url.startsWith(`${TAB_SWITCH_MARKER_URL}#`)
                ) {
                  throw markTabFailure(
                    new Error('The bound marker target is unavailable'),
                    'target-unavailable',
                  );
                }
                const page = this.#options.createPage(target);
                if (
                  !page.nativeVisibility ||
                  page.targetId !== nativeMember.targetId
                ) {
                  throw markTabFailure(
                    new Error('Tab pair cannot reuse an emulated page'),
                    'pair-unavailable',
                  );
                }
                await page.init({emulateFocus: false});
                const marker = await this.#document(page, diagnostic);
                if (frameUrl(marker) !== info.url) {
                  throw markTabFailure(
                    new Error('The bound marker document changed'),
                    'marker-changed',
                  );
                }
                members.push({
                  side: members.length === 0 ? 'first' : 'second',
                  page,
                  marker,
                  navigationStarted: false,
                  closeStarted: false,
                  closed: false,
                });
              }
              const [first, second] = members;
              for (const member of members) {
                member.revision = await this.#options.ownership.registerCreated(
                  member.page.targetId,
                  async () => {
                    await this.#cleanupMarker(member, members, diagnostic);
                  },
                );
              }
              stage = 'verify';
              diagnostic.passed('bind');
              diagnostic.phase('ownership');
              return await this.#options.ownership.withOwnedPair(
                first.page.targetId,
                second.page.targetId,
                async revisions => {
                  let revisionsVerified = false;
                  let releaseDocuments: (() => void) | undefined;
                  let documentError: Error | undefined;
                  const checkDocumentError = (): void => {
                    if (documentError) {
                      throw documentError;
                    }
                  };
                  try {
                    diagnostic.phase('revision');
                    this.#checkRevisions(members, revisions, diagnostic);
                    revisionsVerified = true;
                    diagnostic.owned('ownership', true);
                    diagnostic.phase('verify', 5000);
                    await this.#live(members, runSignal, diagnostic);
                    await this.#options.bridge.verify(
                      native,
                      native.first.tabId,
                      runSignal,
                    );
                    for (const member of members) {
                      await this.#assertMarker(member, diagnostic);
                    }
                    diagnostic.passed('verify');
                    const [firstUrl, secondUrl] = urls;
                    runSignal.throwIfAborted();
                    stage = 'navigate-first';
                    await this.#navigate(
                      first,
                      firstUrl,
                      runSignal,
                      diagnostic,
                    );
                    stage = 'check-first';
                    diagnostic.phase('check-first');
                    await this.#checkOrigins(
                      [first],
                      [firstUrl.origin],
                      runSignal,
                      diagnostic,
                    );
                    const firstDocument = await this.#document(
                      first.page,
                      diagnostic,
                    );
                    await this.#assertMarker(second, diagnostic);
                    await this.#options.bridge.verify(
                      native,
                      native.first.tabId,
                      runSignal,
                    );
                    await this.#checkOrigins(
                      [first],
                      [firstUrl.origin],
                      runSignal,
                      diagnostic,
                    );
                    runSignal.throwIfAborted();
                    diagnostic.passed('check-first');
                    stage = 'navigate-second';
                    await this.#navigate(
                      second,
                      secondUrl,
                      runSignal,
                      diagnostic,
                    );
                    stage = 'check-second';
                    diagnostic.phase('check-second');
                    const origins: readonly [string, string] = [
                      firstUrl.origin,
                      secondUrl.origin,
                    ];
                    await this.#checkOrigins(
                      members,
                      origins,
                      runSignal,
                      diagnostic,
                    );
                    const currentFirst = await this.#document(
                      first.page,
                      diagnostic,
                    );
                    if (
                      firstDocument.id !== currentFirst.id ||
                      firstDocument.loaderId !== currentFirst.loaderId
                    ) {
                      diagnostic.check('document', 'first', false);
                      throw markTabFailure(
                        new Error(
                          'First tab pair document changed while opening the second',
                        ),
                        'document-changed',
                      );
                    }
                    await this.#options.bridge.verify(
                      native,
                      native.first.tabId,
                      runSignal,
                    );
                    diagnostic.passed('check-second');
                    stage = 'finish';
                    diagnostic.phase('observe', 5000);
                    releaseDocuments = this.#watchDocuments(members, error => {
                      documentError ??= error;
                    });
                    const documents = [
                      firstDocument,
                      await this.#document(second.page, diagnostic),
                    ];
                    const observations: TabVisibilityObservation[] = [];
                    let visibilityFailed = false;
                    try {
                      observations.push(
                        await observeTabVisibility(
                          first.page.pptrPage,
                          'visible',
                          runSignal,
                          {diagnostics: diagnostic, side: 'first'},
                        ),
                      );
                      observations.push(
                        await observeTabVisibility(
                          second.page.pptrPage,
                          'hidden',
                          runSignal,
                          {diagnostics: diagnostic, side: 'second'},
                        ),
                      );
                      for (const observation of observations) {
                        await observation.assertInitial();
                      }
                      diagnostic.passed('observe');
                    } catch (cause) {
                      visibilityFailed = true;
                      diagnostic.fail(
                        cause,
                        runSignal.aborted
                          ? (tabFailureReason(runSignal.reason) ?? 'cancelled')
                          : undefined,
                      );
                      throw cause;
                    } finally {
                      await this.#disposeObservations(
                        observations,
                        cleanupErrors,
                        diagnostic,
                      );
                      if (!visibilityFailed && cleanupErrors.length) {
                        diagnostic.fail(cleanupErrors[0], 'cleanup-failed');
                        throw new AggregateError(
                          cleanupErrors,
                          'Tab pair visibility cleanup failed',
                        );
                      }
                    }
                    diagnostic.phase('verify', 5000);
                    checkDocumentError();
                    await this.#checkOrigins(
                      members,
                      origins,
                      runSignal,
                      diagnostic,
                    );
                    await this.#checkDocuments(
                      members,
                      documents,
                      runSignal,
                      diagnostic,
                    );
                    await this.#options.bridge.verify(
                      native,
                      native.first.tabId,
                      runSignal,
                    );
                    checkDocumentError();
                    const pair: Pair = {
                      native,
                      first,
                      second,
                      origins,
                    };
                    this.#pairs.set(first.page.id, pair);
                    this.#pairs.set(second.page.id, pair);
                    for (const member of members) {
                      this.#options.publish(member.page);
                    }
                    this.#options.select(first.page);
                    diagnostic.passed('verify');
                    diagnostic.phase('release');
                    return {
                      first: {
                        id: first.page.id,
                        targetId: first.page.targetId,
                      },
                      second: {
                        id: second.page.id,
                        targetId: second.page.targetId,
                      },
                      activePageId: first.page.id,
                    };
                  } catch (error) {
                    diagnostic.fail(
                      error,
                      runSignal.aborted
                        ? (tabFailureReason(runSignal.reason) ?? 'cancelled')
                        : undefined,
                    );
                    if (revisionsVerified) {
                      await cleanup();
                      try {
                        survivingPageIds = await this.#survivingIds(members);
                      } catch (diagnosticError) {
                        diagnostic.cleanup(diagnosticError, 'snapshot');
                        cleanupErrors.push(diagnosticError);
                      }
                    }
                    throw error;
                  } finally {
                    releaseDocuments?.();
                  }
                },
              );
            },
            diagnostic,
          );
          diagnostic.phase('release');
          return receipt;
        } catch (cause) {
          diagnostic.fail(
            cause,
            runSignal.aborted
              ? (tabFailureReason(runSignal.reason) ?? 'cancelled')
              : undefined,
          );
          diagnostic.data.pair =
            effectPossible ||
            (cause instanceof TabSwitchBridgeError && cause.effectPossible)
              ? 'invalidated'
              : 'not-created';
          if (
            cause instanceof TabSwitchBridgeError &&
            cause.effectPossible &&
            diagnostic.data.dispatch === false
          ) {
            diagnostic.dispatched();
          }
          diagnostic.phase('cleanup');
          for (const member of members) {
            this.invalidate(member.page);
          }
          if (effectPossible && !survivingPageIds?.length) {
            try {
              survivingPageIds = await this.#survivingIds(members);
            } catch (error) {
              diagnostic.cleanup(error, 'snapshot');
              cleanupErrors.push(error);
            }
          }
          if (!cleanupAttempted) {
            for (const member of members) {
              if (
                !member.closed &&
                !member.closeStarted &&
                !member.navigationStarted &&
                !member.revision
              ) {
                try {
                  await this.#options.ownership.withUnownedTab(
                    member.page.targetId,
                    () => this.#cleanupMarker(member, members, diagnostic),
                  );
                } catch (error) {
                  diagnostic.cleanup(error, 'marker');
                  cleanupErrors.push(error);
                }
              }
            }
          }
          if (
            !effectPossible &&
            !(cause instanceof TabSwitchBridgeError && cause.effectPossible)
          ) {
            throw cause;
          }
          for (const member of members) {
            if (survivingPageIds?.includes(member.page.id)) {
              this.#options.publish(member.page);
            }
          }
          let missingMarkers = 2 - members.length;
          if (members.length === 0 && cause instanceof TabSwitchBridgeError) {
            missingMarkers = cause.unresolvedMarkers;
          }
          const unresolvedMarkers =
            members.filter(
              member =>
                !member.closed &&
                (!member.navigationStarted ||
                  member.page.url().startsWith(TAB_SWITCH_MARKER_URL)),
            ).length + missingMarkers;
          if (survivingPageIds) {
            diagnostic.data.remaining = {
              pages: Math.min(2, survivingPageIds.length),
              markers: Math.min(2, unresolvedMarkers),
            };
          }
          throw new TabOperationError(
            'Tab pair creation is uncertain; inspect surviving pages before retrying.',
            {
              cause,
              stage,
              survivingPageIds: survivingPageIds ?? [],
              unresolvedMarkers,
              cleanupErrors,
            },
          );
        } finally {
          for (const member of members) {
            this.#options.finishCreation(member.page);
          }
        }
      });
    });
  }

  async switch(
    input: {fromPageId: number; pageId: number},
    signal: AbortSignal,
  ): Promise<TabSwitchReceipt> {
    const diagnostic = new TabDiagnostics('switch');
    return await this.#diagnose(diagnostic, signal, () =>
      this.#switch(input, signal, diagnostic),
    );
  }

  async #switch(
    input: {fromPageId: number; pageId: number},
    signal: AbortSignal,
    diagnostic: TabDiagnostics,
  ): Promise<TabSwitchReceipt> {
    return await this.#run(signal, diagnostic, async operationSignal => {
      diagnostic.phase('source');
      const pair = this.#pairs.get(input.fromPageId);
      if (
        !Number.isSafeInteger(input.fromPageId) ||
        input.fromPageId <= 0 ||
        !Number.isSafeInteger(input.pageId) ||
        input.pageId <= 0 ||
        input.fromPageId === input.pageId ||
        !pair ||
        this.#pairs.get(input.pageId) !== pair
      ) {
        throw markTabFailure(
          new Error(
            'Switch requires distinct explicit IDs of the same valid pair',
          ),
          'pair-unavailable',
        );
      }
      const expected =
        pair.first.page.id === input.fromPageId ? 'first' : 'second';
      diagnostic.passed('source');
      diagnostic.data.expected = {
        active: expected,
        first: expected === 'first' ? 'visible' : 'hidden',
        second: expected === 'second' ? 'visible' : 'hidden',
      };
      let sent = false;
      let safeActivationRefusal = false;
      let preservePair = false;
      const controller = new AbortController();
      const abort = (): void => controller.abort(operationSignal.reason);
      operationSignal.addEventListener('abort', abort, {once: true});
      const timer = setTimeout(
        () =>
          controller.abort(
            markTabFailure(
              new Error('Tab switch timed out after 5000ms'),
              'deadline',
            ),
          ),
        5000,
      );
      const observations: TabVisibilityObservation[] = [];
      const cleanupErrors: unknown[] = [];
      const members = [pair.first, pair.second];
      const releaseDocuments = this.#watchDocuments(members, error =>
        controller.abort(error),
      );
      let survivingPageIds: number[] | undefined;
      try {
        diagnostic.phase('ownership');
        const result = await this.#options.ownership.withOwnedPair(
          pair.first.page.targetId,
          pair.second.page.targetId,
          async revisions => {
            diagnostic.owned('ownership', true);
            diagnostic.passed('ownership');
            diagnostic.phase('bridge', 5000);
            const result = await this.#options.bridge.withObservation(
              controller.signal,
              async (): Promise<SwitchResult> => {
                diagnostic.passed('bridge');
                const from =
                  pair.first.page.id === input.fromPageId
                    ? pair.first
                    : pair.second;
                const to = pair.first === from ? pair.second : pair.first;
                const fromNative =
                  pair.first === from ? pair.native.first : pair.native.second;
                const toNative =
                  pair.first === to ? pair.native.first : pair.native.second;
                try {
                  this.#checkPair(pair);
                  diagnostic.phase('revision');
                  this.#checkRevisions(members, revisions, diagnostic);
                  diagnostic.phase('source', 5000);
                  let refusal: TabSwitchBridgeError | undefined;
                  try {
                    await this.#options.bridge.verify(
                      pair.native,
                      fromNative.tabId,
                      controller.signal,
                    );
                  } catch (cause) {
                    if (
                      !(cause instanceof TabSwitchBridgeError) ||
                      cause.stage !== 'verify' ||
                      cause.refusalReason !== 'PAIR_CHANGED' ||
                      cause.effectPossible ||
                      cause.cleanupErrors.length
                    ) {
                      throw cause;
                    }
                    controller.signal.throwIfAborted();
                    this.#checkPair(pair);
                    // Проверяем только исправность пары, не меняя направление команды.
                    await this.#options.bridge.verify(
                      pair.native,
                      toNative.tabId,
                      controller.signal,
                    );
                    if (!diagnostic.data.observed) {
                      diagnostic.observedActive(to.side);
                    }
                    refusal = cause;
                  }
                  this.#checkPair(pair);
                  diagnostic.passed('source');
                  diagnostic.phase('origin');
                  await this.#checkOrigins(
                    members,
                    pair.origins,
                    controller.signal,
                    diagnostic,
                  );
                  diagnostic.passed('origin');
                  diagnostic.phase('document');
                  const documents = await Promise.all(
                    members.map(member =>
                      this.#document(member.page, diagnostic),
                    ),
                  );
                  diagnostic.passed('document');
                  let failed = false;
                  diagnostic.phase('observe', 5000);
                  try {
                    observations.push(
                      await observeTabVisibility(
                        from.page.pptrPage,
                        refusal ? 'hidden' : 'visible',
                        controller.signal,
                        {diagnostics: diagnostic, side: from.side},
                      ),
                    );
                    observations.push(
                      await observeTabVisibility(
                        to.page.pptrPage,
                        refusal ? 'visible' : 'hidden',
                        controller.signal,
                        {diagnostics: diagnostic, side: to.side},
                      ),
                    );
                    await this.#checkOrigins(
                      members,
                      pair.origins,
                      controller.signal,
                      diagnostic,
                    );
                    await this.#checkDocuments(
                      members,
                      documents,
                      controller.signal,
                      diagnostic,
                    );
                    diagnostic.passed('observe');
                    if (!refusal) {
                      diagnostic.phase('arm', 5000);
                      for (const observation of observations) {
                        await observation.arm();
                      }
                      diagnostic.passed('arm');
                    }
                    for (const observation of observations) {
                      await observation.assertInitial();
                    }
                    this.#checkPair(pair);
                    controller.signal.throwIfAborted();
                    if (!refusal) {
                      const proofs = Promise.all(
                        observations.map(observation => observation.confirm()),
                      );
                      void proofs.catch(error => controller.abort(error));
                      diagnostic.phase('dispatch', 5000);
                      sent = true;
                      // Ждём завершения самого моста даже после abort: guard нельзя отпустить раньше мутации.
                      try {
                        await this.#options.bridge.activate(
                          pair.native,
                          fromNative.tabId,
                          toNative.tabId,
                          controller.signal,
                        );
                      } catch (cause) {
                        if (
                          cause instanceof TabSwitchBridgeError &&
                          cause.effectPossible &&
                          diagnostic.data.dispatch === false
                        ) {
                          diagnostic.dispatched();
                        }
                        safeActivationRefusal =
                          cause instanceof TabSwitchBridgeError &&
                          !cause.effectPossible;
                        throw cause;
                      }
                      diagnostic.data.dispatch = true;
                      diagnostic.data.chromeCall = true;
                      diagnostic.data.effect = true;
                      diagnostic.passed('dispatch');
                      diagnostic.phase('visibility', 5000);
                      await proofs;
                      diagnostic.passed('visibility');
                      diagnostic.phase('verify', 5000);
                      await this.#checkOrigins(
                        members,
                        pair.origins,
                        controller.signal,
                        diagnostic,
                      );
                      await this.#options.bridge.verify(
                        pair.native,
                        toNative.tabId,
                        controller.signal,
                      );
                      for (const observation of observations) {
                        await observation.confirm();
                      }
                      controller.signal.throwIfAborted();
                      diagnostic.passed('verify');
                    }
                  } catch (cause) {
                    failed = true;
                    diagnostic.fail(
                      cause,
                      controller.signal.aborted
                        ? (tabFailureReason(controller.signal.reason) ??
                            'cancelled')
                        : undefined,
                    );
                    throw cause;
                  } finally {
                    await this.#disposeObservations(
                      observations,
                      cleanupErrors,
                      diagnostic,
                    );
                    if (!failed && cleanupErrors.length) {
                      diagnostic.fail(cleanupErrors[0], 'cleanup-failed');
                      throw new AggregateError(
                        cleanupErrors,
                        'Tab switch observer cleanup failed',
                      );
                    }
                  }
                  diagnostic.phase('verify', 5000);
                  await this.#checkOrigins(
                    members,
                    pair.origins,
                    controller.signal,
                    diagnostic,
                  );
                  await this.#checkDocuments(
                    members,
                    documents,
                    controller.signal,
                    diagnostic,
                  );
                  this.#checkPair(pair);
                  controller.signal.throwIfAborted();
                  if (refusal) {
                    diagnostic.passed('verify');
                    return refusal;
                  }
                  await this.#options.bridge.verify(
                    pair.native,
                    toNative.tabId,
                    controller.signal,
                  );
                  this.#checkPair(pair);
                  controller.signal.throwIfAborted();
                  diagnostic.passed('verify');
                  return {
                    fromPageId: from.page.id,
                    activePageId: to.page.id,
                    visibility: 'confirmed',
                  };
                } catch (cause) {
                  diagnostic.fail(
                    cause,
                    controller.signal.aborted
                      ? (tabFailureReason(controller.signal.reason) ??
                          'cancelled')
                      : undefined,
                  );
                  if (sent) {
                    try {
                      survivingPageIds = await this.#survivingIds(members);
                    } catch (diagnosticError) {
                      diagnostic.cleanup(diagnosticError, 'snapshot');
                      cleanupErrors.push(diagnosticError);
                    }
                  }
                  throw cause;
                }
              },
              diagnostic,
            );
            diagnostic.phase('release');
            this.#checkPair(pair);
            controller.signal.throwIfAborted();
            if (!(result instanceof TabSwitchBridgeError)) {
              this.#options.select(
                pair.first.page.id === input.pageId
                  ? pair.first.page
                  : pair.second.page,
              );
            }
            return result;
          },
        );
        this.#checkPair(pair);
        controller.signal.throwIfAborted();
        if (result instanceof TabSwitchBridgeError) {
          preservePair = true;
          diagnostic.data.pair = 'preserved';
          diagnostic.phase('source');
          diagnostic.fail(result, 'wrong-source');
          throw result;
        }
        return result;
      } catch (cause) {
        diagnostic.fail(
          cause,
          controller.signal.aborted
            ? (tabFailureReason(controller.signal.reason) ?? 'cancelled')
            : undefined,
        );
        if (!preservePair) {
          diagnostic.data.pair = 'invalidated';
          this.invalidate(pair.first.page);
        }
        if (sent && !survivingPageIds?.length) {
          try {
            survivingPageIds = await this.#survivingIds(members);
          } catch (error) {
            diagnostic.cleanup(error, 'snapshot');
            cleanupErrors.push(error);
          }
        }
        if (!sent || safeActivationRefusal) {
          throw cause;
        }
        if (survivingPageIds) {
          diagnostic.data.remaining = {
            pages: Math.min(2, survivingPageIds.length),
            markers: 0,
          };
        }
        throw new TabOperationError(
          'Tab switch is uncertain; the pair is invalid. Do not retry activation.',
          {
            cause,
            survivingPageIds: survivingPageIds ?? [],
            unresolvedMarkers: 0,
            cleanupErrors,
          },
        );
      } finally {
        clearTimeout(timer);
        operationSignal.removeEventListener('abort', abort);
        releaseDocuments();
      }
    });
  }

  invalidate(page: McpPage): void {
    const pair = this.#pairs.get(page.id);
    if (pair) {
      this.#pairs.delete(pair.first.page.id);
      this.#pairs.delete(pair.second.page.id);
    }
  }

  dispose(): void {
    this.#disposed = true;
    this.#pairs.clear();
    for (const controller of this.#operations) {
      controller.abort(new Error('Tab pair context disposed'));
    }
    this.#operations.clear();
  }
}
