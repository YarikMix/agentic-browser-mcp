/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {groupMCPNamespaces} from '@oh-my-pi/pi-coding-agent/mcp/eval-namespaces';
import {test} from 'bun:test';
import assert from 'node:assert/strict';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {registerBrowserTools} from '../extension.mjs';
import {runScenario as unstampedScenario} from '../scenario.mjs';

import {
  agentFixture,
  fixture,
  native,
  sdk,
  startHost,
  version,
} from './fixtures/host.ts';

const sourcePath = fileURLToPath(new URL('../scenario.mjs', import.meta.url));
const operations = [
  'get_server_version',
  'list_pages',
  'new_page',
  'take_snapshot',
  'fill',
  'click',
  'wait_for',
  'list_network_requests',
  'list_console_messages',
  'take_screenshot',
];
const names = Object.fromEntries(
  operations.map(name => [
    name,
    native.createMCPToolName('chrome-devtools', name),
  ]),
);
const release = {
  version,
  tools: names,
  namespace: {
    name: 'chrome_devtools',
    methods: Object.fromEntries(operations.map(name => [name, name])),
  },
};
const source = await readFile(sourcePath, 'utf8');
const stamped = source.replace(
  '/* OMP_SCENARIO_RELEASE */ null',
  JSON.stringify(release),
);
const scenarioUrl =
  'data:text/javascript;base64,' + Buffer.from(stamped).toString('base64');
const {runScenario} = await import(scenarioUrl);
const url = 'https://example.test/settings?SECRET_URL#SECRET_FRAGMENT';
const page = {id: 7, targetId: 'owned-target', url, ownership: {state: 'self'}};
const plan = {
  url,
  steps: [
    {wait: 'Настройки'},
    {fill: {role: 'textbox', name: 'Название', value: 'SECRET_FIELD'}},
    {click: {role: 'button', name: 'Сохранить'}},
    {wait: 'Сохранено'},
  ],
};
const root = (children: object[] = [], location = url) => ({
  id: 'root',
  role: 'RootWebArea',
  url: location,
  children,
});
const button = (id = 'fresh', extra = {}) => ({
  id,
  role: 'button',
  name: 'Сохранить',
  ...extra,
});
const field = {
  id: 'field',
  role: 'textbox',
  name: 'Название',
  value: 'SECRET_FIELD',
  inputType: 'text',
};
const pagination = {
  currentPage: 0,
  totalPages: 1,
  hasNextPage: false,
  hasPreviousPage: false,
  startIndex: 0,
  endIndex: 2,
  invalidPage: false,
};
interface Call {
  name: string;
  args: Record<string, unknown>;
}
interface Reply {
  data?: Record<string, unknown>;
  error?: string;
  thrown?: Error;
  meta?: Record<string, unknown>;
}
interface Observation {
  id: number;
  phase?: string;
  status?: number;
  window?: string;
}

function browserFixture(
  options: {
    namespace?: boolean;
    missing?: string[];
    fail?: boolean;
    empty?: boolean;
    reply?: (call: Call, calls: Call[]) => Reply | undefined;
  } = {},
) {
  const calls: Call[] = [];
  const clicked: object[] = [];
  let filled = false;
  let submitted = false;
  const meta = {
    generation: 'generation-one',
    structured: true,
    background: true,
    tools: operations
      .filter(name => !options.missing?.includes(name))
      .map(name => names[name]),
  };
  const bridge = Object.fromEntries(
    operations
      .filter(name => !options.missing?.includes(name))
      .map(name => [
        options.namespace ? name : names[name],
        async (args: Record<string, unknown>) => {
          const call = {name, args};
          calls.push(call);
          const override = options.reply?.(call, calls);
          if (override?.thrown) {
            throw override.thrown;
          }
          let data: Record<string, unknown> = {};
          if (name === 'get_server_version') {
            data = {...version};
          }
          if (name === 'list_pages') {
            data = {pages: [page, {...page, id: 8, targetId: 'popup'}]};
          }
          if (name === 'new_page') {
            data = {createdPage: {id: 7, targetId: 'owned-target'}};
          }
          if (name === 'take_snapshot' || name === 'wait_for') {
            data = {
              snapshot: root([
                field,
                button(filled ? 'fresh' : 'stale'),
                ...(submitted
                  ? [{id: 'alert', role: 'alert', name: 'SECRET_ALERT'}]
                  : []),
              ]),
              ...(name === 'take_snapshot' ? {hasSensitiveFields: false} : {}),
            };
          }
          if (name === 'fill') {
            filled = true;
          }
          if (name === 'click') {
            submitted = true;
            clicked.push({pageId: args.pageId, uid: args.uid});
          }
          if (name === 'list_network_requests') {
            data = options.empty
              ? {}
              : {
                  networkRequests: [
                    {
                      requestId: 1,
                      method: 'GET',
                      status: 500,
                      url: 'https://old.test/SECRET_OLD',
                    },
                    {
                      requestId: 42,
                      method: 'POST',
                      status: submitted ? '500' : 'pending',
                      url: 'https://example.test/SECRET_TOKEN?SECRET_QUERY',
                    },
                  ],
                  pagination,
                };
          }
          if (name === 'list_console_messages') {
            data = options.empty
              ? {}
              : {
                  consoleMessages: [
                    {id: 1, type: 'error', text: 'SECRET_OLD'},
                    ...(submitted
                      ? [
                          {
                            id: 7,
                            type: 'error',
                            text: 'SECRET_CONSOLE',
                            stackTrace: 'SECRET_STACK',
                            exceptionClass: 'TypeError',
                          },
                        ]
                      : []),
                  ],
                  pagination,
                };
          }
          if (name === 'take_screenshot') {
            data = {
              screenshotFilePath:
                '/tmp/chrome-devtools-mcp-ABC123/screenshot.png',
            };
          }
          data = {
            ...(override?.data ?? data),
            ...(name === 'take_snapshot' &&
            override?.data &&
            !('hasSensitiveFields' in override.data)
              ? {hasSensitiveFields: false}
              : {}),
            agentBrowser: {...meta, ...override?.meta},
          };
          const error =
            override?.error ??
            (options.fail &&
            name === 'wait_for' &&
            Array.isArray(args.text) &&
            args.text[0] === 'Сохранено'
              ? 'WAIT_TIMEOUT'
              : undefined);
          if (error) {
            data.errorCode = error;
          }
          return options.namespace
            ? {text: 'SECRET_NATIVE_TEXT', structured: data}
            : {
                text: 'SECRET_NATIVE_TEXT',
                details: {
                  structuredContent: data,
                  ...(error ? {isError: true} : {}),
                },
                ...(error ? {hasError: true} : {}),
              };
        },
      ]),
  );
  return {bridge, calls, clicked};
}

function secretFree(report: object) {
  assert.doesNotMatch(
    JSON.stringify(report),
    /SECRET_|\/settings|\/api\/|https?:|Native raw|resumeToken|browserGeneration|generation-one/,
  );
}

test('unstamped source fails closed instead of inventing a production release identity', async () => {
  const f = browserFixture();
  const report = await unstampedScenario(f.bridge, plan);
  assert.equal(report.status, 'blocked');
  assert.equal(report.reason, 'BUILD_IDENTITY_REQUIRED');
  assert.equal(f.calls.length, 0);
});

test('source diagnostics keep the primary operation separate from failed evidence', async () => {
  for (const namespace of [false, true]) {
    const f = browserFixture({
      namespace,
      reply: ({name}) => {
        if (name === 'click') {
          return {
            error: 'INTERACTION_TIMEOUT',
            data: {
              diagnostic: {
                stage: 'input',
                message:
                  'Click preparation timed out\nCause: target did not stabilize',
              },
              errorMessage: 'SECRET_RAW',
              state: 'SECRET_STATE',
            },
          };
        }
        if (name === 'take_screenshot') {
          return {
            error: 'CAPTURE_FAILED',
            data: {
              diagnostic: {
                stage: 'capture',
                message: 'Screenshot capture failed',
              },
              stack: 'SECRET_STACK',
            },
          };
        }
        return;
      },
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.reason, 'INTERACTION_TIMEOUT');
    assert.equal(report.error.operation, 'click');
    assert.equal(report.error.stage, 'input');
    assert.match(report.error.message, /Cause: target did not stabilize/);
    assert.equal(report.diagnosticError.operation, 'take_screenshot');
    assert.equal(report.diagnosticError.message, 'Screenshot capture failed');
    assert.equal(f.calls.filter(call => call.name === 'click').length, 1);
    secretFree(report);
  }
});

test('diagnostic text never authorizes evidence and partial replies keep their safe reason', async () => {
  for (const partial of [false, true]) {
    const f = browserFixture({
      reply: ({name}) =>
        name === 'click'
          ? {
              error: 'DENIED',
              data: {
                diagnostic: {
                  stage: 'validation',
                  message: 'Validation failed for cursor; WAIT_TIMEOUT',
                },
                errorMessage: 'SECRET_RAW',
              },
              ...(partial ? {meta: {generation: undefined}} : {}),
            }
          : undefined,
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.status, partial ? 'uncertain' : 'blocked');
    assert.equal(report.error.operation, 'click');
    assert.match(report.error.message, /Validation failed.*cursor/);
    assert.equal(f.calls.at(-1)?.name, 'click');
    secretFree(report);
  }
});

test('namespace exceptions with forged error fields remain uncertain and text is withheld', async () => {
  const f = browserFixture({
    namespace: true,
    reply: ({name}) =>
      name === 'click'
        ? {
            thrown: Object.assign(new Error('WAIT_TIMEOUT SECRET_THROW'), {
              errorCode: 'INTERACTION_TIMEOUT',
              diagnostic: {stage: 'input', message: 'SECRET_FORGED'},
            }),
          }
        : undefined,
  });
  const lost = await runScenario(f.bridge, plan);
  assert.equal(lost.status, 'uncertain');
  assert.equal(lost.error.operation, 'click');
  assert.equal(lost.error.stage, 'bridge');
  assert.match(lost.error.message, /unavailable/);
  assert.equal(f.calls.filter(call => call.name === 'click').length, 1);
  secretFree(lost);
});

// Пропуск полной валидации разрешил бы вкладку до ошибки в последнем шаге.
test('invalid tail never opens a tab; boundary sizes and timeouts are accepted', async () => {
  const invalid = [
    {...plan, steps: []},
    {...plan, steps: Array(21).fill({wait: 'Ready'})},
    {...plan, steps: [{wait: ''}]},
    {...plan, steps: [{wait: ' '}]},
    ...[0, 30001, 0.5].map(timeout => ({
      ...plan,
      steps: [{wait: 'Ready', timeout}],
    })),
    {...plan, steps: [{click: {role: 'button', name: 'Save'}}]},
    {...plan, url: 'not a URL'},
    {...plan, url: 'https://user:pass@example.test'},
    {...plan, url: 'file:///tmp/a'},
    {...plan, targetId: 'x'},
    {...plan, unknown: true},
    {...plan, steps: [{wait: 'Ready', extra: true}]},
    {
      ...plan,
      steps: [
        {fill: {role: 'textbox', name: 'Name', value: 'x', script: 'x'}},
        {wait: 'Ready'},
      ],
    },
  ];
  for (const input of invalid) {
    const f = browserFixture();
    assert.equal((await runScenario(f.bridge, input)).status, 'blocked');
    assert.equal(f.calls.length, 0);
  }
  for (const [count, timeout] of [
    [1, 1],
    [20, 30000],
  ]) {
    const f = browserFixture({empty: true});
    assert.equal(
      (
        await runScenario(f.bridge, {
          url,
          steps: Array(count).fill({wait: 'Ready', timeout}),
        })
      ).status,
      'passed',
    );
    assert.equal(f.calls.filter(c => c.name === 'wait_for').length, count);
  }
});

test('same URL popup and stale uid never replace the exact created target', async () => {
  const f = browserFixture();
  const report = await runScenario(f.bridge, plan);
  assert.equal(report.status, 'passed');
  assert.deepEqual(f.clicked, [{pageId: 7, uid: 'fresh'}]);
  assert.deepEqual(report.page, {id: 7, targetId: 'owned-target'});
  assert.equal(report.lastVerifiedStep, 4);
  assert.deepEqual(
    f.calls.slice(0, 4).map(c => c.name),
    ['get_server_version', 'list_pages', 'new_page', 'list_pages'],
  );
  assert.ok(
    f.calls
      .filter(c => c.name !== 'get_server_version')
      .every(c => c.args.browserGeneration === 'generation-one'),
  );
  assert.ok(
    f.calls
      .filter(c => c.name === 'wait_for')
      .every(
        c =>
          c.args.visible === true &&
          c.args.timeout === 5000 &&
          c.args.pageId === 7,
      ),
  );
  assert.equal(f.calls.filter(c => c.name === 'take_screenshot').length, 0);
  secretFree(report);
});

test('unique, enabled, top document AX match is mandatory, including Iframe and nested RootWebArea', async () => {
  for (const children of [
    [],
    [button(), button('second')],
    [button('disabled', {disabled: true})],
    [{id: 'frame', role: 'Iframe', children: [button()]}],
    [root([button()], 'https://other.test')],
    [button('secret', {protected: true})],
    [{...button(), id: undefined, uid: 'old-format'}],
  ]) {
    const f = browserFixture({
      reply: ({name}) =>
        name === 'take_snapshot'
          ? {data: {snapshot: root(children)}}
          : undefined,
    });
    const report = await runScenario(f.bridge, {
      targetId: 'owned-target',
      steps: [{click: {role: 'button', name: 'Сохранить'}}, {wait: 'Ready'}],
    });
    assert.equal(report.status, 'blocked');
    assert.equal(f.clicked.length, 0);
    assert.equal(f.calls.filter(c => c.name === 'take_screenshot').length, 0);
  }
});

test('success and failing save keep the timeout, original alert and changed request, never old noise', async () => {
  const f = browserFixture({fail: true});
  const fail = await runScenario(f.bridge, plan);
  assert.equal(fail.status, 'failed');
  assert.equal(fail.reason, 'WAIT_TIMEOUT');
  assert.equal(fail.step, 4);
  assert.equal(fail.lastVerifiedStep, 1);
  assert.deepEqual(
    fail.network.map((r: Observation) => r.id),
    [42],
  );
  assert.deepEqual(
    fail.console.map((r: Observation) => r.id),
    [7],
  );
  assert.equal(fail.console[0].exceptionClass, 'TypeError');
  assert.ok(fail.ui.roles.includes('alert'));
  assert.equal(fail.ui.expectedTextMatched, false);
  assert.equal(f.clicked.length, 1);
  assert.equal(f.calls.filter(c => c.name === 'take_screenshot').length, 1);
  assert.ok(f.calls.find(c => c.name === 'take_screenshot')?.args.temporary);
  assert.equal(
    fail.screenshot.path,
    '/tmp/chrome-devtools-mcp-ABC123/screenshot.png',
  );
  secretFree(fail);
  const ok = await runScenario(browserFixture().bridge, plan);
  assert.equal(ok.status, 'passed');
  assert.ok(ok.network.some((r: Observation) => r.status === 500));
});

test('typed click/fill conditions block without replay or post-failure observations', async () => {
  for (const namespace of [false, true]) {
    for (const action of ['click', 'fill']) {
      for (const code of [
        'INTERACTION_STALE_UID',
        'INTERACTION_UNAVAILABLE',
        'INTERACTION_OBSCURED',
        'SECRET_UNKNOWN',
        'WAIT_TIMEOUT',
      ]) {
        const f = browserFixture({
          namespace,
          reply: ({name}) => (name === action ? {error: code} : undefined),
        });
        const report = await runScenario(f.bridge, {
          targetId: 'owned-target',
          steps: [
            action === 'click'
              ? {click: {role: 'button', name: 'Сохранить'}}
              : {
                  fill: {
                    role: 'textbox',
                    name: 'Название',
                    value: 'SECRET_VALUE',
                  },
                },
            {wait: 'Ready'},
          ],
        });
        assert.equal(report.status, 'blocked');
        assert.equal(
          report.reason,
          ['INTERACTION_STALE_UID', 'INTERACTION_UNAVAILABLE'].includes(code) ||
            (action === 'click' && code === 'INTERACTION_OBSCURED')
            ? code
            : 'TOOL_REJECTED',
        );
        assert.equal(f.calls.filter(call => call.name === action).length, 1);
        assert.deepEqual(
          f.calls.slice(f.calls.findIndex(call => call.name === action) + 1),
          [],
        );
        secretFree(report);
      }
    }
  }
});

test('foreign tool codes and text spoofing never grant interaction diagnosis', async () => {
  for (const spoof of [false, true]) {
    const f = browserFixture({
      reply: ({name}) =>
        name === 'wait_for'
          ? {
              error: spoof ? 'DENIED' : 'INTERACTION_OBSCURED',
              data: {
                code: 'INTERACTION_STALE_UID',
                errorMessage: 'INTERACTION_UNAVAILABLE',
              },
            }
          : undefined,
    });
    const report = await runScenario(f.bridge, {
      targetId: 'owned-target',
      steps: [{wait: 'Ready'}],
    });
    assert.equal(report.status, 'blocked');
    assert.equal(report.reason, 'TOOL_REJECTED');
    assert.deepEqual(
      f.calls.slice(f.calls.findIndex(call => call.name === 'wait_for') + 1),
      [],
    );
    secretFree(report);
  }
});

test('click/fill timeouts collect fresh verified evidence once without replay; denial and target loss stop', async () => {
  for (const action of ['click', 'fill']) {
    for (const failure of [
      'INTERACTION_TIMEOUT',
      'DENIED',
      'target',
      'origin',
    ]) {
      const f = browserFixture({
        reply: ({name}, calls) => {
          const attempted = calls.some(c => c.name === action);
          if (name === action) {
            return {
              error: failure === 'DENIED' ? 'DENIED' : 'INTERACTION_TIMEOUT',
            };
          }
          if (
            attempted &&
            name === 'list_pages' &&
            ['target', 'origin'].includes(failure)
          ) {
            return {
              data: {
                pages:
                  failure === 'target'
                    ? []
                    : [{...page, url: 'https://other.test/'}],
              },
            };
          }
          if (attempted && name === 'list_network_requests') {
            return {
              data: {
                networkRequests: [{requestId: 99, method: 'POST', status: 500}],
                pagination,
              },
            };
          }
          if (attempted && name === 'list_console_messages') {
            return {
              data: {consoleMessages: [{id: 99, type: 'error'}], pagination},
            };
          }
        },
      });
      const report = await runScenario(f.bridge, {
        targetId: 'owned-target',
        steps: [
          action === 'click'
            ? {click: {role: 'button', name: 'Сохранить'}}
            : {fill: {role: 'textbox', name: 'Название', value: 'changed'}},
          {wait: 'Ready'},
        ],
      });
      assert.equal(
        report.status,
        failure === 'INTERACTION_TIMEOUT' ? 'failed' : 'blocked',
      );
      assert.equal(
        report.reason,
        failure === 'DENIED' ? 'TOOL_REJECTED' : 'INTERACTION_TIMEOUT',
      );
      const after = f.calls.slice(
        f.calls.findIndex(c => c.name === action) + 1,
      );
      assert.equal(f.calls.filter(c => c.name === action).length, 1);
      assert.equal(f.calls.filter(c => c.name === 'wait_for').length, 0);
      if (failure === 'INTERACTION_TIMEOUT') {
        assert.equal(after[0].name, 'list_pages');
        for (const name of [
          'list_network_requests',
          'list_console_messages',
          'take_screenshot',
        ]) {
          assert.equal(after.filter(c => c.name === name).length, 1);
        }
        assert.deepEqual(
          report.network.map((row: Observation) => row.id),
          [99],
        );
        assert.deepEqual(
          report.console.map((row: Observation) => row.id),
          [99],
        );
        assert.equal(
          report.screenshot.path,
          '/tmp/chrome-devtools-mcp-ABC123/screenshot.png',
        );
      } else {
        assert.equal(
          after.filter(c =>
            [
              'list_network_requests',
              'list_console_messages',
              'take_screenshot',
            ].includes(c.name),
          ).length,
          0,
        );
        if (failure === 'DENIED') {
          assert.equal(after.length, 0);
        }
      }
      secretFree(report);
    }
  }
});

test('observations are capped at five, with explicit incomplete history and loading phase', async () => {
  const f = browserFixture({
    fail: true,
    reply: ({name}, calls) => {
      if (
        name !== 'list_network_requests' &&
        name !== 'list_console_messages'
      ) {
        return;
      }
      const after = calls.some(c => c.name === 'click');
      if (!after) {
        return {data: {}};
      }
      return {
        data:
          name === 'list_network_requests'
            ? {
                networkRequests: Array.from({length: 6}, (_, i) => ({
                  requestId: i + 50,
                  method: 'POST',
                  status: 500,
                  url,
                })),
                pagination: {...pagination, hasNextPage: true, totalPages: 2},
              }
            : {
                consoleMessages: Array.from({length: 6}, (_, i) => ({
                  id: i + 10,
                  type: 'error',
                  text: 'SECRET_EVENT',
                })),
                pagination,
              },
      };
    },
  });
  const report = await runScenario(f.bridge, plan);
  assert.equal(report.network.length, 5);
  assert.equal(report.console.length, 5);
  assert.equal(report.truncated.network, true);
  assert.equal(report.truncated.console, true);
  assert.ok(report.missing.includes('network.window'));
  assert.ok(
    report.network.every((r: Observation) => r.window === 'incomplete'),
  );
  secretFree(report);
  const load = await runScenario(browserFixture().bridge, {
    url,
    steps: [{wait: 'Ready'}],
  });
  assert.ok(load.loading.network.some((r: Observation) => r.phase === 'load'));
});

test('omitted empty server arrays are empty observations, not denied or malformed', async () => {
  const f = browserFixture({empty: true});
  const report = await runScenario(f.bridge, {
    targetId: 'owned-target',
    steps: [{wait: 'Ready'}],
  });
  assert.equal(report.status, 'passed');
  assert.deepEqual(report.network, []);
  assert.deepEqual(report.console, []);
  assert.equal(report.missing.includes('network'), false);
  assert.equal(report.missing.includes('console'), false);
});

test('missing is not denied; missing required method is rejected before new_page', async () => {
  const f = browserFixture({missing: ['list_console_messages']});
  const report = await runScenario(f.bridge, plan);
  assert.equal(report.status, 'passed');
  assert.ok(report.missing.includes('console'));
  for (const missing of ['fill', 'click', 'wait_for', 'take_snapshot']) {
    const absent = browserFixture({missing: [missing]});
    assert.equal((await runScenario(absent.bridge, plan)).status, 'blocked');
    assert.equal(
      absent.calls.some(c => c.name === 'new_page'),
      false,
    );
  }
  const denied = browserFixture({
    reply: ({name}) =>
      name === 'list_console_messages' ? {error: 'APPROVAL_DENIED'} : undefined,
  });
  const deniedReport = await runScenario(denied.bridge, plan);
  assert.equal(deniedReport.status, 'blocked');
  assert.equal(denied.calls.at(-1)?.name, 'list_console_messages');
});

test('lost post-click response is uncertain and never resent, even when the other bridge exists', async () => {
  const f = browserFixture({
    reply: ({name}) =>
      name === 'click' ? {thrown: new Error('SECRET_UNKNOWN')} : undefined,
  });
  let fallback = 0;
  Object.assign(f.bridge, {
    click: async () => {
      fallback++;
    },
  });
  const report = await runScenario(f.bridge, plan);
  assert.equal(report.status, 'uncertain');
  assert.equal(report.step, 3);
  assert.equal(f.calls.filter(c => c.name === 'click').length, 1);
  assert.equal(f.calls.at(-1)?.name, 'click');
  assert.equal(fallback, 0);
  secretFree(report);
});

test('version, format, background and unknown grants stop before opening', async () => {
  for (const override of [
    {data: {...version, sourceCommit: 'different'}},
    {meta: {structured: false}},
    {meta: {background: false}},
    {meta: {generation: undefined}},
    {meta: {tools: undefined}},
  ]) {
    const f = browserFixture({
      reply: ({name}) => (name === 'get_server_version' ? override : undefined),
    });
    assert.equal((await runScenario(f.bridge, plan)).status, 'blocked');
    assert.equal(
      f.calls.some(c => c.name === 'new_page'),
      false,
    );
  }
});

test('origin, target, ownership, generation and session switches stop without further input or screenshot', async () => {
  for (const alteration of [
    {pages: [{...page, url: 'https://login.test/SECRET_LOGIN'}]},
    {pages: [{...page, id: 99}]},
    {pages: [{...page, targetId: 'replaced'}]},
    {pages: [{...page, ownership: {state: 'other'}}]},
    {pages: []},
    {},
  ]) {
    const f = browserFixture({
      reply: ({name}, calls) =>
        name === 'list_pages' && calls.some(c => c.name === 'click')
          ? {data: alteration}
          : undefined,
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.status, 'blocked');
    assert.equal(f.calls.at(-1)?.name, 'list_pages');
    assert.equal(f.clicked.length, 1);
    assert.equal(
      f.calls.some(c => c.name === 'take_screenshot'),
      false,
    );
    secretFree(report);
  }
  for (const error of [
    'BROWSER_GENERATION_MISMATCH',
    'BROWSER_CALLER_ID_UNAVAILABLE',
    'BROWSER_POOL_CLOSED',
    'TAB_LIST_REQUIRED',
    'SESSION_IN_USE',
  ]) {
    const f = browserFixture({
      reply: ({name}) => (name === 'fill' ? {error} : undefined),
    });
    assert.equal((await runScenario(f.bridge, plan)).status, 'blocked');
    assert.equal(f.calls.at(-1)?.name, 'fill');
    assert.equal(f.clicked.length, 0);
  }
  const changed = browserFixture({
    reply: ({name}) =>
      name === 'fill' ? {meta: {generation: 'generation-two'}} : undefined,
  });
  assert.equal((await runScenario(changed.bridge, plan)).status, 'blocked');
  assert.equal(changed.calls.at(-1)?.name, 'fill');
  const aborted = browserFixture({
    reply: ({name}) =>
      name === 'fill'
        ? {thrown: new DOMException('SECRET_CANCEL', 'AbortError')}
        : undefined,
  });
  assert.equal((await runScenario(aborted.bridge, plan)).status, 'blocked');
  assert.equal(aborted.calls.at(-1)?.name, 'fill');
});

test('explicitly labelled token, secret and API key text inputs stop before fill, click or screenshot', async () => {
  for (const label of [
    'API token',
    'Token',
    'Secret',
    'API key',
    'api-key',
    'API_key',
  ]) {
    const f = browserFixture({
      fail: true,
      reply: ({name}) =>
        name === 'take_snapshot'
          ? {
              data: {
                snapshot: root([{...field, name: label}, button()]),
                hasSensitiveFields: false,
              },
            }
          : undefined,
    });
    const report = await runScenario(f.bridge, {
      targetId: 'owned-target',
      steps: [
        {fill: {role: 'textbox', name: label, value: 'SECRET_CREDENTIAL'}},
        {click: {role: 'button', name: 'Сохранить'}},
        {wait: 'Сохранено'},
      ],
    });
    assert.equal(report.status, 'blocked');
    assert.equal(
      f.calls.some(c => ['fill', 'click', 'take_screenshot'].includes(c.name)),
      false,
    );
    secretFree(report);
  }
});

test('rendered scenario observations keep only trusted allowlisted exception classes, not spoofed text', async () => {
  const f = browserFixture({
    reply: ({name}, calls) =>
      name === 'list_console_messages'
        ? {
            data: calls.some(c => c.name === 'click')
              ? {
                  consoleMessages: [
                    {
                      id: 7,
                      type: 'error',
                      exceptionClass: 'TypeError',
                      text: 'SECRET_REAL',
                    },
                    {
                      id: 8,
                      type: 'error',
                      text: 'ReferenceError: SECRET_SPOOF',
                    },
                    {
                      id: 9,
                      type: 'error',
                      exceptionClass: 'SECRET_CLASS',
                      text: 'SECRET_CUSTOM',
                    },
                    {
                      id: 10,
                      type: 'warn',
                      exceptionClass: 'ReferenceError',
                      text: 'SECRET_WARN',
                    },
                  ],
                  pagination,
                }
              : {},
          }
        : undefined,
  });
  const report = await runScenario(f.bridge, plan);
  assert.equal(report.status, 'passed');
  assert.equal(report.console[0].exceptionClass, 'TypeError');
  for (const entry of report.console.slice(1)) {
    assert.equal('exceptionClass' in entry, false);
  }
  const rendered = JSON.stringify(report);
  assert.match(rendered, /TypeError/);
  assert.doesNotMatch(rendered, /ReferenceError|SECRET_/);
  secretFree(report);
});

test('login, password and secret controls never receive input or a screenshot', async () => {
  for (const signal of [true, undefined]) {
    const f = browserFixture({
      reply: ({name}) =>
        name === 'take_snapshot'
          ? {
              data: {
                snapshot: root([field, button()]),
                hasSensitiveFields: signal,
              },
            }
          : undefined,
    });
    assert.equal((await runScenario(f.bridge, plan)).status, 'blocked');
    assert.equal(
      f.calls.some(c => ['fill', 'click', 'take_screenshot'].includes(c.name)),
      false,
    );
  }
  for (const node of [
    {id: 'password', role: 'textbox', name: 'Название', inputType: 'password'},
    {id: 'password', role: 'textbox', name: 'Название', protected: true},
    {id: 'password', role: 'textbox', name: 'Password', value: ''},
    {id: 'login', role: 'button', name: 'Войти'},
    {id: 'upload', role: 'button', name: 'Сохранить', inputType: 'file'},
  ]) {
    const f = browserFixture({
      reply: ({name}) =>
        name === 'take_snapshot' ? {data: {snapshot: root([node])}} : undefined,
    });
    assert.equal((await runScenario(f.bridge, plan)).status, 'blocked');
    assert.equal(
      f.calls.some(c => ['fill', 'click', 'take_screenshot'].includes(c.name)),
      false,
    );
  }
  const redirect = browserFixture({
    reply: ({name}) =>
      name === 'wait_for'
        ? {data: {snapshot: root([], 'https://other.test/SECRET_LOGIN')}}
        : undefined,
  });
  assert.equal((await runScenario(redirect.bridge, plan)).status, 'blocked');
  assert.equal(
    redirect.calls.some(c => c.name === 'fill'),
    false,
  );
});

test('diagnostic failure does not erase timeout; denied screenshot halts without another call', async () => {
  for (const response of [
    {error: 'CAPTURE_FAILED'},
    {error: 'APPROVAL_DENIED'},
    {data: {}},
    {data: {screenshotFilePath: 'https://evil.test/SECRET_SCREEN'}},
    {thrown: new Error('SECRET_CAPTURE')},
  ]) {
    const f = browserFixture({
      fail: true,
      reply: ({name}) => (name === 'take_screenshot' ? response : undefined),
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.reason, 'WAIT_TIMEOUT');
    assert.equal(report.error.operation, 'wait_for');
    assert.equal(report.diagnosticError.operation, 'take_screenshot');
    assert.ok(report.missing.includes('screenshot'));
    assert.equal(f.calls.at(-1)?.name, 'take_screenshot');
    assert.equal(f.calls.filter(c => c.name === 'take_screenshot').length, 1);
    if (response.error === 'APPROVAL_DENIED') {
      assert.equal(report.status, 'blocked');
    }
    secretFree(report);
  }
});

test('same-origin navigation makes the event window incomplete; target verification also covers evidence', async () => {
  const navigated = browserFixture({
    reply: ({name}, calls) =>
      name === 'list_pages' && calls.some(c => c.name === 'click')
        ? {
            data: {
              pages: [{...page, url: 'https://example.test/done?SECRET_PATH'}],
            },
          }
        : undefined,
  });
  const report = await runScenario(navigated.bridge, plan);
  assert.equal(report.status, 'passed');
  assert.ok(report.missing.includes('network.window'));
  assert.ok(
    report.network.every((r: Observation) => r.window === 'incomplete'),
  );
  secretFree(report);
  const reloaded = browserFixture({
    reply: ({name}, calls) =>
      name === 'take_snapshot' && calls.some(c => c.name === 'click')
        ? {
            data: {
              snapshot: {...root([field, button()]), id: 'reloaded-document'},
            },
          }
        : undefined,
  });
  const reloadReport = await runScenario(reloaded.bridge, plan);
  assert.equal(reloadReport.status, 'passed');
  assert.ok(reloadReport.missing.includes('network.window'));
  const afterFailure = browserFixture({
    fail: true,
    reply: ({name}, calls) => {
      if (
        name === 'list_pages' &&
        calls.some(
          c =>
            c.name === 'wait_for' &&
            Array.isArray(c.args.text) &&
            c.args.text[0] === 'Сохранено',
        )
      ) {
        return {data: {pages: [{...page, url: 'https://login.test'}]}};
      }
    },
  });
  const stopped = await runScenario(afterFailure.bridge, plan);
  assert.equal(stopped.status, 'blocked');
  assert.equal(stopped.reason, 'WAIT_TIMEOUT');
  assert.equal(afterFailure.calls.at(-1)?.name, 'list_pages');
  assert.equal(
    afterFailure.calls.some(c => c.name === 'take_screenshot'),
    false,
  );
});

test('unverifiable creation, snapshot origin, lost grants and generation-bound transport failure stop safely', async () => {
  for (const data of [
    {},
    {createdPage: {id: 7}},
    {createdPage: {id: 8, targetId: 'owned-target'}},
  ]) {
    const f = browserFixture({
      reply: ({name}) => (name === 'new_page' ? {data} : undefined),
    });
    assert.equal((await runScenario(f.bridge, plan)).status, 'blocked');
    assert.equal(f.clicked.length, 0);
    assert.equal(
      f.calls.some(c => c.name === 'take_screenshot'),
      false,
    );
  }
  const noOrigin = browserFixture({
    reply: ({name}) =>
      name === 'take_snapshot'
        ? {data: {snapshot: {role: 'RootWebArea', children: [field, button()]}}}
        : undefined,
  });
  assert.equal((await runScenario(noOrigin.bridge, plan)).status, 'blocked');
  assert.equal(
    noOrigin.calls.some(c => c.name === 'fill'),
    false,
  );
  const grantsLost = browserFixture({
    reply: ({name}) =>
      name === 'fill'
        ? {meta: {tools: [names.list_pages, names.take_snapshot]}}
        : undefined,
  });
  assert.equal((await runScenario(grantsLost.bridge, plan)).status, 'blocked');
  assert.equal(grantsLost.clicked.length, 0);
  const lost = browserFixture({
    reply: ({name}) =>
      name === 'click'
        ? {error: 'BROWSER_CALL_UNCERTAIN', meta: {generation: 'retired'}}
        : undefined,
  });
  assert.equal((await runScenario(lost.bridge, plan)).status, 'uncertain');
  assert.equal(lost.calls.at(-1)?.name, 'click');
  assert.equal(lost.calls.filter(c => c.name === 'click').length, 1);
});

test('namespace success uses the selected SDK envelope; untyped thrown timeout stops with no diagnostics', async () => {
  const f = browserFixture({namespace: true});
  assert.equal((await runScenario(f.bridge, plan)).status, 'passed');
  assert.deepEqual(f.clicked, [{pageId: 7, uid: 'fresh'}]);
  const thrown = browserFixture({
    namespace: true,
    reply: ({name, args}) =>
      name === 'wait_for' &&
      Array.isArray(args.text) &&
      args.text[0] === 'Сохранено'
        ? {thrown: new Error('WAIT_TIMEOUT SECRET_TEXT')}
        : undefined,
  });
  const report = await runScenario(thrown.bridge, plan);
  assert.equal(report.status, 'blocked');
  assert.notEqual(report.reason, 'WAIT_TIMEOUT');
  assert.equal(thrown.calls.at(-1)?.name, 'wait_for');
  secretFree(report);
});

// Модуль и оба bridge исполняются настоящим Eval 19.5.0, не имитацией global tool.
test('real SDK Eval runs a single-cell installed import through tool and namespace in isolated HOME', async () => {
  const f = await fixture();
  const host = await agentFixture();
  const pool = await f.pool({
    ...f.config,
    args: [
      ...f.config.args,
      '--experimentalStructuredContent=true',
      '--bringPagesToFront=false',
    ],
  });
  const home = process.env.HOME;
  assert.ok(home);
  const installed = path.join(
    home,
    '.local/share/chrome-devtools-mcp/current/omp',
  );
  await mkdir(installed, {recursive: true});
  await writeFile(path.join(installed, 'scenario.mjs'), stamped);
  try {
    for (const namespace of [false, true]) {
      for (const fail of [false, true]) {
        await f.control({scenario: {fail, spoofConsole: true}});
        const {session} = await sdk.createAgentSession({
          ...host.options,
          sessionManager: sdk.SessionManager.inMemory(host.root),
          settings: sdk.Settings.isolated({'mcp.evalNamespaces': namespace}),
          toolNames: ['eval', ...Object.values(names)],
          extensions: [
            async api => {
              await registerBrowserTools(api, pool, f.tools);
            },
          ],
        });
        try {
          await startHost(session);
          const definitions = Object.values(names).map(name => {
            const definition = session.getToolByName(name);
            assert.ok(definition);
            return definition;
          });
          const [group] = groupMCPNamespaces(definitions, new Set());
          assert.equal(group.name, 'chrome_devtools');
          assert.deepEqual(
            Object.fromEntries(
              group.methods.map(method => {
                const operation = operations.find(
                  name => names[name] === method.tool.name,
                );
                assert.ok(operation);
                return [operation, method.name];
              }),
            ),
            release.namespace.methods,
          );
          const evaluate = session.getToolByName('eval');
          assert.ok(evaluate);
          const before = (await f.trace()).length;
          const code = `
            const os = await import('node:os');
            const {runScenario} = await import(os.homedir() + '/.local/share/chrome-devtools-mcp/current/omp/scenario.mjs');
            const result = await runScenario(${namespace ? 'chrome_devtools' : 'tool'}, {
              url: 'https://example.test/settings',
              steps: [
                {wait: 'Настройки'},
                {fill: {role: 'textbox', name: 'Название', value: 'Тест'}},
                {click: {role: 'button', name: 'Сохранить'}},
                {wait: 'Сохранено', timeout: 5000}
              ]
            });
            const want = ${JSON.stringify(fail ? (namespace ? 'blocked' : 'failed') : 'passed')};
            if (result.status !== want) throw new Error('Scenario status ' + JSON.stringify(result));
            if (result.page?.id !== 7) throw new Error('Wrong exact target');
            if (result.status !== 'blocked') {
              if (result.console.find(entry => entry.id === 7)?.exceptionClass !== 'TypeError' ||
                  'exceptionClass' in result.console.find(entry => entry.id === 8)) {
                throw new Error('Lost or spoofed exception class');
              }
            }
            console.log(JSON.stringify(result));
          `;
          const result = await evaluate.execute(
            `scenario-${namespace}-${fail}`,
            {language: 'js', code, reset: true, timeout: 900},
            new AbortController().signal,
          );
          assert.equal(result.isError, undefined, JSON.stringify(result));
          const encoded = JSON.stringify(result);
          assert.doesNotMatch(encoded, /SECRET_|FIXTURE_RESUME_SECRET/);
          const calls = (await f.trace())
            .slice(before)
            .filter(c => c.method === 'tools/call');
          assert.equal(calls.filter(c => c.params?.name === 'click').length, 1);
          assert.equal(calls.filter(c => c.params?.name === 'fill').length, 1);
          assert.equal(
            calls.filter(c => c.params?.name === 'take_screenshot').length,
            fail && !namespace ? 1 : 0,
          );
          if (fail && namespace) {
            assert.equal(calls.at(-1)?.params?.name, 'wait_for');
          }
          if (fail && !namespace) {
            assert.match(encoded, /WAIT_TIMEOUT/);
            assert.match(encoded, /screenshot\.png/);
          }
        } finally {
          await session.dispose();
        }
      }
    }
  } finally {
    await pool.close();
    await host.close();
    await f.close();
    await rm(installed, {recursive: true, force: true});
  }
});
