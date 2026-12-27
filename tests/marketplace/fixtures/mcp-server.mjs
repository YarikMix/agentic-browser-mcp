/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import readline from 'node:readline';

const mode = process.argv[2];
if (process.env.CDM_PROBE_TRACE) {
  fs.appendFileSync(
    process.env.CDM_PROBE_TRACE,
    JSON.stringify({
      pid: process.pid,
      argv: process.argv.slice(3),
      extra: process.env.CDM_EXTRA_ARGS,
      filesystemRoot: process.env.CDM_FILESYSTEM_ROOT,
      discovery: process.env.CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY,
      statistics: process.env.CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS,
    }) + '\n',
  );
}
if (mode === 'exit') {
  process.exit(1);
}
if (mode === 'noisy') {
  process.stdout.write('private sentinel noise\n');
}
if (mode === 'hang') {
  process.on('SIGTERM', () => {});
}
if (
  mode === 'checker-noisy' &&
  process.env.CDM_EXTRA_ARGS === '--bringPagesToFront=true'
) {
  process.stdout.write('private sentinel stdout\n');
  process.stderr.write('private sentinel stderr\n');
}
const runtime = {
  upstreamVersion: '1.11.0',
  pluginVersion: mode === 'mismatch' ? 'bad' : '1.11.0-y.1234567',
  sourceCommit:
    mode === 'wrong-sha'
      ? 'f'.repeat(40)
      : '1234567890abcdef1234567890abcdef12345678',
  buildKind: mode === 'development' ? 'development' : 'release',
  pid: process.pid,
  startedAt: new Date().toISOString(),
  nodeVersion: process.version,
};
const tool = (name, properties = {}) => ({
  name,
  inputSchema: {type: 'object', properties},
});
const tools = [
  {
    ...tool('list_pages', {ownership: {enum: ['all', 'mine']}}),
    annotations: {readOnlyHint: true},
  },
  {
    name: 'new_page',
    inputSchema: {
      type: 'object',
      properties: {url: {type: 'string'}},
      required: ['url'],
      additionalProperties: false,
    },
  },
  {
    name: 'select_page',
    inputSchema: {
      type: 'object',
      properties: {pageId: {type: 'number'}},
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  tool('open_tab_pair', {
    firstUrl: {type: 'string'},
    secondUrl: {type: 'string'},
  }),
  tool('switch_tab', {
    fromPageId: {type: 'integer', minimum: 1},
    pageId: {type: 'integer', minimum: 1},
  }),
  tool('click', {
    uid: {type: 'string'},
    button: {
      type: 'string',
      enum: mode === 'schema' ? ['left'] : ['left', 'right'],
    },
    dblClick: {type: 'boolean'},
    includeSnapshot: {type: 'boolean'},
    backgroundPopupUrl: {type: 'string'},
  }),
  {
    ...tool('screencast_start'),
    inputSchema: {
      type: 'object',
      properties: {
        pageId: {type: 'number'},
        filePath: {type: 'string', description: 'Save .mp4'},
      },
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  {
    ...tool('screencast_stop'),
    inputSchema: {
      type: 'object',
      properties: {pageId: {type: 'number'}},
      required: ['pageId'],
      additionalProperties: false,
    },
  },
  tool('list_extensions'),
  tool('take_snapshot', {
    selector: {type: 'string'},
    verbose: {type: 'boolean'},
    filePath: {type: 'string'},
  }),
  tool('manage_page_ownership', {
    pageId: {type: 'number'},
    action: {
      type: 'string',
      enum: ['adopt', 'release', 'offer', 'accept', 'cancel'],
    },
    confirm: {type: 'boolean'},
    transferToken: {type: 'string'},
  }),
  tool('open_devtools'),
  tool('get_devtools_comments', {
    timeout: {type: 'integer', minimum: 0, maximum: 30000},
    includeTransmitted: {type: 'boolean'},
  }),
  tool('resolve_devtools_comment', {
    threadId: {type: 'string'},
    replyText: {type: 'string'},
  }),
  tool('reveal_in_devtools', {
    panelName: {type: 'string'},
    uid: {type: 'string'},
    reqid: {type: 'number'},
  }),
  tool('add_network_override', {
    pageId: {type: 'integer', minimum: 1},
    match: {type: 'object'},
    action: {type: 'object'},
    priority: {type: 'integer', minimum: -1000, maximum: 1000},
    delayMs: {type: 'integer', minimum: 0, maximum: 60000},
  }),
  tool('list_network_overrides', {pageId: {type: 'integer', minimum: 1}}),
  tool('remove_network_override', {
    pageId: {type: 'integer', minimum: 1},
    ruleId: {type: 'string', format: 'uuid'},
  }),
  tool('clear_network_overrides', {pageId: {type: 'integer', minimum: 1}}),
];
for (const [name, readOnlyHint] of [
  ['list_cookies', true],
  ['delete_cookies', false],
]) {
  tools.push({
    name,
    annotations: {readOnlyHint},
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['pageId', 'domain', ...(readOnlyHint ? [] : ['selection'])],
      properties: {
        pageId: {type: 'integer', exclusiveMinimum: 0},
        domain: {type: 'string'},
        ...(readOnlyHint
          ? {name: {type: 'string'}}
          : {
              selection: {
                oneOf: [
                  {
                    type: 'object',
                    additionalProperties: false,
                    required: ['kind', 'name'],
                    properties: {
                      kind: {const: 'one'},
                      name: {type: 'string'},
                      path: {type: 'string'},
                      partitionKey: {
                        anyOf: [
                          {
                            type: 'object',
                            additionalProperties: false,
                            required: ['sourceOrigin', 'hasCrossSiteAncestor'],
                            properties: {
                              sourceOrigin: {type: 'string'},
                              hasCrossSiteAncestor: {type: 'boolean'},
                            },
                          },
                          {type: 'null'},
                        ],
                      },
                    },
                  },
                  {
                    type: 'object',
                    additionalProperties: false,
                    required: ['kind', 'confirmDomain'],
                    properties: {
                      kind: {const: 'all'},
                      confirmDomain: {type: 'string'},
                    },
                  },
                ],
              },
            }),
      },
    },
  });
}
if (process.env.CDM_EXTRA_ARGS === '--bringPagesToFront=true') {
  tools.find(
    item => item.name === 'new_page',
  ).inputSchema.properties.background = {type: 'boolean'};
  tools.find(
    item => item.name === 'select_page',
  ).inputSchema.properties.bringToFront = {type: 'boolean'};
}
if (mode === 'browser-window') {
  tools.find(
    item => item.name === 'screencast_start',
  ).inputSchema.properties.browserWindow = {type: 'boolean'};
}
if (mode === 'legacy-video') {
  tools.find(
    item => item.name === 'screencast_start',
  ).inputSchema.properties.filePath.description = 'Save .mp4 or .webm';
}
if (mode === 'focus') {
  tools.find(
    item => item.name === 'new_page',
  ).inputSchema.properties.background = {type: 'boolean'};
}
if (mode === 'mp4') {
  tools.find(
    item => item.name === 'screencast_start',
  ).inputSchema.properties.filePath.description = 'Save .webm';
}
if (mode === 'extensions') {
  tools.splice(
    tools.findIndex(item => item.name === 'list_extensions'),
    1,
  );
}
if (
  process.argv.includes('--experimentalVision=true') ||
  process.env.CDM_EXTRA_ARGS === '--experimentalVision=true'
) {
  tools.push(tool('click_at', {button: {enum: ['left', 'right']}}));
}
if (mode === 'vision' && process.argv.includes('--experimentalVision=true')) {
  tools.splice(
    tools.findIndex(item => item.name === 'click_at'),
    1,
  );
}
if (mode !== 'legacy') {
  tools.push({
    ...tool('get_server_version'),
    annotations: {readOnlyHint: true},
    inputSchema: {type: 'object', properties: {}, additionalProperties: false},
  });
}
const effective = new Map();
const extraArgs =
  process.env.CDM_EXTRA_ARGS?.trim().split(/\s+/).filter(Boolean) ?? [];
const effectiveArgs = [...process.argv.slice(3), ...extraArgs];
for (let index = 0; index < effectiveArgs.length; index++) {
  const match = /^--(\w+)(?:=(.*))?$/.exec(effectiveArgs[index]);
  if (match) {
    const value =
      match[2] ??
      (['true', 'false'].includes(effectiveArgs[index + 1])
        ? effectiveArgs[++index]
        : 'true');
    effective.set(match[1], value);
  }
}
if (effective.get('categoryExtensions') === 'false') {
  tools.splice(
    tools.findIndex(item => item.name === 'list_extensions'),
    1,
  );
}
if (effective.get('categoryExperimentalThirdParty') === 'true') {
  for (const name of ['list_3p_developer_tools', 'execute_3p_developer_tool']) {
    if (mode !== `missing-${name}`) {
      tools.push(tool(name));
    }
  }
}
if (effective.get('categoryExperimentalWebmcp') === 'true') {
  tools.push(tool('list_webmcp_tools'), tool('execute_webmcp_tool'));
}
if (
  mode === 'catalog-private-missing' &&
  effective.get('javascriptEvaluation') === 'false'
) {
  tools.splice(
    tools.findIndex(item => item.name === 'list_pages'),
    1,
  );
}
if (mode !== 'bootstrap-missing' && mode !== 'legacy') {
  tools.push({
    ...tool('tab_session'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['info', 'bootstrap']},
        client: {type: 'string', const: 'omp'},
        conversationId: {type: 'string'},
      },
      required: ['action'],
      additionalProperties: false,
    },
    description: 'Private OMP host bootstrap',
  });
}
const sessionProperties = tools.find(tool => tool.name === 'tab_session')
  ?.inputSchema.properties;
if (mode === 'session-resume') {
  sessionProperties.action.enum.push('resume');
} else if (mode === 'session-token') {
  sessionProperties.resumeToken = {
    type: 'string',
    description: 'FIXTURE_RESUME_SECRET',
  };
} else if (mode === 'session-token-flag') {
  sessionProperties.includeResumeToken = {type: 'boolean', default: false};
} else if (mode === 'session-client') {
  delete sessionProperties.client.const;
}
if (
  mode === 'catalog-bootstrap-missing' &&
  effective.get('javascriptEvaluation') === 'false'
) {
  delete tools.find(item => item.name === 'tab_session').inputSchema.properties
    .client;
}
if (
  mode === 'catalog-duplicate' &&
  effective.get('javascriptEvaluation') === 'false'
) {
  tools.push(tool('list_pages'));
}
for await (const line of readline.createInterface({input: process.stdin})) {
  const request = JSON.parse(line);
  if (process.env.CDM_PROBE_TRACE) {
    fs.appendFileSync(
      process.env.CDM_PROBE_TRACE,
      JSON.stringify({method: request.method, params: request.params}) + '\n',
    );
  }
  if (mode === 'hang' || request.id === undefined) {
    continue;
  }
  if (mode === 'bad-json') {
    process.stdout.write('not JSON\n');
    continue;
  }
  if (mode === 'bad-rpc') {
    process.stdout.write('{"private":"sentinel"}\n');
    continue;
  }
  let result;
  if (request.method === 'initialize') {
    result = {
      protocolVersion: '2025-06-18',
      capabilities: {tools: {}},
      serverInfo: {
        name: 'chrome-devtools',
        version: mode === 'initialize-version' ? 'bad' : '1.11.0-y.1234567',
      },
    };
  } else if (request.method === 'tools/list') {
    result = {tools};
  } else if (
    request.method === 'tools/call' &&
    request.params.name === 'get_server_version'
  ) {
    const info =
      mode === 'catalog-runtime-mismatch' &&
      effective.get('javascriptEvaluation') === 'false'
        ? {...runtime, sourceCommit: 'f'.repeat(40)}
        : runtime;
    result = {
      content: [{type: 'text', text: JSON.stringify(info)}],
      structuredContent: info,
    };
  } else if (
    request.method === 'tools/call' &&
    request.params.name === 'tab_session' &&
    request.params.arguments.action === 'bootstrap'
  ) {
    result = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            status: 'created',
            sessionId: '1234567890abcdef1234567890abcdef12',
          }),
        },
      ],
    };
  } else {
    process.exitCode = 2;
    break;
  }
  process.stdout.write(
    JSON.stringify({jsonrpc: '2.0', id: request.id, result}) + '\n',
  );
}
