/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {McpPage} from '../McpPage.js';
import type {Target} from '../third_party/browser.js';

import type {
  NetworkOverrideInput,
  NetworkOverrideMeasurementState,
  OverrideAddResult,
  OverrideClearResult,
  OverrideListing,
  OverrideRemoveResult,
} from './NetworkOverrideRule.js';
import {PageNetworkOverrides} from './PageNetworkOverrides.js';

export class NetworkOverrides {
  #released = new WeakSet<Target>();
  #controllers = new Map<
    Target,
    {page: McpPage; controller: PageNetworkOverrides; release?: Promise<void>}
  >();
  #disposing?: Promise<void>;
  #disposed = false;

  constructor(
    private readonly options: {
      withOwnedPage<T>(
        page: McpPage,
        action: () => Promise<T>,
        internalRequest?: boolean,
      ): Promise<T>;
      hasNetworkRestrictions?: boolean;
    },
  ) {}

  #assertCanOverride(page: McpPage): void {
    if (this.#disposed) {
      throw new Error('Network overrides disposed');
    }
    if (this.#released.has(page.target)) {
      throw new Error('Network override page released');
    }
    if (page.isClosed()) {
      throw new Error('Network override page is closed');
    }
    if (this.options.hasNetworkRestrictions) {
      throw new Error(
        'Network overrides cannot be used with an allowlist or blocklist',
      );
    }
  }

  #withOwnedPage<T>(page: McpPage, action: () => Promise<T>): Promise<T> {
    return this.options.withOwnedPage(page, action);
  }

  #getController(page: McpPage): PageNetworkOverrides | undefined {
    this.#assertCanOverride(page);
    const entry = this.#controllers.get(page.target);
    if (entry) {
      entry.page = page;
    }
    return entry?.controller;
  }

  add(page: McpPage, input: NetworkOverrideInput): Promise<OverrideAddResult> {
    return this.#withOwnedPage(page, () => this.#add(page, input));
  }

  async #add(
    page: McpPage,
    input: NetworkOverrideInput,
  ): Promise<OverrideAddResult> {
    let controller = this.#getController(page);
    if (!controller) {
      controller = new PageNetworkOverrides(page, {
        assertCanOverride: () =>
          this.#assertCanOverride(
            this.#controllers.get(page.target)?.page ?? page,
          ),
        withOwnedPage: action =>
          this.options.withOwnedPage(
            this.#controllers.get(page.target)?.page ?? page,
            action,
            true,
          ),
        createSession: async () => {
          const currentPage = this.#controllers.get(page.target)?.page ?? page;
          await currentPage.init({emulateFocus: false});
          this.#assertCanOverride(
            this.#controllers.get(page.target)?.page ?? page,
          );
          return await currentPage.pptrPage.createCDPSession();
        },
        onScopeLost: () => {
          this.#released.add(page.target);
        },
      });
      this.#controllers.set(page.target, {page, controller});
    }
    return {...(await controller.add(input)), pageId: page.id};
  }

  measurementState(page: McpPage): NetworkOverrideMeasurementState {
    if (this.#disposed || this.#released.has(page.target) || page.isClosed()) {
      return 'unknown';
    }
    try {
      return this.#controllers.get(page.target)?.controller.hasRules()
        ? 'active'
        : 'inactive';
    } catch {
      return 'unknown';
    }
  }

  list(page: McpPage): Promise<OverrideListing> {
    return this.#withOwnedPage(page, () => this.#list(page));
  }

  async #list(page: McpPage): Promise<OverrideListing> {
    const controller = this.#getController(page);
    return controller
      ? {...controller.list(), pageId: page.id}
      : {
          pageId: page.id,
          interceptionState: 'inactive',
          rules: [],
          pendingCount: 0,
        };
  }

  remove(page: McpPage, ruleId: string): Promise<OverrideRemoveResult> {
    return this.#withOwnedPage(page, () => this.#remove(page, ruleId));
  }

  async #remove(page: McpPage, ruleId: string): Promise<OverrideRemoveResult> {
    const controller = this.#getController(page);
    return controller
      ? {...(await controller.remove(ruleId)), pageId: page.id}
      : {
          pageId: page.id,
          removed: false,
          cancelledRequestCount: 0,
          interceptionState: 'inactive',
        };
  }

  clear(page: McpPage): Promise<OverrideClearResult> {
    return this.#withOwnedPage(page, () => this.#clear(page));
  }

  async #clear(page: McpPage): Promise<OverrideClearResult> {
    const controller = this.#getController(page);
    return controller
      ? {...(await controller.clear()), pageId: page.id}
      : {
          pageId: page.id,
          removedRuleCount: 0,
          cancelledRequestCount: 0,
          interceptionState: 'inactive',
        };
  }

  async clearAll(): Promise<void> {
    // Cleanup must not wait for the ownership lock held by a queued terminal action.
    const results = await Promise.allSettled(
      [...this.#controllers.values()].map(entry => entry.controller.clear()),
    );
    const errors = results.flatMap(result =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (errors.length) {
      throw new AggregateError(errors, 'Network override cleanup failed');
    }
  }

  releasePage(page: McpPage): Promise<void> {
    this.#released.add(page.target);
    const entry = this.#controllers.get(page.target);
    if (!entry) {
      return Promise.resolve();
    }
    entry.release ??= entry.controller.dispose().then(
      () => {
        this.#controllers.delete(page.target);
      },
      error => {
        entry.release = undefined;
        throw error;
      },
    );
    return entry.release;
  }

  targetDestroyed(page: McpPage): void {
    this.#released.add(page.target);
    this.#controllers.get(page.target)?.controller.targetDestroyed();
    this.#controllers.delete(page.target);
  }

  dispose(): Promise<void> {
    if (this.#disposing) {
      return this.#disposing;
    }
    this.#disposed = true;
    const deadline = Date.now() + 2000;
    this.#disposing = Promise.allSettled(
      [...this.#controllers.values()].map(entry =>
        entry.controller.dispose(deadline),
      ),
    ).then(results => {
      const errors = results.flatMap(result =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (errors.length) {
        throw new AggregateError(errors, 'Network override cleanup failed');
      }
      this.#controllers.clear();
    });
    return this.#disposing;
  }
}
