/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import type {ParsedArguments} from '../config/mcp-options.js';
import type {OwnershipCommand} from '../ownership/types.js';
import type {CdpPage} from '../third_party/browser.js';
import {zod} from '../third_party/index.js';
import {formatToolDiagnostic} from '../utils/errorHandling.js';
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
      response.setIncludePages(true);
      response.setListThirdPartyDeveloperTools();
      response.setListWebMcpTools();
    },
  };
});

const tabSessionSchema = {
  action: zod
    .enum(['info', 'resume', 'bootstrap'])
    .describe('Inspect, resume or bootstrap the logical tab session.'),
  resumeToken: zod
    .string()
    .optional()
    .describe('Secret token required for resume.'),
  includeResumeToken: zod
    .boolean()
    .optional()
    .describe('Include the secret resume token in an info response.'),
  client: zod
    .string()
    .optional()
    .describe('Client namespace for host bootstrap.'),
  conversationId: zod
    .string()
    .optional()
    .describe('Invoking host conversation ID for bootstrap.'),
};

export const tabSession: BrowserlessToolFactory = defineBrowserlessTool(() => ({
  name: 'tab_session',
  description:
    'Inspect the current tab session, resume with its secret token, or bootstrap using an invoking host identity without returning credentials.',
  annotations: {category: ToolCategory.NAVIGATION, readOnlyHint: false},
  schema: tabSessionSchema,
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const {action, resumeToken, includeResumeToken, client, conversationId} =
      parseToolParams(tabSessionSchema, request.params);
    if (action === 'bootstrap') {
      if (
        client === undefined ||
        conversationId === undefined ||
        resumeToken !== undefined ||
        includeResumeToken !== undefined
      ) {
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
    if (action === 'info') {
      if (resumeToken !== undefined) {
        throw new Error('Session info does not accept a resume token.');
      }
      response.appendResponseLine(
        JSON.stringify(
          await context.getTabSessionInfo(includeResumeToken === true),
        ),
      );
      return;
    }
    if (!resumeToken?.trim() || includeResumeToken === true) {
      throw new Error(
        'Resume requires a nonempty resume token and does not accept includeResumeToken=true.',
      );
    }
    response.appendResponseLine(
      JSON.stringify(await context.resumeTabSession(resumeToken)),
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
    description: `Open a new tab and load a URL. Use project URL if not specified otherwise.${
      args?.backgroundNewPages ? ' The tab always opens in the background.' : ''
    }`,
    annotations: {
      category: ToolCategory.NAVIGATION,
      readOnlyHint: false,
      conditions: args.slim ? ['slim'] : [],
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
      validateUrl(request.params.url, {
        javascriptEvaluation: args?.javascriptEvaluation,
        categoryExtensions: args?.categoryExtensions,
        fileNavigations: args?.fileNavigations,
      });

      let previousPage: ContextPage | undefined;
      try {
        previousPage = context.getSelectedMcpPage();
      } catch {
        // Nothing is selected, so there is no selection to restore on failure.
      }
      const page = await context.newPage(
        args?.bringPagesToFront === false || args?.backgroundNewPages
          ? true
          : request.params.background,
        request.params.isolatedContext,
      );
      response.includeConsoleErrorsFrom(page);

      try {
        await page.waitForEventsAfterAction(
          async () => {
            await page.pptrPage.goto(request.params.url, {
              timeout: request.params.timeout,
            });
          },
          {timeout: request.params.timeout},
        );
      } catch (error) {
        // A dialog-blocked load stays open for handle_dialog. Otherwise cleanup is
        // best-effort: the navigation error is always what gets rethrown.
        if (page.getDialog()) {
          response.setIncludePages(true);
        } else {
          try {
            if (previousPage && !previousPage.isClosed()) {
              context.selectPage(previousPage);
            }
          } catch {
            // Keep the new tab selected.
          }
          try {
            await context.closePage(page.id);
          } catch {
            // The tab survived, so list pages to tell the caller its pageId.
            response.setIncludePages(true);
          }
        }
        throw error;
      }

      response.setCreatedPage(page);
      response.setIncludePages(true);
      response.setListThirdPartyDeveloperTools();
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
      handler: async (request, response) => {
        const page = request.page;
        const options = {
          timeout: request.params.timeout,
        };

        if (!request.params.type && !request.params.url) {
          throw new Error('Either URL or a type is required.');
        }

        if (!request.params.type) {
          request.params.type = 'url';
        }

        if (request.params.url) {
          validateUrl(request.params.url, {
            javascriptEvaluation: args?.javascriptEvaluation,
            categoryExtensions: args?.categoryExtensions,
            fileNavigations: args?.fileNavigations,
          });
        }

        let initScriptId: string | undefined;
        if (request.params.initScript) {
          const {identifier} = await page.pptrPage.evaluateOnNewDocument(
            request.params.initScript,
          );
          initScriptId = identifier;
        }

        try {
          const action = request.params.handleBeforeUnload ?? 'accept';
          const result = await page.waitForEventsAfterAction(
            async () => {
              switch (request.params.type) {
                case 'url':
                  if (!request.params.url) {
                    throw new Error(
                      'A URL is required for navigation of type=url.',
                    );
                  }
                  try {
                    await page.pptrPage.goto(request.params.url, options);
                    response.appendResponseLine(
                      `Successfully navigated to ${request.params.url}.`,
                    );
                  } catch (error) {
                    response.appendResponseLine(
                      `Unable to navigate in the selected page: ${formatToolDiagnostic(error, 'execution').message}.`,
                    );
                  }
                  break;
                case 'back':
                  try {
                    await page.pptrPage.goBack(options);
                    response.appendResponseLine(
                      `Successfully navigated back to ${page.pptrPage.url()}.`,
                    );
                  } catch (error) {
                    response.appendResponseLine(
                      `Unable to navigate back in the selected page: ${formatToolDiagnostic(error, 'execution').message}.`,
                    );
                  }
                  break;
                case 'forward':
                  try {
                    await page.pptrPage.goForward(options);
                    response.appendResponseLine(
                      `Successfully navigated forward to ${page.pptrPage.url()}.`,
                    );
                  } catch (error) {
                    response.appendResponseLine(
                      `Unable to navigate forward in the selected page: ${formatToolDiagnostic(error, 'execution').message}.`,
                    );
                  }
                  break;
                case 'reload':
                  try {
                    await page.pptrPage.reload({
                      ...options,
                      ignoreCache: request.params.ignoreCache,
                    });
                    response.appendResponseLine(
                      `Successfully reloaded the page.`,
                    );
                  } catch (error) {
                    response.appendResponseLine(
                      `Unable to reload the selected page: ${formatToolDiagnostic(error, 'execution').message}.`,
                    );
                  }
                  break;
              }
            },
            {
              timeout: request.params.timeout,
              handleDialog: {beforeunload: action},
            },
          );
          if (result.dialogHandled) {
            response.appendResponseLine(
              `${action === 'dismiss' ? 'Dismissed' : 'Accepted'} a beforeunload dialog.`,
            );
            page.clearDialog();
          }
        } finally {
          if (initScriptId) {
            await page.pptrPage
              .removeScriptToEvaluateOnNewDocument(initScriptId)
              .catch(() => {
                logger?.(`Failed to remove init script`);
              });
          }
        }

        response.setIncludePages(true);
        response.setListThirdPartyDeveloperTools();
        response.setListWebMcpTools();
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
