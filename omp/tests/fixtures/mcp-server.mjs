/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const root = process.argv[2];
const trace = path.join(root, 'calls.jsonl');
const controlPath = path.join(root, 'control.json');
const control = () => JSON.parse(fs.readFileSync(controlPath, 'utf8'));
let conversationId;
let lease;
const record = event =>
  fs.appendFileSync(trace, JSON.stringify({pid: process.pid, ...event}) + '\n');
record({
  event: 'native-startup',
  marker: process.env.CHROME_DEVTOOLS_MCP_NATIVE_TRANSPORT,
  argv: process.argv.slice(3),
  environment: {
    extra: process.env.CDM_EXTRA_ARGS,
    root: process.env.CDM_FILESYSTEM_ROOT,
    discovery: process.env.CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY,
    thirdParty:
      process.env.CHROME_DEVTOOLS_MCP_CATEGORY_EXPERIMENTAL_THIRD_PARTY,
  },
});
const reply = (id, result) =>
  process.stdout.write(JSON.stringify({jsonrpc: '2.0', id, result}) + '\n');
const result = value => ({
  content: [{type: 'text', text: JSON.stringify(value)}],
  structuredContent: value,
});
const failure = code => ({
  isError: true,
  content: [{type: 'text', text: code}],
  structuredContent: {
    errorCode: code,
    diagnostic: {stage: 'admission', message: code},
  },
});
const tool = (name, properties = {}, annotations = {}) => ({
  name,
  description: `Fixture ${name}`,
  annotations,
  inputSchema: {type: 'object', properties, additionalProperties: false},
});
const tools = [
  tool('get_server_version', {}, {readOnlyHint: true}),
  {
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
  },
  tool('list_pages', {ownership: {enum: ['mine', 'all']}}),
  tool('new_page', {url: {type: 'string'}, timeout: {type: 'number'}}),
  tool('navigate_page', {
    pageId: {type: 'integer'},
    type: {enum: ['url', 'back', 'forward', 'reload']},
    url: {type: 'string'},
  }),
  tool('open_tab_pair', {
    firstUrl: {type: 'string'},
    secondUrl: {type: 'string'},
  }),
  tool('switch_tab', {
    fromPageId: {type: 'integer', minimum: 1},
    pageId: {type: 'integer', minimum: 1},
  }),
  tool('evaluate_script', {
    function: {type: 'string'},
    pageId: {type: 'integer'},
    serviceWorkerId: {type: 'integer'},
  }),
  tool(
    'take_snapshot',
    {pageId: {type: 'integer'}, checkSensitiveFields: {type: 'boolean'}},
    {readOnlyHint: true},
  ),
  tool(
    'wait_for',
    {
      pageId: {type: 'integer'},
      text: {type: 'array', items: {type: 'string'}},
      visible: {type: 'boolean'},
      timeout: {type: 'number'},
    },
    {readOnlyHint: true},
  ),
  tool('fill', {
    pageId: {type: 'integer'},
    uid: {type: 'string'},
    value: {type: 'string'},
  }),
  tool('click', {pageId: {type: 'integer'}, uid: {type: 'string'}}),
  ...[
    'hover',
    'fill_form',
    'drag',
    'upload_file',
    'click_at',
    'type_text',
    'press_key',
  ].map(name => tool(name, {pageId: {type: 'integer'}})),
  tool(
    'list_network_requests',
    {pageId: {type: 'integer'}, includePreservedRequests: {type: 'boolean'}},
    {readOnlyHint: true},
  ),
  tool(
    'list_console_messages',
    {pageId: {type: 'integer'}, includePreservedMessages: {type: 'boolean'}},
    {readOnlyHint: true},
  ),
  tool(
    'take_screenshot',
    {pageId: {type: 'integer'}, temporary: {type: 'boolean'}},
    {readOnlyHint: true},
  ),
  tool('click2', {pageId: {type: 'integer'}}, {readOnlyHint: false}),
];

let scenarioFilled = false;
let scenarioClicked = false;
const scenarioUrl = 'https://example.test/settings';
const scenarioSnapshot = () => ({
  id: 'root',
  role: 'RootWebArea',
  url: scenarioUrl,
  children: [
    {id: 'field', role: 'textbox', name: 'Название', value: 'SECRET_FIELD'},
    {id: scenarioFilled ? 'fresh' : 'stale', role: 'button', name: 'Сохранить'},
    ...(scenarioClicked
      ? [{id: 'alert', role: 'alert', name: 'SECRET_ALERT'}]
      : []),
  ],
});
const scenarioPagination = {
  currentPage: 0,
  totalPages: 1,
  hasNextPage: false,
  hasPreviousPage: false,
  startIndex: 0,
  endIndex: 2,
  invalidPage: false,
};

function releaseLease() {
  if (lease) {
    try {
      fs.unlinkSync(lease);
    } catch {}
    lease = undefined;
  }
}
process.on('exit', releaseLease);
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => process.exit(0));
}
record({event: 'started'});

async function waitForRelease(name) {
  const file = path.join(root, `release-${process.pid}-${name}`);
  if (fs.existsSync(file)) {
    return;
  }
  const {promise, resolve, reject} = Promise.withResolvers();
  const watcher = fs.watch(root, () => {
    if (!fs.existsSync(file)) {
      return;
    }
    watcher.close();
    resolve();
  });
  watcher.on('error', error => {
    watcher.close();
    reject(error);
  });
  if (fs.existsSync(file)) {
    watcher.close();
    resolve();
  }
  await promise;
}

async function handle(request) {
  if (request.id === undefined) {
    return;
  }
  record({method: request.method, params: request.params});
  if (request.method === 'initialize') {
    return reply(request.id, {
      protocolVersion: request.params.protocolVersion,
      capabilities: {tools: {}},
      serverInfo: {
        name: 'chrome-devtools',
        version: control().version.pluginVersion,
      },
    });
  }
  if (request.method === 'tools/list') {
    const settings = control();
    return reply(request.id, {
      tools: tools.map(tool =>
        tool.name === settings.schemaChange
          ? {...tool, description: 'Changed live contract'}
          : tool,
      ),
    });
  }
  if (request.method !== 'tools/call') {
    return reply(request.id, {});
  }
  const {name, arguments: args = {}} = request.params;
  const settings = control();
  if (settings.hold === name) {
    record({event: 'held', name});
    await waitForRelease(name);
  }
  if (name === 'get_server_version') {
    return reply(
      request.id,
      result({
        ...settings.version,
        pid: process.pid,
        startedAt: '2026-01-01T00:00:00.000Z',
        nodeVersion: process.version,
      }),
    );
  }
  if (name === 'tab_session' && args.action === 'bootstrap') {
    if (settings.bootstrapFailure) {
      return reply(request.id, failure(settings.bootstrapFailure));
    }
    conversationId = args.conversationId;
    const digest = createHash('sha256').update(conversationId).digest('hex');
    lease = path.join(root, `lease-${digest}`);
    if (!fs.existsSync(lease)) {
      fs.writeFileSync(lease, String(process.pid), {flag: 'wx', mode: 0o600});
    } else if (fs.readFileSync(lease, 'utf8') !== String(process.pid)) {
      lease = undefined;
      return reply(request.id, failure('SESSION_IN_USE'));
    }
    const payload = {status: 'existing', sessionId: digest.slice(0, 32)};
    if (settings.bootstrapEnvelope === 'message') {
      return reply(request.id, {
        content: [{type: 'text', text: JSON.stringify(payload)}],
        structuredContent: {message: JSON.stringify(payload)},
      });
    }
    return reply(request.id, result(payload));
  }
  if (name === 'tab_session') {
    if (Object.keys(args).length !== 1 || args.action !== 'info') {
      return reply(request.id, failure('INVALID_TAB_SESSION_ACTION'));
    }
    return reply(
      request.id,
      result({
        sessionId: createHash('sha256')
          .update(conversationId)
          .digest('hex')
          .slice(0, 32),
      }),
    );
  }
  if (settings.progress && request.params._meta?.progressToken !== undefined) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: {
          progressToken: request.params._meta.progressToken,
          progress: 1,
          total: 2,
        },
      }) + '\n',
    );
  }
  if (settings.callFailure === name) {
    return reply(
      request.id,
      settings.response ?? failure('FIXTURE_TOOL_ERROR'),
    );
  }
  if (settings.response && settings.responseTool === name) {
    return reply(request.id, settings.response);
  }
  record({event: 'effect', name, conversationId});
  if (settings.dieAfterEffect === name) {
    process.exit(7);
  }
  if (settings.scenario) {
    let data = {};
    if (name === 'list_pages') {
      data = {
        pages: [
          {
            id: 7,
            targetId: 'fixture-owned',
            url: scenarioUrl,
            ownership: {state: 'self'},
          },
          {
            id: 8,
            targetId: 'fixture-popup',
            url: scenarioUrl,
            ownership: {state: 'self'},
          },
        ],
      };
    } else if (name === 'new_page') {
      scenarioFilled = false;
      scenarioClicked = false;
      data = {createdPage: {id: 7, targetId: 'fixture-owned'}};
    } else if (name === 'take_snapshot') {
      data = {snapshot: scenarioSnapshot(), hasSensitiveFields: false};
    } else if (name === 'fill') {
      if (args.pageId !== 7 || args.uid !== 'field') {
        return reply(request.id, failure('BAD_FIXTURE_TARGET'));
      }
      scenarioFilled = true;
    } else if (name === 'click') {
      if (args.pageId !== 7 || args.uid !== 'fresh') {
        return reply(request.id, failure('BAD_FIXTURE_TARGET'));
      }
      scenarioClicked = true;
      if (settings.scenario.clickDiagnostic) {
        data = {clickDiagnostic: settings.scenario.clickDiagnostic};
      }
    } else if (name === 'wait_for') {
      if (args.pageId !== 7 || args.visible !== true) {
        return reply(request.id, failure('BAD_FIXTURE_WAIT'));
      }
      if (settings.scenario.fail && args.text?.[0] === 'Сохранено') {
        return reply(request.id, {
          ...result({errorCode: 'WAIT_TIMEOUT', snapshot: scenarioSnapshot()}),
          isError: true,
        });
      }
      data = {snapshot: scenarioSnapshot()};
    } else if (name === 'list_network_requests') {
      if (scenarioClicked) {
        data = {
          networkRequests: [
            {
              requestId: 42,
              method: 'POST',
              status: '500',
              url: scenarioUrl + '?SECRET_URL',
            },
          ],
          pagination: scenarioPagination,
        };
      }
    } else if (name === 'list_console_messages') {
      if (scenarioClicked) {
        data = {
          consoleMessages: [
            {
              id: 7,
              type: 'error',
              exceptionClass: 'TypeError',
              text: 'SECRET_CONSOLE',
            },
            ...(settings.scenario.spoofConsole
              ? [{id: 8, type: 'error', text: 'ReferenceError: SECRET_SPOOF'}]
              : []),
          ],
          pagination: scenarioPagination,
        };
      }
    } else if (name === 'take_screenshot') {
      data = {
        screenshotFilePath: '/tmp/chrome-devtools-mcp-ABC123/screenshot.png',
      };
    }
    return reply(request.id, result(data));
  }
  return reply(
    request.id,
    result({
      conversationId,
      pid: process.pid,
      name,
      args,
      pages:
        name === 'list_pages'
          ? [{id: 1, targetId: `target-${conversationId}`, ownership: 'self'}]
          : undefined,
    }),
  );
}

for await (const line of readline.createInterface({input: process.stdin})) {
  void handle(JSON.parse(line)).catch(() => process.exit(8));
}
