/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {groupMCPNamespaces} from '@oh-my-pi/pi-coding-agent/mcp/eval-namespaces';
import {test} from 'bun:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {registerBrowserTools} from '../extension.mjs';
import {
  runScenario as unstampedScenario,
  selectNavigationDiagnostic,
  selectClickDiagnostic,
} from '../scenario.mjs';

import {
  agentFixture,
  callContext,
  fixture,
  native,
  sdk,
  startHost,
  version,
} from './fixtures/host.ts';
import {sourceResponseRuntime} from './fixtures/server-diagnostics.js';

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
  thrown?: unknown;
  response?: object;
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
          if (override && Object.hasOwn(override, 'thrown')) {
            throw override.thrown;
          }
          if (override?.response) {
            return override.response;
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

const clickEvidence = {
  stage: 'complete',
  dispatch: 'returned',
  delivery: 'observed',
  button: 'left',
  count: 1,
  events: [
    {
      order: 1,
      type: 'click',
      target: 'target',
      elapsedMs: 1,
      trusted: true,
      cancelable: true,
      phase: 'complete',
      defaultPrevented: false,
      button: 0,
      count: 1,
    },
    {
      order: 2,
      type: 'submit',
      target: 'form',
      elapsedMs: 2,
      trusted: true,
      cancelable: true,
      phase: 'complete',
      defaultPrevented: true,
      submitter: 'target',
    },
  ],
  form: {
    associated: true,
    submitControl: true,
    submitObserved: true,
    submitter: 'target',
    trusted: true,
    defaultPrevented: true,
  },
  network: {observation: 'available', requests: [], observed: 0, dropped: 0},
  effects: {observation: 'available', events: [], dropped: 0},
};

for (const namespace of [false, true]) {
  test(`keeps per-step click evidence through a later timeout namespace=${namespace}`, async () => {
    let clicks = 0;
    const f = browserFixture({
      namespace,
      reply: ({name, args}) => {
        if (name === 'click') {
          clicks++;
          return {
            data: {
              clickDiagnostic:
                clicks === 1
                  ? clickEvidence
                  : {
                      ...clickEvidence,
                      network: {
                        observation: 'available',
                        observed: 1,
                        dropped: 0,
                        requests: [
                          {
                            order: 1,
                            type: 'fetch',
                            method: 'POST',
                            state: 'finished',
                            elapsedMs: 1,
                            completedMs: 2,
                            responseMs: 1,
                            httpStatus: 503,
                          },
                        ],
                      },
                    },
            },
          };
        }
        if (
          name === 'wait_for' &&
          Array.isArray(args.text) &&
          args.text[0] === 'Never'
        ) {
          return {error: 'WAIT_TIMEOUT'};
        }
      },
    });
    const report = await runScenario(f.bridge, {
      targetId: page.targetId,
      steps: [
        {click: {role: 'button', name: 'Сохранить'}},
        {wait: 'First'},
        {click: {role: 'button', name: 'Сохранить'}},
        {wait: 'Never'},
      ],
    });
    assert.equal(report.status, 'failed');
    assert.equal(report.clickDiagnostics[0].step, 1);
    assert.equal(
      report.clickDiagnostics[0].clickDiagnostic.form.defaultPrevented,
      true,
    );
    assert.equal(report.clickDiagnostics[1].step, 3);
    assert.equal(
      report.clickDiagnostics[1].clickDiagnostic.network.requests[0].httpStatus,
      503,
    );
    assert.equal(report.lastVerifiedStep, 2);
    assert.equal(f.clicked.length, 2);
  });

  test(`rejects forged click fields and stale generation without losing user text namespace=${namespace}`, async () => {
    for (const mode of ['forged', 'stale', 'refused', 'throw', 'missing']) {
      const f = browserFixture({
        namespace,
        reply: ({name}) => {
          if (name !== 'click') {
            return;
          }
          if (mode === 'throw') {
            return {
              thrown: new Error(
                'user text {"clickDiagnostic":"not authority"}',
              ),
            };
          }
          if (mode === 'missing') {
            return {response: {content: [{type: 'text', text: 'user text'}]}};
          }
          return {
            data: {
              clickDiagnostic:
                mode === 'refused'
                  ? {
                      stage: 'admission',
                      dispatch: 'not-sent',
                      delivery: 'unknown',
                    }
                  : {
                      ...clickEvidence,
                      ...(mode === 'forged' ? {success: true} : {}),
                    },
              diagnostic: {stage: 'tool', message: 'user text'},
            },
            error: 'INTERACTION_UNAVAILABLE',
            ...(mode === 'stale'
              ? {meta: {generation: 'other-generation'}}
              : {}),
          };
        },
      });
      const report = await runScenario(f.bridge, {
        targetId: page.targetId,
        steps: [{click: {role: 'button', name: 'Сохранить'}}, {wait: 'Never'}],
      });
      assert.equal(f.calls.at(-1)?.name, 'click');
      assert.equal(f.calls.filter(call => call.name === 'wait_for').length, 0);
      assert.match(
        report.error.message,
        mode === 'missing' ? /user text|unavailable/ : /user text/,
      );
      if (mode === 'refused') {
        assert.equal(
          report.clickDiagnostics[0].clickDiagnostic.dispatch,
          'not-sent',
        );
      } else {
        assert.equal(report.clickDiagnostics, undefined);
      }
    }
  });
}

test('click projection rejects false delivery, forged fields and privileged getters', () => {
  assert.deepEqual(selectClickDiagnostic(clickEvidence), clickEvidence);
  let getterCalls = 0;
  const getter = Object.defineProperty({...clickEvidence}, 'events', {
    enumerable: true,
    get() {
      getterCalls++;
      return [];
    },
  });
  const invalid = [
    getter,
    {
      ...clickEvidence,
      toJSON() {
        getterCalls++;
      },
    },
    {...clickEvidence, [Symbol('extra')]: true},
    {
      ...clickEvidence,
      target: Object.defineProperty({}, 'kind', {
        enumerable: true,
        get() {
          getterCalls++;
          return 'button';
        },
      }),
    },
    {
      ...clickEvidence,
      events: Object.assign([...clickEvidence.events], {
        toJSON() {
          getterCalls++;
        },
      }),
    },
    Object.assign(Object.create({inherited: true}), clickEvidence),
    {...clickEvidence, url: 'https://example.test/'},
    {
      ...clickEvidence,
      events: clickEvidence.events.map(event => ({...event, trusted: false})),
    },
    {...clickEvidence, events: [{...clickEvidence.events[0], button: 2}]},
    {...clickEvidence, count: 2},
    {
      ...clickEvidence,
      events: [{...clickEvidence.events[0], phase: 'capture'}],
    },
    {...clickEvidence, form: {...clickEvidence.form, defaultPrevented: false}},
    {...clickEvidence, network: {...clickEvidence.network, observed: 65536}},
    {...clickEvidence, elapsedMs: -1},
    {...clickEvidence, late: {state: 'pending', elapsedMs: 3}},
    {stage: 'admission', dispatch: 'not-sent', delivery: 'observed'},
    {
      stage: 'response',
      dispatch: 'unknown',
      delivery: 'unknown',
      form: {associated: false, submitControl: false},
    },
  ];
  for (const value of invalid) {
    assert.equal(selectClickDiagnostic(value), undefined);
  }
  assert.equal(getterCalls, 0);
  const early = {
    stage: 'validation',
    dispatch: 'not-sent',
    delivery: 'unknown',
  };
  assert.deepEqual(selectClickDiagnostic(early), early);
  const late = {...clickEvidence, late: {state: 'pending', elapsedMs: 3}};
  assert.deepEqual(selectClickDiagnostic(late, {allowLate: true}), late);
});

test('click projection accepts actual ToolHandler early refusal outputs', async () => {
  const runtime = sourceResponseRuntime();
  for (const structured of [false, true]) {
    for (const stage of ['availability', 'validation', 'setup']) {
      const args = {
        categoryNavigation: stage !== 'availability',
        experimentalStructuredContent: structured,
      };
      const definition = {...runtime.tabSession(args), name: 'click'};
      const handler = new runtime.ToolHandler(
        definition,
        {resolved: args},
        async () => {
          if (stage === 'setup') {
            throw new Error('original setup cause');
          }
          return {
            captureTabListAdmission() {},
            taskQueue: new runtime.TaskRunner().createQueue(),
          };
        },
        () => {},
      );
      const result = await handler.handle(
        stage === 'validation' ? {action: 'invalid'} : {action: 'info'},
      );
      assert.equal(result.isError, true);
      assert.deepEqual(result.structuredContent.clickDiagnostic, {
        stage,
        dispatch: 'not-sent',
        delivery: 'unknown',
      });
      assert.deepEqual(
        selectClickDiagnostic(result.structuredContent.clickDiagnostic),
        result.structuredContent.clickDiagnostic,
      );
      assert.ok(
        result.content[0].text.includes(
          JSON.stringify({
            clickDiagnostic: result.structuredContent.clickDiagnostic,
          }),
        ),
      );
    }
  }
});

test('click projection accepts source observer refusal, unavailable capture and late network facts', () => {
  const runtime = sourceResponseRuntime();
  const observation = new runtime.ClickObservation({count: 1});
  const refused = observation.finish();
  assert.equal(refused.stage, 'resolve');
  assert.deepEqual(selectClickDiagnostic(refused), refused);
  const dispatched = new runtime.ClickObservation({count: 2, button: 'right'});
  dispatched.dispatch();
  dispatched.returned();
  dispatched.complete();
  const primary = dispatched.finish();
  assert.equal(primary.incomplete, true);
  assert.deepEqual(selectClickDiagnostic(primary), primary);
  const session = new EventEmitter();
  const page = new EventEmitter();
  const network = new runtime.ClickNetwork({
    session,
    page,
    frameId: 'main',
    loaderId: 'source',
    origin: 'https://example.test',
    mainFrame: true,
    current: () => true,
    singleFrame: () => true,
  });
  try {
    network.dispatch();
    session.emit('Network.requestWillBeSent', {
      requestId: 'local',
      loaderId: 'source',
      frameId: 'main',
      type: 'Fetch',
      request: {method: 'POST', url: 'https://api.example.test/save'},
    });
    const first = network.finish(true);
    session.emit('Network.responseReceived', {
      requestId: 'local',
      loaderId: 'source',
      frameId: 'main',
      response: {status: 503, fromDiskCache: false, fromServiceWorker: true},
    });
    session.emit('Network.loadingFinished', {requestId: 'local'});
    const report = {...primary, ...first, late: network.readLate()};
    assert.equal(report.late.network.requests[0].httpStatus, 503);
    assert.equal(report.late.network.requests[0].state, 'finished');
    assert.deepEqual(selectClickDiagnostic(report, {allowLate: true}), report);
    assert.equal(first.network.requests[0].state, 'pending');
  } finally {
    network.dispose();
    observation.dispose();
    dispatched.dispose();
  }
});

test('click not-observed rejects incomplete DOM without rejecting network-only partial coverage', () => {
  const report = {
    ...clickEvidence,
    delivery: 'not-observed',
    target: {kind: 'button'},
    events: [],
    form: {associated: false, submitControl: false},
  };
  assert.deepEqual(selectClickDiagnostic(report), report);
  const networkPartial = {
    ...report,
    incomplete: true,
    network: {
      ...report.network,
      observation: 'partial',
      incomplete: true,
      dropped: 1,
    },
  };
  assert.deepEqual(selectClickDiagnostic(networkPartial), networkPartial);
  const networkTruncated = {
    ...networkPartial,
    truncated: true,
    network: {...networkPartial.network, truncated: true},
  };
  assert.deepEqual(selectClickDiagnostic(networkTruncated), networkTruncated);
  assert.equal(selectClickDiagnostic({...report, incomplete: true}), undefined);
  const capture = {
    ...networkPartial,
    events: [
      {
        ...clickEvidence.events[0],
        trusted: false,
        phase: 'capture',
        defaultPrevented: true,
      },
    ],
  };
  assert.equal(selectClickDiagnostic(capture), undefined);
  assert.equal(
    selectClickDiagnostic({...capture, network: report.network}),
    undefined,
  );
});

test('click redirects cannot follow response or completion beyond integer rounding', () => {
  const request = {
    order: 1,
    type: 'fetch',
    method: 'POST',
    state: 'finished',
    elapsedMs: 10,
    responseMs: 1,
    completedMs: 2,
  };
  for (const facts of [
    request,
    {...request, completedMs: 40},
    {...request, responseMs: undefined},
  ]) {
    const {responseMs, ...required} = facts;
    const network = {
      ...clickEvidence.network,
      observed: 1,
      requests: [
        {
          ...required,
          ...(responseMs === undefined ? {} : {responseMs}),
          redirects: [{elapsedMs: 30, origin: 'same-origin'}],
        },
      ],
    };
    assert.equal(selectClickDiagnostic({...clickEvidence, network}), undefined);
  }
  for (const request of [
    {
      order: 1,
      type: 'fetch',
      method: 'POST',
      state: 'finished',
      elapsedMs: 10,
      responseMs: 1,
      completedMs: 2,
      redirects: [{elapsedMs: 12, origin: 'same-origin'}],
    },
    {
      order: 1,
      type: 'fetch',
      method: 'POST',
      state: 'finished',
      elapsedMs: 10,
      completedMs: 2,
      redirects: [{elapsedMs: 13, origin: 'same-origin'}],
    },
    {
      order: 1,
      type: 'fetch',
      method: 'POST',
      state: 'finished',
      elapsedMs: 86400000,
      responseMs: 86400000,
      completedMs: 86400000,
      redirects: [{elapsedMs: 86400000, origin: 'same-origin'}],
    },
  ]) {
    const report = {
      ...clickEvidence,
      network: {...clickEvidence.network, observed: 1, requests: [request]},
    };
    assert.deepEqual(selectClickDiagnostic(report), report);
    const pending = {
      order: request.order,
      type: request.type,
      method: request.method,
      state: 'pending',
      elapsedMs: request.elapsedMs,
      redirects: request.redirects,
    };
    const late = {
      ...report,
      network: {...report.network, requests: [pending]},
      late: {state: 'updated', elapsedMs: 86400000, network: report.network},
    };
    assert.deepEqual(selectClickDiagnostic(late, {allowLate: true}), late);
  }
});

test('click observed covers request ordinals in primary and sparse changed-only late', () => {
  const request = {
    order: 16,
    type: 'fetch',
    method: 'POST',
    state: 'pending',
    elapsedMs: 1,
  };
  for (const observed of [1, 16]) {
    const network = {...clickEvidence.network, observed, requests: [request]};
    const primary = {...clickEvidence, network};
    assert.deepEqual(
      selectClickDiagnostic(primary),
      observed === 16 ? primary : undefined,
    );
    const late = {
      ...clickEvidence,
      late: {state: 'updated', elapsedMs: 2, network},
    };
    assert.deepEqual(
      selectClickDiagnostic(late, {allowLate: true}),
      observed === 16 ? late : undefined,
    );
  }
});

test('click late new requests accept 4999 and reject 5000 with coherent clocks and counters', () => {
  for (const elapsedMs of [4999, 5000]) {
    const report = {
      ...clickEvidence,
      late: {
        state: 'updated',
        elapsedMs: 5001,
        network: {
          ...clickEvidence.network,
          observed: 1,
          requests: [
            {
              order: 1,
              type: 'fetch',
              method: 'POST',
              state: 'pending',
              elapsedMs,
            },
          ],
        },
      },
    };
    assert.deepEqual(
      selectClickDiagnostic(report, {allowLate: true}),
      elapsedMs === 4999 ? report : undefined,
    );
  }
  const request = {
    order: 1,
    type: 'fetch',
    method: 'POST',
    state: 'pending',
    elapsedMs: 4999,
  };
  const primary = {
    ...clickEvidence,
    network: {...clickEvidence.network, observed: 1, requests: [request]},
  };
  for (const {elapsedMs, durationMs, accepted} of [
    {elapsedMs: 5000, durationMs: 2, accepted: true},
    {elapsedMs: 5000, durationMs: 3, accepted: false},
    {elapsedMs: 86400000, durationMs: 86395002, accepted: true},
  ]) {
    const report = {
      ...primary,
      late: {
        state: 'updated',
        elapsedMs,
        network: {
          ...primary.network,
          requests: [
            {
              ...request,
              state: 'finished',
              responseMs: durationMs,
              completedMs: durationMs,
            },
          ],
        },
      },
    };
    assert.deepEqual(
      selectClickDiagnostic(report, {allowLate: true}),
      accepted ? report : undefined,
    );
  }
});

test('click projection bounds combined late records and prevents completion or form forgery', () => {
  const request = {
    order: 1,
    type: 'fetch',
    method: 'POST',
    state: 'pending',
    elapsedMs: 1,
  };
  const primary = {
    ...clickEvidence,
    network: {
      observation: 'available',
      observed: 1,
      dropped: 0,
      requests: [request],
    },
  };
  const updated = {
    ...primary,
    late: {
      state: 'updated',
      elapsedMs: 4,
      network: {
        observation: 'available',
        observed: 1,
        dropped: 0,
        requests: [
          {
            ...request,
            state: 'failed',
            completedMs: 2,
            errorClass: 'aborted',
            canceled: true,
          },
        ],
      },
    },
  };
  assert.deepEqual(selectClickDiagnostic(updated, {allowLate: true}), updated);
  const invalid = [
    {...primary, late: {state: 'complete', elapsedMs: 5000}},
    {
      ...primary,
      late: {...updated.late, network: {...updated.late.network, observed: 0}},
    },
    {
      ...primary,
      late: {
        ...updated.late,
        elapsedMs: 5001,
        network: {
          ...updated.late.network,
          observed: 2,
          requests: [{...request, order: 2, elapsedMs: 5000}],
        },
      },
    },
    {
      ...primary,
      events: Array.from({length: 33}, (_, index) => ({
        ...clickEvidence.events[0],
        order: index + 1,
      })),
    },
    {
      ...primary,
      network: {
        ...primary.network,
        requests: Array.from({length: 17}, (_, index) => ({
          ...request,
          order: index + 1,
        })),
      },
    },
    {
      ...primary,
      form: {associated: false, submitControl: false, submitObserved: true},
    },
    {
      ...primary,
      events: [
        {...clickEvidence.events[0], cancelable: false, defaultPrevented: true},
      ],
    },
    {
      ...primary,
      late: {
        state: 'updated',
        elapsedMs: 5,
        effects: {
          observation: 'available',
          events: Array.from({length: 8}, () => ({
            type: 'popup',
            elapsedMs: 3,
            userGesture: true,
          })),
        },
      },
      network: {
        ...primary.network,
        requests: [
          {...request, redirects: [{elapsedMs: 2, origin: 'same-origin'}]},
        ],
      },
    },
  ];
  for (const value of invalid) {
    assert.equal(selectClickDiagnostic(value, {allowLate: true}), undefined);
  }
  const right = {
    ...clickEvidence,
    button: 'right',
    events: [{...clickEvidence.events[0], type: 'contextmenu', button: 2}],
    form: {associated: false, submitControl: false},
  };
  assert.deepEqual(selectClickDiagnostic(right), right);
  const double = {
    ...right,
    count: 2,
    events: [right.events[0], {...right.events[0], order: 2, count: 2}],
  };
  assert.deepEqual(selectClickDiagnostic(double), double);
  const partial = {
    ...clickEvidence,
    delivery: 'unknown',
    incomplete: true,
    events: [],
    form: {associated: true, submitControl: true},
  };
  assert.deepEqual(selectClickDiagnostic(partial), partial);
});

const navigationTimeout = {
  operation: 'new_page',
  mode: 'url',
  outcome: 'uncertain',
  stage: 'response',
  reason: 'load-timeout',
  attempted: true,
  requests: 1,
  elapsedMs: 10,
  timeoutMs: 10,
};

for (const namespace of [false, true]) {
  for (const expected of [
    {
      operation: 'new_page',
      mode: 'url',
      outcome: 'http-error',
      stage: 'post-action',
      reason: 'http',
      httpStatus: 404,
    },
    {
      operation: 'new_page',
      mode: 'url',
      outcome: 'cleanup-warning',
      stage: 'cleanup',
      reason: 'cleanup-failed',
      cleanupFailed: true,
    },
  ]) {
    test(`scenario retains successful navigation exception ${expected.outcome} namespace=${namespace}`, async () => {
      const f = browserFixture({
        namespace,
        reply: ({name}) =>
          name === 'new_page'
            ? {
                data: {
                  navigationDiagnostic: expected,
                  createdPage: {id: 7, targetId: 'owned-target'},
                },
              }
            : undefined,
      });
      const report = await runScenario(f.bridge, plan);
      assert.deepEqual(report.navigationDiagnostic, expected);
      assert.equal(report.status, 'passed');
    });
  }
}

for (const namespace of [false, true]) {
  test(`refused request facts never enter scenario report namespace=${namespace}`, async () => {
    const f = browserFixture({
      namespace,
      reply: ({name}) =>
        name === 'new_page'
          ? {
              error: 'NAVIGATION_FAILED',
              data: {
                createdPage: {id: 7, targetId: 'owned-target'},
                navigationDiagnostic: {
                  operation: 'new_page',
                  mode: 'url',
                  outcome: 'refused',
                  stage: 'response',
                  reason: 'dns',
                  requests: 1,
                  netError: 'net::ERR_NAME_NOT_RESOLVED',
                },
                diagnostic: {stage: 'tool', message: 'original cause'},
              },
            }
          : undefined,
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.navigationDiagnostic, undefined);
    assert.deepEqual(report.page, {id: 7, targetId: 'owned-target'});
    assert.equal(report.error.message, 'original cause');
    assert.equal(f.calls.at(-1)?.name, 'new_page');
  });
}

test('navigation projection accepts emitted early and pre-dispatch cleanup reports', () => {
  const runtime = sourceResponseRuntime();
  for (const operation of ['new_page', 'navigate_page']) {
    for (const stage of [
      'setup',
      'availability',
      'queue',
      'validation',
      'admission',
      'connection',
      'page-initialization',
      'response',
      'unknown',
    ]) {
      const report = runtime.earlyNavigationDiagnostic(operation, stage);
      assert.deepEqual(selectNavigationDiagnostic(report, operation), report);
    }
    const cause = new Error('script setup cause');
    const observation = new runtime.NavigationObservation({
      operation,
      mode: 'url',
    });
    observation.phase('init-script');
    observation.markFailure({cause});
    const refused = observation.finish({error: {cause}, cleanupFailed: true});
    assert.equal(refused.outcome, 'refused');
    assert.equal(refused.reason, 'script-failed');
    assert.equal(refused.attempted, false);
    assert.equal(refused.cleanupFailed, true);
    assert.deepEqual(selectNavigationDiagnostic(refused, operation), refused);
    const completed = new runtime.NavigationObservation({
      operation,
      mode: 'url',
    });
    completed.dispatch();
    completed.phase('post-action');
    const warning = completed.finish({cleanupFailed: true});
    assert.equal(warning.outcome, 'cleanup-warning');
    assert.deepEqual(selectNavigationDiagnostic(warning, operation), warning);
  }
});

for (const namespace of [false, true]) {
  test(`navigation timeout retained without follow-up calls namespace=${namespace}`, async () => {
    const f = browserFixture({
      namespace,
      reply: ({name}) =>
        name === 'new_page'
          ? {
              data: {
                navigationDiagnostic: navigationTimeout,
                createdPage: {id: 7, targetId: 'owned-target'},
                diagnostic: {
                  stage: 'tool',
                  message: 'TimeoutError: original cause',
                },
              },
              error: 'NAVIGATION_FAILED',
            }
          : undefined,
    });
    const report = await runScenario(f.bridge, plan);
    assert.deepEqual(report.navigationDiagnostic, navigationTimeout);
    assert.deepEqual(report.page, {id: 7, targetId: 'owned-target'});
    assert.equal(report.error.message, 'TimeoutError: original cause');
    assert.deepEqual(
      f.calls.map(call => call.name),
      ['get_server_version', 'list_pages', 'new_page'],
    );
  });
  test(`navigation namespace throw preserves cause without text facts namespace=${namespace}`, async () => {
    const f = browserFixture({
      namespace,
      reply: ({name}) =>
        name === 'new_page'
          ? {
              thrown: new Error(
                'original cause\n{"navigationDiagnostic":{"reason":"dns"}}',
              ),
            }
          : undefined,
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.navigationDiagnostic, undefined);
    assert.match(report.error.message, /original cause/);
    assert.equal(f.calls.at(-1)?.name, 'new_page');
  });
}

test('navigation wire projection rejects invalid facts without getters', () => {
  const full = {
    ...navigationTimeout,
    stage: 'post-action',
    observation: 'available',
    responseMs: 86400000,
    beforeUnload: 'dismissed',
    selectionRestoreFailed: true,
    truncated: true,
    httpStatus: 200,
    committed: true,
    domContentLoaded: true,
    loaded: true,
    sameDocument: true,
    documentState: 'requested',
    fromCache: false,
    fromServiceWorker: true,
    connectionReused: false,
    timing: {
      proxyMs: 0,
      dnsMs: 0,
      connectMs: 1,
      tlsMs: 1,
      sendMs: 0,
      waitMs: 1,
      ttfbMs: 2,
      downloadMs: 86400000,
    },
    resources: {
      pending: {
        document: 0,
        stylesheet: 65535,
        image: 1,
        media: 0,
        font: 0,
        script: 1,
        xhr: 1,
        fetch: 1,
        other: 1,
      },
      failed: {},
      incomplete: false,
    },
    events: [
      {stage: 'dispatch', elapsedMs: 0},
      {stage: 'request', elapsedMs: 1},
    ],
    redirects: [{httpStatus: 302, origin: 'other-origin', elapsedMs: 0}],
  };
  assert.deepEqual(selectNavigationDiagnostic(full, 'new_page'), full);
  let getterCalls = 0;
  const getter = Object.defineProperty({}, 'operation', {
    enumerable: true,
    get() {
      getterCalls++;
      return 'SECRET_getter';
    },
  });
  const invalid = [
    getter,
    Object.assign(Object.create({secret: 'SECRET_proto'}), navigationTimeout),
    {...navigationTimeout, operation: 'navigate_page'},
    {...navigationTimeout, mode: 'reload'},
    {...navigationTimeout, secret: 'SECRET_extra'},
    {...navigationTimeout, requests: 65536},
    {...navigationTimeout, timeoutMs: -1},
    {...navigationTimeout, elapsedMs: 0.5},
    {...navigationTimeout, responseMs: Infinity},
    {...navigationTimeout, netError: 'net::ERR_SECRET'},
    {...navigationTimeout, blockedReason: 'SECRET_reason'},
    {...navigationTimeout, loaded: false},
    {...navigationTimeout, cleanupFailed: false},
    {...navigationTimeout, httpStatus: 600},
    {
      ...navigationTimeout,
      events: Array(33).fill({stage: 'request', elapsedMs: 0}),
    },
    {
      ...navigationTimeout,
      redirects: Array(9).fill({
        httpStatus: 302,
        origin: 'unknown',
        elapsedMs: 0,
      }),
    },
    {...navigationTimeout, late: {state: 'pending'}},
    {
      ...navigationTimeout,
      outcome: 'http-error',
      reason: 'http',
      httpStatus: 200,
    },
    {
      ...navigationTimeout,
      outcome: 'cleanup-warning',
      reason: 'cleanup-failed',
    },
    {...navigationTimeout, attempted: false, requests: 1},
    {
      operation: 'new_page',
      mode: 'url',
      outcome: 'refused',
      stage: 'response',
      reason: 'dns',
      requests: 1,
      netError: 'net::ERR_NAME_NOT_RESOLVED',
    },
    {
      operation: 'new_page',
      mode: 'url',
      outcome: 'refused',
      stage: 'creation',
      reason: 'creation-failed',
      requests: 1,
    },
    {
      operation: 'new_page',
      mode: 'url',
      outcome: 'refused',
      stage: 'validation',
      reason: 'invalid-input',
      committed: true,
    },
  ];
  const nestedGetter = Object.defineProperty({}, 'dnsMs', {
    enumerable: true,
    get() {
      getterCalls++;
      return 'SECRET_nested';
    },
  });
  const getterEvents = Object.defineProperty(
    [{stage: 'request', elapsedMs: 0}],
    '0',
    {
      get() {
        getterCalls++;
        return 'SECRET_event';
      },
    },
  );
  invalid.push(
    {...navigationTimeout, timing: nestedGetter},
    {...navigationTimeout, events: getterEvents},
  );
  for (const value of invalid) {
    assert.equal(selectNavigationDiagnostic(value, 'new_page'), undefined);
  }
  assert.equal(getterCalls, 0);
  const late = {
    ...navigationTimeout,
    late: {
      state: 'complete',
      elapsedMs: 20,
      netError: 'net::ERR_NAME_NOT_RESOLVED',
      canceled: false,
    },
  };
  assert.deepEqual(selectNavigationDiagnostic(late, 'new_page', true), late);
  assert.equal(
    selectNavigationDiagnostic(
      {...navigationTimeout, late: {state: 'pending', httpStatus: 200}},
      'new_page',
      true,
    ),
    undefined,
  );
});

test('navigation typed catalogs and bounded late deltas survive independently', () => {
  for (const [reason, code] of [
    ['dns', 'NAME_NOT_RESOLVED'],
    ['proxy', 'TUNNEL_CONNECTION_FAILED'],
    ['tls', 'CERT_AUTHORITY_INVALID'],
    ['connection', 'INTERNET_DISCONNECTED'],
    ['network-timeout', 'TIMED_OUT'],
    ['blocked', 'BLOCKED_BY_RESPONSE'],
    ['aborted', 'ABORTED'],
  ]) {
    const expected = {
      ...navigationTimeout,
      outcome: 'failed',
      reason,
      netError: `net::ERR_${code}`,
      canceled: false,
    };
    assert.deepEqual(
      selectNavigationDiagnostic(expected, 'new_page'),
      expected,
    );
  }
  for (const mode of ['url', 'back', 'forward', 'reload', 'unknown']) {
    const expected = {...navigationTimeout, operation: 'navigate_page', mode};
    assert.deepEqual(
      selectNavigationDiagnostic(expected, 'navigate_page'),
      expected,
    );
  }
  for (const value of [
    {...navigationTimeout, timing: {dnsMs: -1}},
    {...navigationTimeout, loaded: true, stage: 'commit'},
    {
      ...navigationTimeout,
      resources: {pending: {image: 65536}, failed: {}, incomplete: false},
    },
    {...navigationTimeout, events: [{stage: 'setup', elapsedMs: 0}]},
    {
      ...navigationTimeout,
      events: [
        {stage: 'request', elapsedMs: 2},
        {stage: 'response', elapsedMs: 1},
      ],
    },
    {
      ...navigationTimeout,
      redirects: [{httpStatus: 302, origin: 'SECRET_origin', elapsedMs: 1}],
    },
    {...navigationTimeout, timing: {dnsMs: 1}, connectionReused: true},
    {...navigationTimeout, netError: 'net::ERR_NAME_NOT_RESOLVED'},
    {...navigationTimeout, late: {state: 'complete'}},
    {...navigationTimeout, late: {state: 'updated', elapsedMs: 9}},
    {
      ...navigationTimeout,
      events: Array(32).fill({stage: 'request', elapsedMs: 1}),
      late: {
        state: 'updated',
        elapsedMs: 11,
        events: [{stage: 'request', elapsedMs: 11}],
      },
    },
  ]) {
    assert.equal(
      selectNavigationDiagnostic(value, 'new_page', true),
      undefined,
    );
  }
  const maximum = {
    ...navigationTimeout,
    requests: 65535,
    elapsedMs: 86400000,
    responseMs: 86400000,
    timeoutMs: 0,
    truncated: true,
    events: Array(32).fill({stage: 'request', elapsedMs: 86400000}),
    redirects: Array(8).fill({
      httpStatus: 100,
      origin: 'unknown',
      elapsedMs: 0,
    }),
  };
  assert.deepEqual(selectNavigationDiagnostic(maximum, 'new_page'), maximum);
  for (const state of ['pending', 'updated', 'complete']) {
    let late: object = {state};
    if (state === 'updated') {
      late = {state, elapsedMs: 20, httpStatus: 200};
    }
    if (state === 'complete') {
      late = {state, elapsedMs: 20, loaded: true};
    }
    const expected = {...navigationTimeout, late};
    assert.deepEqual(
      selectNavigationDiagnostic(expected, 'new_page', true),
      expected,
    );
  }
});

test('terminal unknown late failures require explicit bounded failure evidence without weakening complete filtering', () => {
  const expected = {
    ...navigationTimeout,
    late: {state: 'complete', failed: true, elapsedMs: 20},
  };
  assert.deepEqual(
    selectNavigationDiagnostic(expected, 'new_page', true),
    expected,
  );
  for (const invalid of [
    {...expected, late: {state: 'complete', elapsedMs: 20}},
    {...expected, late: {state: 'complete', failed: false, elapsedMs: 20}},
    {...expected, late: {state: 'updated', failed: true, elapsedMs: 20}},
    {...expected, late: {state: 'pending', failed: true}},
    {...expected, late: {state: 'complete', failed: true}},
    {...expected, late: {...expected.late, loaded: true}},
    {...expected, loaded: true, stage: 'post-action'},
    {...expected, attempted: false},
    {...expected, requests: 0},
    {...expected, requests: undefined},
    {...expected, late: {...expected.late, netError: 'net::ERR_FAILED'}},
  ]) {
    assert.equal(
      selectNavigationDiagnostic(invalid, 'new_page', true),
      undefined,
    );
  }
  assert.equal(selectNavigationDiagnostic(expected, 'new_page'), undefined);
});

function secretFree(report: object) {
  assert.doesNotMatch(
    JSON.stringify(report, (key, value) =>
      key === 'message' ? undefined : value,
    ),
    /SECRET_|\/settings|\/api\/|https?:|Native raw|resumeToken|browserGeneration|generation-one/,
  );
}

for (const [reconnected, uncertain] of [
  [false, false],
  [true, false],
  [true, true],
  ['true', false],
] as const) {
  test(`native generation-bound new_page failure stops safely reconnected=${reconnected} uncertain=${uncertain}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [
        ...f.config.args,
        '--experimentalStructuredContent=true',
        '--bringPagesToFront=false',
      ],
    });
    const calls: string[] = [];
    try {
      await f.control({
        responseTool: 'new_page',
        response: {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'TimeoutError: navigation failed\nCreated page: pageId=7 targetId=target-A',
            },
          ],
          structuredContent: {
            createdPage: {id: 7, targetId: 'target-A', extra: 'SECRET_EXTRA'},
            reconnected,
            ...(uncertain ? {errorCode: 'BROWSER_CALL_UNCERTAIN'} : {}),
            diagnostic: {
              stage: 'tool',
              message: 'TimeoutError: navigation failed',
            },
            state: 'SECRET_STATE',
          },
        },
      });
      const bridge = Object.fromEntries(
        operations.map(name => [
          names[name],
          async (args: object) => {
            calls.push(name);
            return await pool.execute('host-root', name, args, {
              ...callContext(),
              tools: Object.values(names),
            });
          },
        ]),
      );
      const report = await runScenario(bridge, plan);
      assert.deepEqual(calls, ['get_server_version', 'list_pages', 'new_page']);
      assert.deepEqual(
        report.page,
        reconnected === true ? undefined : {id: 7, targetId: 'target-A'},
      );
      assert.equal(report.status, uncertain ? 'uncertain' : 'blocked');
      let reason = 'TOOL_REJECTED';
      if (uncertain) {
        reason = 'CALL_OUTCOME_UNKNOWN';
      } else if (reconnected === true) {
        reason = 'BROWSER_GENERATION_MISMATCH';
      }
      assert.equal(report.reason, reason);
      assert.equal(report.error.operation, 'new_page');
      assert.equal(report.error.message, 'TimeoutError: navigation failed');
      assert.equal(calls.at(-1), 'new_page');
      assert.deepEqual(report.network, []);
      assert.deepEqual(report.console, []);
      assert.doesNotMatch(JSON.stringify(report), /SECRET_/);
    } finally {
      await pool.close();
      await f.close();
    }
  });
}

test('native dashed structured opt-out in last extra stops a scenario before mutation', async () => {
  const f = await fixture();
  const pool = await f.pool({
    ...f.config,
    args: [...f.config.args, '--experimentalStructuredContent=true'],
    env: {CDM_EXTRA_ARGS: '--experimental-structured-content=false'},
  });
  try {
    const calls: string[] = [];
    const bridge = Object.fromEntries(
      operations.map(name => [
        names[name],
        async (args: object) => {
          calls.push(name);
          return await pool.execute('host-root', name, args, {
            ...callContext(),
            tools: Object.values(names),
          });
        },
      ]),
    );
    const report = await runScenario(bridge, plan);
    assert.equal(report.status, 'blocked');
    assert.equal(report.reason, 'STRUCTURED_FORMAT_REQUIRED');
    assert.deepEqual(calls, ['get_server_version']);
    assert.equal(
      (await f.trace()).some(entry =>
        ['new_page', 'fill', 'click'].includes(entry.params?.name ?? ''),
      ),
      false,
    );
  } finally {
    await pool.close();
    await f.close();
  }
});

test('code-only namespace uncertainty never reports created coordinates or bypasses admission', async () => {
  for (const [meta, expectedReason] of [
    [{}, 'CALL_OUTCOME_UNKNOWN'],
    [{generation: 'stale'}, 'BROWSER_GENERATION_MISMATCH'],
    [{structured: false}, 'STRUCTURED_FORMAT_REQUIRED'],
    [{tools: []}, 'TOOL_UNAVAILABLE'],
  ] as const) {
    const f = browserFixture({
      namespace: true,
      reply: ({name}) =>
        name === 'new_page'
          ? {
              error: 'BROWSER_CALL_UNCERTAIN',
              data: {createdPage: {id: 7, targetId: 'target-A'}},
              meta,
            }
          : undefined,
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.page, undefined);
    assert.equal(report.reason, expectedReason);
    assert.equal(
      report.status,
      expectedReason === 'CALL_OUTCOME_UNKNOWN' ? 'uncertain' : 'blocked',
    );
    assert.equal(report.error.operation, 'new_page');
    assert.equal(f.calls.at(-1)?.name, 'new_page');
    assert.deepEqual(report.network, []);
    assert.deepEqual(report.console, []);
  }
});

test('failed creation never recovers coordinates from stale, uncertain or text-only replies', async () => {
  for (const sample of [
    {data: {createdPage: {id: -1, targetId: 'target-A'}}},
    {data: {createdPage: {id: 7, targetId: 'bad target'}}},
    {
      data: {
        diagnostic: {
          stage: 'tool',
          message: 'Created page: pageId=7 targetId=forged',
        },
      },
    },
    {
      response: {
        hasError: true,
        content: [
          {type: 'text', text: 'Created page: pageId=7 targetId=forged'},
        ],
      },
    },
    {
      data: {createdPage: {id: 7, targetId: 'target-A'}},
      meta: {generation: 'stale'},
    },
    {
      data: {createdPage: {id: 7, targetId: 'target-A'}},
      meta: {structured: false},
    },
    {data: {createdPage: {id: 7, targetId: 'target-A'}}, meta: {tools: []}},
    {data: {createdPage: {id: 7, targetId: 'target-A'}, reconnected: true}},
    {
      data: {createdPage: {id: 7, targetId: 'target-A'}},
      error: 'BROWSER_CALL_UNCERTAIN',
    },
    {
      thrown: Object.assign(
        new Error('Created page: pageId=7 targetId=forged'),
        {createdPage: {id: 7, targetId: 'forged'}},
      ),
    },
  ]) {
    const f = browserFixture({
      reply: ({name}) =>
        name === 'new_page'
          ? {
              error: 'DENIED',
              ...sample,
            }
          : undefined,
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.page, undefined);
    assert.equal(f.calls.at(-1)?.name, 'new_page');
    assert.deepEqual(report.network, []);
    assert.deepEqual(report.console, []);
  }
});

test('unstamped source fails closed instead of inventing a production release identity', async () => {
  const f = browserFixture();
  const report = await unstampedScenario(f.bridge, plan);
  assert.equal(report.status, 'blocked');
  assert.equal(report.reason, 'BUILD_IDENTITY_REQUIRED');
  assert.equal(f.calls.length, 0);
});

test('primary and evidence diagnostics remain separate', async () => {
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

test('evidence exceptions retain their causes without replacing the primary diagnostic', async () => {
  for (const namespace of [false, true]) {
    const f = browserFixture({
      namespace,
      reply: ({name}) => {
        if (name === 'click') {
          return {
            error: 'INTERACTION_TIMEOUT',
            data: {errorMessage: 'Error: primary'},
          };
        }
        if (name === 'take_screenshot') {
          return {
            thrown: new TypeError('evidence', {cause: new Error('capture')}),
          };
        }
        return undefined;
      },
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.error.message, 'Error: primary');
    assert.equal(
      report.diagnosticError.message,
      'TypeError: evidence\nCause: Error: capture',
    );
    assert.equal(report.reason, 'INTERACTION_TIMEOUT');
    assert.equal(f.calls.filter(call => call.name === 'click').length, 1);
    assert.equal(
      f.calls.filter(call => call.name === 'take_screenshot').length,
      1,
    );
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

test('native and namespace select substantive response text without reading diagnostic or block getters', async () => {
  for (const namespace of [false, true]) {
    let getterCalls = 0;
    const inaccessible = Object.defineProperties(
      {},
      {
        type: {value: 'text'},
        text: {
          get() {
            getterCalls++;
            throw new Error('SECRET_GETTER');
          },
        },
      },
    );
    for (const content of [
      'Error: original WAIT_TIMEOUT\nCause: Error: response body',
      [
        inaccessible,
        {type: 'text', text: ' \t '},
        {type: 'image', text: 'SECRET_IMAGE'},
        {type: 'text', text: 'Error: original WAIT_TIMEOUT'},
        {type: 'text', text: 'Cause: Error: response body'},
      ],
    ]) {
      const data = Object.defineProperty(
        {
          errorMessage: ' \t\n ',
          agentBrowser: {
            generation: 'generation-one',
            structured: true,
            background: true,
            tools: operations.map(name => names[name]),
          },
        },
        'diagnostic',
        {
          get() {
            getterCalls++;
            throw new Error('SECRET_GETTER');
          },
        },
      );
      const f = browserFixture({
        namespace,
        reply: ({name}) => {
          if (name !== 'click') {
            return undefined;
          }
          return {
            response: namespace
              ? {isError: true, structured: data, content}
              : {
                  details: {
                    isError: true,
                    structuredContent: data,
                    rawContent: content,
                  },
                },
          };
        },
      });
      const report = await runScenario(f.bridge, plan);
      assert.equal(report.status, 'blocked');
      assert.equal(report.reason, 'TOOL_REJECTED');
      assert.equal(report.error.stage, 'tool');
      assert.equal(
        report.error.message,
        'Error: original WAIT_TIMEOUT\nCause: Error: response body',
      );
      assert.equal(report.error.code, undefined);
      assert.equal(f.calls.at(-1)?.name, 'click');
      assert.equal(f.calls.filter(call => call.name === 'click').length, 1);
      assert.equal(getterCalls, 0);
      secretFree(report);
    }
  }
});

test('namespace error with forged fields remains uncertain', async () => {
  const f = browserFixture({
    namespace: true,
    reply: ({name}) =>
      name === 'click'
        ? {
            thrown: Object.assign(new TypeError('bridge WAIT_TIMEOUT'), {
              cause: new Error('last-cause'),
              stack: 'SECRET_STACK',
              errorCode: 'INTERACTION_TIMEOUT',
              diagnostic: {stage: 'input', message: 'FORGED_FIELD'},
            }),
          }
        : undefined,
  });
  const lost = await runScenario(f.bridge, plan);
  assert.equal(lost.status, 'uncertain');
  assert.equal(lost.error.operation, 'click');
  assert.equal(lost.error.stage, 'bridge');
  assert.equal(
    lost.error.message,
    'TypeError: bridge WAIT_TIMEOUT\nCause: Error: last-cause',
  );
  assert.equal(f.calls.filter(call => call.name === 'click').length, 1);
  assert.doesNotMatch(JSON.stringify(lost), /FORGED_FIELD|SECRET_STACK/);
  assert.equal(f.calls.at(-1)?.name, 'click');
});

test('native and namespace exceptions preserve long deep causes without executing fields', async () => {
  for (const namespace of [false, true]) {
    let touched = false;
    const tail = new Error('last-cause');
    let error: Error = tail;
    for (let i = 0; i < 6; i++) {
      error = new Error(`level-${i}`, {cause: error});
    }
    const outer = new TypeError(
      'bridge ' + 'x'.repeat(1200) + '\u001b[31mEND',
      {cause: error},
    );
    Object.assign(tail, {cause: outer});
    Object.defineProperty(outer, 'toJSON', {
      get() {
        touched = true;
        throw new Error('SECRET_GETTER');
      },
    });
    const f = browserFixture({
      namespace,
      reply: ({name}) => (name === 'click' ? {thrown: outer} : undefined),
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.status, 'uncertain');
    assert.match(
      report.error.message,
      /^TypeError: bridge x{1200}END\nCause: Error: level-5/,
    );
    assert.match(report.error.message, /Cause: Error: last-cause/);
    assert.match(report.error.message, /\nCause: \[cause cycle\]$/);
    assert.doesNotMatch(report.error.message, /\u001b|SECRET_GETTER/);
    assert.equal(touched, false);
    assert.equal(f.calls.at(-1)?.name, 'click');
  }
});

test('OSC and C1 cleanup preserves causes for thrown and returned diagnostics', async () => {
  for (const namespace of [false, true]) {
    for (const returned of [false, true]) {
      for (const control of [
        '\x1b]unterminated',
        '\x9dunterminated',
        '\x9dtitle\x9c\x9b31m',
      ]) {
        const f = browserFixture({
          namespace,
          reply: ({name}) => {
            if (name !== 'click') {
              return undefined;
            }
            if (returned) {
              return {
                error: 'DENIED',
                data: {
                  diagnostic: {
                    stage: 'input',
                    message: `Error: outer${control}\nCause: Error: inner`,
                  },
                },
              };
            }
            return {
              thrown: new Error(`outer${control}`, {cause: new Error('inner')}),
            };
          },
        });
        const report = await runScenario(f.bridge, plan);
        assert.equal(report.error.message, 'Error: outer\nCause: Error: inner');
        assert.equal(f.calls.filter(call => call.name === 'click').length, 1);
        assert.equal(f.calls.at(-1)?.name, 'click');
      }
    }
  }
});

for (const experimentalStructuredContent of [false, true]) {
  test(`real early navigation error keeps legacy text before one JSON line structured=${experimentalStructuredContent}`, async () => {
    const runtime = sourceResponseRuntime();
    const config = {
      resolved: {categoryNavigation: true, experimentalStructuredContent},
    };
    const result = await new runtime.ToolHandler(
      runtime.navigatePage(config.resolved),
      config,
      async () => {
        throw new Error('setup failure');
      },
      () => {},
    ).handle({pageId: 7, type: 'reload'});
    assert.equal(result.isError, true);
    const diagnostic = result.structuredContent.navigationDiagnostic;
    assert.equal(diagnostic.stage, 'setup');
    const navigationLine = JSON.stringify({navigationDiagnostic: diagnostic});
    assert.equal(
      result.content[0].text,
      'Error: setup failure\n' + navigationLine,
    );
  });

  for (const secondary of [false, true]) {
    for (const reconnected of [false, true]) {
      test(`real new_page retains exact failed target structured=${experimentalStructuredContent} secondary=${secondary} reconnected=${reconnected}`, async () => {
        const runtime = sourceResponseRuntime();
        let navigations = 0;
        let closed = 0;
        let snapshots = 0;
        const error = new Error('net::ERR_CONNECTION_REFUSED', {
          cause: new TypeError('inner'),
        });
        const previous = {id: 8, isClosed: () => false};
        const created = {
          id: 7,
          targetId: 'target-A',
          isClosed: () => false,
          getDialog() {},
          beginNavigation: () =>
            new runtime.NavigationObservation({
              operation: 'new_page',
              mode: 'url',
            }),
          getLatestConsoleMessageId: () => 0,
          getConsoleDataAfter: () => [],
          waitForEventsAfterAction: (action: () => Promise<void>) => action(),
          pptrPage: {
            goto: async () => {
              navigations++;
              throw error;
            },
          },
        };
        let selected = previous;
        const context = {
          captureTabListAdmission() {},
          taskQueue: new runtime.TaskRunner().createQueue(),
          ensureBrowser: async () => ({process: () => true}),
          consumeReconnectNotice: () => reconnected,
          getSelectedMcpPage: () => selected,
          newPage: async () => created,
          getNavigationOwnershipRevision() {},
          selectPage: (page: typeof previous) => {
            selected = page;
          },
          closePage: async () => {
            closed++;
          },
          getNetworkConditions() {},
          getCpuThrottlingRate: () => 1,
          createPagesSnapshot: async () => {
            snapshots++;
            throw new Error('Unexpected page enumeration');
          },
        };
        const config = {
          resolved: {categoryNavigation: true, experimentalStructuredContent},
        };
        // В обычном пути читаются реальные данные ответа, без перечисления страниц.
        const originalHandle = runtime.McpResponse.prototype.handle;
        if (secondary) {
          runtime.McpResponse.prototype.handle = async () => {
            throw new Error('secondary formatter');
          };
        }
        try {
          const handler = new runtime.ToolHandler(
            runtime.newPage(config.resolved),
            config,
            async () => context,
            () => {},
          );
          const result = await handler.handle({
            url: 'https://example.test/failed',
          });
          const data = result.structuredContent;
          assert.equal(navigations, 1);
          assert.equal(result.isError, true);
          assert.match(data.diagnostic.message, /Cause: TypeError: inner/);
          assert.deepEqual(data.createdPage, {id: 7, targetId: 'target-A'});
          assert.equal(
            data.diagnostic.message,
            'Error: net::ERR_CONNECTION_REFUSED\nCause: TypeError: inner',
          );
          assert.equal(data.reconnected, reconnected ? true : undefined);
          if (reconnected) {
            assert.doesNotMatch(
              result.content[0].text,
              /Created page:|pageId=7 targetId=target-A/,
            );
          } else {
            assert.match(result.content[0].text, /pageId=7 targetId=target-A/);
          }
          assert.equal(selected, previous);
          assert.equal(closed, 0);
          assert.equal(snapshots, 0);
          assert.equal(data.navigationDiagnostic.operation, 'new_page');
          assert.equal(data.navigationDiagnostic.attempted, true);
          const navigationLine = JSON.stringify({
            navigationDiagnostic: data.navigationDiagnostic,
          });
          const text = result.content[0].text;
          assert.equal(text.split(navigationLine).length, 2);
          assert.ok(text.includes(data.diagnostic.message));
          assert.ok(
            text.indexOf(data.diagnostic.message) <
              text.indexOf(navigationLine),
          );
        } finally {
          runtime.McpResponse.prototype.handle = originalHandle;
        }
      });
    }
  }
}

test('real wait_for marks the timeout with a code rather than its explanatory text', async () => {
  const runtime = sourceResponseRuntime();
  const config = {resolved: {}};
  const tool = runtime.waitFor(config.resolved);
  await assert.rejects(
    tool.handler(
      {
        params: {text: ['ready']},
        page: {
          waitForTextOnPage: async () => {
            throw new runtime.TimeoutError('inner timeout');
          },
        },
      },
      new runtime.McpResponse(config),
    ),
    (error: unknown) => {
      assert.equal(runtime.getToolErrorCode(error), 'WAIT_TIMEOUT');
      return true;
    },
  );
});

for (const experimentalStructuredContent of [false, true]) {
  for (const secondary of [false, true]) {
    for (const sample of [
      {
        operation: 'fill',
        code: 'INTERACTION_STALE_UID',
        message: /Error: stale inner/,
      },
      {
        operation: 'wait_for',
        code: 'WAIT_TIMEOUT',
        message: /Cause: TimeoutError: inner timeout/,
      },
      {operation: 'untyped', code: undefined, message: /Error: WAIT_TIMEOUT/},
    ]) {
      test(`real response paths ${sample.operation} structured=${experimentalStructuredContent} secondary=${secondary}`, async () => {
        const runtime = sourceResponseRuntime();
        const {operation} = sample;
        let calls = 0;
        const page = {
          id: 7,
          init: async () => {},
          throwIfDialogOpen() {},
          getDialog() {},
          waitForTextOnPage: async () => {
            throw new runtime.TimeoutError('inner timeout');
          },
        };
        const context = {
          captureTabListAdmission() {},
          assertTabListCurrent() {},
          ensureBrowser: async () => ({process: () => true}),
          consumeReconnectNotice: () => false,
          getSelectedMcpPage: () => page,
          getNetworkConditions: () => undefined,
          getCpuThrottlingRate: () => 1,
          createPagesSnapshot: async () => {
            throw new Error('secondary formatter');
          },
        };
        const config = {
          resolved: {
            categoryNavigation: true,
            experimentalStructuredContent,
          },
        };
        const wait = runtime.waitFor(config.resolved);
        const tool = {
          ...wait,
          name: operation,
          concurrency: 'none',
          schema: {},
          annotations: wait.annotations,
          handler: async (
            request: {params: object},
            response: InstanceType<typeof runtime.McpResponse>,
          ) => {
            calls++;
            if (secondary) {
              response.setIncludePages(true);
            }
            if (operation === 'wait_for') {
              return await wait.handler(
                {...request, params: {text: ['ready']}},
                response,
              );
            }
            if (operation === 'fill') {
              response.setErrorCode('INTERACTION_STALE_UID');
              throw runtime.markToolError(
                new Error('stale inner'),
                'INTERACTION_TIMEOUT',
              );
            }
            throw Object.assign(new Error('WAIT_TIMEOUT'), {
              errorCode: 'WAIT_TIMEOUT',
            });
          },
        };
        const handler = new runtime.ToolHandler(
          tool,
          config,
          async () => context,
          () => {},
        );
        const result = await handler.handle();
        assert.equal(result.isError, true);
        const data = result.structuredContent;
        assert.equal(data?.errorCode, sample.code);
        assert.equal(data?.diagnostic.stage, 'execution');
        assert.match(data?.diagnostic.message, sample.message);
        assert.doesNotMatch(JSON.stringify(result), /secondary formatter/);
        assert.equal(calls, 1);
      });
    }
  }
}

test('exception primitives and inaccessible fields cannot run user code or forge grants', async () => {
  let touched = false;
  const malformed = Object.create(null);
  Object.defineProperty(malformed, 'message', {
    get() {
      touched = true;
      throw new Error('getter');
    },
  });
  Object.defineProperty(malformed, 'cause', {
    get() {
      touched = true;
      throw new Error('getter');
    },
  });
  for (const [thrown, want] of [
    ['plain', 'plain'],
    [17, '17'],
    [{name: 'CustomFault', message: 42}, 'CustomFault: 42'],
    [{name: 'CustomFault', message: false}, 'CustomFault: false'],
    [{name: 'CustomFault', message: null}, 'CustomFault: null'],
    [{name: 'CustomFault', message: 12n}, 'CustomFault: 12'],
    [
      {name: 'CustomFault', message: Symbol('reason')},
      'CustomFault: Symbol(reason)',
    ],
    [
      {
        name: 'CustomFault',
        message: {
          toString() {
            touched = true;
            throw new Error('coercion');
          },
          toJSON() {
            touched = true;
            throw new Error('json');
          },
        },
      },
      'CustomFault: [message unavailable]',
    ],
    [null, 'null'],
    [malformed, 'Object: [message unavailable]'],
    [Object.create(null), 'Object: [message unavailable]'],
    [
      Object.assign(new Error('custom'), {name: 'CustomFault'}),
      'CustomFault: custom',
    ],
  ]) {
    const f = browserFixture({
      reply: ({name}) => (name === 'click' ? {thrown} : undefined),
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.status, 'uncertain');
    assert.equal(report.error.message, want);
    assert.equal(f.calls.at(-1)?.name, 'click');
  }
  assert.equal(touched, false);
});

test('returned errors choose diagnostic then errorMessage then error text without granting evidence', async () => {
  for (const namespace of [false, true]) {
    for (const sample of [
      {
        data: {
          diagnostic: {
            stage: 'input',
            message: 'raw ' + 'x'.repeat(1200) + ' END',
          },
          errorMessage: 'lower',
        },
        want: 'raw ' + 'x'.repeat(1200) + ' END',
      },
      {
        data: {errorMessage: 'Error: original WAIT_TIMEOUT'},
        want: 'Error: original WAIT_TIMEOUT',
      },
      {data: {}, want: 'raw error WAIT_TIMEOUT'},
    ]) {
      const f = browserFixture({
        namespace,
        reply: ({name}) =>
          name === 'click'
            ? {
                response: namespace
                  ? {
                      isError: true,
                      structured: sample.data,
                      content: [
                        {type: 'text', text: 'raw error WAIT_TIMEOUT'},
                        {type: 'image', data: 'SECRET_IMAGE'},
                      ],
                    }
                  : {
                      hasError: true,
                      details: {
                        isError: true,
                        structuredContent: sample.data,
                        rawContent: [
                          {type: 'text', text: 'raw error WAIT_TIMEOUT'},
                        ],
                      },
                      content: [{type: 'text', text: 'SDK_WRAPPER'}],
                    },
              }
            : undefined,
      });
      const report = await runScenario(f.bridge, plan);
      assert.equal(report.status, 'uncertain');
      assert.equal(report.error.message, sample.want);
      assert.equal(f.calls.at(-1)?.name, 'click');
      assert.doesNotMatch(JSON.stringify(report), /SECRET_IMAGE|SDK_WRAPPER/);
    }
  }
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
        'UNFAMILIAR_CODE',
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

test('names alone allow waits for ordinary text, sign-in prompts and controls without secret input', async () => {
  for (const role of [
    'StaticText',
    'heading',
    'textbox',
    'searchbox',
    'combobox',
    'spinbutton',
    'button',
    'link',
    'checkbox',
    'radio',
    'switch',
    'menuitem',
    'option',
    'tab',
  ]) {
    for (const label of [
      'Инструкция: вход в раздел',
      'Please sign in',
      'Войти',
      'Log-in',
      'Password',
      'Passcode',
      'One time code',
      'Пароль',
      'Секрет',
      'Токен',
      'API token',
      'Token',
      'Secret',
      'API key',
      'api-key',
      'API_key',
    ]) {
      for (const operation of ['take_snapshot', 'wait_for']) {
        const f = browserFixture({
          reply: ({name}) =>
            name === operation
              ? {data: {snapshot: root([{id: 'notice', role, name: label}])}}
              : undefined,
        });
        const report = await runScenario(f.bridge, {
          targetId: 'owned-target',
          steps: [{wait: label}],
        });
        assert.equal(
          report.status,
          'passed',
          `${operation}: ${role}: ${label}`,
        );
        assert.equal(report.lastVerifiedStep, 1);
        assert.equal(report.ui.expectedTextMatched, true);
        assert.equal(f.calls.filter(c => c.name === 'wait_for').length, 1);
        assert.equal(
          f.calls.some(c =>
            ['fill', 'click', 'take_screenshot'].includes(c.name),
          ),
          false,
        );
        secretFree(report);
      }
    }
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

const unrelatedFields = [
  {id: 'protected', role: 'textbox', name: 'Другое поле', protected: true},
  {id: 'password-flag', role: 'textbox', name: 'Пароль', password: true},
  {id: 'password-type', role: 'textbox', name: 'Пароль', inputType: 'password'},
  {
    id: 'upload',
    role: 'button',
    name: 'Загрузить',
    inputType: 'file',
    hidden: true,
  },
];

test('ordinary waits and actions ignore sensitivity hints and unrelated fields in snapshots and wait results', async () => {
  for (const operation of ['take_snapshot', 'wait_for']) {
    for (const signal of [undefined, true, false]) {
      for (const input of [
        {targetId: 'owned-target', steps: [{wait: 'Ready'}]},
        plan,
      ]) {
        const f = browserFixture({
          reply: ({name}) =>
            name === operation
              ? {
                  data: {
                    snapshot: root([field, button(), ...unrelatedFields]),
                    ...(signal === undefined
                      ? {}
                      : {hasSensitiveFields: signal}),
                  },
                }
              : undefined,
        });
        const report = await runScenario(f.bridge, input);
        assert.equal(report.status, 'passed');
        assert.equal(report.lastVerifiedStep, input.steps.length);
        assert.equal(report.ui.expectedTextMatched, true);
        assert.equal(f.clicked.length, input === plan ? 1 : 0);
        assert.equal(
          f.calls.filter(c => c.name === 'fill').length,
          input === plan ? 1 : 0,
        );
        assert.equal(
          f.calls.filter(c => c.name === 'wait_for').length,
          input === plan ? 2 : 1,
        );
        for (const call of f.calls.filter(c => c.name === 'take_snapshot')) {
          assert.equal(Object.hasOwn(call.args, 'checkSensitiveFields'), false);
        }
        assert.equal(
          f.calls.some(c => c.name === 'take_screenshot'),
          false,
        );
        secretFree(report);
      }
    }
  }
});

test('login redirect in wait results stops further input and screenshots', async () => {
  const redirect = browserFixture({
    reply: ({name}) =>
      name === 'wait_for'
        ? {data: {snapshot: root([], 'https://other.test/SECRET_LOGIN')}}
        : undefined,
  });
  const report = await runScenario(redirect.bridge, plan);
  assert.equal(report.status, 'blocked');
  assert.equal(report.reason, 'SNAPSHOT_ORIGIN_UNVERIFIED');
  assert.equal(
    redirect.calls.some(c =>
      ['fill', 'click', 'take_screenshot'].includes(c.name),
    ),
    false,
  );
  secretFree(report);
});

test('sensitivity hints and unrelated fields do not replace timeout or prevent diagnostic screenshots', async () => {
  for (const alteration of [
    {snapshot: root([field, button()]), hasSensitiveFields: true},
    {snapshot: root([field, button()])},
    {
      snapshot: root([field, button(), ...unrelatedFields]),
      hasSensitiveFields: false,
    },
  ]) {
    const f = browserFixture({
      fail: true,
      reply: ({name}, calls) =>
        name === 'take_snapshot' &&
        calls.some(
          c =>
            c.name === 'wait_for' &&
            Array.isArray(c.args.text) &&
            c.args.text[0] === 'Сохранено',
        )
          ? {data: alteration}
          : undefined,
    });
    const report = await runScenario(f.bridge, plan);
    assert.equal(report.status, 'failed');
    assert.equal(report.reason, 'WAIT_TIMEOUT');
    assert.equal(report.error.operation, 'wait_for');
    assert.equal(report.step, 4);
    assert.equal(report.lastVerifiedStep, 1);
    assert.equal(report.diagnosticError, undefined);
    assert.equal(
      report.screenshot.path,
      '/tmp/chrome-devtools-mcp-ABC123/screenshot.png',
    );
    assert.equal(report.screenshot.privacy, 'may_contain_personal_data');
    assert.equal(f.calls.filter(c => c.name === 'take_screenshot').length, 1);
    assert.equal(f.calls.at(-1)?.name, 'take_screenshot');
    secretFree(report);
  }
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
  // Runner уже изолировал HOME до загрузки SDK и подготовки его cache
  const installRoot = path.join(home, '.local/share/agentic-browser-omp');
  const installed = path.join(installRoot, 'current/omp');
  let installRootCreated = false;
  try {
    await mkdir(path.dirname(installRoot), {recursive: true});
    await mkdir(installRoot, {mode: 0o700});
    installRootCreated = true;
    await mkdir(installed, {recursive: true});
    await writeFile(path.join(installed, 'scenario.mjs'), stamped, {
      flag: 'wx',
    });
    for (const namespace of [false, true]) {
      for (const fail of [false, true]) {
        await f.control({
          scenario: {fail, spoofConsole: true, clickDiagnostic: clickEvidence},
        });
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
            // Проверяем runtime import установленного модуля в настоящем Eval
            const os = await import('node:os');
            if (os.homedir() !== ${JSON.stringify(home)}) throw new Error('Eval escaped isolated HOME');
            const {runScenario} = await import(os.homedir() + '/.local/share/agentic-browser-omp/current/omp/scenario.mjs');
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
            if (result.clickDiagnostics?.[0]?.step !== 3 ||
                result.clickDiagnostics[0].clickDiagnostic.form.defaultPrevented !== true) {
              throw new Error('Lost per-step click evidence');
            }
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
          assert.doesNotMatch(
            encoded,
            /SECRET_CONSOLE|SECRET_SPOOF|SECRET_URL|FIXTURE_RESUME_SECRET/,
          );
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
    try {
      await pool.close();
      await host.close();
      await f.close();
    } finally {
      if (installRootCreated) {
        await rm(installRoot, {recursive: true, force: true});
      }
    }
  }
});
