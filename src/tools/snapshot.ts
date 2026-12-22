/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import {loadBrowser, zod} from '../third_party/index.js';
import {markToolError} from '../utils/errorHandling.js';

import {ToolCategory} from './categories.js';
import {
  definePageTool,
  type PageToolFactory,
  type ContextPage,
  timeoutSchema,
} from './ToolDefinition.js';

async function hasSensitiveFields(
  page: ContextPage,
): Promise<boolean | undefined> {
  const session = await page.pptrPage.createCDPSession();
  try {
    const {frameTree} = await session.send('Page.getFrameTree');
    // Другой frame может быть отдельным CDP target: отсутствие данных не значит «безопасно».
    if (!frameTree?.frame?.id || frameTree.childFrames?.length) {
      return undefined;
    }
    await session.send('DOM.getDocument', {depth: 0});
    // Фиксированный CSS-поиск возвращает только количество, не атрибуты и значения полей.
    const {searchId, resultCount} = await session.send('DOM.performSearch', {
      query: [
        'input[type="password" i]',
        'input[type="file" i]',
        ...[
          'username',
          'current-password',
          'new-password',
          'one-time-code',
          'webauthn',
        ].map(token => `[autocomplete~="${token}" i]`),
      ].join(','),
      includeUserAgentShadowDOM: true,
    });
    try {
      return typeof searchId === 'string' &&
        searchId.length > 0 &&
        Number.isSafeInteger(resultCount) &&
        resultCount >= 0
        ? resultCount > 0
        : undefined;
    } finally {
      if (searchId) {
        await session.send('DOM.discardSearchResults', {searchId});
      }
    }
  } finally {
    await session.detach();
  }
}

export const takeSnapshot: PageToolFactory = definePageTool(() => ({
  name: 'take_snapshot',
  pageEffect: 'read',
  description: `Take a text snapshot of the target page based on the a11y tree. The snapshot lists page elements along with a unique
identifier (uid). Always use the latest snapshot. Prefer taking a snapshot over taking a screenshot. The snapshot indicates the element selected
in the DevTools Elements panel (if any).`,
  annotations: {
    category: ToolCategory.DEBUGGING,
    // Not read-only due to filePath param.
    readOnlyHint: false,
  },
  schema: {
    checkSensitiveFields: zod
      .boolean()
      .optional()
      .describe(
        'Opt in to a server-side credential, OTP and file-control check without reading values. The structured hasSensitiveFields boolean is omitted when safety cannot be determined, including unresolved frames.',
      ),
    selector: zod
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Return the accessibility subtree of the first main-frame element matching a Puppeteer selector (CSS, ::-p-text, ::-p-xpath, or >>>). Omit for the whole page. Returns an error if the element or its accessibility content is missing.',
      ),
    verbose: zod
      .boolean()
      .optional()
      .describe(
        'Whether to include all possible information available in the full a11y tree. Default is false.',
      ),
    filePath: zod
      .string()
      .optional()
      .describe(
        'The absolute path, or a path relative to the current working directory, to save the snapshot to instead of attaching it to the response.',
      ),
  },
  blockedByDialog: true,
  concurrency: 'page',
  verifyFilesSchema: {
    filePath: true,
  },
  handler: async (request, response) => {
    if (request.params.checkSensitiveFields) {
      response.setHasSensitiveFields(await hasSensitiveFields(request.page));
    }
    response.includeSnapshot({
      selector: request.params.selector,
      verbose: request.params.verbose ?? false,
      filePath: request.params.filePath,
    });
  },
}));

export const waitFor: PageToolFactory = definePageTool(() => ({
  name: 'wait_for',
  pageEffect: 'read',
  description: `Wait for the specified text to appear on the selected page. By default, hidden text is also matched. Set visible to true to wait until the matched text is visible.`,
  annotations: {
    category: ToolCategory.NAVIGATION,
    readOnlyHint: true,
  },
  schema: {
    text: zod
      .array(zod.string())
      .min(1)
      .describe(
        'Non-empty list of texts. Resolves when any value matches an ' +
          'accessible name exactly or is a substring of DOM text. Matching ' +
          'is case-sensitive. DOM text preserves spaces and newlines, unlike ' +
          'snapshot text which may normalize whitespace. Use the original ' +
          'whitespace or a shorter distinctive substring.',
      ),
    ...timeoutSchema,
    visible: zod
      .boolean()
      .default(false)
      .optional()
      .describe(
        'If true, wait until the matching text is visible. By default, hidden text also counts.',
      ),
  },
  blockedByDialog: true,
  concurrency: 'page',
  verifyFilesSchema: {},
  handler: async (request, response) => {
    const page = request.page;
    try {
      await page.waitForTextOnPage(request.params.text, {
        timeout: request.params.timeout,
        visible: request.params.visible,
      });
    } catch (error) {
      const {TimeoutError} = await loadBrowser();
      if (error instanceof TimeoutError) {
        response.setErrorCode('WAIT_TIMEOUT');
        const message =
          'Waiting for text timed out. Text matching is case-sensitive. DOM text must preserve spaces and newlines, whereas snapshot text may normalize whitespace. Try a shorter distinctive substring.';
        throw markToolError(
          new TimeoutError(message, {cause: error}),
          'WAIT_TIMEOUT',
        );
      }
      throw error;
    }

    response.appendResponseLine(
      `Element matching one of ${JSON.stringify(request.params.text)} found.`,
    );

    response.includeSnapshot();
  },
}));
