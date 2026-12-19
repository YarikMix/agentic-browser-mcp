/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {BuildInfo} from './buildInfo.js';
import {
  type CallToolResult,
  type McpServer as SdkMcpServer,
  zod,
} from './third_party/index.js';

export interface ServerRuntimeInfo extends BuildInfo {
  pid: number;
  startedAt: string;
  nodeVersion: string;
}

export function createServerRuntimeInfo(
  info: Readonly<BuildInfo>,
): Readonly<ServerRuntimeInfo> {
  return Object.freeze({
    upstreamVersion: info.upstreamVersion,
    pluginVersion: info.pluginVersion,
    sourceCommit: info.sourceCommit,
    buildKind: info.buildKind,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    nodeVersion: process.version,
  });
}

export function registerServerVersionTool(
  server: SdkMcpServer,
  info: Readonly<ServerRuntimeInfo>,
): (args: Record<string, unknown>) => CallToolResult {
  const inputSchema = zod.object({}).strict();
  const handler = (args: Record<string, unknown>): CallToolResult => {
    inputSchema.parse(args);
    return {
      content: [{type: 'text', text: JSON.stringify(info)}],
      structuredContent: {...info},
    };
  };
  server.registerTool(
    'get_server_version',
    {
      description:
        'Returns the immutable build and running MCP server identity.',
      inputSchema,
      annotations: {readOnlyHint: true},
    },
    handler,
  );
  return handler;
}
