/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import type {ParsedArguments} from '../config/mcp-options.js';
import {NavigationObservation} from '../NavigationDiagnostic.js';
import type {OwnershipCommand} from '../ownership/types.js';
import type {CdpPage} from '../third_party/browser.js';
import {zod} from '../third_party/index.js';
import {logger} from '../utils/logger.js';
import {validateUrl} from '../utils/url.js';

import {ToolCategory} from './categories.js';
import {
  CLOSE_PAGE_ERROR,
  type BrowserlessToolFactory,
  type ContextPage,
  defineBrowserlessTool,
  definePageTool,
  defineTool,
  parseToolParams,
  type PageToolFactory,
  timeoutSchema,
  type ToolFactory,
} from './ToolDefinition.js';

export const listPages: ToolFactory = defineTool((args: ParsedArguments) => {
  return {
    name: 'list_pages',
    description: `Get a list of pages${args?.categoryExtensions ? ' including extension service workers' : ''} open in the browser.`,
    annotations: {
      category: ToolCategory.NAVIGATION,
      readOnlyHint: true,
    },
    schema: {
      ownership: zod
        .enum(['all', 'mine'])
        .optional()
        .describe('Filter the page list by ownership. Defaults to all.'),
    },
    blockedByDialog: false,
    concurrency: 'exclusive',
    verifyFilesSchema: {},
    handler: async (request, response) => {
      response.setPagesOwnershipFilter(request.params.ownership ?? 'all');
      if (request.params.ownership === 'mine') {
        response.setIncludeLateNavigationDiagnostics();
        response.setIncludeLateClickDiagnostics();
      }
      response.setIncludePages(true);
      response.setListThirdPartyDeveloperTools();
      response.setListWebMcpTools();
    },
  };
});

const tabSessionSchema = {
  action: zod
    .enum(['info', 'bootstrap'])
    .describe(
      'Inspect the logical tab session or bootstrap it for the OMP host.',
    ),
  client: zod
    .literal('omp')
    .optional()
    .describe('Client namespace for host bootstrap.')
    .meta({telemetry: false}),
  conversationId: zod
    .string()
    .optional()
    .describe('Invoking host conversation ID for bootstrap.'),
};

export const tabSession: BrowserlessToolFactory = defineBrowserlessTool(() => ({
  name: 'tab_session',
  description:
    'Inspect the current tab session or bootstrap it using the invoking OMP host identity without returning credentials.',
  annotations: {category: ToolCategory.NAVIGATION, readOnlyHint: false},
  schema: tabSessionSchema,
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const {action, client, conversationId} = parseToolParams(
      tabSessionSchema,
      request.params,
    );
    if (action === 'bootstrap') {
      if (client === undefined || conversationId === undefined) {
        throw new Error('Bootstrap requires client and conversationId only.');
      }
      response.appendResponseLine(
        JSON.stringify(
          await context.bootstrapTabSession(client, conversationId),
        ),
      );
      return;
    }
    if (client !== undefined || conversationId !== undefined) {
      throw new Error('Only bootstrap accepts a client conversation identity.');
    }
    response.appendResponseLine(
      JSON.stringify(await context.getTabSessionInfo()),
    );
  },
}));

const pageOwnershipSchema = {
  pageId: zod.number().describe('The ID of the visible page to manage.'),
  action: zod
    .enum(['adopt', 'release', 'offer', 'accept', 'cancel'])
    .describe('Explicit ownership action.'),
  confirm: zod
    .boolean()
    .optional()
    .describe('Must be true for adopt and release.'),
  transferToken: zod
    .string()
    .optional()
    .describe('Secret transfer token required only for accept.'),
};

export const managePageOwnership: ToolFactory = defineTool(() => ({
  name: 'manage_page_ownership',
  description:
    'Explicitly adopt, release, offer, accept or cancel ownership of a visible tab. Adoption and release require confirmation.',
  annotations: {category: ToolCategory.NAVIGATION, readOnlyHint: false},
  schema: pageOwnershipSchema,
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const {pageId, action, confirm, transferToken} = parseToolParams(
      pageOwnershipSchema,
      request.params,
    );
    if (action !== 'accept' && transferToken !== undefined) {
      throw new Error('Only accept permits a transfer token.');
    }
    let command: OwnershipCommand;
    switch (action) {
      case 'adopt':
      case 'release':
        if (confirm !== true) {
          throw new Error('Adopt and release require confirm=true.');
        }
        command = {action, confirm: true};
        break;
      case 'accept':
        if (!transferToken?.trim()) {
          throw new Error('Accept requires a nonempty transfer token.');
        }
        command = {action, transferToken};
        break;
      case 'offer':
      case 'cancel':
        command = {action};
        break;
    }
    response.appendResponseLine(
      JSON.stringify(await context.managePageOwnership(pageId, command)),
    );
    response.setIncludePages(true);
  },
}));

const tabPairUrlSchema = zod.string().refine(value => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}, 'Expected an absolute HTTP(S) URL without credentials.');

const openTabPairSchema = {
  firstUrl: tabPairUrlSchema.describe(
    'First absolute HTTP(S) URL without credentials.',
  ),
  secondUrl: tabPairUrlSchema.describe(
    'Second absolute HTTP(S) URL without credentials; may equal firstUrl.',
  ),
};

export const openTabPair: ToolFactory = defineTool(() => ({
  name: 'open_tab_pair',
  description:
    'Open two owned pages sequentially through DOMContentLoaded in a new inactive window of Chrome Beta on macOS. Each navigation allows 20000ms or a longer configured navigation timeout; a disabled timeout stays disabled. The first page is active inside that window and selected for MCP. Requires a compatible opt-in tab bridge, a standard full session and bringPagesToFront=false. Returns tabPair coordinates, not application readiness or login verification. On uncertain failure inspect its stage and surviving pages; do not retry automatically.',
  annotations: {
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
    conditions: ['pageIdRouting', 'javascriptEvaluation'],
  },
  schema: openTabPairSchema,
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const input = parseToolParams(openTabPairSchema, request.params);
    response.setTabPair(
      await context.openTabPair(
        input,
        request.signal ?? new AbortController().signal,
      ),
    );
  },
}));

const switchTabSchema = {
  fromPageId: zod
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .describe('Explicit currently active page ID of the owned pair.'),
  pageId: zod
    .number()
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER)
    .describe('Explicit different destination page ID of the same owned pair.'),
};

const switchTabInputSchema = zod
  .strictObject(switchTabSchema)
  .refine(
    params => params.fromPageId !== params.pageId,
    'fromPageId and pageId must differ.',
  );

export const switchTab: ToolFactory = defineTool(() => ({
  name: 'switch_tab',
  description:
    'Switch between the two pages of an owned tab pair without activating its window or reloading. Requires a fresh list_pages admission, Chrome Beta on macOS, a compatible opt-in bridge, a standard full session and bringPagesToFront=false. Returns tabSwitch only after trusted visibility changes in both documents. Uncertain failure invalidates the pair; do not retry activation automatically.',
  annotations: {
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
    conditions: ['pageIdRouting', 'javascriptEvaluation'],
  },
  schema: switchTabSchema,
  refineSchema: () => switchTabInputSchema,
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const input = switchTabInputSchema.parse(request.params);
    response.setTabSwitch(
      await context.switchTab(
        input,
        request.signal ?? new AbortController().signal,
      ),
    );
  },
}));

export const selectPage: ToolFactory = defineTool((args: ParsedArguments) => ({
  name: 'select_page',
  description: `Select a page as a context for future tool calls.`,
  annotations: {
    category: ToolCategory.NAVIGATION,
    readOnlyHint: true,
  },
  schema: {
    pageId: zod
      .number()
      .describe(
        `The ID of the page to select. Call ${listPages(args).name} to get available pages.`,
      ),
    ...(args?.bringPagesToFront !== false
      ? {
          bringToFront: zod
            .boolean()
            .optional()
            .describe('Whether to focus the page and bring it to the top.'),
        }
      : {}),
  },
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const page = context.getPageById(request.params.pageId);
    const select = async (): Promise<void> => {
      try {
        await page.init({
          emulateFocus:
            request.params.bringToFront === true && !page.getDialog(),
        });
        context.selectPage(page);
        if (request.params.bringToFront) {
          await page.pptrPage.bringToFront();
        }
      } finally {
        if (request.params.bringToFront) {
          await page.settleFocusEmulation();
        }
      }
    };
    if (request.params.bringToFront) {
      await context.withOwnedPage(page.id, select);
    } else {
      await select();
    }
    response.setIncludePages(true);
    response.setListThirdPartyDeveloperTools();
    response.setListWebMcpTools();
  },
}));

export const closePage: ToolFactory = defineTool(() => ({
  name: 'close_page',
  description: `Closes the page by its index. The last open page cannot be closed.`,
  annotations: {
    category: ToolCategory.NAVIGATION,
    readOnlyHint: false,
  },
  schema: {
    pageId: zod
      .number()
      .describe('The ID of the page to close. Call list_pages to list pages.'),
  },
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    try {
      await context.closePage(request.params.pageId);
    } catch (err) {
      if (err.message === CLOSE_PAGE_ERROR) {
        response.appendResponseLine(err.message);
      } else {
        throw err;
      }
    }
    response.setIncludePages(true);
    response.setListThirdPartyDeveloperTools();
  },
}));

export const newPage: ToolFactory = defineTool((args: ParsedArguments) => {
  return {
    name: 'new_page',
    description: `Open a new tab and load a URL. Use project URL if not specified otherwise. If navigation fails, the tab stays open for diagnostics; close it explicitly when no longer needed.${
      args?.backgroundNewPages ? ' The tab always opens in the background.' : ''
    }`,
    annotations: {
      category: ToolCategory.NAVIGATION,
      readOnlyHint: false,
    },
    schema: {
      url: zod.string().describe('URL to load in a new page.'),
      ...(args?.bringPagesToFront !== false && !args?.backgroundNewPages
        ? {
            background: zod
              .boolean()
              .optional()
              .describe(
                'Whether to open the page in the background without bringing it to the front. Default is false (foreground).',
              ),
          }
        : {}),
      isolatedContext: zod
        .string()
        .optional()
        .describe(
          'If specified, the page is created in an isolated browser context with the given name. ' +
            'Pages in the same browser context share cookies and storage. ' +
            'Pages in different browser contexts are fully isolated (useful for clean-slate testing of cookies and authentication).',
        ),
      ...timeoutSchema,
    },
    blockedByDialog: false,
    concurrency: 'exclusive',
    verifyFilesSchema: {},
    handler: async (request, response, context) => {
      let observation = new NavigationObservation({
        operation: 'new_page',
        mode: 'url',
      });
      let failure: {cause: unknown} | undefined;
      let selectionRestoreFailed = false;
      try {
        validateUrl(request.params.url, {
          javascriptEvaluation: args?.javascriptEvaluation,
          categoryExtensions: args?.categoryExtensions,
          fileNavigations: args?.fileNavigations,
        });
        let previousPage: ContextPage | undefined;
        try {
          previousPage = context.getSelectedMcpPage();
        } catch {
          // При отсутствии выбора восстанавливать нечего
        }
        observation.phase('creation');
        const page = await context.newPage(
          args?.bringPagesToFront === false || args?.backgroundNewPages
            ? true
            : request.params.background,
          request.params.isolatedContext,
        );
        response.includeConsoleErrorsFrom(page);
        try {
          const ownershipRevision =
            await context.getNavigationOwnershipRevision(page.id);
          observation.dispose();
          observation = page.beginNavigation({
            operation: 'new_page',
            mode: 'url',
            url: request.params.url,
            timeoutMs: request.params.timeout,
            ownershipRevision,
          });
          await page.waitForEventsAfterAction(
            async () => {
              observation.dispatch();
              observation.response(
                await page.pptrPage.goto(request.params.url, {
                  timeout: request.params.timeout,
                }),
              );
              observation.phase('post-action');
            },
            {timeout: request.params.timeout},
          );
        } catch (error) {
          observation.markFailure({cause: error});
          const live = !page.isClosed();
          if (live) {
            response.setCreatedPage(page);
          }
          if (live && page.getDialog()) {
            response.setIncludePages(true);
          } else {
            try {
              if (previousPage && !previousPage.isClosed()) {
                context.selectPage(previousPage);
              }
            } catch {
              selectionRestoreFailed = true;
            }
          }
          throw error;
        }
        response.setCreatedPage(page);
        response.setIncludePages(true);
        response.setListThirdPartyDeveloperTools();
      } catch (cause) {
        failure = {cause};
        throw cause;
      } finally {
        response.setNavigationDiagnostic(
          observation.finish({error: failure, selectionRestoreFailed}),
        );
      }
    },
  };
});

export const navigatePage: PageToolFactory = definePageTool(
  (args: ParsedArguments) => {
    return {
      name: 'navigate_page',
      pageEffect: 'mutation',
      description: `Go to a URL, or back, forward, or reload. Use project URL if not specified otherwise.`,
      annotations: {
        category: ToolCategory.NAVIGATION,
        readOnlyHint: false,
      },
      schema: {
        type: zod
          .enum(['url', 'back', 'forward', 'reload'])
          .optional()
          .describe(
            'Navigate the page by URL, back or forward in history, or reload.',
          ),
        url: zod.string().optional().describe('Target URL (only type=url)'),
        ignoreCache: zod
          .boolean()
          .optional()
          .describe('Whether to ignore cache on reload.'),
        handleBeforeUnload: zod
          .enum(['accept', 'dismiss'])
          .optional()
          .describe(
            'Whether to auto accept or beforeunload dialogs triggered by this navigation. Default is accept.',
          ),
        ...(args?.javascriptEvaluation !== false
          ? {
              initScript: zod
                .string()
                .optional()
                .describe(
                  'A JavaScript script to be executed on each new document before any other scripts for the next navigation.',
                ),
            }
          : {}),
        ...timeoutSchema,
      },
      blockedByDialog: false,
      concurrency: 'page',
      verifyFilesSchema: {},
      handler: async (request, response, context) => {
        const page = request.page;
        const options = {timeout: request.params.timeout};
        let observation = new NavigationObservation({
          operation: 'navigate_page',
          mode: request.params.type ?? 'unknown',
        });
        let failure: {cause: unknown} | undefined;
        let navigationFailure: {cause: unknown} | undefined;
        let initScriptId: string | undefined;
        let cleanupFailed = false;
        let includePages = false;
        let successLine: string | undefined;
        let dialogLine: string | undefined;
        try {
          if (!request.params.type && !request.params.url) {
            throw new Error('Either URL or a type is required.');
          }
          request.params.type ??= 'url';
          if (request.params.type === 'url' && !request.params.url) {
            throw new Error('A URL is required for navigation of type=url.');
          }
          if (request.params.url) {
            validateUrl(request.params.url, {
              javascriptEvaluation: args?.javascriptEvaluation,
              categoryExtensions: args?.categoryExtensions,
              fileNavigations: args?.fileNavigations,
            });
          }
          const ownershipRevision =
            await context.getNavigationOwnershipRevision(page.id);
          observation.dispose();
          observation = page.beginNavigation({
            operation: 'navigate_page',
            mode: request.params.type,
            url: request.params.type === 'url' ? request.params.url : undefined,
            timeoutMs: request.params.timeout,
            ownershipRevision,
          });
          if (request.params.initScript) {
            observation.phase('init-script');
            const {identifier} = await page.pptrPage.evaluateOnNewDocument(
              request.params.initScript,
            );
            initScriptId = identifier;
          }
          includePages = true;
          const action = request.params.handleBeforeUnload ?? 'accept';
          const result = await page.waitForEventsAfterAction(
            async () => {
              try {
                observation.dispatch();
                switch (request.params.type) {
                  case 'url':
                    if (!request.params.url) {
                      throw new Error(
                        'A URL is required for navigation of type=url.',
                      );
                    }
                    observation.response(
                      await page.pptrPage.goto(request.params.url, options),
                    );
                    successLine = `Successfully navigated to ${request.params.url}.`;
                    break;
                  case 'back': {
                    const result = await page.pptrPage.goBack(options);
                    observation.response(result);
                    successLine =
                      result || observation.confirmedTransition
                        ? `Successfully navigated back to ${page.pptrPage.url()}.`
                        : 'No document transition was confirmed';
                    break;
                  }
                  case 'forward': {
                    const result = await page.pptrPage.goForward(options);
                    observation.response(result);
                    successLine =
                      result || observation.confirmedTransition
                        ? `Successfully navigated forward to ${page.pptrPage.url()}.`
                        : 'No document transition was confirmed';
                    break;
                  }
                  case 'reload':
                    observation.response(
                      await page.pptrPage.reload({
                        ...options,
                        ignoreCache: request.params.ignoreCache,
                      }),
                    );
                    successLine = 'Successfully reloaded the page.';
                    break;
                }
                observation.phase('post-action');
              } catch (cause) {
                navigationFailure = {cause};
                observation.markFailure(navigationFailure);
              }
            },
            {
              timeout: request.params.timeout,
              handleDialog: {beforeunload: action},
            },
          );
          if (result.dialogHandled) {
            observation.dialog(action);
            dialogLine = `${action === 'dismiss' ? 'Dismissed' : 'Accepted'} a beforeunload dialog.`;
            page.clearDialog();
          }
          if (navigationFailure) {
            throw navigationFailure.cause;
          }
        } catch (cause) {
          failure = navigationFailure ?? {cause};
          observation.markFailure(failure);
          throw failure.cause;
        } finally {
          if (includePages) {
            response.setIncludePages(true);
            response.setListThirdPartyDeveloperTools();
            response.setListWebMcpTools();
          }
          if (initScriptId) {
            try {
              await page.pptrPage.removeScriptToEvaluateOnNewDocument(
                initScriptId,
              );
            } catch {
              cleanupFailed = true;
            }
          }
          response.setNavigationDiagnostic(
            observation.finish({error: failure, cleanupFailed}),
          );
          if (!failure && !observation.navigationFailed && successLine) {
            response.appendResponseLine(successLine);
          }
          if (dialogLine) {
            response.appendResponseLine(dialogLine);
          }
        }
      },
    };
  },
);

export const resizePage: PageToolFactory = definePageTool(() => ({
  name: 'resize_page',
  pageEffect: 'mutation',
  description:
    'Requests the specified page dimensions. Chrome may enforce a minimum window size, so the resulting page dimensions can differ from the requested values.',
  annotations: {
    category: ToolCategory.EMULATION,
    readOnlyHint: false,
  },
  schema: {
    width: zod.number().int().positive().describe('Page width'),
    height: zod.number().int().positive().describe('Page height'),
  },
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    const page = request.page;

    try {
      const browser = page.pptrPage.browser();
      const windowId = await page.pptrPage.windowId();

      const bounds = await browser.getWindowBounds(windowId);

      if (bounds.windowState === 'fullscreen') {
        // Have to call this twice on Ubuntu when the window is in fullscreen mode.
        await browser.setWindowBounds(windowId, {windowState: 'normal'});
        await browser.setWindowBounds(windowId, {windowState: 'normal'});
      } else if (bounds.windowState !== 'normal') {
        await browser.setWindowBounds(windowId, {windowState: 'normal'});
      }
    } catch {
      // Window APIs are not supported on all platforms
    }
    await page.pptrPage.resize({
      contentWidth: request.params.width,
      contentHeight: request.params.height,
    });

    response.setIncludePages(true);
  },
}));

export const handleDialog: PageToolFactory = definePageTool(() => ({
  name: 'handle_dialog',
  pageEffect: 'mutation',
  description: `If a browser dialog was opened, use this command to handle it`,
  annotations: {
    category: ToolCategory.INPUT,
    readOnlyHint: false,
  },
  schema: {
    action: zod
      .enum(['accept', 'dismiss'])
      .describe('Whether to dismiss or accept the dialog'),
    promptText: zod
      .string()
      .optional()
      .describe('Optional prompt text to enter into the dialog.'),
  },
  blockedByDialog: false,
  concurrency: 'page',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    const page = request.page;
    const dialog = page.getDialog();
    if (!dialog) {
      throw new Error('No open dialog found');
    }

    switch (request.params.action) {
      case 'accept': {
        try {
          await dialog.accept(request.params.promptText);
        } catch {
          // Likely already handled by the user outside of MCP.
          logger?.('Browser operation failed');
        }
        response.appendResponseLine('Successfully accepted the dialog');
        break;
      }
      case 'dismiss': {
        try {
          await dialog.dismiss();
        } catch {
          // Likely already handled.
          logger?.('Browser operation failed');
        }
        response.appendResponseLine('Successfully dismissed the dialog');
        break;
      }
    }

    page.clearDialog();
    response.setIncludePages(true);
  },
}));

export const getTabId: PageToolFactory = definePageTool(() => ({
  name: 'get_tab_id',
  pageEffect: 'read',
  description: `Get the tab ID of the page`,
  annotations: {
    category: ToolCategory.NAVIGATION,
    readOnlyHint: true,
    conditions: ['experimentalInteropTools'],
  },
  schema: {},
  blockedByDialog: false,
  concurrency: 'page',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    const page = request.page;
    const tabId = (page.pptrPage as unknown as CdpPage)._tabId;
    response.setTabId(tabId);
    response.appendResponseLine(`Tab ID: ${tabId}`);
  },
}));
