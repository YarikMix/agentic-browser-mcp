// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';

import type {ClickDiagnostic} from './ClickDiagnostic.js';
import {BROWSER_CONNECTION_TIMEOUT_MS as TOOL_CALL_TIMEOUT_MS} from './config/browser-options.js';
import {categoryToFlagName} from './config/category-options.js';
import type {ParsedArguments} from './config/mcp-options.js';
import type {ReadonlyServerConfig} from './config/ServerConfig.js';
import type {McpContext} from './McpContext.js';
import type {McpPage} from './McpPage.js';
import type {McpResponse} from './McpResponse.js';
import {earlyNavigationDiagnostic} from './NavigationDiagnostic.js';
import {earlyTabDiagnostic} from './TabDiagnostics.js';
import {ClearcutLogger} from './telemetry/ClearcutLogger.js';
import type {Browser} from './third_party/browser.js';
import {
  DisposableStack,
  ProtocolError,
  ProtocolErrorCode,
  zod,
  type CallToolResult,
} from './third_party/index.js';
import {labels} from './tools/categories.js';
import {
  isBrowserlessTool,
  isPageScopedTool,
  type AnyToolDefinition,
  type BrowserlessToolDefinition,
  type DefinedPageTool,
  type DevToolsData,
  type FileVerificationOption,
  type ToolDefinition,
} from './tools/ToolDefinition.js';
import {
  formatValidationIssue,
  formatToolDiagnostic,
  getToolErrorCode,
} from './utils/errorHandling.js';
import {fileUrlToPathWithPosixFallback} from './utils/files.js';
import {logger} from './utils/logger.js';
import {raceWithSignal} from './utils/raceWithSignal.js';
import {raceWithTimeout} from './utils/raceWithTimeout.js';
import type {TaskQueue} from './utils/TaskRunner.js';
import {isLocalBrowserEndpoint} from './utils/url.js';

/**
 * Upper bound on how long a tool call may wait to acquire the browser
 * (connect/launch and McpContext initialization). A connect attempt on a
 * half-open socket can hang without ever failing; this bound turns that into
 * a clear error and abandons the attempt so the next call starts fresh.
 *
 * This does not bound the tool's own work. A slow but valid call (a long
 * `wait_for` timeout, an `evaluate_script` awaiting a slow promise, a
 * Lighthouse audit) must finish on its own terms without the browser being
 * closed underneath it. A transport that dies mid-call is detected by the
 * WebSocket keep-alive configured in BrowserManager#connect(), which rejects
 * the in-flight CDP calls and fires `disconnected`.
 */
export {TOOL_CALL_TIMEOUT_MS};

const plainPageReferenceTools: Record<string, true> = {
  evaluate_script: true,
  select_page: true,
  switch_tab: true,
  close_page: true,
  manage_page_ownership: true,
  add_network_override: true,
  list_network_overrides: true,
  remove_network_override: true,
  clear_network_overrides: true,
  list_cookies: true,
  delete_cookies: true,
};

function isCookieTool(tool: AnyToolDefinition): boolean {
  return tool.name === 'list_cookies' || tool.name === 'delete_cookies';
}

class ToolCallTimeoutError extends Error {}

type ResponseFactory = (config: ReadonlyServerConfig) => McpResponse;

let responseFactory: Promise<ResponseFactory> | undefined;

// Форматтеры загружают browser bundle, поэтому ответ создаётся по требованию.
function loadResponseFactory(): Promise<ResponseFactory> {
  responseFactory ??= import('./McpResponse.js').then(
    responseModule => config => new responseModule.McpResponse(config),
  );
  return responseFactory;
}

function buildDisabledMessage(
  toolName: string,
  flag: string,
  categoryLabel?: string,
): string {
  const reason = categoryLabel
    ? `is in category ${categoryLabel} which`
    : `requires ${flag.startsWith('--experimental') ? 'experimental feature' : 'flag'} ${flag} and`;

  return `Tool ${toolName} ${reason} is currently disabled. Enable it with ${flag}=true in the server configuration. For more information check the README.`;
}

function getDisabledReason(
  tool: AnyToolDefinition,
  serverArgs: ParsedArguments,
): string | undefined {
  const category = tool.annotations.category;
  if (category) {
    const flag = categoryToFlagName(category);
    if (!serverArgs[flag]) {
      return buildDisabledMessage(tool.name, `--${flag}`, labels[category]);
    }
  }

  for (const condition of tool.annotations.conditions || []) {
    if (!serverArgs[condition]) {
      return buildDisabledMessage(tool.name, `--${condition}`);
    }
  }

  return undefined;
}

async function validateAndResolvePathOrUrl(
  filePathOrUrl: string,
  context: McpContext,
  allowUrl: boolean,
): Promise<string | undefined> {
  if (filePathOrUrl.trim().length === 0) {
    return undefined;
  }
  let url: URL | undefined;
  try {
    url = new URL(filePathOrUrl);
  } catch {
    // Not a URL; fall through and validate it as a regular file path.
  }
  if (url) {
    if (url.protocol === 'file:') {
      return pathToFileURL(
        await context.validatePath(fileUrlToPathWithPosixFallback(url)),
      ).href;
    }
    if (['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) {
      // Only pass a remote URL through unchanged for parameters whose sink
      // actually fetches the URL or hands it to the browser (allowUrl). For a
      // filesystem-path parameter, a value that merely looks like an http/ws
      // URL must still be rejected outright: `new URL()` accepts
      // `http://x/../../etc/passwd`, and the downstream filesystem API (e.g.
      // Puppeteer's uploadFile) path.resolve()s that non-absolute string into
      // an absolute host path, which would bypass validatePath (workspace
      // roots and the temp-dir fallback) if it fell through to it unchanged.
      if (allowUrl) {
        return filePathOrUrl;
      }
      throw new Error('This parameter expects a file path, not a URL.');
    }
  }
  return await context.validatePath(filePathOrUrl);
}

function isLocalBrowser(browser: Browser): boolean {
  if (browser.process()) {
    return true;
  }
  const wsEndpoint = browser.wsEndpoint();
  if (wsEndpoint && isLocalBrowserEndpoint(wsEndpoint)) {
    return true;
  }
  return false;
}

function shouldValidateFile(
  option: FileVerificationOption | undefined,
  isLocal: boolean,
): option is FileVerificationOption {
  if (option === true) {
    return true;
  }
  if (typeof option === 'object' && option !== null) {
    if (isLocal) {
      return Boolean(option.local);
    }
    return Boolean(option.remote);
  }
  return false;
}

/**
 * `isLocal` tells whether files are accessed on the machine the server runs on,
 * which is always the case for browserless tools.
 */
async function validateToolFiles(
  tool: AnyToolDefinition,
  params: Record<string, unknown>,
  context: McpContext,
  isLocal: boolean,
): Promise<void> {
  for (const [key, option] of Object.entries(tool.verifyFilesSchema)) {
    if (shouldValidateFile(option, isLocal)) {
      const allowUrl = option !== true && option.allowUrl === true;
      const val = params[key];
      if (typeof val === 'string') {
        params[key] = await validateAndResolvePathOrUrl(val, context, allowUrl);
      } else if (Array.isArray(val)) {
        const updated: unknown[] = [];
        for (const item of val) {
          if (typeof item === 'string') {
            const resolved = await validateAndResolvePathOrUrl(
              item,
              context,
              allowUrl,
            );
            if (resolved !== undefined) {
              updated.push(resolved);
            }
          } else {
            throw new Error(
              'Unexpected non-string value as a file path or URL',
            );
          }
        }
        params[key] = updated;
      }
    }
  }
}

function toInputJsonSchema(schema: zod.ZodType): unknown {
  return zod.toJSONSchema(schema, {io: 'input', unrepresentable: 'any'});
}

function formatValidationError(toolName: string, error: zod.ZodError): Error {
  const details = error.issues
    .slice(0, 10)
    .map(formatValidationIssue)
    .join(', ');
  return new Error(
    `Input validation error: Invalid arguments for tool ${toolName}: ${details}`,
  );
}

function earlyClickDiagnostic(
  tool: string,
  stage: string,
  params: Record<string, unknown>,
): ClickDiagnostic | undefined {
  if (tool !== 'click' || Object.hasOwn(params, 'backgroundPopupUrl')) {
    return undefined;
  }
  switch (stage) {
    case 'setup':
    case 'availability':
    case 'queue':
    case 'validation':
    case 'admission':
    case 'connection':
    case 'page-initialization':
      return {stage, dispatch: 'not-sent', delivery: 'unknown'};
    default:
      return undefined;
  }
}

function setEarlyClickDiagnostic(
  response: McpResponse,
  tool: string,
  stage: string,
  params: Record<string, unknown>,
): void {
  if (!response.clickDiagnostic) {
    const value = earlyClickDiagnostic(tool, stage, params);
    if (value) {
      response.setClickDiagnostic(value);
    }
  }
}

function errorResult(
  error: unknown,
  stage: string,
  toolName: string,
  params: Record<string, unknown>,
): CallToolResult {
  const diagnostic = formatToolDiagnostic(error, stage);
  const code = getToolErrorCode(error);
  const tabDiagnostic = earlyTabDiagnostic(toolName, stage);
  const navigationDiagnostic = earlyNavigationDiagnostic(toolName, stage);
  const clickDiagnostic = earlyClickDiagnostic(toolName, stage, params);
  return {
    content: [
      {
        type: 'text',
        text: [
          ...(tabDiagnostic ? [JSON.stringify({tabDiagnostic})] : []),
          diagnostic.message,
          ...(clickDiagnostic ? [JSON.stringify({clickDiagnostic})] : []),
          ...(navigationDiagnostic
            ? [JSON.stringify({navigationDiagnostic})]
            : []),
        ].join('\n'),
      },
    ],
    structuredContent: {
      errorMessage: diagnostic.message,
      diagnostic,
      ...(tabDiagnostic ? {tabDiagnostic} : {}),
      ...(clickDiagnostic ? {clickDiagnostic} : {}),
      ...(navigationDiagnostic ? {navigationDiagnostic} : {}),
      ...(code ? {errorCode: code} : {}),
    },
    isError: true,
  };
}

/**
 * The page id a page tool call targets, or `undefined` when the call targets
 * the selected page. `args` can be the raw or the parsed arguments.
 */
function routedPageId(
  serverArgs: ParsedArguments,
  args: Record<string, unknown>,
): number | undefined {
  if (!serverArgs.pageIdRouting) {
    return undefined;
  }
  const {pageId} = args;
  return typeof pageId === 'number' && Number.isInteger(pageId)
    ? pageId
    : undefined;
}

function createInputSchema(
  tool: AnyToolDefinition,
): zod.ZodObject<zod.ZodRawShape, zod.core.$strict> {
  const schema = zod.object(tool.schema).strict();
  return tool.refineSchema ? tool.refineSchema(schema) : schema;
}

export class ToolHandler {
  #tool: AnyToolDefinition;
  #config: ReadonlyServerConfig;
  #registeredInputSchema: zod.ZodObject<zod.ZodRawShape, zod.core.$strict>;
  #disabled = false;
  #disabledReason?: string;

  constructor(
    tool: AnyToolDefinition,
    config: ReadonlyServerConfig,
    private readonly getContext: () => Promise<McpContext>,
    private readonly abandonPendingBrowserAttemptOnTimeout: () => void,
  ) {
    this.#tool = tool;
    this.#config = config;
    this.#registeredInputSchema = createInputSchema(tool);
    this.#updateStatus(tool);
  }

  get registeredInputSchema(): zod.ZodObject<
    zod.ZodRawShape,
    zod.core.$strict
  > {
    return this.#registeredInputSchema;
  }

  /**
   * Whether the tool is hidden from the client.
   */
  get disabled(): boolean {
    return this.#disabled;
  }

  #updateStatus(tool: AnyToolDefinition): void {
    const serverArgs = this.#config.resolved;
    this.#disabledReason = getDisabledReason(tool, serverArgs);
    this.#disabled = Boolean(this.#disabledReason);
  }

  /**
   * Replaces the tool definition and re-evaluates its status against the
   * current server config. Callers must pause the task runner, so calls that
   * are already waiting run with the new state. Returns true if the tool
   * listing visible to the client changed.
   */
  update(tool: AnyToolDefinition): boolean {
    const previousTool = this.#tool;
    const previousDisabled = this.#disabled;
    const previousInputSchema = this.#registeredInputSchema;
    const nextInputSchema = createInputSchema(tool);

    this.#tool = tool;
    this.#registeredInputSchema = nextInputSchema;
    this.#updateStatus(tool);

    if (previousDisabled !== this.#disabled) {
      return true;
    }
    if (this.#disabled) {
      return false;
    }

    return (
      previousTool.description !== tool.description ||
      !isDeepStrictEqual(previousTool.annotations, tool.annotations) ||
      !isDeepStrictEqual(
        toInputJsonSchema(previousInputSchema),
        toInputJsonSchema(nextInputSchema),
      )
    );
  }

  /**
   * The timeout error `#runBrowserTool` reports when the browser connection
   * deadline wins. Kept on the instance because the message names the tool.
   */
  #connectionTimeoutError(): ToolCallTimeoutError {
    const message = `Tool "${this.#tool.name}" timed out after ${TOOL_CALL_TIMEOUT_MS}ms waiting for the browser connection to be established. The connection attempt will be retried automatically on the next tool call.`;
    return new ToolCallTimeoutError(message);
  }

  /**
   * Browserless tools never establish a browser connection, so they also never
   * wait for one under TOOL_CALL_TIMEOUT_MS.
   */
  async #runBrowserlessTool(
    tool: BrowserlessToolDefinition,
    params: Record<string, unknown>,
    response: McpResponse,
    context: McpContext,
    signal: AbortSignal,
  ): ReturnType<McpResponse['handle']> {
    let stage = 'file-validation';
    try {
      await validateToolFiles(tool, params, context, true);
      signal.throwIfAborted();
      stage = 'execution';
      await tool.handler({params, signal}, response, context);
    } catch (err) {
      signal.throwIfAborted();
      response.setError(err, stage);
      setEarlyClickDiagnostic(response, tool.name, stage, params);
      response.setTabDiagnostic(
        response.tabDiagnostic ?? earlyTabDiagnostic(tool.name, stage),
      );
      response.setNavigationDiagnostic(
        response.navigationDiagnostic ??
          earlyNavigationDiagnostic(tool.name, stage),
      );
    }
    signal.throwIfAborted();
    return await response.handle(context);
  }

  async #runBrowserTool(
    tool: ToolDefinition | DefinedPageTool,
    params: Record<string, unknown>,
    response: McpResponse,
    context: McpContext,
    signal: AbortSignal,
    tabListAdmission: Browser | undefined,
    onTelemetryData: (
      devToolsData: DevToolsData | undefined,
      pageUrl: string | undefined,
    ) => void,
  ): ReturnType<McpResponse['handle']> {
    // The manager uses the same deadline for the opening WebSocket handshake.
    // If other initialization work outlives it, discard the abandoned attempt.
    const deadline = performance.now() + TOOL_CALL_TIMEOUT_MS;
    let browser: Browser;
    try {
      browser = await raceWithTimeout(context.ensureBrowser(deadline, signal), {
        timeoutMs: Math.ceil(deadline - performance.now()),
        createError: () => this.#connectionTimeoutError(),
        signal,
        onTimeout: () => this.abandonPendingBrowserAttemptOnTimeout(),
      });
    } catch (error) {
      signal.throwIfAborted();
      response.setError(
        isCookieTool(tool) ? new Error('COOKIE_OPERATION_FAILED') : error,
        'connection',
      );
      setEarlyClickDiagnostic(response, tool.name, 'connection', params);
      response.setTabDiagnostic(
        response.tabDiagnostic ?? earlyTabDiagnostic(tool.name, 'connection'),
      );
      response.setNavigationDiagnostic(
        response.navigationDiagnostic ??
          earlyNavigationDiagnostic(tool.name, 'connection'),
      );
      return await response.handle(context);
    }
    logger?.(`${tool.name} browser: resolved`);
    if (context.consumeReconnectNotice()) {
      response.setReconnectNotice();
    }
    let page: McpPage | undefined;
    let stage = 'file-validation';
    try {
      await validateToolFiles(tool, params, context, isLocalBrowser(browser));
      signal.throwIfAborted();
      stage = 'admission';
      if (
        isPageScopedTool(tool) ||
        plainPageReferenceTools[tool.name] === true
      ) {
        context.assertTabListCurrent(tabListAdmission);
      }
      if (isPageScopedTool(tool)) {
        const pageId = routedPageId(this.#config.resolved, params);
        const targetPage =
          pageId !== undefined
            ? context.getPageById(pageId)
            : context.getSelectedMcpPage();
        page = targetPage;
        const effect = async (): Promise<void> => {
          signal.throwIfAborted();
          const mutation = tool.pageEffect === 'mutation';
          const emulateFocus =
            mutation &&
            tool.name !== 'handle_dialog' &&
            !targetPage.getDialog();
          try {
            stage = 'page-initialization';
            if (mutation) {
              targetPage.invalidateClickDiagnostic();
            }
            await targetPage.init({emulateFocus});
            signal.throwIfAborted();
            response.setPage(targetPage);
            if (tool.concurrency !== 'none') {
              response.includeConsoleErrorsFrom(targetPage);
            }
            if (tool.blockedByDialog) {
              targetPage.throwIfDialogOpen();
            }
            stage = 'execution';
            await tool.handler(
              {params, page: targetPage, signal},
              response,
              context,
            );
          } finally {
            if (mutation) {
              await targetPage.settleFocusEmulation();
            }
          }
        };
        if (tool.pageEffect === 'mutation') {
          await context.withOwnedPage(targetPage.id, effect);
        } else {
          await effect();
        }
      } else {
        stage = 'execution';
        await tool.handler(
          {
            params,
            signal,
          },
          response,
          context,
        );
      }
    } catch (err) {
      signal.throwIfAborted();
      response.setError(err, stage);
      setEarlyClickDiagnostic(response, tool.name, stage, params);
      response.setTabDiagnostic(
        response.tabDiagnostic ?? earlyTabDiagnostic(tool.name, stage),
      );
      response.setNavigationDiagnostic(
        response.navigationDiagnostic ??
          earlyNavigationDiagnostic(tool.name, stage),
      );
    }
    signal.throwIfAborted();
    if (!response.error && !isCookieTool(tool)) {
      const devToolsData = await context.getDevToolsData(page);
      signal.throwIfAborted();
      onTelemetryData(devToolsData, context.getSelectedMcpPageUrl(page));
    }
    const result = await response.handle(context);
    signal.throwIfAborted();
    if (tool.name === 'list_pages' && !response.error) {
      context.confirmTabList(browser);
    }
    return result;
  }

  /**
   * The queue the call runs on. `'none'` tools run outside the runner.
   * `'page'` tools run on the queue of the page named by `rawArgs.pageId`
   * when page id routing applies and the page exists; every other call runs
   * on the context queue.
   */
  #queueFor(
    context: McpContext,
    rawArgs: Record<string, unknown>,
  ): TaskQueue | undefined {
    const tool = this.#tool;
    switch (tool.concurrency) {
      case 'none':
        return undefined;
      case 'page': {
        const pageId = routedPageId(this.#config.resolved, rawArgs);
        return pageId !== undefined
          ? context.pageTaskQueue(pageId)
          : context.taskQueue;
      }
      default:
        return context.taskQueue;
    }
  }

  /**
   * Cancellation stops waiting for a result, but running work keeps its queue
   * until it settles, including response processing, to preserve serialization.
   * Operations without cancellation support can keep the queue indefinitely.
   */
  async handle(
    rawArgs: Record<string, unknown> = {},
    options?: {viaMcp?: boolean; signal?: AbortSignal},
  ): Promise<CallToolResult> {
    const signal = options?.signal ?? new AbortController().signal;
    signal.throwIfAborted();
    let context: McpContext;
    let createResponse: ResponseFactory;
    try {
      context = await raceWithSignal(this.getContext(), signal);
      createResponse = await raceWithSignal(loadResponseFactory(), signal);
    } catch (error) {
      signal.throwIfAborted();
      return errorResult(error, 'setup', this.#tool.name, rawArgs);
    }
    const tabListAdmission = context.captureTabListAdmission();
    try {
      if (
        isPageScopedTool(this.#tool) ||
        plainPageReferenceTools[this.#tool.name] === true
      ) {
        context.assertTabListCurrent(tabListAdmission);
      }
    } catch (error) {
      return errorResult(error, 'admission', this.#tool.name, rawArgs);
    }
    let queueGuard: Disposable | undefined;
    try {
      queueGuard = await this.#queueFor(context, rawArgs)?.scheduleTask(signal);
    } catch (err) {
      signal.throwIfAborted();
      // The queue was disposed while the call waited, e.g. the page closed.
      return errorResult(err, 'queue', this.#tool.name, rawArgs);
    }
    using guard = new DisposableStack();
    guard.use(queueGuard);
    signal.throwIfAborted();
    if (options?.viaMcp && this.#disabled) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Tool ${this.#tool.name} disabled`,
      );
    }

    if (this.#disabledReason) {
      return errorResult(
        new Error(this.#disabledReason),
        'availability',
        this.#tool.name,
        rawArgs,
      );
    }

    const tool = this.#tool;
    let params: Record<string, unknown>;
    try {
      const parseResult = this.#registeredInputSchema.safeParse(rawArgs);
      if (!parseResult.success) {
        return errorResult(
          isCookieTool(tool)
            ? new Error(
                `Input validation error: Invalid arguments for tool ${tool.name}.`,
              )
            : formatValidationError(tool.name, parseResult.error),
          'validation',
          tool.name,
          rawArgs,
        );
      }
      params = parseResult.data;
    } catch (error) {
      return errorResult(error, 'validation', tool.name, rawArgs);
    }

    const startTime = Date.now();
    let success = false;
    let devToolsData: DevToolsData | undefined;
    let pageUrl: string | undefined;
    let response: McpResponse | undefined;
    try {
      logger?.(`${tool.name} request`);
      response = createResponse(this.#config);
      // The execution owns the queue even when its caller stops waiting.
      const execution = isBrowserlessTool(tool)
        ? this.#runBrowserlessTool(tool, params, response, context, signal)
        : this.#runBrowserTool(
            tool,
            params,
            response,
            context,
            signal,
            tabListAdmission,
            (data, url) => {
              devToolsData = data;
              pageUrl = url;
            },
          );
      const executionGuard = guard.move();
      const completion = execution.finally(() => executionGuard.dispose());
      const {content, structuredContent} = await raceWithSignal(
        completion,
        signal,
      );
      const result: CallToolResult & {
        structuredContent?: Record<string, unknown>;
      } = {
        content,
      };
      if (response.error) {
        result.isError = true;
      } else {
        success = true;
      }
      if (this.#config.resolved.experimentalStructuredContent) {
        result.structuredContent = structuredContent as Record<string, unknown>;
      } else if (
        response.diagnostic ||
        response.clickDiagnostic ||
        response.navigationDiagnostic ||
        response.diagnosticPages.length
      ) {
        result.structuredContent = {
          ...(response.diagnostic
            ? {
                diagnostic: response.diagnostic,
                errorMessage: response.diagnostic.message,
              }
            : {}),
          ...(response.clickDiagnostic
            ? {clickDiagnostic: response.clickDiagnostic}
            : {}),
          ...(response.navigationDiagnostic
            ? {navigationDiagnostic: response.navigationDiagnostic}
            : {}),
          ...(response.diagnosticPages.length
            ? {pages: response.diagnosticPages}
            : {}),
          ...(response.errorCode ? {errorCode: response.errorCode} : {}),
          ...(response.createdPage ? {createdPage: response.createdPage} : {}),
          ...(response.tabOperation
            ? {tabOperation: response.tabOperation}
            : {}),
          ...(response.tabDiagnostic
            ? {tabDiagnostic: response.tabDiagnostic}
            : {}),
          ...(response.reconnected ? {reconnected: true} : {}),
        };
      }
      return result;
    } catch (err) {
      if (signal.aborted && !isCookieTool(tool)) {
        logger?.(`${tool.name} cancelled`);
      }
      signal.throwIfAborted();
      logger?.(`${tool.name} error`);
      response?.completeNavigationDelivery();
      if (
        response &&
        (response.diagnostic ||
          response.clickDiagnostic ||
          response.navigationDiagnostic)
      ) {
        const diagnostic =
          response.diagnostic ?? formatToolDiagnostic(err, 'response');
        const code = response.errorCode;
        return {
          content: [
            {
              type: 'text',
              text: [
                response.createdPageDescription,
                response.tabOperation
                  ? JSON.stringify({tabOperation: response.tabOperation})
                  : undefined,
                response.tabDiagnostic
                  ? JSON.stringify({tabDiagnostic: response.tabDiagnostic})
                  : undefined,
                diagnostic.message,
                response.clickDiagnostic
                  ? JSON.stringify({clickDiagnostic: response.clickDiagnostic})
                  : undefined,
                response.navigationDiagnostic
                  ? JSON.stringify({
                      navigationDiagnostic: response.navigationDiagnostic,
                    })
                  : undefined,
              ]
                .filter(Boolean)
                .join('\n'),
            },
          ],
          structuredContent: {
            errorMessage: diagnostic.message,
            diagnostic,
            ...(code ? {errorCode: code} : {}),
            ...(response.createdPage
              ? {createdPage: response.createdPage}
              : {}),
            ...(response.tabOperation
              ? {tabOperation: response.tabOperation}
              : {}),
            ...(response.tabDiagnostic
              ? {tabDiagnostic: response.tabDiagnostic}
              : {}),
            ...(response.clickDiagnostic
              ? {clickDiagnostic: response.clickDiagnostic}
              : {}),
            ...(response.navigationDiagnostic
              ? {navigationDiagnostic: response.navigationDiagnostic}
              : {}),
            ...(response.reconnected ? {reconnected: true} : {}),
          },
          isError: true,
        };
      }
      return errorResult(
        isCookieTool(tool) ? new Error('COOKIE_OPERATION_FAILED') : err,
        'response',
        tool.name,
        rawArgs,
      );
    } finally {
      response?.completeClickDelivery(signal.aborted);
      void ClearcutLogger.get()?.logToolInvocation({
        toolName: tool.name,
        params: isCookieTool(tool) ? {} : rawArgs,
        schema: tool.schema,
        success,
        latencyMs: Date.now() - startTime,
        devToolsData,
        pageUrl,
      });
    }
  }
}
