/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {networkOverrideSchema} from '../network/NetworkOverrideRule.js';
import {zod} from '../third_party/index.js';

import {ToolCategory} from './categories.js';
import {defineTool, type ToolFactory} from './ToolDefinition.js';

const scopedPageSchema = {
  pageId: zod
    .number()
    .int()
    .positive()
    .describe(
      'ID of a live page created by this MCP context with new_page. Required regardless of pageIdRouting.',
    ),
};

export const addNetworkOverride: ToolFactory = defineTool(() => ({
  name: 'add_network_override',
  description:
    'Adds a scoped HTTP(S) Fetch/XHR override to a page created by this MCP context. Supports synthetic responses, failures and delayed continuation.',
  annotations: {category: ToolCategory.NETWORK, readOnlyHint: false},
  schema: {
    ...scopedPageSchema,
    ...networkOverrideSchema.shape,
    match: networkOverrideSchema.shape.match
      .describe(
        'HTTP(S) URL matcher with optional method and Fetch/XHR resource type filters.',
      )
      .meta({telemetry: false}),
    action: networkOverrideSchema.shape.action
      .describe(
        'Strict action object: fulfill (status, headers, body, bodyEncoding), fail (errorReason), or continue. Fulfill defaults to status 200, empty body and UTF-8; fail defaults to Failed.',
      )
      .meta({telemetry: false}),
    priority: networkOverrideSchema.shape.priority.describe(
      'Integer priority from -1000 to 1000; higher wins, then newest. Defaults to 0.',
    ),
    delayMs: networkOverrideSchema.shape.delayMs.describe(
      'Additional delay before the action, in milliseconds from 0 to 60000. Defaults to 0.',
    ),
  },
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const {pageId, ...input} = request.params;
    const result = await context.addNetworkOverride(pageId, input);
    response.appendResponseLine(JSON.stringify(result));
  },
}));

export const listNetworkOverrides: ToolFactory = defineTool(() => ({
  name: 'list_network_overrides',
  description:
    'Lists scoped network override rules, counters and interception diagnostics for a page created by this MCP context. Response bodies are omitted.',
  annotations: {category: ToolCategory.NETWORK, readOnlyHint: true},
  schema: scopedPageSchema,
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const result = await context.listNetworkOverrides(request.params.pageId);
    response.appendResponseLine(JSON.stringify(result));
  },
}));

export const removeNetworkOverride: ToolFactory = defineTool(() => ({
  name: 'remove_network_override',
  description:
    'Removes a scoped network override from a page created by this MCP context and cancels its pending requests. An unknown rule ID is an idempotent no-op.',
  annotations: {category: ToolCategory.NETWORK, readOnlyHint: false},
  schema: {
    ...scopedPageSchema,
    ruleId: zod.string().uuid().describe('UUID of the rule to remove.'),
  },
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const result = await context.removeNetworkOverride(
      request.params.pageId,
      request.params.ruleId,
    );
    response.appendResponseLine(JSON.stringify(result));
  },
}));

export const clearNetworkOverrides: ToolFactory = defineTool(() => ({
  name: 'clear_network_overrides',
  description:
    'Clears scoped network overrides and cancels their pending requests on a page created by this MCP context. Reports whether interception was removed.',
  annotations: {category: ToolCategory.NETWORK, readOnlyHint: false},
  schema: scopedPageSchema,
  blockedByDialog: false,
  concurrency: 'exclusive',
  verifyFilesSchema: {},
  handler: async (request, response, context) => {
    const result = await context.clearNetworkOverrides(request.params.pageId);
    response.appendResponseLine(JSON.stringify(result));
  },
}));
