// Copyright 2025 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import type {ParsedArguments} from '../config/mcp-options.js';
import type {ResourceType} from '../third_party/browser.js';
import {zod} from '../third_party/index.js';

import {ToolCategory} from './categories.js';
import {definePageTool, type PageToolFactory} from './ToolDefinition.js';

type FilterableResourceType = Exclude<ResourceType, 'websocket'>;

const FILTERABLE_RESOURCE_TYPES: readonly [
  FilterableResourceType,
  ...FilterableResourceType[],
] = [
  'document',
  'stylesheet',
  'image',
  'media',
  'font',
  'script',
  'texttrack',
  'xhr',
  'fetch',
  'prefetch',
  'eventsource',
  'manifest',
  'signedexchange',
  'ping',
  'cspviolationreport',
  'preflight',
  'fedcm',
  'other',
];

export const listNetworkRequests: PageToolFactory = definePageTool(
  (args: ParsedArguments) => ({
    name: 'list_network_requests',
    pageEffect: 'read',
    description: `Lists the most recent requests for the target page since the last navigation.${args.categoryExtensions ? ' With serviceWorkerId, lists the requests of that extension service worker instead.' : ''}`,
    annotations: {
      category: ToolCategory.NETWORK,
      readOnlyHint: true,
    },
    schema: {
      pageSize: zod
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'Maximum number of requests to return. When omitted, returns all requests.',
        ),
      pageIdx: zod
        .number()
        .int()
        .min(0)
        .optional()
        .describe(
          'Page number to return (0-based). When omitted, returns the first page. Ignored unless pageSize is set.',
        ),
      resourceTypes: zod
        .array(zod.enum(FILTERABLE_RESOURCE_TYPES))
        .optional()
        .describe(
          'Filter requests to only return requests of the specified resource types. When omitted or empty, returns all requests.',
        ),
      includePreservedRequests: zod
        .boolean()
        .default(false)
        .optional()
        .describe(
          `Set to true to return the preserved requests over the last ${args.maxNavigationSaved} navigations.${args.categoryExtensions ? ' Ignored when serviceWorkerId is set.' : ''}`,
        ),
      ...(args.categoryExtensions
        ? {
            serviceWorkerId: zod
              .string()
              .optional()
              .describe(
                'List requests made by the service worker with this ID shown by list_pages (sw-N) instead of the page. The page selected by pageId is still used for the call and its console errors may be appended.',
              ),
          }
        : {}),
    },
    blockedByDialog: false,
    concurrency: 'page',
    verifyFilesSchema: {},
    handler: async (request, response) => {
      const {serviceWorkerId} = request.params;
      if (serviceWorkerId) {
        response.setIncludeNetworkRequests(true, {
          pageSize: request.params.pageSize,
          pageIdx: request.params.pageIdx,
          resourceTypes: request.params.resourceTypes,
          serviceWorkerId,
        });
        return;
      }
      const data = await request.page.getDevToolsData();
      response.attachDevToolsData(data);
      const reqid = data?.cdpRequestId
        ? request.page.resolveCdpRequestId(data.cdpRequestId)
        : undefined;
      response.setIncludeNetworkRequests(true, {
        pageSize: request.params.pageSize,
        pageIdx: request.params.pageIdx,
        resourceTypes: request.params.resourceTypes,
        includePreservedRequests: request.params.includePreservedRequests,
        networkRequestIdInDevToolsUI: reqid,
      });
    },
  }),
);

export const getNetworkRequest: PageToolFactory = definePageTool(
  (args: ParsedArguments) => ({
    name: 'get_network_request',
    pageEffect: 'read',
    description: `Gets a network request by an optional reqid, if omitted returns the currently selected request in the DevTools Network panel. Useful for inspecting request headers (including 'Cookie') and response headers (including 'Set-Cookie' and directives).`,
    annotations: {
      category: ToolCategory.NETWORK,
      readOnlyHint: false,
    },
    schema: {
      reqid: zod
        .number()
        .optional()
        .describe(
          'The reqid of the network request. If omitted returns the currently selected request in the DevTools Network panel.',
        ),
      requestFilePath: zod
        .string()
        .optional()
        .describe(
          'The absolute or relative path to a .network-request file to save the request body to. If omitted, the body is returned inline.',
        ),
      responseFilePath: zod
        .string()
        .optional()
        .describe(
          'The absolute or relative path to a .network-response file to save the response body to. If omitted, the body is returned inline.',
        ),
      ...(args.categoryExtensions
        ? {
            serviceWorkerId: zod
              .string()
              .optional()
              .describe(
                'Get the request from the service worker with this ID shown by list_pages (sw-N) instead of the page. Requires reqid, using the reqid listed for that service worker.',
              ),
          }
        : {}),
    },
    blockedByDialog: true,
    concurrency: 'page',
    verifyFilesSchema: {
      requestFilePath: true,
      responseFilePath: true,
    },
    handler: async (request, response) => {
      const {serviceWorkerId} = request.params;
      if (serviceWorkerId && !request.params.reqid) {
        throw new Error(
          `reqid is required when serviceWorkerId is set (got serviceWorkerId=${serviceWorkerId}).`,
        );
      }
      if (request.params.reqid) {
        response.attachNetworkRequest(request.params.reqid, {
          requestFilePath: request.params.requestFilePath,
          responseFilePath: request.params.responseFilePath,
          serviceWorkerId,
        });
      } else {
        const data = await request.page.getDevToolsData();
        response.attachDevToolsData(data);
        const reqid = data?.cdpRequestId
          ? request.page.resolveCdpRequestId(data.cdpRequestId)
          : undefined;
        if (reqid) {
          response.attachNetworkRequest(reqid, {
            requestFilePath: request.params.requestFilePath,
            responseFilePath: request.params.responseFilePath,
          });
        } else {
          response.appendResponseLine(
            `Nothing is currently selected in the DevTools Network panel.`,
          );
        }
      }
    },
  }),
);
