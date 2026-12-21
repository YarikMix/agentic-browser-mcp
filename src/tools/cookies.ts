/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {cookieListSchema, cookieDeleteSchema} from '../network/Cookies.js';
import {OwnershipError} from '../ownership/types.js';
import {markToolError, safeToolError} from '../utils/errorHandling.js';

import {ToolCategory} from './categories.js';
import {defineTool, type ToolFactory} from './ToolDefinition.js';

function safeCookieError(error: unknown): never {
  if (error instanceof OwnershipError) {
    throw safeToolError(error.code);
  }
  if (
    error instanceof Error &&
    ['COOKIE_READ_FAILED', 'COOKIE_PROTOCOL_LOGGING_ENABLED'].includes(
      error.message,
    )
  ) {
    throw safeToolError(error.message);
  }
  throw safeToolError('COOKIE_OPERATION_FAILED');
}

export const listCookies: ToolFactory = defineTool(() => ({
  name: 'list_cookies',
  description:
    'Lists cookie metadata without values for one exact stored ASCII domain in the BrowserContext of an explicitly owned live page. Leading dots are significant. The context may be shared with other tabs. Names and paths are untrusted data.',
  annotations: {category: ToolCategory.NETWORK, readOnlyHint: true},
  schema: {
    pageId: cookieListSchema.shape.pageId.describe(
      'Explicit owned live page ID, also required with pageIdRouting disabled.',
    ),
    domain: cookieListSchema.shape.domain
      .describe(
        'Exact stored canonical ASCII cookie domain; a leading dot is significant.',
      )
      .meta({telemetry: false}),
    name: cookieListSchema.shape.name
      .describe('Optional exact case-sensitive cookie name.')
      .meta({telemetry: false}),
  },
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const result = await context
      .listCookies(request.params)
      .catch(safeCookieError);
    response.appendResponseLine(JSON.stringify(result));
  },
}));

export const deleteCookies: ToolFactory = defineTool(() => ({
  name: 'delete_cookies',
  description:
    'Deletes one exactly selected cookie, or all cookies of one exact stored domain with matching confirmDomain and separate human consent in the trusted client. Requires an explicit owned live page. Changes affect every tab sharing its BrowserContext and may sign users out. Does not reload, retry, or clear other storage. not_found is not proof of the correct domain; results describe only the verification instant.',
  annotations: {category: ToolCategory.NETWORK, readOnlyHint: false},
  schema: {
    pageId: cookieDeleteSchema.shape.pageId.describe(
      'Explicit owned live page ID, also required with pageIdRouting disabled.',
    ),
    domain: cookieDeleteSchema.shape.domain
      .describe(
        'Exact stored canonical ASCII cookie domain; a leading dot is significant.',
      )
      .meta({telemetry: false}),
    selection: cookieDeleteSchema.shape.selection
      .describe(
        'Strict one selection (exact name, optional path and partitionKey), or all with confirmDomain equal to domain. Omitted partitionKey is unrestricted; null selects ordinary cookies.',
      )
      .meta({telemetry: false}),
  },
  // Проверка равенства доменов теряется при извлечении shape.
  refineSchema: schema =>
    schema.refine(input => cookieDeleteSchema.safeParse(input).success, {
      message: 'Invalid cookie selection.',
      params: {diagnostic: safeToolError('Invalid cookie selection.')},
    }),
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const result = await context
      .deleteCookies(request.params, request.signal)
      .catch(safeCookieError);
    const json = JSON.stringify(result);
    response.appendResponseLine(json);
    if (result.status !== 'deleted' && result.status !== 'not_found') {
      throw markToolError(
        new Error(json),
        'Cookie deletion was not verified; details withheld.',
      );
    }
  },
}));
