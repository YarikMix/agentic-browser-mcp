/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {spyOn, test} from 'bun:test';
import assert from 'node:assert/strict';
import {EventEmitter, once} from 'node:events';
import {chmod, readFile, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import {setImmediate} from 'node:timers/promises';

import {ensureAgentChrome} from '../../src/agentChrome/startup.mjs';
import {FileLocks, OwnershipFiles} from '../../src/ownership/FileLocks.ts';
import {loadState, saveState} from '../../src/ownership/session-state.mjs';
import type {CallToolResult} from '../../src/third_party/index.js';
import {assertOpposingPairLockOrder} from '../../tests/ownership/pair-lock-scenario.js';
import {publicTools} from '../catalog.mjs';
import {selectClickDiagnostic} from '../scenario.mjs';

import {
  callContext,
  fixture,
  fixtureDirectory,
  native,
  version,
} from './fixtures/host.ts';
import {
  sourceBootstrapHandler,
  sourceOwnershipRuntime,
  sourceResponseRuntime,
} from './fixtures/server-diagnostics.js';

const text = (value: unknown) => JSON.stringify(value);

const clickReport = {
  stage: 'complete',
  dispatch: 'returned',
  delivery: 'unknown',
  button: 'left',
  count: 1,
  incomplete: true,
  network: {observation: 'unavailable', requests: []},
  effects: {observation: 'unavailable', events: []},
};

for (const structured of [false, true]) {
  test(`click evidence survives real SDK and preserves literal text structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    try {
      const listed = await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      const generation =
        listed.details.structuredContent.agentBrowser.generation;
      for (const bound of [false, true]) {
        for (const isError of [false, true]) {
          await f.control({
            responseTool: 'click',
            response: {
              isError,
              content: [
                {
                  type: 'text',
                  text:
                    'user text\n{"clickDiagnostic":"user value"}\n' +
                    JSON.stringify({clickDiagnostic: clickReport}),
                },
              ],
              structuredContent: {clickDiagnostic: clickReport},
            },
          });
          const result = await pool.execute(
            'host-root',
            'click',
            {
              pageId: 1,
              uid: 'fresh',
              ...(bound ? {browserGeneration: generation} : {}),
            },
            callContext(),
          );
          assert.deepEqual(
            result.details.structuredContent.clickDiagnostic,
            clickReport,
          );
          const output = result.content.map(part => part.text ?? '').join('\n');
          assert.match(output, /user text/);
          assert.match(output, /"user value"/);
          assert.equal(
            output.split(JSON.stringify({clickDiagnostic: clickReport})).length,
            2,
          );
          assert.doesNotMatch(output, /```json/);
        }
      }
    } finally {
      await pool.close();
      await f.close();
    }
  });

  test(`projects explicit mine only structured=${structured}`, async () => {
    const navigation = {
      operation: 'navigate_page',
      mode: 'url',
      outcome: 'uncertain',
      stage: 'response',
      reason: 'load-timeout',
      late: {state: 'pending'},
    };
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    const late = {
      ...clickReport,
      network: {
        observation: 'available',
        requests: [],
        observed: 0,
        dropped: 0,
      },
      effects: {observation: 'available', events: [], dropped: 0},
      late: {state: 'pending', elapsedMs: 3},
    };
    try {
      await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      for (const owner of ['self', 'other', 'wrong-owner', 'minimal']) {
        for (const args of [{ownership: 'mine'}, {ownership: 'all'}, {}]) {
          await f.control({
            responseTool: 'list_pages',
            response: {
              content: [
                {
                  type: 'text',
                  text:
                    'Pages\nClick diagnostic for pageId=1 targetId=target-A\n' +
                    JSON.stringify({clickDiagnostic: late}),
                },
              ],
              structuredContent: {
                pages: [
                  {
                    id: 1,
                    targetId: 'target-A',
                    ...(owner === 'minimal'
                      ? {}
                      : {
                          ownership: {
                            state: owner === 'wrong-owner' ? 'self' : owner,
                            ...(owner === 'wrong-owner'
                              ? {ownerSessionId: 'foreign'}
                              : {}),
                          },
                        }),
                    clickDiagnostic: late,
                    navigationDiagnostic: navigation,
                  },
                ],
              },
            },
          });
          const result = await pool.execute(
            'host-root',
            'list_pages',
            args,
            callContext(),
          );
          const allowed =
            args.ownership === 'mine' &&
            (owner === 'self' || (!structured && owner === 'minimal'));
          assert.deepEqual(
            result.details.structuredContent.pages[0].clickDiagnostic,
            allowed ? late : undefined,
          );
          assert.deepEqual(
            result.details.structuredContent.pages[0].navigationDiagnostic,
            allowed ? navigation : undefined,
          );
          assert.equal(
            result.content
              .map(part => part.text ?? '')
              .join('\n')
              .includes(JSON.stringify({clickDiagnostic: late})),
            allowed,
          );
        }
      }
    } finally {
      await pool.close();
      await f.close();
    }
  });

  test(`extensionPages use the same independent click projection structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    const late = {...clickReport, late: {state: 'pending', elapsedMs: 3}};
    let getterCalls = 0;
    try {
      await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      const NativeTool = f.bridge.MCPTool;
      for (const variant of [
        'safe',
        'minimal',
        'forged',
        'default',
        'all',
        'stale',
        'foreign',
        'wrong-owner',
        'duplicate-id',
        'duplicate-target',
        'getter',
        'id-getter',
        'target-getter',
        'owner-getter',
        'prototype',
      ]) {
        f.bridge.MCPTool = class extends NativeTool {
          override async execute(
            ...args: Parameters<InstanceType<typeof NativeTool>['execute']>
          ) {
            const result = await super.execute(...args);
            const row = result.details.structuredContent.extensionPages[0];
            if (variant.endsWith('getter')) {
              let field = 'clickDiagnostic';
              if (variant === 'id-getter') {
                field = 'id';
              } else if (variant === 'target-getter') {
                field = 'targetId';
              } else if (variant === 'owner-getter') {
                field = 'ownership';
              }
              Object.defineProperty(row, field, {
                enumerable: true,
                get() {
                  getterCalls++;
                  return late;
                },
              });
            }
            if (variant === 'prototype') {
              Object.setPrototypeOf(row, {unsafe: true});
            }
            return result;
          }
        };
        await f.control({
          responseTool: 'list_pages',
          response: {
            content: [{type: 'text', text: 'user text'}],
            structuredContent: {
              ...(variant === 'stale' ? {reconnected: true} : {}),
              pages: variant.startsWith('duplicate')
                ? [
                    {
                      id: variant === 'duplicate-id' ? 7 : 8,
                      targetId:
                        variant === 'duplicate-target'
                          ? 'extension-target'
                          : 'other-target',
                      clickDiagnostic: late,
                      ownership: {state: 'self'},
                    },
                  ]
                : [],
              extensionPages: [
                {
                  id: 7,
                  targetId: 'extension-target',
                  ...(variant === 'minimal'
                    ? {}
                    : {
                        ownership: {
                          state: variant === 'foreign' ? 'other' : 'self',
                          ...(variant === 'wrong-owner'
                            ? {ownerSessionId: 'foreign'}
                            : {}),
                        },
                      }),
                  clickDiagnostic:
                    variant === 'forged'
                      ? {...late, privateValue: 'forged'}
                      : late,
                },
              ],
            },
          },
        });
        let args = {};
        if (variant !== 'default') {
          args = {ownership: variant === 'all' ? 'all' : 'mine'};
        }
        const result = await pool.execute(
          'host-root',
          'list_pages',
          args,
          callContext(),
        );
        const rows = result.details.structuredContent;
        const allowed =
          variant === 'safe' || (variant === 'minimal' && !structured);
        assert.deepEqual(
          rows.extensionPages[0].clickDiagnostic,
          allowed ? late : undefined,
        );
        if (variant.startsWith('duplicate')) {
          assert.equal(rows.pages[0].clickDiagnostic, undefined);
        }
        assert.match(text(result.content), /user text/);
        assert.doesNotMatch(text(result.content), /forged/);
      }
      assert.equal(getterCalls, 0);
    } finally {
      await pool.close();
      await f.close();
    }
  });

  test(`click getters and stale results never become evidence structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    let getterCalls = 0;
    try {
      await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      const NativeTool = f.bridge.MCPTool;
      f.bridge.MCPTool = class extends NativeTool {
        override async execute(
          ...args: Parameters<InstanceType<typeof NativeTool>['execute']>
        ) {
          const result = await super.execute(...args);
          Object.defineProperty(
            result.details.structuredContent,
            'clickDiagnostic',
            {
              enumerable: true,
              get() {
                getterCalls++;
                return clickReport;
              },
            },
          );
          return result;
        }
      };
      await f.control({
        responseTool: 'click',
        response: {
          content: [{type: 'text', text: 'user text'}],
          structuredContent: {},
        },
      });
      const rejected = await pool.execute(
        'host-root',
        'click',
        {pageId: 1, uid: 'fresh'},
        callContext(),
      );
      assert.equal(
        rejected.details.structuredContent.clickDiagnostic,
        undefined,
      );
      assert.equal(rejected.content[0].text, 'user text');
      assert.equal(getterCalls, 0);
      f.bridge.MCPTool = NativeTool;
      await f.control({
        responseTool: 'click',
        response: {
          isError: true,
          content: [{type: 'text', text: 'user text'}],
          structuredContent: {reconnected: true, clickDiagnostic: clickReport},
        },
      });
      const stale = await pool.execute(
        'host-root',
        'click',
        {pageId: 1, uid: 'fresh'},
        callContext(),
      );
      assert.deepEqual(stale.details.structuredContent.clickDiagnostic, {
        stage: 'unknown',
        dispatch: 'unknown',
        delivery: 'unknown',
      });
      assert.deepEqual(
        selectClickDiagnostic(stale.details.structuredContent.clickDiagnostic),
        stale.details.structuredContent.clickDiagnostic,
      );
      assert.match(text(stale.content), /user text/);
    } finally {
      await pool.close();
      await f.close();
    }
  });
}

test('all locally generated click boundary stages round-trip through the selector', async () => {
  const f = await fixture();
  const pool = await f.pool();
  const stages = new Set<string>();
  const check = (
    result: {details: {structuredContent: {clickDiagnostic: unknown}}},
    stage: string,
  ) => {
    const diagnostic = result.details.structuredContent.clickDiagnostic;
    const selected = selectClickDiagnostic(diagnostic);
    assert.ok(selected);
    assert.equal(selected.stage, stage);
    assert.deepEqual(selected, diagnostic);
    stages.add(stage);
  };
  try {
    check(
      await pool.execute(
        'host-root',
        'click',
        {pageId: 1, uid: 'fresh'},
        callContext(),
      ),
      'admission',
    );
    check(
      await pool.execute(
        'host-root',
        'click',
        {pageId: 1, uid: 'fresh', browserGeneration: ''},
        callContext(),
      ),
      'validation',
    );
    await pool.execute(
      'host-root',
      'list_pages',
      {ownership: 'mine'},
      callContext(),
    );
    for (const [structuredContent, stage] of [
      [{reconnected: true}, 'unknown'],
      [{errorCode: 'TAB_LIST_REQUIRED'}, 'unknown'],
      [{errorCode: 'BROWSER_CALL_UNCERTAIN'}, 'response'],
    ] as const) {
      await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      await f.control({
        responseTool: 'click',
        response: {
          isError: true,
          content: [{type: 'text', text: 'boundary'}],
          structuredContent,
        },
      });
      check(
        await pool.execute(
          'host-root',
          'click',
          {pageId: 1, uid: 'fresh'},
          callContext(),
        ),
        stage,
      );
    }
    await pool.close();
    check(
      await pool.execute(
        'host-root',
        'click',
        {pageId: 1, uid: 'fresh'},
        callContext(),
      ),
      'availability',
    );
    await f.control({version: {...version, buildKind: 'fixture'}});
    const setupPool = await f.pool();
    try {
      check(
        await setupPool.execute(
          'host-setup',
          'click',
          {pageId: 1, uid: 'fresh'},
          callContext('host-setup'),
        ),
        'setup',
      );
    } finally {
      await setupPool.close();
    }
    assert.deepEqual([...stages].sort(), [
      'admission',
      'availability',
      'response',
      'setup',
      'unknown',
      'validation',
    ]);
  } finally {
    await pool.close();
    await f.close();
  }
});

test('click transport loss publishes only its boundary without replay', async () => {
  const f = await fixture();
  const pool = await f.pool();
  let sends = 0;
  try {
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {ownership: 'mine'},
      callContext(),
    );
    const generation = listed.details.structuredContent.agentBrowser.generation;
    const NativeTool = f.bridge.MCPTool;
    f.bridge.MCPTool = class extends NativeTool {
      override async execute(
        ...args: Parameters<InstanceType<typeof NativeTool>['execute']>
      ) {
        sends++;
        await super.execute(...args);
        await native.disconnectServer(f.connections.at(-1));
        throw new Error('original transport cause');
      }
    };
    const result = await pool.execute(
      'host-root',
      'click',
      {pageId: 1, uid: 'fresh', browserGeneration: generation},
      callContext(),
    );
    assert.equal(sends, 1);
    assert.deepEqual(
      selectClickDiagnostic(result.details.structuredContent.clickDiagnostic),
      result.details.structuredContent.clickDiagnostic,
    );
    assert.equal(
      result.details.structuredContent.errorCode,
      'BROWSER_CALL_UNCERTAIN',
    );
    assert.equal(
      result.details.structuredContent.clickDiagnostic.dispatch,
      'unknown',
    );
    assert.equal(
      result.details.structuredContent.clickDiagnostic.network,
      undefined,
    );
    assert.match(text(result.content), /original transport cause/);
  } finally {
    await pool.close();
    await f.close();
  }
});

for (const structured of [false, true]) {
  test(`unrelated tool text and raw blocks remain unchanged structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    const content = [
      {
        type: 'text',
        text: 'before\n{"navigationDiagnostic":"user value"}\n{"clickDiagnostic":"user value"}\nafter\nNavigation diagnostic for pageId=1 targetId=user-value',
      },
    ];
    try {
      const listed = await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      const generation =
        listed.details.structuredContent.agentBrowser.generation;
      for (const bound of [false, true]) {
        await f.control({
          responseTool: 'evaluate_script',
          response: {
            content,
            structuredContent: {
              result: 'unchanged',
              clickDiagnostic: clickReport,
            },
          },
        });
        const result = await pool.execute(
          'host-root',
          'evaluate_script',
          {
            function: '() => 1',
            pageId: 1,
            ...(bound ? {browserGeneration: generation} : {}),
          },
          callContext(),
        );
        assert.deepEqual(result.content, content);
        assert.deepEqual(result.details.rawContent, content);
        assert.equal(
          result.details.structuredContent.clickDiagnostic,
          undefined,
        );
      }
    } finally {
      await pool.close();
      await f.close();
    }
  });

  test(`early navigation errors preserve literal user diagnostic text structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    const message =
      'original cause\n{"navigationDiagnostic":"user value"}\nafter';
    const expected = {
      operation: 'new_page',
      mode: 'unknown',
      outcome: 'refused',
      stage: 'validation',
      reason: 'invalid-input',
    };
    try {
      await f.control({
        responseTool: 'new_page',
        response: {
          isError: true,
          content: [
            {
              type: 'text',
              text:
                JSON.stringify({navigationDiagnostic: expected}) +
                '\n' +
                message,
            },
          ],
          structuredContent: {
            navigationDiagnostic: expected,
            errorMessage: message,
            diagnostic: {stage: 'validation', message},
          },
        },
      });
      const result = await pool.execute(
        'host-root',
        'new_page',
        {url: 'https://example.test/'},
        callContext(),
      );
      assert.deepEqual(
        result.details.structuredContent.navigationDiagnostic,
        expected,
      );
      assert.equal(
        result.details.structuredContent.diagnostic.message,
        message,
      );
      assert.ok(result.content[0].text.includes(message));
    } finally {
      await pool.close();
      await f.close();
    }
  });

  test(`refused navigation cannot carry request facts structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    try {
      await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      for (const operation of ['new_page', 'navigate_page']) {
        const forged = {
          operation,
          mode: 'url',
          outcome: 'refused',
          stage: 'response',
          reason: 'dns',
          requests: 1,
          netError: 'net::ERR_NAME_NOT_RESOLVED',
        };
        await f.control({
          responseTool: operation,
          response: {
            isError: true,
            content: [{type: 'text', text: 'original cause'}],
            structuredContent: {navigationDiagnostic: forged},
          },
        });
        const result = await pool.execute(
          'host-root',
          operation,
          operation === 'new_page'
            ? {url: 'https://example.test/'}
            : {pageId: 1, type: 'url', url: 'https://example.test/'},
          callContext(),
        );
        assert.equal(
          result.details.structuredContent.navigationDiagnostic,
          undefined,
        );
        assert.match(text(result.content), /original cause/);
        assert.doesNotMatch(text(result), /net::ERR_NAME_NOT_RESOLVED/);
      }
    } finally {
      await pool.close();
      await f.close();
    }
  });
}

for (const structured of [false, true]) {
  test(`navigation evidence preserves current failure and SDK text structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    const expected = {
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
    try {
      const listed = await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      const generation =
        listed.details.structuredContent.agentBrowser.generation;
      for (const bound of [false, true]) {
        await f.control({
          responseTool: 'new_page',
          response: {
            isError: true,
            content: [
              {
                type: 'text',
                text:
                  'TimeoutError: original cause\n' +
                  JSON.stringify({navigationDiagnostic: expected}),
              },
            ],
            structuredContent: {
              createdPage: {id: 7, targetId: 'target-A'},
              diagnostic: {
                stage: 'tool',
                message: 'TimeoutError: original cause',
              },
              navigationDiagnostic: expected,
            },
          },
        });
        const result = await pool.execute(
          'host-root',
          'new_page',
          {
            url: 'https://example.test/',
            ...(bound ? {browserGeneration: generation} : {}),
          },
          callContext(),
        );
        const data = result.details.structuredContent;
        assert.deepEqual(data.navigationDiagnostic, expected);
        assert.deepEqual(data.createdPage, {id: 7, targetId: 'target-A'});
        assert.match(text(result.content), /original cause/);
        assert.equal(
          result.content
            .map(part => (part.type === 'text' ? part.text : ''))
            .join('\n')
            .split(JSON.stringify({navigationDiagnostic: expected})).length,
          2,
        );
      }
      for (const expected of [
        {
          operation: 'navigate_page',
          mode: 'reload',
          outcome: 'http-error',
          stage: 'post-action',
          reason: 'http',
          httpStatus: 404,
        },
        {
          operation: 'navigate_page',
          mode: 'back',
          outcome: 'cleanup-warning',
          stage: 'cleanup',
          reason: 'cleanup-failed',
          cleanupFailed: true,
        },
      ]) {
        await f.control({
          responseTool: 'navigate_page',
          response: {
            content: [
              {
                type: 'text',
                text:
                  'Original success\n{"navigationDiagnostic":"user value"}\n' +
                  JSON.stringify({navigationDiagnostic: expected}),
              },
            ],
            structuredContent: {navigationDiagnostic: expected},
          },
        });
        const result = await pool.execute(
          'host-root',
          'navigate_page',
          {pageId: 1, type: expected.mode},
          callContext(),
        );
        assert.notEqual(result.isError, true);
        assert.deepEqual(
          result.details.structuredContent.navigationDiagnostic,
          expected,
        );
        assert.match(text(result.content), /Original success/);
        assert.equal(
          result.content[0].text,
          'Original success\n{"navigationDiagnostic":"user value"}',
        );
        assert.equal(
          result.details.rawContent[0].text,
          'Original success\n{"navigationDiagnostic":"user value"}',
        );
      }
    } finally {
      await pool.close();
      await f.close();
    }
  });

  test(`real observer terminal unknown failure survives native mine-list structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    const runtime = sourceResponseRuntime();
    const session = new EventEmitter();
    const page = Object.assign(new EventEmitter(), {url: () => 'about:blank'});
    const observation = new runtime.NavigationObservation(
      {
        operation: 'navigate_page',
        mode: 'url',
        ownershipRevision: 'fixture-revision',
      },
      {
        page,
        session,
        frameId: 'main',
        loaderId: 'old',
        disconnectedEvent: 'disconnected',
      },
    );
    try {
      await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      observation.dispatch();
      session.emit('Page.frameStartedNavigating', {
        frameId: 'main',
        loaderId: 'loader',
      });
      session.emit('Network.requestWillBeSent', {
        requestId: 'request',
        loaderId: 'loader',
        frameId: 'main',
        type: 'Document',
      });
      const cause = new Error('Original timeout');
      cause.name = 'TimeoutError';
      const initial = observation.finish({error: {cause}});
      session.emit('Network.loadingFailed', {
        requestId: 'request',
        type: 'Document',
        errorText: 'net::ERR_FAILED',
      });
      const expected = observation.readLate('fixture-revision');
      assert.equal(expected.late.state, 'complete');
      assert.equal(expected.late.failed, true);
      assert.equal(expected.late.netError, undefined);
      assert.equal(expected.late.canceled, undefined);
      assert.equal(initial.reason, 'load-timeout');
      assert.equal(initial.late, undefined);
      await f.control({
        responseTool: 'list_pages',
        response: {
          content: [{type: 'text', text: 'Pages'}],
          structuredContent: {
            pages: [
              {
                id: 1,
                targetId: 'target-A',
                ...(structured ? {ownership: {state: 'self'}} : {}),
                navigationDiagnostic: expected,
              },
            ],
          },
        },
      });
      const result = await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      assert.deepEqual(
        result.details.structuredContent.pages[0].navigationDiagnostic,
        expected,
      );
      assert.doesNotMatch(text(result), /net::ERR_FAILED/);
    } finally {
      observation.dispose();
      await pool.close();
      await f.close();
    }
  });

  test(`navigation rejects getters, text authority and non-mine rows structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    let getterCalls = 0;
    const NativeTool = f.bridge.MCPTool;
    const expected = {
      operation: 'new_page',
      mode: 'url',
      outcome: 'uncertain',
      stage: 'response',
      reason: 'load-timeout',
      late: {state: 'complete', netError: 'net::ERR_NAME_NOT_RESOLVED'},
    };
    try {
      await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      await f.control({
        responseTool: 'list_pages',
        response: {
          content: [
            {
              type: 'text',
              text:
                'Pages\nNavigation diagnostic for pageId=1 targetId=target-A\n' +
                JSON.stringify({navigationDiagnostic: expected}),
            },
          ],
          structuredContent: {
            pages: [
              {
                id: 1,
                targetId: 'target-A',
                ...(structured ? {ownership: {state: 'self'}} : {}),
                navigationDiagnostic: expected,
              },
            ],
          },
        },
      });
      const mine = await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      assert.deepEqual(
        mine.details.structuredContent.pages[0].navigationDiagnostic,
        expected,
      );
      for (const ownership of [
        {state: 'other'},
        {state: 'self', ownerSessionId: 'forged-owner'},
      ]) {
        await f.control({
          responseTool: 'list_pages',
          response: {
            content: [{type: 'text', text: 'Pages'}],
            structuredContent: {
              pages: [
                {
                  id: 1,
                  targetId: 'target-A',
                  ownership,
                  navigationDiagnostic: expected,
                },
              ],
            },
          },
        });
        const rejected = await pool.execute(
          'host-root',
          'list_pages',
          {ownership: 'mine'},
          callContext(),
        );
        assert.equal(
          rejected.details.structuredContent.pages[0].navigationDiagnostic,
          undefined,
        );
      }
      for (const args of [{}, {ownership: 'all'}]) {
        await f.control({
          responseTool: 'list_pages',
          response: {
            content: [
              {
                type: 'text',
                text:
                  'Pages\nNavigation diagnostic for pageId=1 targetId=target-A\n' +
                  JSON.stringify({navigationDiagnostic: expected}),
              },
            ],
            structuredContent: {
              pages: [
                {
                  id: 1,
                  targetId: 'target-A',
                  ...(structured ? {ownership: {state: 'self'}} : {}),
                  navigationDiagnostic: expected,
                },
              ],
            },
          },
        });
        const verified = await pool.execute(
          'host-root',
          'list_pages',
          {ownership: 'mine'},
          callContext(),
        );
        assert.deepEqual(
          verified.details.structuredContent.pages[0].navigationDiagnostic,
          expected,
        );
        assert.match(text(verified.content), /net::ERR_NAME_NOT_RESOLVED/);
        const result = await pool.execute(
          'host-root',
          'list_pages',
          args,
          callContext(),
        );
        assert.equal(
          result.details.structuredContent.pages[0].navigationDiagnostic,
          undefined,
        );
        assert.doesNotMatch(text(result), /SECRET_|net::ERR_NAME_NOT_RESOLVED/);
      }
      await f.control({
        responseTool: 'new_page',
        response: {
          isError: true,
          content: [{type: 'text', text: 'original cause'}],
          structuredContent: {
            reconnected: true,
            diagnostic: {stage: 'tool', message: 'original cause'},
            navigationDiagnostic: {...expected, late: undefined},
          },
        },
      });
      const stale = await pool.execute(
        'host-root',
        'new_page',
        {url: 'https://example.test/'},
        callContext(),
      );
      assert.deepEqual(stale.details.structuredContent.navigationDiagnostic, {
        operation: 'new_page',
        mode: 'unknown',
        outcome: 'uncertain',
        stage: 'connection',
        reason: 'unavailable',
      });
      assert.doesNotMatch(text(stale), /net::ERR_NAME_NOT_RESOLVED/);
      await f.control({
        responseTool: 'new_page',
        response: {
          content: [{type: 'text', text: 'original cause'}],
          structuredContent: {navigationDiagnostic: expected},
        },
      });
      f.bridge.MCPTool = class extends NativeTool {
        override async execute(
          ...args: Parameters<InstanceType<typeof NativeTool>['execute']>
        ) {
          const result = await super.execute(...args);
          Object.defineProperty(
            result.details.structuredContent,
            'navigationDiagnostic',
            {
              enumerable: true,
              get() {
                getterCalls++;
                return 'SECRET_getter';
              },
            },
          );
          return result;
        }
      };
      await f.control({
        responseTool: 'new_page',
        response: {
          content: [
            {
              type: 'text',
              text: 'original cause\n{"navigationDiagnostic":{"secret":"SECRET_text"}}',
            },
          ],
          structuredContent: {},
        },
      });
      const result = await pool.execute(
        'host-root',
        'new_page',
        {url: 'https://example.test/'},
        callContext(),
      );
      assert.equal(
        result.details.structuredContent.navigationDiagnostic,
        undefined,
      );
      assert.equal(
        result.content[0].text,
        'original cause\n{"navigationDiagnostic":{"secret":"SECRET_text"}}',
      );
      assert.equal(
        result.details.rawContent[0].text,
        'original cause\n{"navigationDiagnostic":{"secret":"SECRET_text"}}',
      );
      assert.equal(getterCalls, 0);
      assert.match(text(result.content), /original cause/);
    } finally {
      await pool.close();
      await f.close();
    }
  });
}

test('navigation dispatch loss never replays and publishes no old observations', async () => {
  const f = await fixture();
  const pool = await f.pool();
  try {
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {ownership: 'mine'},
      callContext(),
    );
    const generation = listed.details.structuredContent.agentBrowser.generation;
    const NativeTool = f.bridge.MCPTool;
    let calls = 0;
    f.bridge.MCPTool = class extends NativeTool {
      override async execute(
        ...args: Parameters<InstanceType<typeof NativeTool>['execute']>
      ) {
        calls++;
        await super.execute(...args);
        await native.disconnectServer(f.connections.at(-1));
        throw new Error('original transport cause');
      }
    };
    const result = await pool.execute(
      'host-root',
      'new_page',
      {url: 'https://example.test/', browserGeneration: generation},
      callContext(),
    );
    assert.equal(calls, 1);
    assert.equal(
      result.details.structuredContent.errorCode,
      'BROWSER_CALL_UNCERTAIN',
    );
    assert.equal(
      result.details.structuredContent.navigationDiagnostic.operation,
      'new_page',
    );
    assert.equal(
      result.details.structuredContent.navigationDiagnostic.mode,
      'unknown',
    );
    assert.equal(
      result.details.structuredContent.navigationDiagnostic.requests,
      undefined,
    );
    assert.match(text(result.content), /original transport cause/);
  } finally {
    await pool.close();
    await f.close();
  }
});

for (const structured of [false, true]) {
  test(`pair diagnostics project current evidence without authority structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    const NativeTool = f.bridge.MCPTool;
    let injected: unknown;
    let reportGetter = false;
    let getterCalls = 0;
    try {
      const listed = await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      const generation =
        listed.details.structuredContent.agentBrowser.generation;
      f.bridge.MCPTool = class extends NativeTool {
        override async execute(
          ...args: Parameters<InstanceType<typeof NativeTool>['execute']>
        ) {
          const result = await super.execute(...args);
          if (reportGetter) {
            Object.defineProperty(
              result.details.structuredContent,
              'tabDiagnostic',
              {
                get() {
                  getterCalls++;
                  return 'SECRET_report';
                },
              },
            );
          } else {
            result.details.structuredContent.tabDiagnostic = injected;
          }
          return result;
        }
      };
      const preserved = {
        operation: 'switch',
        status: 'refused',
        stage: 'source',
        reason: 'wrong-source',
        pair: 'preserved',
        dispatch: false,
        expected: {active: 'first', first: 'visible', second: 'hidden'},
        observed: {
          active: 'second',
          stage: 'source',
          atMs: 2,
          tabCount: 2,
          firstPresent: true,
          secondPresent: true,
          focused: false,
          minimized: false,
        },
      };
      const lost = {
        operation: 'switch',
        status: 'uncertain',
        stage: 'dispatch',
        reason: 'unknown',
        pair: 'invalidated',
        dispatch: true,
        chromeCall: 'unknown',
        effect: 'unknown',
      };
      const unavailable = {
        operation: 'switch',
        status: 'refused',
        stage: 'eligibility',
        reason: 'pair-unavailable',
        pair: 'invalidated',
        dispatch: false,
      };
      for (const expected of [preserved, lost, unavailable]) {
        injected = {
          ...expected,
          url: 'https://SECRET_url.test/',
          targetId: 'SECRET_target',
        };
        await f.control({
          responseTool: 'switch_tab',
          response: {
            isError: true,
            content: [{type: 'text', text: 'original cause'}],
            structuredContent: {
              errorCode: 'TAB_PAIR_UNAVAILABLE',
              diagnostic: {stage: 'execution', message: 'original cause'},
            },
          },
        });
        const result = await pool.execute(
          'host-root',
          'switch_tab',
          {fromPageId: 1, pageId: 2, browserGeneration: generation},
          callContext(),
        );
        assert.deepEqual(
          result.details.structuredContent.tabDiagnostic,
          expected,
        );
        assert.ok(
          result.content.some(
            part =>
              part.type === 'text' &&
              part.text.includes(JSON.stringify({tabDiagnostic: expected})),
          ),
        );
        assert.equal(
          result.details.structuredContent.errorCode,
          'TAB_PAIR_UNAVAILABLE',
        );
        assert.equal(
          result.details.structuredContent.agentBrowser.generation,
          generation,
        );
        assert.match(text(result.content), /original cause/);
        assert.doesNotMatch(text(result), /SECRET_/);
      }
      const minimum = {
        operation: 'switch',
        status: 'refused',
        stage: 'source',
        reason: 'wrong-source',
      };
      const trap = {};
      Object.defineProperty(trap, 'active', {
        get() {
          getterCalls++;
          return 'SECRET_getter';
        },
      });
      const getterEvents = [
        {order: 1, state: 'hidden', trusted: true, armed: true},
      ];
      Object.defineProperty(getterEvents, '0', {
        get() {
          getterCalls++;
          return 'SECRET_event';
        },
      });
      const phase = {stage: 'verify', atMs: 0, durationMs: 0};
      const event = {order: 1, state: 'hidden', trusted: true, armed: true};
      const visibility = {
        initial: 'visible',
        expected: 'hidden',
        current: 'hidden',
        armed: true,
        confirmed: true,
        count: 1,
        events: [event],
        truncated: false,
      };
      const nested = {
        checks: {first: {live: {value: true, stage: 'liveness', atMs: 0}}},
        navigation: {second: {state: 'started', atMs: 0, limitMs: 0}},
        visibility: {first: visibility},
        bridge: {
          stage: 'activate',
          method: 'activate',
          chromeCall: true,
          effect: 'unknown',
          events: [
            {
              scope: 'pair',
              type: 'activated',
              side: 'second',
              order: 1,
              afterDispatch: true,
            },
          ],
          eventsTruncated: false,
        },
        cleanup: {count: 1, errors: [{kind: 'bridge', type: 'type', count: 1}]},
        remaining: {pages: 2, markers: 0},
        phases: [phase],
        elapsedMs: 2147483647,
        limitMs: 0,
        truncated: false,
      };
      const maximum = {
        phases: Array(32).fill(phase),
        visibility: {
          first: {
            ...visibility,
            count: 255,
            receiptOrder: 255,
            events: Array.from({length: 16}, (_, index) => ({
              ...event,
              order: index + 1,
            })),
            truncated: true,
          },
        },
        cleanup: {
          count: 255,
          errors: Array(30).fill({kind: 'bridge', type: 'type', count: 255}),
        },
        truncated: true,
      };
      for (const [extra, expected] of [
        [nested, {...minimum, ...nested}],
        [maximum, {...minimum, ...maximum}],
        [{observed: trap}, minimum],
        [
          {elapsedMs: -1, limitMs: Infinity, phases: Array(33).fill(phase)},
          minimum,
        ],
        [
          {
            observed: {active: 'first', stage: 'verify', atMs: 0.5},
            remaining: {pages: 3, markers: 0},
          },
          minimum,
        ],
        [
          {visibility: {first: {...visibility, events: Array(17).fill(event)}}},
          {...minimum, visibility: {}},
        ],
        [{bridge: {stage: 'https://SECRET_stage.test/'}}, minimum],
        [
          {visibility: {first: {...visibility, events: getterEvents}}},
          {...minimum, visibility: {}},
        ],
        [
          {
            bridge: {
              stage: 'activate',
              events: Array(17).fill({
                scope: 'pair',
                type: 'activated',
                side: 'first',
                order: 1,
                afterDispatch: true,
              }),
            },
          },
          {...minimum, bridge: {stage: 'activate'}},
        ],
        [
          {
            bridge: {
              stage: 'verify',
              method: 'verify',
              chromeCall: true,
              effect: true,
            },
          },
          minimum,
        ],
        [
          {
            cleanup: {
              count: 1,
              errors: Array(31).fill({kind: 'bridge', type: 'type', count: 1}),
            },
          },
          minimum,
        ],
        [
          {elapsedMs: NaN, limitMs: 2147483648, dispatch: 'SECRET_fact'},
          minimum,
        ],
        [{cleanup: {count: 256, errors: []}}, minimum],
      ]) {
        injected = {...minimum, ...extra};
        const result = await pool.execute(
          'host-root',
          'switch_tab',
          {fromPageId: 1, pageId: 2, browserGeneration: generation},
          callContext(),
        );
        assert.deepEqual(
          result.details.structuredContent.tabDiagnostic,
          expected,
        );
        assert.doesNotMatch(text(result), /SECRET_/);
        assert.equal(getterCalls, 0);
      }
      for (const invalid of [
        {...minimum, status: 'success'},
        {...minimum, stage: 'SECRET_stage'},
        {...minimum, operation: 'open'},
        Object.create(minimum),
        Object.defineProperty({...minimum}, 'reason', {
          get() {
            getterCalls++;
            return 'SECRET_reason';
          },
        }),
      ]) {
        injected = invalid;
        const result = await pool.execute(
          'host-root',
          'switch_tab',
          {fromPageId: 1, pageId: 2, browserGeneration: generation},
          callContext(),
        );
        assert.equal(result.details.structuredContent.tabDiagnostic, undefined);
        assert.doesNotMatch(text(result), /SECRET_/);
        assert.equal(getterCalls, 0);
      }
      reportGetter = true;
      const getterResult = await pool.execute(
        'host-root',
        'switch_tab',
        {fromPageId: 1, pageId: 2, browserGeneration: generation},
        callContext(),
      );
      assert.equal(
        getterResult.details.structuredContent.tabDiagnostic,
        undefined,
      );
      assert.equal(getterCalls, 0);
      assert.doesNotMatch(text(getterResult), /SECRET_/);
      reportGetter = false;
      injected = undefined;
      await f.control({
        responseTool: 'switch_tab',
        response: {
          isError: true,
          content: [
            {type: 'text', text: JSON.stringify({tabDiagnostic: preserved})},
          ],
          structuredContent: {
            diagnostic: {stage: 'execution', message: 'plain failure'},
          },
        },
      });
      const textOnly = await pool.execute(
        'host-root',
        'switch_tab',
        {fromPageId: 1, pageId: 2, browserGeneration: generation},
        callContext(),
      );
      assert.equal(textOnly.details.structuredContent.tabDiagnostic, undefined);
      assert.doesNotMatch(text(textOnly.content), /preserved|wrong-source/);
      injected = preserved;
      await f.control({
        responseTool: 'click',
        response: {
          isError: true,
          content: [{type: 'text', text: 'plain failure'}],
          structuredContent: {
            diagnostic: {stage: 'execution', message: 'plain failure'},
          },
        },
      });
      const wrongTool = await pool.execute(
        'host-root',
        'click',
        {pageId: 1, uid: 'fixture', browserGeneration: generation},
        callContext(),
      );
      assert.equal(
        wrongTool.details.structuredContent.tabDiagnostic,
        undefined,
      );
      injected = preserved;
      await f.control({
        responseTool: 'switch_tab',
        response: {
          isError: true,
          content: [
            {type: 'text', text: JSON.stringify({tabDiagnostic: preserved})},
          ],
          structuredContent: {
            diagnostic: {stage: 'execution', message: 'plain failure'},
            reconnected: true,
          },
        },
      });
      const reconnect = await pool.execute(
        'host-root',
        'switch_tab',
        {fromPageId: 1, pageId: 2, browserGeneration: generation},
        callContext(),
      );
      assert.deepEqual(reconnect.details.structuredContent.tabDiagnostic, {
        operation: 'switch',
        status: 'uncertain',
        stage: 'connection',
        reason: 'connection-failed',
      });
      const stale = await pool.execute(
        'host-root',
        'switch_tab',
        {fromPageId: 1, pageId: 2, browserGeneration: 'SECRET_old'},
        callContext(),
      );
      assert.deepEqual(stale.details.structuredContent.tabDiagnostic, {
        operation: 'switch',
        status: 'refused',
        stage: 'admission',
        reason: 'admission-denied',
      });
      assert.doesNotMatch(text(stale), /SECRET_/);
      const controller = new AbortController();
      controller.abort(new Error('cancelled'));
      await assert.rejects(
        pool.execute(
          'host-root',
          'switch_tab',
          {fromPageId: 1, pageId: 2, browserGeneration: generation},
          callContext('host-root', controller.signal),
        ),
        /cancelled/,
      );
      assert.equal(getterCalls, 0);
      f.bridge.MCPTool = NativeTool;
      await f.control({
        responseTool: 'switch_tab',
        response: undefined,
        dieAfterEffect: 'switch_tab',
      });
      const dead = await pool.execute(
        'host-root',
        'switch_tab',
        {fromPageId: 1, pageId: 2, browserGeneration: generation},
        callContext(),
      );
      assert.deepEqual(dead.details.structuredContent.tabDiagnostic, {
        operation: 'switch',
        status: 'uncertain',
        stage: 'connection',
        reason: 'connection-failed',
      });
      assert.notEqual(
        dead.details.structuredContent.agentBrowser.generation,
        generation,
      );
      await f.control({dieAfterEffect: undefined});
      const fresh = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      assert.notEqual(
        fresh.details.structuredContent.agentBrowser.generation,
        generation,
      );
      const replaced = await pool.execute(
        'host-root',
        'switch_tab',
        {fromPageId: 1, pageId: 2, browserGeneration: generation},
        callContext(),
      );
      assert.equal(
        replaced.details.structuredContent.errorCode,
        'BROWSER_GENERATION_MISMATCH',
      );
      assert.deepEqual(replaced.details.structuredContent.tabDiagnostic, {
        operation: 'switch',
        status: 'refused',
        stage: 'admission',
        reason: 'admission-denied',
      });
    } finally {
      await pool.close();
      await f.close();
    }
  });

  test(`pair local boundaries and transport loss never invent browser facts structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    try {
      await f.control({bootstrapFailure: 'SESSION_IN_USE'});
      const setup = await pool.execute(
        'setup-host',
        'open_tab_pair',
        {
          firstUrl: 'https://example.test/a',
          secondUrl: 'https://example.test/b',
        },
        callContext('setup-host'),
      );
      assert.deepEqual(setup.details.structuredContent.tabDiagnostic, {
        operation: 'open',
        status: 'refused',
        stage: 'setup',
        reason: 'unavailable',
      });
      assert.equal(setup.details.structuredContent.errorCode, 'SESSION_IN_USE');
      await f.control({bootstrapFailure: undefined});
      const denied = await pool.execute(
        'host-root',
        'switch_tab',
        {fromPageId: 1, pageId: 2},
        callContext(),
      );
      assert.deepEqual(denied.details.structuredContent.tabDiagnostic, {
        operation: 'switch',
        status: 'refused',
        stage: 'admission',
        reason: 'admission-denied',
      });
      const invalid = await pool.execute(
        'host-root',
        'open_tab_pair',
        {firstUrl: 7},
        callContext(),
      );
      assert.deepEqual(invalid.details.structuredContent.tabDiagnostic, {
        operation: 'open',
        status: 'refused',
        stage: 'validation',
        reason: 'invalid-arguments',
      });
      const listed = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      const generation =
        listed.details.structuredContent.agentBrowser.generation;
      for (const tool of ['open_tab_pair', 'switch_tab']) {
        const receipt =
          tool === 'open_tab_pair'
            ? {
                tabPair: {
                  first: {id: 1, targetId: 'a'},
                  second: {id: 2, targetId: 'b'},
                  activePageId: 1,
                },
              }
            : {
                tabSwitch: {
                  fromPageId: 1,
                  activePageId: 2,
                  visibility: 'confirmed',
                },
              };
        await f.control({
          responseTool: tool,
          response: {
            content: [{type: 'text', text: JSON.stringify(receipt)}],
            structuredContent: {
              ...receipt,
              tabDiagnostic: {
                status: 'success',
                url: 'https://SECRET_example.test/',
              },
            },
          },
        });
        const success = await pool.execute(
          'host-root',
          tool,
          tool === 'open_tab_pair'
            ? {
                firstUrl: 'https://example.test/a',
                secondUrl: 'https://example.test/b',
                browserGeneration: generation,
              }
            : {fromPageId: 1, pageId: 2, browserGeneration: generation},
          callContext(),
        );
        assert.equal(success.isError, undefined);
        assert.equal(
          success.details.structuredContent.tabDiagnostic,
          undefined,
        );
        assert.doesNotMatch(text(success), /SECRET_/);
        assert.deepEqual(
          success.details.structuredContent[
            tool === 'open_tab_pair' ? 'tabPair' : 'tabSwitch'
          ],
          receipt[tool === 'open_tab_pair' ? 'tabPair' : 'tabSwitch'],
        );
      }
      await f.control({response: undefined});
      const NativeTool = f.bridge.MCPTool;
      f.bridge.MCPTool = class extends NativeTool {
        override async execute(
          ...args: Parameters<InstanceType<typeof NativeTool>['execute']>
        ) {
          await super.execute(...args);
          throw new Error('response lost');
        }
      };
      for (const tool of ['open_tab_pair', 'switch_tab']) {
        const result = await pool.execute(
          'host-root',
          tool,
          tool === 'open_tab_pair'
            ? {
                firstUrl: 'https://example.test/a',
                secondUrl: 'https://example.test/b',
                browserGeneration: generation,
              }
            : {fromPageId: 1, pageId: 2, browserGeneration: generation},
          callContext(),
        );
        const expected = {
          operation: tool === 'open_tab_pair' ? 'open' : 'switch',
          status: 'uncertain',
          stage: 'execution',
          reason: 'unknown',
        };
        assert.deepEqual(
          result.details.structuredContent.tabDiagnostic,
          expected,
        );
        assert.ok(
          result.content.some(
            part =>
              part.type === 'text' &&
              part.text.includes(JSON.stringify({tabDiagnostic: expected})),
          ),
        );
        assert.equal(
          result.details.structuredContent.errorCode,
          'BROWSER_CALL_UNCERTAIN',
        );
        assert.equal(
          (await f.trace()).filter(c => c.params?.name === tool).length,
          2,
        );
      }
      await pool.close();
      const closed = await pool.execute(
        'host-root',
        'open_tab_pair',
        {},
        callContext(),
      );
      assert.deepEqual(closed.details.structuredContent.tabDiagnostic, {
        operation: 'open',
        status: 'refused',
        stage: 'availability',
        reason: 'unavailable',
      });
    } finally {
      await pool.close();
      await f.close();
    }
  });
}

for (const structured of [false, true]) {
  test(`pair success drops diagnostic getter and SDK decoy but preserves raw fences structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    const NativeTool = f.bridge.MCPTool;
    let getterCalls = 0;
    try {
      const listed = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      const generation =
        listed.details.structuredContent.agentBrowser.generation;
      f.bridge.MCPTool = class extends NativeTool {
        override async execute(
          ...args: Parameters<InstanceType<typeof NativeTool>['execute']>
        ) {
          const result = await super.execute(...args);
          Object.defineProperty(
            result.details.structuredContent,
            'tabDiagnostic',
            {
              get() {
                getterCalls++;
                throw new Error('SECRET_getter');
              },
            },
          );
          return result;
        }
      };
      const image = {type: 'image', data: 'aGVsbG8=', mimeType: 'image/png'};
      const rawFence = '```json\n{"tabDiagnostic":{"status":"success"}}\n```';
      const raw = [
        {type: 'text', text: 'Receipt'},
        image,
        {type: 'text', text: rawFence},
      ];
      for (const tool of ['open_tab_pair', 'switch_tab']) {
        const receipt =
          tool === 'open_tab_pair'
            ? {
                tabPair: {
                  first: {id: 1, targetId: 'a'},
                  second: {id: 2, targetId: 'b'},
                  activePageId: 1,
                },
              }
            : {
                tabSwitch: {
                  fromPageId: 1,
                  activePageId: 2,
                  visibility: 'confirmed',
                },
              };
        await f.control({
          responseTool: tool,
          response: {
            content: raw,
            structuredContent: {
              ...receipt,
              tabDiagnostic: {
                status: 'success',
                url: 'https://SECRET_tail.test/',
              },
            },
            _meta: {fixture: 'retained'},
          },
        });
        const result = await pool.execute(
          'host-root',
          tool,
          tool === 'open_tab_pair'
            ? {
                firstUrl: 'https://example.test/a',
                secondUrl: 'https://example.test/b',
                browserGeneration: generation,
              }
            : {fromPageId: 1, pageId: 2, browserGeneration: generation},
          callContext(),
        );
        assert.equal(result.isError, undefined);
        assert.equal(result.details.structuredContent.tabDiagnostic, undefined);
        assert.equal(getterCalls, 0);
        assert.doesNotMatch(text(result), /SECRET_/);
        assert.deepEqual(result.content, raw);
        assert.deepEqual(result.details.rawContent, raw);
        assert.deepEqual(result.details.mcpMeta, {fixture: 'retained'});
        assert.deepEqual(
          result.details.structuredContent[
            tool === 'open_tab_pair' ? 'tabPair' : 'tabSwitch'
          ],
          receipt[tool === 'open_tab_pair' ? 'tabPair' : 'tabSwitch'],
        );
        assert.equal(
          result.details.structuredContent.agentBrowser.generation,
          generation,
        );
        assert.equal(
          (await f.trace()).filter(call => call.params?.name === tool).length,
          1,
        );
      }
    } finally {
      await pool.close();
      await f.close();
    }
  });
}

test('source tab_session rejects manual requests including false before session access without echoing credentials', async () => {
  const runtime = sourceResponseRuntime();
  let calls = 0;
  const context = {
    captureTabListAdmission() {},
    taskQueue: new runtime.TaskRunner().createQueue(),
    getTabSessionInfo: async () => {
      calls++;
      return {sessionId: 'unchanged'};
    },
    bootstrapTabSession: async () => {
      calls++;
      return {sessionId: 'changed', status: 'created'};
    },
  };
  const args = {categoryNavigation: true, experimentalStructuredContent: true};
  const handler = new runtime.ToolHandler(
    runtime.tabSession(args),
    {resolved: args},
    async () => context,
    () => {},
  );
  for (const params of [
    {action: 'info', includeResumeToken: false},
    {action: 'info', includeResumeToken: true},
    {action: 'resume', resumeToken: 'REJECTED_MANUAL_SECRET'},
    {action: 'info', resumeToken: 'REJECTED_MANUAL_SECRET'},
    {
      action: 'bootstrap',
      client: 'omp',
      conversationId: 'fixture',
      includeResumeToken: false,
    },
    {action: 'bootstrap', client: 'other', conversationId: 'fixture'},
  ]) {
    const result = await handler.handle(params);
    assert.equal(result.isError, true);
    assert.doesNotMatch(text(result), /REJECTED_MANUAL_SECRET/);
    assert.equal(calls, 0);
  }
  const info = await handler.handle({action: 'info'});
  assert.equal(info.isError, undefined);
  assert.equal(calls, 1);
  assert.equal(info.structuredContent.message, '{"sessionId":"unchanged"}');
});

test('source OMP restart restores the exact owner while independent conversations and pending transfers remain protected', async () => {
  const f = await fixture();
  const {OwnershipStore, TabSession, TabRegistry} = sourceOwnershipRuntime();
  const root = path.join(f.root, 'private-recovery');
  const stateDir = path.join(f.root, 'client-sessions');
  const store = new OwnershipStore(root);
  const owner = new TabSession(store, stateDir);
  const peer = new TabSession(new OwnershipStore(root), stateDir);
  const restored = new TabSession(new OwnershipStore(root), stateDir);
  const registry = new TabRegistry(store, owner);
  const peerRegistry = new TabRegistry(new OwnershipStore(root), peer);
  const restoredRegistry = new TabRegistry(new OwnershipStore(root), restored);
  const tab = {browserId: 'browser', targetId: 'original-target'};
  const peerTab = {browserId: 'browser', targetId: 'peer-target'};
  try {
    const original = await owner.bootstrap('omp', 'host-root');
    const other = await peer.bootstrap('omp', 'host-task');
    assert.notEqual(original.sessionId, other.sessionId);
    await registry.registerCreated(tab);
    await peerRegistry.registerCreated(peerTab);
    const saved = await loadState({
      client: 'omp',
      conversationId: 'host-root',
      stateDir,
    });
    assert.ok(saved.record);
    const bytes = await readFile(saved.path);
    const info = await owner.info();
    assert.deepEqual(info, {sessionId: original.sessionId});
    assert.equal(text(info).includes(saved.record.resumeToken), false);
    const offered = await registry.manage(tab, {action: 'offer'});
    assert.equal(typeof offered.transferToken, 'string');
    await assert.rejects(restored.bootstrap('omp', 'host-root'), {
      code: 'SESSION_IN_USE',
    });
    let effects = 0;
    await assert.rejects(
      peerRegistry.withOwnedTab(tab, async () => {
        effects++;
      }),
      {code: 'TAB_OWNED_BY_OTHER'},
    );
    assert.equal(effects, 0);
    await registry.close();
    await owner.close();
    assert.deepEqual(await restored.bootstrap('omp', 'host-root'), {
      status: 'resumed',
      sessionId: original.sessionId,
    });
    assert.deepEqual(await restoredRegistry.getOwnership(tab), {
      state: 'owned',
      sessionId: original.sessionId,
    });
    assert.deepEqual(await peerRegistry.getOwnership(peerTab), {
      state: 'owned',
      sessionId: other.sessionId,
    });
    assert.deepEqual(await readFile(saved.path), bytes);
    await assert.rejects(
      restoredRegistry.withOwnedNetworkRequest(tab, async () => {
        effects++;
      }),
      {code: 'OWNERSHIP_BUSY'},
    );
    assert.equal(effects, 0);
    await peerRegistry.manage(tab, {
      action: 'accept',
      transferToken: offered.transferToken,
    });
    await assert.rejects(
      restoredRegistry.withOwnedTab(tab, async () => {
        effects++;
      }),
      {code: 'TAB_OWNED_BY_OTHER'},
    );
    await assert.rejects(
      peerRegistry.manage(tab, {
        action: 'accept',
        transferToken: offered.transferToken,
      }),
      {code: 'TRANSFER_INVALID'},
    );
    assert.equal(effects, 0);
  } finally {
    await Promise.all([
      registry.close(),
      peerRegistry.close(),
      restoredRegistry.close(),
    ]);
    await Promise.all([owner.close(), peer.close(), restored.close()]);
    await f.close();
  }
});

for (const structured of [false, true]) {
  test(`source pair commands validate before effects and return receipts structured=${structured}`, async () => {
    const runtime = sourceResponseRuntime();
    assert.equal(typeof runtime.openTabPair, 'function');
    assert.equal(typeof runtime.switchTab, 'function');
    let calls = 0;
    let listed = true;
    const signal = new AbortController().signal;
    const tabPair = {
      first: {id: 1, targetId: 'a'},
      second: {id: 2, targetId: 'b'},
      activePageId: 1,
    };
    const tabSwitch = {fromPageId: 1, activePageId: 2, visibility: 'confirmed'};
    const config = {
      resolved: {
        categoryNavigation: true,
        pageIdRouting: true,
        javascriptEvaluation: true,
        bringPagesToFront: false,
        channel: 'beta',
        experimentalStructuredContent: structured,
      },
    };
    const context = {
      captureTabListAdmission: () => listed,
      assertTabListCurrent: () => {
        if (!listed) {
          throw runtime.markToolError(
            new Error('TAB_LIST_REQUIRED'),
            'TAB_LIST_REQUIRED',
          );
        }
      },
      taskQueue: new runtime.TaskRunner().createQueue(),
      ensureBrowser: async () => ({process: () => true}),
      consumeReconnectNotice: () => false,
      getDevToolsData() {},
      getSelectedMcpPageUrl() {},
      getNetworkConditions() {},
      getCpuThrottlingRate: () => 1,
      openTabPair: async (input: unknown, received: AbortSignal) => {
        assert.deepEqual(input, {
          firstUrl: 'https://example.test/a',
          secondUrl: 'https://example.test/a',
        });
        assert.equal(received, signal);
        calls++;
        return tabPair;
      },
      switchTab: async (input: unknown, received: AbortSignal) => {
        assert.deepEqual(input, {fromPageId: 1, pageId: 2});
        assert.equal(received, signal);
        calls++;
        return tabSwitch;
      },
    };
    const handler = (
      factory: (args: unknown) => unknown,
      args = config.resolved,
    ) =>
      new runtime.ToolHandler(
        factory(args),
        {resolved: args},
        async () => context,
        () => {},
      );
    const open = handler(runtime.openTabPair);
    for (const secondUrl of [
      'bad',
      'https://u:p@example.test/',
      'javascript:alert(1)',
      'file:///tmp/a',
    ]) {
      assert.equal(
        (
          await open.handle(
            {firstUrl: 'https://example.test/a', secondUrl},
            {signal},
          )
        ).isError,
        true,
      );
    }
    const change = handler(runtime.switchTab);
    for (const params of [
      {fromPageId: 1, pageId: 1},
      {fromPageId: 1, pageId: 1.5},
      {fromPageId: 0, pageId: 2},
      {fromPageId: 1, pageId: Number.MAX_SAFE_INTEGER + 1},
      {pageId: 2},
      {fromPageId: '1', pageId: 2},
    ]) {
      assert.equal((await change.handle(params, {signal})).isError, true);
    }
    assert.equal(calls, 0);
    for (const disabled of [
      {categoryNavigation: false},
      {pageIdRouting: false},
      {javascriptEvaluation: false},
    ]) {
      const args = {...config.resolved, ...disabled};
      for (const factory of [runtime.openTabPair, runtime.switchTab]) {
        const disabledHandler = handler(factory, args);
        assert.equal(disabledHandler.disabled, true);
        const params =
          factory === runtime.openTabPair
            ? {
                firstUrl: 'https://example.test/a',
                secondUrl: 'https://example.test/a',
              }
            : {fromPageId: 1, pageId: 2};
        assert.equal(
          (await disabledHandler.handle(params, {signal})).isError,
          true,
        );
      }
    }
    assert.equal(calls, 0);
    const opened = await open.handle(
      {firstUrl: 'https://example.test/a', secondUrl: 'https://example.test/a'},
      {signal},
    );
    assert.equal(opened.isError, undefined);
    assert.match(text(opened.content), /tabPair/);
    if (structured) {
      assert.deepEqual(opened.structuredContent.tabPair, tabPair);
    }
    const switched = await change.handle({fromPageId: 1, pageId: 2}, {signal});
    assert.equal(switched.isError, undefined);
    assert.match(text(switched.content), /confirmed/);
    if (structured) {
      assert.deepEqual(switched.structuredContent.tabSwitch, tabSwitch);
      assert.equal(switched.structuredContent.createdPage, undefined);
    }
    const primary = new Error('visibility confirmation timed out');
    const uncertain = new runtime.TabOperationError(
      'Tab switch uncertain; do not retry.',
      {
        cause: primary,
        survivingPageIds: [1, 2],
        unresolvedMarkers: 0,
        cleanupErrors: [new Error('SECRET_cleanup')],
      },
    );
    context.switchTab = async () => {
      calls++;
      throw uncertain;
    };
    const failed = await change.handle({fromPageId: 1, pageId: 2}, {signal});
    assert.equal(failed.isError, true);
    assert.deepEqual(failed.structuredContent.tabOperation, {
      status: 'uncertain',
      survivingPageIds: [1, 2],
      unresolvedMarkers: 0,
    });
    assert.match(text(failed.content), /uncertain/);
    assert.match(text(failed), /visibility confirmation timed out/);
    assert.doesNotMatch(text(failed), /SECRET_cleanup|targetId|createdPage/);
    const response = new runtime.McpResponse(config);
    response.setError(uncertain);
    assert.equal(response.error.cause, uncertain);
    assert.equal(uncertain.cause, primary);
    const forged = new runtime.McpResponse(config);
    forged.setError(
      Object.assign(new Error('ordinary'), {
        tabOperation: uncertain.tabOperation,
      }),
    );
    assert.equal(forged.tabOperation, undefined);
    const openFailure = new runtime.TabOperationError(
      'Pair opening uncertain.',
      {
        cause: primary,
        stage: 'navigate-second',
        survivingPageIds: [1],
        unresolvedMarkers: 1,
        cleanupErrors: [new Error('SECRET_cleanup')],
      },
    );
    context.openTabPair = async () => {
      calls++;
      throw openFailure;
    };
    const failedOpen = await open.handle(
      {firstUrl: 'https://example.test/a', secondUrl: 'https://example.test/a'},
      {signal},
    );
    assert.equal(failedOpen.isError, true);
    assert.deepEqual(failedOpen.structuredContent.tabOperation, {
      status: 'uncertain',
      stage: 'navigate-second',
      survivingPageIds: [1],
      unresolvedMarkers: 1,
    });
    assert.ok(
      failedOpen.content.some(
        part =>
          part.type === 'text' &&
          part.text.includes('"stage":"navigate-second"'),
      ),
    );
    assert.doesNotMatch(text(failedOpen), /SECRET_cleanup/);
    listed = false;
    assert.equal(
      (await change.handle({fromPageId: 1, pageId: 2}, {signal}))
        .structuredContent.errorCode,
      'TAB_LIST_REQUIRED',
    );
    assert.equal(calls, 4);
  });
}

test('source pair second-lock timeout releases the first guard and partial registration never rolls back an owned target', async () => {
  const f = await fixture();
  const {OwnershipStore, TabSession, TabRegistry, TabOwnershipContext} =
    sourceOwnershipRuntime();
  const root = path.join(f.root, 'bounded-pair-store');
  class ShortStore extends OwnershipStore {
    readonly locks = new FileLocks(root, {
      waitTimeoutMs: 35,
      pollIntervalMs: 1,
    });

    constructor() {
      super(root);
    }
  }
  const store = new ShortStore();
  const session = new TabSession(store);
  const registry = new TabRegistry(store, session);
  const adapter = new TabOwnershipContext(session, registry, 'browser');
  try {
    await adapter.registerCreated('a', async () => {});
    await adapter.registerCreated('b', async () => {});
    const contender = new FileLocks(root);
    let effects = 0;
    await contender.withLock('tab:["browser","b"]', async () => {
      const start = performance.now();
      await assert.rejects(
        adapter.withOwnedPair('b', 'a', async () => {
          effects++;
        }),
        {code: 'OWNERSHIP_BUSY'},
      );
      assert.ok(performance.now() - start < 1000);
      const lease = await contender.tryAcquire('tab:["browser","a"]');
      assert.ok(lease);
      await lease.release();
    });
    const write = store.writeTab.bind(store);
    store.writeTab = async (record: Parameters<typeof write>[0]) => {
      await write(record);
      throw new Error('failure after commit');
    };
    await assert.rejects(
      adapter.registerCreated('partial', async () => {
        effects++;
      }),
      /partial/,
    );
    assert.equal(effects, 0);
    assert.equal((await adapter.getOwnership('partial')).state, 'owned');
  } finally {
    await registry.close();
    await session.close();
    await f.close();
  }
});

test('source opposing pairs paused after the first real lease complete without lock inversion', async () => {
  const f = await fixture();
  const {OwnershipStore, TabSession, TabRegistry, TabOwnershipContext} =
    sourceOwnershipRuntime();
  const root = path.join(f.root, 'opposing-pair-store');
  const store = new OwnershipStore(root);
  const session = new TabSession(store);
  const registry = new TabRegistry(store, session);
  const adapter = new TabOwnershipContext(session, registry, 'browser');
  const locks = new FileLocks(root);
  try {
    await adapter.registerCreated('a', async () => {});
    await adapter.registerCreated('b', async () => {});
    await assertOpposingPairLockOrder(adapter, store.locks, locks);
  } finally {
    await registry.close();
    await session.close();
    await f.close();
  }
});

test('source opposing pairs serialize and recheck ownership after waiting for the second guard', async () => {
  const f = await fixture();
  const {OwnershipStore, TabSession, TabRegistry, TabOwnershipContext} =
    sourceOwnershipRuntime();
  const root = path.join(f.root, 'pair-store');
  const store = new OwnershipStore(root);
  const session = new TabSession(store);
  const registry = new TabRegistry(store, session);
  const adapter = new TabOwnershipContext(session, registry, 'browser');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let first: Promise<unknown> | undefined;
  let second: Promise<unknown> | undefined;
  try {
    await adapter.registerCreated('a', async () => {});
    await adapter.registerCreated('b', async () => {});
    first = adapter.withOwnedPair('b', 'a', async () => {
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    let effects = 0;
    second = adapter.withOwnedPair('a', 'b', async () => {
      effects++;
    });
    await adapter.sessionInfo(false);
    assert.equal(effects, 0);
    release.resolve();
    await Promise.all([first, second]);
    assert.equal(effects, 1);
    const key = {browserId: 'browser', targetId: 'b'};
    const old = await store.readTab(key);
    const contender = new FileLocks(root, {
      waitTimeoutMs: 25,
      pollIntervalMs: 1,
    });
    const {waiting} = await contender.withLock(
      'tab:["browser","b"]',
      async () => {
        const blocked = Promise.withResolvers<boolean>();
        const tryAcquire = store.locks.tryAcquire;
        store.locks.tryAcquire = async (key: string) => {
          const lease = await tryAcquire.call(store.locks, key);
          if (key === 'tab:["browser","b"]' && !lease) {
            // Сигнал приходит только после реальной неудачной попытки взять B.
            blocked.resolve(true);
          }
          return lease;
        };
        try {
          const waiting = adapter.withOwnedPair('a', 'b', async () => {
            effects++;
          });
          second = waiting;
          // Раннее завершение тоже будит ожидание и сразу обрабатывает отказ.
          void waiting.then(
            () => blocked.resolve(false),
            () => blocked.resolve(false),
          );
          assert.equal(
            await blocked.promise,
            true,
            'pair settled before waiting for the second guard',
          );
          const lease = await contender.tryAcquire('tab:["browser","a"]');
          try {
            assert.equal(lease, undefined, 'pair did not retain first guard');
          } finally {
            await lease?.release();
          }
          await store.writeTab({...old, ownerSessionId: 'other-session'});
          return {waiting};
        } finally {
          store.locks.tryAcquire = tryAcquire;
        }
      },
    );
    // Освобождение B должно предшествовать ожиданию точного отказа пары.
    await assert.rejects(waiting, {code: 'TAB_OWNED_BY_OTHER'});
    assert.equal(effects, 1);
    for (const key of ['tab:["browser","a"]', 'tab:["browser","b"]']) {
      const lease = await contender.tryAcquire(key);
      try {
        assert.ok(lease);
      } finally {
        await lease?.release();
      }
    }
  } finally {
    release.resolve();
    await Promise.allSettled([first, second]);
    await registry.close();
    await session.close();
    await f.close();
  }
});

test('source pair guards preserve registration revisions and exclude invalid second targets', async () => {
  const f = await fixture();
  const {OwnershipStore, TabSession, TabRegistry, TabOwnershipContext} =
    sourceOwnershipRuntime();
  const store = new OwnershipStore(path.join(f.root, 'ownership'));
  const session = new TabSession(store);
  const registry = new TabRegistry(store, session);
  const adapter = new TabOwnershipContext(session, registry, 'browser');
  const otherSession = new TabSession(store);
  const otherRegistry = new TabRegistry(store, otherSession);
  try {
    const aRev = await adapter.registerCreated('a', async () => {});
    const bRev = await adapter.registerCreated('b', async () => {});
    assert.equal(typeof aRev, 'string');
    assert.equal(
      aRev,
      (await store.readTab({browserId: 'browser', targetId: 'a'})).revision,
    );
    assert.equal(
      await adapter.withOwnedPair(
        'b',
        'a',
        async (revisions: readonly [string, string]) => {
          assert.deepEqual(revisions, [bRev, aRev]);
          await adapter.withOwnedNetworkRequest('a', async () => {});
          await adapter.withOwnedNetworkRequest('b', async () => {});
          return 42;
        },
      ),
      42,
    );
    let effects = 0;
    const effect = async () => {
      effects++;
    };
    await assert.rejects(adapter.withOwnedPair('a', 'a', effect));
    await assert.rejects(adapter.withOwnedPair('a', 'missing', effect), {
      code: 'TAB_UNOWNED',
    });
    for (const target of ['a', 'b']) {
      await adapter.manage(target, {action: 'offer'});
      await assert.rejects(adapter.withOwnedPair('a', 'b', effect), {
        code: 'OWNERSHIP_BUSY',
      });
      await adapter.manage(target, {action: 'cancel'});
    }
    const currentARev = (
      await store.readTab({browserId: 'browser', targetId: 'a'})
    ).revision;
    assert.notEqual(currentARev, aRev);
    await adapter.manage('b', {action: 'release', confirm: true});
    const newRev = await adapter.registerCreated('b', async () => {});
    assert.notEqual(newRev, bRev);
    await adapter.withOwnedPair(
      'a',
      'b',
      async (revisions: readonly [string, string]) =>
        assert.deepEqual(revisions, [currentARev, newRev]),
    );
    await adapter.manage('b', {action: 'release', confirm: true});
    await otherRegistry.registerCreated({browserId: 'browser', targetId: 'b'});
    await assert.rejects(adapter.withOwnedPair('a', 'b', effect), {
      code: 'TAB_OWNED_BY_OTHER',
    });
    await assert.rejects(adapter.registerCreated('b', effect), {
      code: 'TAB_OWNED_BY_OTHER',
    });
    assert.equal(effects, 0);
    await adapter.withOwnedTab('a', async () => {});
  } finally {
    await Promise.all([registry.close(), otherRegistry.close()]);
    await Promise.all([session.close(), otherSession.close()]);
    await f.close();
  }
});

for (const structured of [false, true]) {
  test(`native pair forwards only allowlisted opening stages structured=${structured}`, async () => {
    const f = await fixture();
    const pool = await f.pool({
      ...f.config,
      args: [...f.config.args, `--experimentalStructuredContent=${structured}`],
    });
    try {
      const listed = await pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext(),
      );
      const generation =
        listed.details.structuredContent.agentBrowser.generation;
      for (const stage of [
        'create',
        'bind',
        'verify',
        'navigate-first',
        'check-first',
        'navigate-second',
        'check-second',
        'finish',
        'https://SECRET_stage.test/',
        '__proto__',
        7,
        null,
        undefined,
      ]) {
        await f.control({
          responseTool: 'open_tab_pair',
          response: {
            isError: true,
            content: [
              {
                type: 'text',
                text: 'Tab switch bridge [attach-hidden-control]: unavailable',
              },
            ],
            structuredContent: {
              diagnostic: {
                stage: 'execution',
                message:
                  'Tab switch bridge [attach-hidden-control]: unavailable',
              },
              tabOperation: {
                status: 'uncertain',
                stage,
                survivingPageIds: [1],
                unresolvedMarkers: 1,
                targetId: 'SECRET_target',
                cleanupErrors: ['SECRET_cleanup'],
              },
            },
          },
        });
        const result = await pool.execute(
          'host-root',
          'open_tab_pair',
          {
            firstUrl: 'https://example.test/a',
            secondUrl: 'https://example.test/b',
            browserGeneration: generation,
          },
          callContext(),
        );
        const expected = {
          status: 'uncertain',
          survivingPageIds: [1],
          unresolvedMarkers: 1,
          ...(typeof stage === 'string' &&
          !stage.includes('SECRET_') &&
          stage !== '__proto__'
            ? {stage}
            : {}),
        };
        assert.equal(result.isError, true);
        assert.deepEqual(
          result.details.structuredContent.tabOperation,
          expected,
        );
        assert.ok(
          result.content.some(
            part =>
              part.type === 'text' &&
              part.text.includes(JSON.stringify({tabOperation: expected})),
          ),
        );
        assert.doesNotMatch(text(result), /SECRET_|__proto__/);
      }
      for (const tool of ['open_tab_pair', 'switch_tab']) {
        await f.control({
          responseTool: tool,
          response: {
            isError: true,
            content: [
              {
                type: 'text',
                text: '{"tabOperation":{"stage":"navigate-first"}}',
              },
            ],
            structuredContent: {
              diagnostic: {
                stage: 'execution',
                message:
                  'Tab switch bridge [attach-hidden-control]: unavailable',
              },
            },
          },
        });
        const result = await pool.execute(
          'host-root',
          tool,
          tool === 'open_tab_pair'
            ? {
                firstUrl: 'https://example.test/a',
                secondUrl: 'https://example.test/b',
                browserGeneration: generation,
              }
            : {fromPageId: 1, pageId: 2, browserGeneration: generation},
          callContext(),
        );
        assert.equal(result.details.structuredContent.tabOperation, undefined);
        assert.match(text(result.content), /attach-hidden-control/);
        assert.doesNotMatch(text(result.content), /navigate-first/);
      }
      assert.equal(
        (await f.trace()).filter(c => c.params?.name === 'open_tab_pair')
          .length,
        14,
      );
    } finally {
      await pool.close();
      await f.close();
    }
  });
}

test('native switch_tab requires fresh admission and preserves sanitized uncertain coordinates without retry', async () => {
  const f = await fixture();
  const pool = await f.pool();
  try {
    const denied = await pool.execute(
      'host-root',
      'switch_tab',
      {fromPageId: 1, pageId: 2},
      callContext(),
    );
    assert.equal(
      denied.details.structuredContent.errorCode,
      'TAB_LIST_REQUIRED',
    );
    assert.equal(
      (await f.trace()).filter(c => c.params?.name === 'switch_tab').length,
      0,
    );
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {ownership: 'mine'},
      callContext(),
    );
    const generation = listed.details.structuredContent.agentBrowser.generation;
    const stale = await pool.execute(
      'host-root',
      'switch_tab',
      {fromPageId: 1, pageId: 2, browserGeneration: 'stale'},
      callContext(),
    );
    assert.equal(
      stale.details.structuredContent.errorCode,
      'BROWSER_GENERATION_MISMATCH',
    );
    await f.control({
      responseTool: 'switch_tab',
      response: {
        isError: true,
        content: [{type: 'text', text: 'uncertain'}],
        structuredContent: {
          diagnostic: {
            stage: 'execution',
            message: 'Tab switch uncertain\nCause: Error: visibility timeout',
          },
          tabOperation: {
            status: 'uncertain',
            survivingPageIds: [1, 2],
            unresolvedMarkers: 0,
            nativeWindowId: 'SECRET_native',
            stage: 'navigate-first',
          },
          secret: 'SECRET_other',
        },
      },
    });
    const result = await pool.execute(
      'host-root',
      'switch_tab',
      {fromPageId: 1, pageId: 2, browserGeneration: generation},
      callContext(),
    );
    assert.equal(result.isError, true);
    assert.deepEqual(result.details.structuredContent.tabOperation, {
      status: 'uncertain',
      survivingPageIds: [1, 2],
      unresolvedMarkers: 0,
    });
    assert.match(text(result.content), /uncertain/);
    assert.doesNotMatch(text(result), /SECRET_/);
    assert.equal(
      (await f.trace()).filter(c => c.params?.name === 'switch_tab').length,
      1,
    );
  } finally {
    await pool.close();
    await f.close();
  }
});

for (const bound of [false, true]) {
  test(`failed new_page preserves exact coordinates across native envelopes bound=${bound}`, async () => {
    const f = await fixture();
    const pool = await f.pool();
    const diagnostic = {
      stage: 'tool',
      message:
        'TimeoutError: navigation failed\nCause: Error: resource pending',
    };
    try {
      const listed = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      const generation =
        listed.details.structuredContent.agentBrowser.generation;
      await f.control({
        responseTool: 'new_page',
        response: {
          isError: true,
          content: [
            {
              type: 'text',
              text: `${diagnostic.message}\nCreated page: pageId=7 targetId=target-A`,
            },
          ],
          structuredContent: {
            diagnostic,
            createdPage: {
              id: 7,
              targetId: 'target-A',
              secret: 'SECRET_CREATED',
            },
            state: 'SECRET_STATE',
          },
        },
      });
      const result = await pool.execute(
        'host-root',
        'new_page',
        {
          url: 'https://example.test/failed',
          ...(bound ? {browserGeneration: generation} : {}),
        },
        callContext(),
      );
      assert.equal(result.isError, true);
      assert.match(
        result.content[0].text,
        /Created page: pageId=7 targetId=target-A/,
      );
      assert.deepEqual(result.details.structuredContent.diagnostic, diagnostic);
      if (bound) {
        assert.deepEqual(result.details.structuredContent.createdPage, {
          id: 7,
          targetId: 'target-A',
        });
        assert.doesNotMatch(text(result), /SECRET_/);
      }
      assert.equal(
        (await f.trace()).filter(c => c.params?.name === 'new_page').length,
        1,
      );
    } finally {
      await pool.close();
      await f.close();
    }
  });
}

test('generation-bound failures reject invalid or unrelated created coordinates', async () => {
  const f = await fixture();
  const pool = await f.pool();
  try {
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {},
      callContext(),
    );
    const generation = listed.details.structuredContent.agentBrowser.generation;
    for (const [tool, createdPage, reconnected] of [
      ['new_page', {id: -1, targetId: 'target-A'}],
      ['new_page', {id: 1.5, targetId: 'target-A'}],
      ['new_page', {id: Number.MAX_SAFE_INTEGER + 1, targetId: 'target-A'}],
      ['new_page', {id: 7, targetId: null}],
      ['new_page', {id: '7', targetId: 'target-A'}],
      ['new_page', {id: 7, targetId: 'bad target'}],
      ['new_page', {id: 7, targetId: ''}],
      ['click', {id: 7, targetId: 'target-A'}],
      ['new_page', {id: 7, targetId: 'target-A'}, true],
    ] as const) {
      await f.control({
        responseTool: tool,
        response: {
          isError: true,
          content: [
            {type: 'text', text: 'Created page: pageId=7 targetId=forged'},
          ],
          structuredContent: {
            createdPage,
            reconnected,
            diagnostic: {stage: 'tool', message: 'original'},
          },
        },
      });
      const result = await pool.execute(
        'host-root',
        tool,
        {
          ...(tool === 'click'
            ? {pageId: 1, uid: 'x'}
            : {url: 'https://example.test'}),
          browserGeneration: generation,
        },
        callContext(),
      );
      assert.equal(result.details.structuredContent.createdPage, undefined);
      if (reconnected) {
        assert.equal(result.details.structuredContent.reconnected, true);
        assert.doesNotMatch(result.content[0].text, /Created page:/);
      }
    }
    await f.control({
      responseTool: 'new_page',
      response: {
        isError: true,
        content: [
          {type: 'text', text: 'Created page: pageId=7 targetId=target-A'},
        ],
        structuredContent: {
          createdPage: {id: 7, targetId: 'target-A'},
          errorCode: 'BROWSER_CALL_UNCERTAIN',
          diagnostic: {stage: 'bridge', message: 'Response outcome unknown'},
        },
      },
    });
    const uncertain = await pool.execute(
      'host-root',
      'new_page',
      {
        url: 'https://example.test',
        browserGeneration: generation,
      },
      callContext(),
    );
    assert.equal(uncertain.details.structuredContent.createdPage, undefined);
    assert.doesNotMatch(text(uncertain), /target-A|pageId=7/);
    const stale = await pool.execute(
      'host-root',
      'new_page',
      {
        url: 'https://example.test',
        browserGeneration: 'stale',
      },
      callContext(),
    );
    assert.equal(stale.details.structuredContent.createdPage, undefined);
    assert.equal(
      stale.details.structuredContent.errorCode,
      'BROWSER_GENERATION_MISMATCH',
    );
  } finally {
    await pool.close();
    await f.close();
  }
});

for (const code of ['STATE_CORRUPT', 'STATE_UNSAFE']) {
  test(`real bootstrap and ToolHandler preserve ${code} through the pool without dispatch`, async () => {
    const f = await fixture();
    const stateDirectory = path.join(f.root, 'state');
    const saved = await saveState(
      {client: 'omp', conversationId: 'host-root', stateDir: stateDirectory},
      {
        sessionId: '12345678-1234-4234-8234-123456789abc',
        resumeToken: 'a'.repeat(43),
      },
    );
    if (code === 'STATE_CORRUPT') {
      await writeFile(saved.path, '{SECRET_STATE');
    } else {
      await chmod(saved.path, 0o644);
    }
    const bytes = await readFile(saved.path);
    const {session, handler} = sourceBootstrapHandler(stateDirectory);
    const original = f.bridge.callTool;
    let bootstrapCalls = 0;
    let serverResult: CallToolResult | undefined;
    f.bridge.callTool = async (connection, name, args, options) => {
      if (name !== 'tab_session') {
        return await original(connection, name, args, options);
      }
      bootstrapCalls++;
      const response: CallToolResult = await handler.handle(args);
      serverResult = response;
      return response;
    };
    const pool = await f.pool();
    try {
      const result = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      assert.equal(result.isError, true);
      assert.ok(serverResult?.structuredContent);
      assert.equal(
        Reflect.get(serverResult.structuredContent, 'errorCode'),
        code,
      );
      assert.match(
        Reflect.get(serverResult.structuredContent, 'diagnostic').message,
        new RegExp(code),
      );
      assert.equal(result.details.structuredContent.errorCode, code);
      assert.doesNotMatch(
        text(result),
        /SECRET_STATE|resumeToken|record\.json|BROWSER_BOOTSTRAP_FAILED/,
      );
      assert.equal(bootstrapCalls, 1);
      assert.deepEqual(await readFile(saved.path), bytes);
      assert.equal(
        (await f.trace()).some(
          call => call.params?.name === 'list_pages' || call.event === 'effect',
        ),
        false,
      );
    } finally {
      await pool.close();
      await session.close();
      await chmod(saved.path, 0o600);
      await f.close();
    }
  });
}

test('unknown tool failures preserve only source diagnostics across the native SDK boundary', async () => {
  const f = await fixture();
  const pool = await f.pool();
  try {
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {},
      callContext(),
    );
    const generation = listed.details.structuredContent.agentBrowser.generation;
    await f.control({
      responseTool: 'click2',
      response: {
        isError: true,
        content: [
          {type: 'text', text: 'SECRET_SDK WAIT_TIMEOUT TAB_LIST_REQUIRED'},
          {type: 'image', data: 'SECRET_IMAGE', mimeType: 'image/png'},
        ],
        structuredContent: {
          diagnostic: {
            stage: 'validation',
            message: 'Validation failed for cursor\nCause: invalid interval',
            ignored: 'SECRET_NEIGHBOUR',
          },
          errorMessage: 'SECRET_RAW_MESSAGE',
          errorCode: 'UNFAMILIAR_VALIDATION',
          state: {value: 'SECRET_STATE'},
        },
        _meta: {authorization: 'SECRET_TOKEN'},
      },
    });
    const result = await pool.execute(
      'host-root',
      'click2',
      {pageId: 1, browserGeneration: generation},
      callContext(),
    );
    assert.equal(result.isError, true);
    assert.match(
      result.content[0].text,
      /click2.*validation.*Validation failed.*cursor/s,
    );
    assert.match(
      result.details.structuredContent.errorMessage,
      /Cause: invalid interval/,
    );
    assert.deepEqual(result.details.structuredContent.diagnostic, {
      stage: 'validation',
      message: 'Validation failed for cursor\nCause: invalid interval',
    });
    assert.equal(
      result.details.structuredContent.errorCode,
      'UNFAMILIAR_VALIDATION',
    );
    assert.equal(
      result.details.structuredContent.agentBrowser.generation,
      generation,
    );
    assert.doesNotMatch(
      text(result),
      /SECRET_|BROWSER_SCENARIO_OPERATION_FAILED/,
    );
    assert.equal(
      (await f.trace()).filter(call => call.params?.name === 'click2').length,
      1,
    );
  } finally {
    await pool.close();
    await f.close();
  }
});

test('bridge throws return full causes without replay', async () => {
  const f = await fixture();
  const NativeTool = f.bridge.MCPTool;
  const pool = await f.pool();
  try {
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {},
      callContext(),
    );
    const generation = listed.details.structuredContent.agentBrowser.generation;
    const stale = await pool.execute(
      'host-root',
      'click2',
      {pageId: 1, browserGeneration: 'stale'},
      callContext(),
    );
    assert.equal(stale.details.structuredContent.diagnostic.stage, 'pool');
    assert.match(
      stale.details.structuredContent.errorMessage,
      /click2.*BROWSER_GENERATION_MISMATCH/,
    );
    f.bridge.MCPTool = class extends NativeTool {
      override async execute(
        ...args: Parameters<InstanceType<typeof NativeTool>['execute']>
      ) {
        await super.execute(...args);
        throw Object.assign(new TypeError('bridge WAIT_TIMEOUT'), {
          cause: new Error('last-cause'),
          errorCode: 'INTERACTION_TIMEOUT',
          diagnostic: {stage: 'input', message: 'FORGED_FIELD'},
          stack: 'SECRET_STACK',
        });
      }
    };
    const result = await pool.execute(
      'host-root',
      'click',
      {pageId: 1, browserGeneration: generation},
      callContext(),
    );
    assert.equal(
      result.details.structuredContent.errorCode,
      'BROWSER_CALL_UNCERTAIN',
    );
    assert.equal(result.details.structuredContent.diagnostic.stage, 'bridge');
    assert.match(
      result.details.structuredContent.errorMessage,
      /click.*bridge.*TypeError: bridge WAIT_TIMEOUT\nCause: Error: last-cause/s,
    );
    assert.equal(f.connections[0].transport.connected, true);
    const trace = await f.trace();
    assert.equal(trace.filter(call => call.params?.name === 'click').length, 1);
    assert.equal(
      trace.filter(call => call.event === 'effect' && call.name === 'click')
        .length,
      1,
    );
    assert.equal(
      result.details.structuredContent.diagnostic.message,
      'TypeError: bridge WAIT_TIMEOUT\nCause: Error: last-cause',
    );
    assert.doesNotMatch(text(result), /SECRET_STACK|FORGED_FIELD/);
  } finally {
    await pool.close();
    await f.close();
  }
});

test('setup exceptions expose causes but bootstrap exceptions preserve credential privacy', async () => {
  for (const bootstrap of [false, true]) {
    const f = await fixture();
    const call = f.bridge.callTool;
    f.bridge.callTool = async (...args) => {
      if (args[1] === (bootstrap ? 'tab_session' : 'get_server_version')) {
        throw Object.assign(
          new TypeError(bootstrap ? 'PRIVATE_BOOTSTRAP' : 'setup failure'),
          {
            cause: new Error(bootstrap ? 'PRIVATE_TOKEN' : 'setup cause'),
            code: 'SESSION_IN_USE',
            stack: 'SECRET_STACK',
          },
        );
      }
      return await call(...args);
    };
    const pool = await f.pool();
    try {
      const result = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      assert.equal(
        result.details.structuredContent.errorCode,
        'BROWSER_BOOTSTRAP_FAILED',
      );
      assert.equal(result.details.structuredContent.diagnostic.stage, 'setup');
      if (bootstrap) {
        assert.doesNotMatch(text(result), /PRIVATE_/);
      } else {
        assert.equal(
          result.details.structuredContent.diagnostic.message,
          'TypeError: setup failure\nCause: Error: setup cause',
        );
      }
      assert.doesNotMatch(text(result), /SECRET_STACK|SESSION_IN_USE/);
      assert.equal(
        (await f.trace()).filter(c => c.params?.name === 'list_pages').length,
        0,
      );
    } finally {
      await pool.close();
      await f.close();
    }
  }
});

test('returned setup diagnostics remain text while bootstrap fields stay private', async () => {
  for (const bootstrap of [false, true]) {
    const f = await fixture();
    const call = f.bridge.callTool;
    f.bridge.callTool = async (...args) =>
      args[1] === (bootstrap ? 'tab_session' : 'get_server_version')
        ? {
            isError: true,
            content: [{type: 'text', text: 'PRIVATE_LOWER'}],
            structuredContent: {
              diagnostic: {
                stage: 'setup',
                message: bootstrap
                  ? 'PRIVATE_BOOTSTRAP'
                  : 'Error: returned setup',
              },
              errorMessage: 'PRIVATE_NEIGHBOUR',
              errorCode: 'SESSION_IN_USE',
            },
          }
        : await call(...args);
    const pool = await f.pool();
    try {
      const result = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      assert.equal(
        result.details.structuredContent.errorCode,
        'SESSION_IN_USE',
      );
      assert.equal(
        result.details.structuredContent.diagnostic.message,
        bootstrap ? 'SESSION_IN_USE' : 'Error: returned setup',
      );
      assert.doesNotMatch(text(result), /PRIVATE_/);
      assert.equal(
        (await f.trace()).filter(c => c.params?.name === 'list_pages').length,
        0,
      );
    } finally {
      await pool.close();
      await f.close();
    }
  }
});

test('whitespace setup errorMessage does not hide response text or grant its code', async () => {
  const f = await fixture();
  const call = f.bridge.callTool;
  f.bridge.callTool = async (...args) =>
    args[1] === 'get_server_version'
      ? {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'Setup refused: WAIT_TIMEOUT\nCause: Error: missing descriptor',
            },
          ],
          structuredContent: {errorMessage: ' \t\n '},
        }
      : await call(...args);
  const pool = await f.pool();
  try {
    const result = await pool.execute(
      'host-root',
      'list_pages',
      {},
      callContext(),
    );
    assert.equal(result.isError, true);
    assert.equal(
      result.details.structuredContent.diagnostic.message,
      'Setup refused: WAIT_TIMEOUT\nCause: Error: missing descriptor',
    );
    assert.equal(
      result.details.structuredContent.errorCode,
      'BROWSER_BOOTSTRAP_FAILED',
    );
    assert.equal(
      (await f.trace()).filter(call => call.params?.name === 'list_pages')
        .length,
      0,
    );
  } finally {
    await pool.close();
    await f.close();
  }
});

test('returned fallback messages preserve full text without granting typed status', async () => {
  const f = await fixture();
  const pool = await f.pool();
  try {
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {},
      callContext(),
    );
    const generation = listed.details.structuredContent.agentBrowser.generation;
    for (const sample of [
      {
        structuredContent: {
          diagnostic: {
            stage: 'input',
            message: 'Error: ' + 'x'.repeat(1200) + '\nCause: Error: tail',
          },
        },
        want: 'Error: ' + 'x'.repeat(1200) + '\nCause: Error: tail',
      },
      {
        structuredContent: {errorMessage: 'Error: original WAIT_TIMEOUT'},
        want: 'Error: original WAIT_TIMEOUT',
      },
      {
        structuredContent: {
          diagnostic: {
            stage: 'input',
            message: 'Error: outer\x1b]unterminated\nCause: Error: inner',
          },
        },
        want: 'Error: outer\nCause: Error: inner',
      },
      {
        structuredContent: {
          errorMessage: 'Error: outer\x9dtitle\x9c\x9b31m\nCause: Error: inner',
        },
        want: 'Error: outer\nCause: Error: inner',
      },
      {
        structuredContent: {errorMessage: ' \t\n '},
        want: 'raw WAIT_TIMEOUT',
      },
      {
        structuredContent: {
          diagnostic: {stage: 'input', message: ' \t\n '},
          errorMessage: ' \t\n ',
        },
        want: 'raw WAIT_TIMEOUT',
      },
      {structuredContent: {}, want: 'raw WAIT_TIMEOUT'},
    ]) {
      await f.control({
        responseTool: 'click',
        response: {
          isError: true,
          content: [{type: 'text', text: 'raw WAIT_TIMEOUT'}],
          structuredContent: sample.structuredContent,
        },
      });
      const result = await pool.execute(
        'host-root',
        'click',
        {pageId: 1, browserGeneration: generation},
        callContext(),
      );
      assert.equal(
        result.details.structuredContent.diagnostic.message,
        sample.want,
      );
      assert.equal(result.details.structuredContent.errorCode, undefined);
    }
  } finally {
    await pool.close();
    await f.close();
  }
});

async function startupHarness(launch: boolean | 'timeout' = false) {
  const root = await fixtureDirectory('startup-');
  const files = new OwnershipFiles(root);
  const locks = new FileLocks(root);
  const server = http.createServer((_req, res) =>
    res.end(
      JSON.stringify({
        Browser: 'Chrome/159.0',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/12345678-1234-4123-8123-123456789abc`,
      }),
    ),
  );
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
  let ready = false;
  let kicks = 0;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const executable =
    '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta';
  const home = '/Users/isolated fixture';
  const launcher = home + '/bin/chrome-agents';
  async function start() {
    ready = true;
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
  }
  const system = {
    platform: () => 'darwin',
    uid: () => 501,
    home: () => home,
    isTrustedFile: async () => true,
    canonicalPath: async (value: string) => value,
    profileLock: async () => (ready ? {local: true, pid: 123} : null),
    processInfo: async () => ({
      uid: 501,
      executable,
      command: `${executable} --remote-debugging-port=9333 --user-data-dir=${home}/chrome-agents`,
    }),
    async run(file: string, args: string[]) {
      const result = (stdout = '', code = 0) => ({
        stdout,
        code,
        timedOut: false,
        failed: false,
      });
      if (args[0] === 'kickstart') {
        kicks++;
        entered.resolve();
        await release.promise;
        if (launch === true) {
          await start();
          return result();
        }
        if (launch === 'timeout') {
          return result();
        }
        return result('PRIVATE_FAILURE', 1);
      }
      if (file === '/usr/sbin/lsof') {
        return result('p123\nu501\nn127.0.0.1:9333\n');
      }
      if (file === '/usr/bin/plutil') {
        return result(
          JSON.stringify({
            Label: 'local.chrome-agents',
            ProgramArguments: [launcher],
            AbandonProcessGroup: true,
          }),
        );
      }
      if (file === '/bin/launchctl') {
        return result(
          `gui/501/local.chrome-agents = {\n path = ${home}/Library/LaunchAgents/local.chrome-agents.plist\n program = ${launcher}\n arguments = {\n ${launcher}\n }\n state = not running\n}`,
        );
      }
      if (file === '/usr/bin/pgrep') {
        return result('', 1);
      }
      throw new Error('Unexpected fixture command');
    },
  };
  const run = (overrides = {}) =>
    ensureAgentChrome({
      system,
      locks,
      files,
      deadline: performance.now() + 1500,
      readinessMs: 250,
      pollMs: 5,
      probeOptions: {browserUrl: `http://127.0.0.1:${port}`},
      ...overrides,
    });
  return {
    root,
    files,
    locks,
    system,
    run,
    entered,
    release,
    get kicks() {
      return kicks;
    },
    start,
    async close() {
      release.resolve();
      server.closeAllConnections();
      if (server.listening) {
        server.close();
        await once(server, 'close');
      }
      await rm(root, {recursive: true, force: true});
    },
  };
}

test('real cold launch lease blocks overlapping follower even after failed leader releases', async () => {
  const f = await startupHarness();
  let timestamp = 1000000000n;
  const clock = () => timestamp;
  try {
    const first = assert.rejects(
      f.run({clock}),
      /AGENT_CHROME_KICKSTART_FAILED/,
    );
    await f.entered.promise;
    const observed = Promise.withResolvers<void>();
    const second = assert.rejects(
      f.run({
        clock,
        locks: {
          async tryAcquire(key: string) {
            const lease = await new FileLocks(f.root).tryAcquire(key);
            assert.equal(lease, undefined);
            observed.resolve();
            return lease;
          },
        },
      }),
      /AGENT_CHROME_TIMEOUT/,
    );
    await observed.promise;
    f.release.resolve();
    await Promise.all([first, second]);
    assert.equal(f.kicks, 1);
    await assert.rejects(f.run({clock}), /AGENT_CHROME_TIMEOUT/);
    assert.equal(f.kicks, 1);
    timestamp += 250000001n;
    await assert.rejects(f.run({clock}), /AGENT_CHROME_KICKSTART_FAILED/);
    assert.equal(f.kicks, 2);
  } finally {
    await f.close();
  }
});

test('real overlapping cold callers share one successful launch then attach concurrently', async () => {
  const f = await startupHarness(true);
  const failed = Promise.withResolvers<never>();
  const calls: Array<Promise<string>> = [];
  try {
    const first = f.run({readinessMs: 1500});
    first.catch(failed.reject);
    calls.push(first);
    await Promise.race([f.entered.promise, failed.promise]);
    const observed = Promise.withResolvers<void>();
    const second = f.run({
      readinessMs: 1500,
      locks: {
        async tryAcquire(key: string) {
          const lease = await new FileLocks(f.root).tryAcquire(key);
          assert.equal(lease, undefined);
          observed.resolve();
          return lease;
        },
      },
    });
    second.catch(failed.reject);
    calls.push(second);
    await Promise.race([observed.promise, failed.promise]);
    f.release.resolve();
    const [firstEndpoint, secondEndpoint] = await Promise.all([first, second]);
    assert.match(
      firstEndpoint,
      /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/12345678-1234-4123-8123-123456789abc$/,
    );
    assert.equal(firstEndpoint, secondEndpoint);
    assert.equal(f.kicks, 1);
  } finally {
    f.release.resolve();
    await Promise.allSettled(calls);
    await f.close();
  }
});

test('late overlapping lock acquisition observes failed wave instead of kicking twice', async () => {
  const f = await startupHarness();
  try {
    const first = assert.rejects(f.run(), /AGENT_CHROME_KICKSTART_FAILED/);
    await f.entered.promise;
    const atLock = Promise.withResolvers<void>();
    const unlock = Promise.withResolvers<void>();
    const second = assert.rejects(
      f.run({
        locks: {
          async tryAcquire(key: string) {
            atLock.resolve();
            await unlock.promise;
            return await new FileLocks(f.root).tryAcquire(key);
          },
        },
      }),
      /AGENT_CHROME_TIMEOUT/,
    );
    await atLock.promise;
    f.release.resolve();
    await first;
    unlock.resolve();
    await second;
    assert.equal(f.kicks, 1);
  } finally {
    await f.close();
  }
});

for (const delayed of ['write', 'release']) {
  test(`caller begun during delayed ${delayed} cannot kickstart after late acquisition`, async () => {
    const f = await startupHarness();
    const clock = () => 1000000000n;
    const finalizing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const atLock = Promise.withResolvers<void>();
    const acquire = Promise.withResolvers<void>();
    const failed = Promise.withResolvers<never>();
    const calls: Array<Promise<string>> = [];
    const deadline = performance.now() + 10000;
    let published: unknown;
    let observed = false;
    const files = {
      directory: f.files.directory.bind(f.files),
      read: f.files.read.bind(f.files),
      async write(location: string, value: unknown) {
        if (delayed === 'write') {
          finalizing.resolve();
          await finish.promise;
        }
        await f.files.write(location, value);
        published = value;
      },
    };
    const locks = {
      async tryAcquire(key: string) {
        const lease = await f.locks.tryAcquire(key);
        assert.ok(lease);
        return {
          async release() {
            if (delayed === 'release') {
              finalizing.resolve();
              await finish.promise;
            }
            await lease.release();
          },
        };
      },
    };
    try {
      const first = f.run({
        files,
        locks,
        clock,
        deadline,
        readinessMs: 10000,
      });
      calls.push(first);
      first.then(
        () =>
          failed.reject(new Error('Owner completed before synchronization')),
        failed.reject,
      );
      f.release.resolve();
      await Promise.race([finalizing.promise, failed.promise]);
      const second = f.run({
        clock,
        deadline,
        readinessMs: 25,
        files: {
          directory: f.files.directory.bind(f.files),
          async read(location: string) {
            const value = await f.files.read(location);
            assert.notEqual(published, undefined);
            assert.deepEqual(value, published);
            observed = true;
            return value;
          },
          write: f.files.write.bind(f.files),
        },
        locks: {
          async tryAcquire(key: string) {
            atLock.resolve();
            await acquire.promise;
            const lease = await new FileLocks(f.root).tryAcquire(key);
            assert.ok(lease);
            return lease;
          },
        },
      });
      calls.push(second);
      second.then(
        () =>
          failed.reject(new Error('Waiter completed before synchronization')),
        failed.reject,
      );
      await Promise.race([atLock.promise, failed.promise]);
      finish.resolve();
      await Promise.allSettled([first]);
      acquire.resolve();
      await Promise.allSettled(calls);
      await assert.rejects(first, /AGENT_CHROME_KICKSTART_FAILED/);
      await assert.rejects(second, /AGENT_CHROME_TIMEOUT/);
      assert.equal(observed, true);
      assert.equal(f.kicks, 1);
    } finally {
      f.release.resolve();
      finish.resolve();
      acquire.resolve();
      await Promise.allSettled(calls);
      await f.close();
    }
  });
}

test('pre-boundary caller cannot launch after expiry, but a fresh post-boundary caller can', async () => {
  const f = await startupHarness();
  let timestamp = 1000000000n;
  const clock = () => timestamp;
  const acquired = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  try {
    const first = assert.rejects(
      f.run({clock}),
      /AGENT_CHROME_KICKSTART_FAILED/,
    );
    await f.entered.promise;
    timestamp += 100000000n;
    const overlapping = assert.rejects(
      f.run({
        clock,
        locks: {
          async tryAcquire(key: string) {
            acquired.resolve();
            await proceed.promise;
            return await new FileLocks(f.root).tryAcquire(key);
          },
        },
      }),
      /AGENT_CHROME_TIMEOUT/,
    );
    await acquired.promise;
    f.release.resolve();
    await first;
    timestamp += 200000000n;
    proceed.resolve();
    await overlapping;
    assert.equal(f.kicks, 1);
    await assert.rejects(f.run({clock}), /AGENT_CHROME_KICKSTART_FAILED/);
    assert.equal(f.kicks, 2);
  } finally {
    proceed.resolve();
    await f.close();
  }
});

test('readiness timeout and delayed release preserve pre-expiry fencing without blocking a new wave', async () => {
  const f = await startupHarness('timeout');
  let timestamp = 1000000000n;
  const clock = () => timestamp;
  const releasing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const acquiring = Promise.withResolvers<void>();
  const acquire = Promise.withResolvers<void>();
  try {
    const first = assert.rejects(
      f.run({
        clock,
        readinessMs: 100,
        locks: {
          async tryAcquire(key: string) {
            const lease = await f.locks.tryAcquire(key);
            assert.ok(lease);
            return {
              async release() {
                releasing.resolve();
                await release.promise;
                await lease.release();
              },
            };
          },
        },
      }),
      /AGENT_CHROME_TIMEOUT/,
    );
    f.release.resolve();
    await releasing.promise;
    timestamp += 80000000n;
    const overlapping = assert.rejects(
      f.run({
        clock,
        locks: {
          async tryAcquire(key: string) {
            acquiring.resolve();
            await acquire.promise;
            return await new FileLocks(f.root).tryAcquire(key);
          },
        },
      }),
      /AGENT_CHROME_TIMEOUT/,
    );
    await acquiring.promise;
    timestamp += 40000000n;
    await assert.rejects(
      f.run({clock, readinessMs: 100}),
      /AGENT_CHROME_TIMEOUT/,
    );
    assert.equal(f.kicks, 1);
    release.resolve();
    await first;
    acquire.resolve();
    await overlapping;
    assert.equal(f.kicks, 1);
    await assert.rejects(
      f.run({clock, readinessMs: 100}),
      /AGENT_CHROME_TIMEOUT/,
    );
    assert.equal(f.kicks, 2);
  } finally {
    release.resolve();
    acquire.resolve();
    await f.close();
  }
});

test('slow diagnostics do not consume the scheduled launch wave', async () => {
  const f = await startupHarness();
  let timestamp = 1000000000n;
  const clock = () => timestamp;
  const originalRun = f.system.run.bind(f.system);
  f.system.run = async (file: string, args: string[]) => {
    if (file === '/bin/launchctl' && args[0] === 'print') {
      timestamp += 50000000000n;
    }
    return await originalRun(file, args);
  };
  try {
    f.release.resolve();
    await assert.rejects(f.run({clock}), /AGENT_CHROME_KICKSTART_FAILED/);
    await assert.rejects(f.run({clock}), /AGENT_CHROME_TIMEOUT/);
    assert.equal(f.kicks, 1);
  } finally {
    await f.close();
  }
});

test('healthy shared listener bypasses a held real cold-launch lease', async () => {
  const f = await startupHarness();
  const held = await f.locks.tryAcquire('agent-chrome:127.0.0.1:9333');
  try {
    await f.start();
    const results = await Promise.all([
      f.run(),
      f.run({locks: new FileLocks(f.root)}),
    ]);
    assert.equal(results[0], results[1]);
    assert.match(results[0], /^ws:/);
    assert.equal(f.kicks, 0);
  } finally {
    await held?.release();
    await f.close();
  }
});

test('stale future timestamp from reboot cannot indefinitely block a fresh cold call', async () => {
  const f = await startupHarness();
  try {
    await f.files.write(
      path.join(await f.files.directory(), 'agent-chrome-attempt.json'),
      {
        scheduledAt: String(process.hrtime.bigint() + 86400000000000n),
        expiresAt: String(
          process.hrtime.bigint() + 86400000000000n + 250000000n,
        ),
      },
    );
    f.release.resolve();
    await assert.rejects(f.run(), /AGENT_CHROME_KICKSTART_FAILED/);
    assert.equal(f.kicks, 1);
  } finally {
    await f.close();
  }
});

test('native pool marks only its actual lazy child and leaves saved profile unchanged', async () => {
  const f = await fixture();
  const config = {
    ...f.config,
    env: {CDM_EXTRA_ARGS: ''},
    envPolicy: 'literal',
    envLiteralKeys: ['CDM_EXTRA_ARGS'],
  };
  const saved = JSON.stringify(config);
  const pool = await f.pool(config);
  try {
    assert.deepEqual(await f.trace(), []);
    await pool.execute('host-root', 'get_server_version', {}, callContext());
    const startup = (await f.trace()).find(
      entry => entry.event === 'native-startup',
    );
    assert.equal(startup?.marker, 'omp-stdio');
    assert.equal(JSON.stringify(config), saved);
    const install = await readFile(f.root + '/install.jsonl', 'utf8');
    assert.ok(!install.includes('omp-stdio'));
  } finally {
    await pool.close();
    await f.close();
  }
});

// Намеренно слабая схема fixture: локальный барьер не доверяет форме all.
const cookieTools = ['list_cookies', 'delete_cookies'].map(name => ({
  name,
  description: name,
  annotations: {readOnlyHint: name === 'list_cookies'},
  inputSchema: {
    type: 'object',
    properties: {
      pageId: {type: 'integer'},
      domain: {type: 'string'},
      selection: {type: 'object'},
    },
    additionalProperties: false,
  },
}));
const cookieAll = () => ({
  pageId: 7,
  domain: '.example.test',
  selection: {kind: 'all', confirmDomain: '.example.test'},
});

async function cookieFixture() {
  const f = await fixture();
  f.tools.push(...cookieTools);
  f.tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const list = f.bridge.listTools;
  f.bridge.listTools = async (...args) => [
    ...(await list(...args)),
    ...cookieTools,
  ];
  const pool = await f.pool();
  await pool.execute('host-root', 'list_pages', {}, callContext());
  const calls = async () =>
    (await f.trace()).filter(entry => entry.params?.name === 'delete_cookies');
  return {
    ...f,
    pool,
    calls,
    async close() {
      await pool.close();
      await f.close();
    },
  };
}

function cookieContext(
  select: (
    title: string,
    options: string[],
    optionsContext?: {signal?: AbortSignal; timeout?: number},
  ) => Promise<string | undefined>,
) {
  return {
    ...callContext(),
    canConfirmCookieDeletion: () => true,
    ctx: {...callContext().ctx, mode: 'tui', hasUI: true, ui: {select}},
  };
}

test('cookie all requires one fresh explicit answer and sends its immutable scope only', async () => {
  const f = await cookieFixture();
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = Promise.withResolvers<string | undefined>();
      const shown = Promise.withResolvers<void>();
      const params = cookieAll();
      const pending = f.pool.execute(
        'host-root',
        'delete_cookies',
        params,
        cookieContext(async (title, options, dialog) => {
          assert.match(title, /\.example\.test/);
          assert.match(title, /7/);
          for (const warning of [
            /пути/,
            /разделы/,
            /другие вкладки/,
            /выходу/,
          ]) {
            assert.match(title, warning);
          }
          assert.equal(options[1], 'Удалить все cookie домена');
          assert.notEqual(options[0], options[1]);
          assert.equal(dialog?.timeout, 60000);
          assert.ok(dialog?.signal);
          shown.resolve();
          return await answer.promise;
        }),
      );
      await Promise.race([
        shown.promise,
        pending.then(() => assert.fail('sent without consent')),
      ]);
      assert.equal((await f.calls()).length, attempt);
      params.domain = 'other.test';
      params.selection.confirmDomain = 'other.test';
      params.pageId = 8;
      // Диалог не удерживает отправку других запросов.
      assert.equal(
        (await f.pool.execute('host-root', 'list_pages', {}, callContext()))
          .isError,
        undefined,
      );
      answer.resolve('Удалить все cookie домена');
      assert.equal((await pending).isError, undefined);
      assert.deepEqual(
        (await f.calls()).at(-1)?.params?.arguments,
        cookieAll(),
      );
    }
    assert.equal((await f.calls()).length, 2);
  } finally {
    await f.close();
  }
});

test('cookie consent puts the complete long domain and pageId in wrapped details', async () => {
  const f = await cookieFixture();
  const domain =
    'api.long-running-acceptance-environment.customer.example.test';
  let title = '';
  let choices: string[] = [];
  try {
    const result = await f.pool.execute(
      'host-root',
      'delete_cookies',
      {
        pageId: 7,
        domain,
        selection: {kind: 'all', confirmDomain: domain},
      },
      cookieContext(async (prompt, options) => {
        title = prompt;
        choices = options;
        return 'Отмена';
      }),
    );
    assert.equal(result.isError, true);
    assert.equal((await f.calls()).length, 0);
    const [heading, domainLine, pageLine, ...warnings] = title.split('\n');
    // SDK 19.5 обрезает заголовок до ширины минус 4, переносит только текст.
    assert.ok(heading.length <= 80);
    assert.ok(!heading.includes(domain));
    assert.equal(domainLine, `Домен: ${domain}`);
    assert.equal(pageLine, 'pageId: 7');
    for (const warning of [/пути/, /разделы/, /другие вкладки/, /выходу/]) {
      assert.match(warnings.join('\n'), warning);
    }
    assert.deepEqual(choices, ['Отмена', 'Удалить все cookie домена']);
  } finally {
    await f.close();
  }
});

test('cookie one and list never ask and one cannot become all during bootstrap await', async () => {
  const f = await cookieFixture();
  let asked = 0;
  const context = cookieContext(async () => {
    asked++;
    return 'Удалить все cookie домена';
  });
  try {
    const params = {
      pageId: 7,
      domain: 'example.test',
      selection: {kind: 'one', name: ''},
    };
    const pending = f.pool.execute(
      'host-root',
      'delete_cookies',
      params,
      context,
    );
    Object.assign(params.selection, {
      kind: 'all',
      confirmDomain: 'example.test',
    });
    await pending;
    await f.pool.execute(
      'host-root',
      'list_cookies',
      {pageId: 7, domain: 'example.test'},
      context,
    );
    assert.equal(asked, 0);
    assert.deepEqual((await f.calls())[0]?.params?.arguments, {
      pageId: 7,
      domain: 'example.test',
      selection: {kind: 'one', name: ''},
    });
    assert.equal(
      (await f.trace()).filter(entry => entry.params?.name === 'list_cookies')
        .length,
      1,
    );
  } finally {
    await f.close();
  }
});

test('cookie malformed scope never displays or sends even under a permissive catalog', async () => {
  const f = await cookieFixture();
  let asked = 0;
  try {
    for (const params of [
      {
        ...cookieAll(),
        toJSON() {
          return cookieAll();
        },
      },
      {
        ...cookieAll(),
        get domain() {
          throw new Error('getter must not run');
        },
      },
      {...cookieAll(), selection: {kind: 'one'}},
      {...cookieAll(), selection: {kind: 'all', confirmDomain: 'other.test'}},
      {
        ...cookieAll(),
        selection: {kind: 'all', confirmDomain: '.example.test', name: 'x'},
      },
      {...cookieAll(), domain: 'example.test\x1b[31m'},
      {...cookieAll(), domain: 'EXAMPLE.test'},
      {...cookieAll(), domain: 'https://example.test'},
      {...cookieAll(), pageId: 0},
      {...cookieAll(), extra: true},
      {
        ...cookieAll(),
        selection: {
          kind: 'one',
          name: 'x',
          partitionKey: {sourceOrigin: 'https://example.test'},
        },
      },
    ]) {
      const result = await f.pool.execute(
        'host-root',
        'delete_cookies',
        params,
        cookieContext(async () => {
          asked++;
          return 'Удалить все cookie домена';
        }),
      );
      assert.equal(result.isError, true);
    }
    assert.equal(asked, 0);
    assert.equal((await f.calls()).length, 0);
  } finally {
    await f.close();
  }
});

test('cookie rejection, Escape, UI throw and missing interactive eligibility never send', async () => {
  const f = await cookieFixture();
  try {
    for (const context of [
      cookieContext(async () => 'Отмена'),
      cookieContext(async () => undefined),
      cookieContext(async () => {
        throw new Error('PRIVATE_UI_ERROR');
      }),
      callContext(),
      {
        ...cookieContext(async () => 'Удалить все cookie домена'),
        canConfirmCookieDeletion: () => false,
      },
    ]) {
      const result = await f.pool.execute(
        'host-root',
        'delete_cookies',
        cookieAll(),
        context,
      );
      assert.equal(result.isError, true);
      assert.match(
        text(result),
        /COOKIE_(CONFIRMATION_REQUIRED|DELETION_CANCELLED)/,
      );
      assert.doesNotMatch(text(result), /PRIVATE_UI_ERROR/);
    }
    assert.equal((await f.calls()).length, 0);
  } finally {
    await f.close();
  }
});

test('cookie pending consent rechecks caller, grant, invalidation, transport and live abort', async () => {
  for (const change of [
    'caller',
    'grant',
    'invalidation',
    'listed',
    'transport',
    'abort',
  ]) {
    const f = await cookieFixture();
    const answer = Promise.withResolvers<string | undefined>();
    const shown = Promise.withResolvers<void>();
    const controller = new AbortController();
    let id = 'host-root';
    let granted = true;
    const context = {
      ...cookieContext(async () => {
        shown.resolve();
        return await answer.promise;
      }),
      signal: controller.signal,
      canConfirmCookieDeletion: () => granted,
    };
    context.ctx.sessionManager.getSessionId = () => id;
    try {
      const pending = f.pool.execute(
        'host-root',
        'delete_cookies',
        cookieAll(),
        context,
      );
      // Сразу устанавливаем обработчик возможной отмены.
      const settled = pending.then(
        value => value,
        error => ({isError: true, error}),
      );
      await Promise.race([
        shown.promise,
        pending.then(() => assert.fail('sent without consent')),
      ]);
      if (change === 'caller') {
        id = 'other';
      }
      if (change === 'grant') {
        granted = false;
      }
      if (change === 'listed') {
        await f.control({
          callFailure: 'click',
          response: {
            isError: true,
            content: [{type: 'text', text: 'TAB_LIST_REQUIRED'}],
            structuredContent: {
              errorCode: 'TAB_LIST_REQUIRED',
              diagnostic: {
                stage: 'admission',
                message: 'Call list_pages for a fresh page list.',
              },
            },
          },
        });
        await f.pool.execute('host-root', 'click', {pageId: 7}, callContext());
      }
      if (change === 'transport') {
        await f.control({dieAfterEffect: 'click'});
        await f.pool.execute('host-root', 'click', {pageId: 7}, callContext());
      }
      if (change === 'invalidation') {
        f.connections[0].transport.onClose?.();
      }
      if (change === 'abort') {
        controller.abort(new Error('cancelled'));
      }
      if (!['abort', 'invalidation', 'transport'].includes(change)) {
        answer.resolve('Удалить все cookie домена');
      }
      assert.equal((await settled).isError, true, change);
      assert.equal((await f.calls()).length, 0, change);
    } finally {
      answer.resolve(undefined);
      await f.close();
    }
  }
});

test('cookie timeout cancels the real dialog signal even when UI ignores its timeout option', async () => {
  const f = await cookieFixture();
  const original = globalThis.setTimeout;
  const timers = spyOn(globalThis, 'setTimeout').mockImplementation(
    (callback, ms, ...args) =>
      original(callback, ms === 60_000 ? 0 : ms, ...args),
  );
  let dialogSignal: AbortSignal | undefined;
  try {
    const result = await f.pool.execute(
      'host-root',
      'delete_cookies',
      cookieAll(),
      cookieContext(async (_title, _options, dialog) => {
        dialogSignal = dialog?.signal;
        return await new Promise(() => {});
      }),
    );
    assert.match(text(result), /COOKIE_DELETION_CANCELLED/);
    assert.equal(dialogSignal?.aborted, true);
    assert.equal((await f.calls()).length, 0);
  } finally {
    timers.mockRestore();
    await f.close();
  }
});

test('generation-bound errors keep typed status without leaking native content; direct calls remain native', async () => {
  const f = await fixture();
  const pool = await f.pool();
  try {
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {},
      callContext(),
    );
    const generation = listed.details.structuredContent.agentBrowser.generation;
    await f.control({
      responseTool: 'wait_for',
      response: {
        isError: true,
        content: [{type: 'text', text: 'SECRET_NATIVE_ERROR'}],
        structuredContent: {
          errorCode: 'WAIT_TIMEOUT',
          snapshot: {value: 'SECRET_FIELD'},
          errorMessage: 'SECRET_MESSAGE',
        },
      },
    });
    const bound = await pool.execute(
      'host-root',
      'wait_for',
      {
        pageId: 1,
        text: ['Ready'],
        browserGeneration: generation,
      },
      callContext(),
    );
    assert.equal(bound.isError, true);
    assert.equal(bound.details.structuredContent.errorCode, 'WAIT_TIMEOUT');
    assert.equal(
      bound.details.structuredContent.agentBrowser.generation,
      generation,
    );
    assert.match(
      bound.details.structuredContent.diagnostic.message,
      /SECRET_MESSAGE/,
    );
    assert.doesNotMatch(text(bound), /SECRET_FIELD|SECRET_NATIVE_ERROR/);
    const direct = await pool.execute(
      'host-root',
      'wait_for',
      {pageId: 1},
      callContext(),
    );
    assert.equal(direct.isError, true);
    assert.match(text(direct), /SECRET_NATIVE_ERROR/);
    assert.match(text(direct), /SECRET_FIELD/);
  } finally {
    await pool.close();
    await f.close();
  }
});

test('input reasons use only compatible typed evidence and never expose native markers', async () => {
  const f = await fixture();
  const pool = await f.pool();
  try {
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {},
      callContext(),
    );
    const generation = listed.details.structuredContent.agentBrowser.generation;
    for (const tool of [
      'click',
      'fill',
      'hover',
      'fill_form',
      'drag',
      'upload_file',
      'click_at',
      'type_text',
      'press_key',
    ]) {
      for (const code of [
        'INTERACTION_TIMEOUT',
        'INTERACTION_STALE_UID',
        'INTERACTION_UNAVAILABLE',
        'INTERACTION_OBSCURED',
        'SECRET_UNKNOWN',
        'WAIT_TIMEOUT',
        'EVALUATE_SCRIPT_SYNTAX_ERROR',
        'BROWSER_CALL_UNCERTAIN',
        'BROWSER_GENERATION_MISMATCH',
        undefined,
      ]) {
        let compatible = false;
        if (code === 'INTERACTION_TIMEOUT') {
          compatible = true;
        } else if (
          code === 'INTERACTION_STALE_UID' ||
          code === 'INTERACTION_UNAVAILABLE'
        ) {
          compatible = [
            'click',
            'fill',
            'hover',
            'fill_form',
            'drag',
            'upload_file',
          ].includes(tool);
        } else if (code === 'INTERACTION_OBSCURED') {
          compatible = ['click', 'hover', 'drag', 'upload_file'].includes(tool);
        }
        await f.control({
          responseTool: tool,
          response: {
            isError: true,
            content: [
              {type: 'text', text: 'SECRET_NATIVE INTERACTION_STALE_UID'},
            ],
            structuredContent: {
              errorCode: code,
              uid: 'SECRET_UID',
              value: 'SECRET_VALUE',
              url: 'SECRET_URL',
              stack: 'SECRET_STACK',
            },
          },
        });
        const bound = await pool.execute(
          'host-root',
          tool,
          {pageId: 1, browserGeneration: generation},
          callContext(),
        );
        const expectedCode =
          compatible || code === 'BROWSER_CALL_UNCERTAIN' ? code : undefined;
        assert.equal(
          bound.details.structuredContent.errorCode,
          expectedCode,
          `${tool}/${code}`,
        );
        assert.equal(
          bound.details.structuredContent.diagnostic.message,
          'SECRET_NATIVE INTERACTION_STALE_UID',
        );
        assert.doesNotMatch(
          JSON.stringify(bound),
          /SECRET_UID|SECRET_VALUE|SECRET_URL|SECRET_STACK/,
        );
        if (compatible) {
          assert.ok(
            bound.content[0].text.includes(`${tool} (tool):`),
            `${tool}/${code}`,
          );
          assert.ok(
            bound.content[0].text.includes(`${code}: `),
            `${tool}/${code}`,
          );
          assert.doesNotMatch(
            bound.content[0].text,
            /caused|did not happen|not filled|retry/i,
          );
        } else if (expectedCode === undefined) {
          assert.match(
            bound.content[0].text,
            /SECRET_NATIVE INTERACTION_STALE_UID/,
          );
          assert.ok(bound.content[0].text.includes(tool));
        }
        const direct = await pool.execute(
          'host-root',
          tool,
          {pageId: 1},
          callContext(),
        );
        assert.match(text(direct), /SECRET_NATIVE/);
      }
    }
  } finally {
    await pool.close();
    await f.close();
  }
});

test('only failed generation-bound evaluate_script syntax errors receive the safe hint', async () => {
  const f = await fixture();
  const pool = await f.pool();
  try {
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {},
      callContext(),
    );
    const generation = listed.details.structuredContent.agentBrowser.generation;
    for (const sample of [
      {
        tool: 'evaluate_script',
        code: 'EVALUATE_SCRIPT_SYNTAX_ERROR',
        isError: true,
        hint: true,
      },
      {
        tool: 'evaluate_script',
        code: 'WAIT_TIMEOUT',
        isError: true,
        hint: false,
      },
      {
        tool: 'wait_for',
        code: 'EVALUATE_SCRIPT_SYNTAX_ERROR',
        isError: true,
        hint: false,
      },
      {
        tool: 'evaluate_script',
        code: 'EVALUATE_SCRIPT_SYNTAX_ERROR',
        isError: false,
        hint: false,
      },
    ]) {
      await f.control({
        responseTool: sample.tool,
        response: {
          isError: sample.isError,
          content: [{type: 'text', text: 'SECRET_NATIVE_STACK'}],
          structuredContent: {
            errorCode: sample.code,
            errorMessage: 'SECRET_MESSAGE',
            stack: 'SECRET_STACK',
            snapshot: {value: 'SECRET_FIELD'},
          },
        },
      });
      const params =
        sample.tool === 'evaluate_script'
          ? {pageId: 1, function: '() => 1'}
          : {pageId: 1, text: ['Ready']};
      const bound = await pool.execute(
        'host-root',
        sample.tool,
        {...params, browserGeneration: generation},
        callContext(),
      );
      const serialized = text(bound);
      if (sample.isError) {
        assert.match(
          bound.details.structuredContent.diagnostic.message,
          /SECRET_MESSAGE/,
        );
        assert.doesNotMatch(
          serialized,
          /SECRET_STACK|SECRET_FIELD|SECRET_NATIVE_STACK/,
        );
        assert.equal(bound.details.structuredContent.errorCode, sample.code);
        assert.match(bound.content[0].text, /SECRET_MESSAGE/);
        assert.ok(bound.content[0].text.includes(sample.tool));
        if (sample.hint) {
          assert.match(
            bound.content[0].text,
            /Check JavaScript syntax and escaping/,
          );
        } else {
          assert.doesNotMatch(bound.content[0].text, /Check JavaScript syntax/);
        }
      } else {
        assert.match(serialized, /SECRET_NATIVE_STACK/);
        assert.doesNotMatch(serialized, /Check JavaScript syntax/);
      }
      const direct = await pool.execute(
        'host-root',
        sample.tool,
        params,
        callContext(),
      );
      assert.match(text(direct), /SECRET_NATIVE_STACK/);
      assert.match(text(direct), /SECRET_FIELD/);
    }
  } finally {
    await pool.close();
    await f.close();
  }
});

test('isolated fixture uses the actual v19 stdio client and conservative MCP metadata bridge', async () => {
  const f = await fixture();
  try {
    const connection = await f.bridge.connectToServer(
      'chrome-devtools',
      f.config,
    );
    const tools = await native.listTools(connection);
    const raw = tools.find(tool => tool.name === 'click2');
    assert.ok(raw);
    const bridge = new native.MCPTool(connection, raw);
    const definition = native.customToolToDefinition(bridge);
    assert.equal(definition.approval, 'write');
    assert.equal(definition.strict, false);
    assert.equal(definition.legacyName, bridge.legacyName);
    assert.equal(definition.mcpToolName, 'click2');
    const result = await native.callTool(connection, 'get_server_version');
    assert.equal(result.structuredContent?.sourceCommit, version.sourceCommit);
    assert.equal(
      (await f.trace()).some(entry => entry.params?.name === 'tab_session'),
      false,
    );
  } finally {
    await f.close();
  }
});

test('cold pool starts no discovery and version/list share one verified live actor', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      assert.deepEqual(await f.trace(), []);
      const result = await pool.execute(
        'host-root',
        'get_server_version',
        {},
        callContext(),
      );
      assert.equal(result.isError, undefined);
      assert.equal(
        typeof result.details.structuredContent.agentBrowser.generation,
        'string',
      );
      assert.equal(f.connections.length, 1);
      assert.equal(
        (await f.trace()).filter(entry => entry.params?.name === 'tab_session')
          .length,
        0,
      );
      const listed = await Promise.all([
        pool.execute(
          'host-root',
          'list_pages',
          {ownership: 'mine'},
          callContext(),
        ),
        pool.execute(
          'host-root',
          'list_pages',
          {ownership: 'mine'},
          callContext(),
        ),
      ]);
      assert.ok(listed.every(value => !value.isError));
      assert.ok(
        listed.every(
          value =>
            value.details.structuredContent.agentBrowser.generation ===
            result.details.structuredContent.agentBrowser.generation,
        ),
      );
      assert.equal(f.connections.length, 1);
      const calls = await f.trace();
      assert.equal(
        calls.filter(entry => entry.params?.name === 'tab_session').length,
        1,
      );
      assert.equal(
        new Set(
          calls
            .filter(entry => entry.method === 'tools/call')
            .map(entry => entry.pid),
        ).size,
        1,
      );
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('actor ignores host cached schema and checks live tools before mutation', async () => {
  const f = await fixture();
  const connect = f.bridge.connectToServer;
  f.bridge.connectToServer = async (...args) => {
    const connection = await connect(...args);
    const options = args[2];
    if (!options || !('live' in options) || options.live !== true) {
      connection.tools = (await native.listTools(connection)).map(tool =>
        tool.name === 'click2'
          ? {...tool, inputSchema: {...tool.inputSchema, properties: {}}}
          : tool,
      );
    }
    return connection;
  };
  try {
    const pool = await f.pool();
    try {
      await f.control({schemaChange: 'click2'});
      const result = await pool.execute(
        'host-root',
        'click2',
        {pageId: 1},
        callContext(),
      );
      assert.equal(result.isError, true);
      assert.match(text(result), /BROWSER_CATALOG_MISMATCH/);
      assert.equal(
        (await f.trace()).some(entry => entry.event === 'effect'),
        false,
      );
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('bootstrap accepts the real McpResponse message envelope without exposing setup credentials', async () => {
  const f = await fixture();
  try {
    await f.control({bootstrapEnvelope: 'message'});
    const pool = await f.pool();
    try {
      const result = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      assert.equal(result.isError, undefined);
      assert.match(JSON.stringify(result), /host-root/);
      assert.doesNotMatch(JSON.stringify(result), /FIXTURE_RESUME_SECRET/);
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('version-only diagnostics use their actual actor without bootstrap, lease acquisition or browser effects', async () => {
  const f = await fixture();
  try {
    await f.control({bootstrapFailure: 'SESSION_IN_USE'});
    const pool = await f.pool();
    try {
      const result = await pool.execute(
        'host-root',
        'get_server_version',
        {},
        callContext(),
      );
      assert.equal(result.isError, undefined);
      const calls = await f.trace();
      assert.equal(f.connections.length, 1);
      assert.equal(
        calls.some(
          entry =>
            entry.params?.name === 'tab_session' || entry.event === 'effect',
        ),
        false,
      );
      const diagnostic = calls
        .filter(entry => entry.params?.name === 'get_server_version')
        .at(-1);
      assert.ok(diagnostic);
      assert.equal(result.details.structuredContent.pid, diagnostic.pid);
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

for (const malformed of [
  {...version, sourceCommit: 'f'.repeat(40)},
  {...version, pluginVersion: '1.0.0-y.fffffff'},
  {...version, buildKind: 'development'},
]) {
  test(`actor refuses ${malformed.buildKind}:${malformed.pluginVersion}:${malformed.sourceCommit.slice(0, 7)}`, async () => {
    const f = await fixture();
    try {
      await f.control({version: malformed});
      const pool = await f.pool();
      try {
        const result = await pool.execute(
          'host-root',
          'list_pages',
          {},
          callContext(),
        );
        assert.equal(result.isError, true);
        assert.match(text(result), /VERSION|RELEASE|IDENTITY/);
        await pool.close();
        assert.ok(
          f.connections.every(connection => !connection.transport.connected),
        );
        assert.equal(
          (await f.trace()).some(entry => entry.params?.name === 'tab_session'),
          false,
        );
      } finally {
        await pool.close();
      }
    } finally {
      await f.close();
    }
  });
}

test('same caller first calls share one native actor/bootstrap; version is checked before setup', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      const results = await Promise.all([
        pool.execute('host-root', 'get_server_version', {}, callContext()),
        pool.execute(
          'host-root',
          'list_pages',
          {ownership: 'mine'},
          callContext(),
        ),
      ]);
      assert.ok(results.every(result => !result.isError));
      assert.equal(f.connections.length, 1);
      const calls = (await f.trace()).filter(
        entry => entry.method === 'tools/call',
      );
      const setup = calls.filter(entry => entry.params?.name === 'tab_session');
      assert.equal(setup.length, 1);
      assert.deepEqual(setup[0].params?.arguments, {
        action: 'bootstrap',
        client: 'omp',
        conversationId: 'host-root',
      });
      const actorCalls = calls.filter(
        entry => entry.pid === setup[0].pid && entry.method === 'tools/call',
      );
      assert.equal(actorCalls[0].params?.name, 'get_server_version');
      assert.notEqual(actorCalls[1].params?.name, 'list_pages');
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('different caller IDs connect and bootstrap concurrently without a shared identity switch', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      await f.control({hold: 'tab_session'});
      const first = pool.execute(
        'host-root',
        'list_pages',
        {ownership: 'mine'},
        callContext('host-root'),
      );
      const second = pool.execute(
        'host-task',
        'list_pages',
        {ownership: 'mine'},
        callContext('host-task'),
      );
      await f.until(
        entries =>
          entries.filter(
            entry => entry.event === 'held' && entry.name === 'tab_session',
          ).length === 2,
      );
      const held = (await f.trace()).filter(entry => entry.event === 'held');
      assert.equal(new Set(held.map(entry => entry.pid)).size, 2);
      for (const entry of held) {
        await f.release(entry.pid, 'tab_session');
      }
      const [a, b] = await Promise.all([first, second]);
      assert.match(text(a), /host-root/);
      assert.match(text(b), /host-task/);
      assert.notEqual(
        a.details.structuredContent.pid,
        b.details.structuredContent.pid,
      );
    } finally {
      await f.releaseAll();
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('SESSION_IN_USE denies once without polling; next explicit call retries the same host identity', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      await f.control({bootstrapFailure: 'SESSION_IN_USE'});
      const denied = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      assert.match(text(denied), /SESSION_IN_USE/);
      await setImmediate();
      let calls = await f.trace();
      assert.equal(
        calls.filter(entry => entry.params?.name === 'tab_session').length,
        1,
      );
      assert.equal(
        calls.some(entry => entry.event === 'effect'),
        false,
      );
      await f.control({bootstrapFailure: undefined});
      assert.equal(
        (await pool.execute('host-root', 'list_pages', {}, callContext()))
          .isError,
        undefined,
      );
      calls = await f.trace();
      assert.deepEqual(
        calls
          .filter(entry => entry.params?.name === 'tab_session')
          .map(entry => entry.params?.arguments?.conversationId),
        ['host-root', 'host-root'],
      );
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('a release changed after installation never receives actor bootstrap or browser calls', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      await f.control({version: {...version, sourceCommit: 'f'.repeat(40)}});
      const result = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      assert.match(text(result), /VERSION|RELEASE|IDENTITY/);
      const calls = await f.trace();
      assert.equal(
        calls.some(
          entry =>
            entry.params?.name === 'tab_session' || entry.event === 'effect',
        ),
        false,
      );
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('uncertain native transport death never replays mutation and only the next explicit call restores', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      await pool.execute('host-root', 'list_pages', {}, callContext());
      const oldClosed = f.connections[0].transport.onClose;
      await f.control({dieAfterEffect: 'evaluate_script'});
      const result = await pool.execute(
        'host-root',
        'evaluate_script',
        {pageId: 1, function: '() => 1'},
        callContext(),
      );
      assert.equal(result.isError, true);
      await setImmediate();
      assert.equal(
        (await f.trace()).filter(
          entry => entry.event === 'effect' && entry.name === 'evaluate_script',
        ).length,
        1,
      );
      assert.equal(f.connections.length, 1);
      await f.control({dieAfterEffect: undefined});
      const restored = await pool.execute(
        'host-root',
        'get_server_version',
        {},
        callContext(),
      );
      assert.equal(restored.isError, undefined);
      assert.equal(f.connections.length, 2);
      assert.match(
        text(
          await pool.execute(
            'host-root',
            'take_snapshot',
            {pageId: 1},
            callContext(),
          ),
        ),
        /TAB_LIST_REQUIRED/,
      );
      await pool.execute('host-root', 'list_pages', {}, callContext());
      oldClosed?.();
      assert.equal(
        (
          await pool.execute(
            'host-root',
            'take_snapshot',
            {pageId: 1},
            callContext(),
          )
        ).isError,
        undefined,
      );
      assert.equal(f.connections.length, 2);
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('a generation-bound dispatched click lost with its actor is uncertain, not a setup refusal', async () => {
  const f = await fixture();
  const pool = await f.pool();
  try {
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {},
      callContext(),
    );
    const generation = listed.details.structuredContent.agentBrowser.generation;
    const stale = await pool.execute(
      'host-root',
      'click',
      {pageId: 1, uid: 'fixture', browserGeneration: 'stale-generation'},
      callContext(),
    );
    assert.equal(
      stale.details.structuredContent.errorCode,
      'BROWSER_GENERATION_MISMATCH',
    );
    assert.equal(
      (await f.trace()).some(entry => entry.params?.name === 'click'),
      false,
    );

    await f.control({dieAfterEffect: 'click'});
    const lost = await pool.execute(
      'host-root',
      'click',
      {pageId: 1, uid: 'fixture', browserGeneration: generation},
      callContext(),
    );
    assert.equal(lost.isError, true);
    assert.equal(
      lost.details.structuredContent.errorCode,
      'BROWSER_CALL_UNCERTAIN',
    );
    assert.notEqual(
      lost.details.structuredContent.agentBrowser.generation,
      generation,
    );
    assert.doesNotMatch(text(lost), /FIXTURE_RESUME_SECRET|host-root/);
    assert.equal(text(lost).includes(f.root), false);
    const trace = await f.trace();
    assert.equal(
      trace.filter(entry => entry.params?.name === 'click').length,
      1,
    );
    assert.equal(
      trace.filter(entry => entry.event === 'effect' && entry.name === 'click')
        .length,
      1,
    );
    assert.equal(f.connections.length, 1);
  } finally {
    await pool.close();
    await f.close();
  }
});

test('pre-dispatch lease refusal and a bound caller abort retain their distinct outcomes', async () => {
  const f = await fixture();
  const pool = await f.pool();
  try {
    await f.control({bootstrapFailure: 'SESSION_IN_USE'});
    const refused = await pool.execute(
      'host-root',
      'click',
      {pageId: 1, uid: 'fixture'},
      callContext(),
    );
    assert.equal(refused.details.structuredContent.errorCode, 'SESSION_IN_USE');
    assert.equal(
      (await f.trace()).some(entry => entry.params?.name === 'click'),
      false,
    );

    await f.control({bootstrapFailure: undefined, hold: 'click'});
    const listed = await pool.execute(
      'host-root',
      'list_pages',
      {},
      callContext(),
    );
    const controller = new AbortController();
    const reason = new Error('FIXTURE_CALLER_ABORT');
    const pending = pool.execute(
      'host-root',
      'click',
      {
        pageId: 1,
        uid: 'fixture',
        browserGeneration:
          listed.details.structuredContent.agentBrowser.generation,
      },
      callContext('host-root', controller.signal),
    );
    await f.until(entries =>
      entries.some(entry => entry.event === 'held' && entry.name === 'click'),
    );
    controller.abort(reason);
    await assert.rejects(pending, error => error === reason);
    assert.equal(
      (await f.trace()).filter(entry => entry.params?.name === 'click').length,
      1,
    );
  } finally {
    await f.releaseAll();
    await pool.close();
    await f.close();
  }
});

for (const interrupted of [
  'get_server_version',
  'tab_session',
  'evaluate_script',
]) {
  test(`attachment loss before ${interrupted} send cannot forward onto its replacement`, async () => {
    const f = await fixture();
    const connect = f.bridge.connectToServer;
    let armed = interrupted !== 'evaluate_script';
    let replaced = false;
    f.bridge.connectToServer = async (...args) => {
      const connection = await connect(...args);
      if (f.connections.length !== 1) {
        return connection;
      }
      const link = connection.transport;
      const request = link.request.bind(link);
      link.request = async (method, params, options) => {
        if (
          armed &&
          !replaced &&
          method === 'tools/call' &&
          params?.name === interrupted
        ) {
          replaced = true;
          // Реальный HostLink ждёт новое вложение до отправки уже принятого запроса.
          const attaching = link.retarget(
            native.buildServerSpec({
              ...f.config,
              args: [...f.config.args, '--replacement'],
            }),
          );
          const pending = request(method, params, options);
          void pending.catch(() => {});
          await attaching;
          return await pending;
        }
        return await request(method, params, options);
      };
      return connection;
    };
    try {
      const pool = await f.pool();
      try {
        if (interrupted === 'evaluate_script') {
          assert.equal(
            (await pool.execute('host-root', 'list_pages', {}, callContext()))
              .isError,
            undefined,
          );
          armed = true;
        }
        const result = await pool.execute(
          'host-root',
          interrupted === 'evaluate_script' ? interrupted : 'list_pages',
          interrupted === 'evaluate_script'
            ? {pageId: 1, function: '() => 1'}
            : {},
          callContext(),
        );
        assert.equal(replaced, true);
        assert.equal(result.isError, true);
        const trace = await f.trace();
        const replacement = trace
          .filter(entry => entry.event === 'started')
          .at(-1);
        assert.ok(replacement);
        assert.equal(
          trace.some(
            entry =>
              entry.pid === replacement.pid &&
              entry.params?.name === interrupted,
          ),
          false,
        );
        assert.equal(
          (await pool.execute('host-root', 'list_pages', {}, callContext()))
            .isError,
          undefined,
        );
      } finally {
        await pool.close();
      }
    } finally {
      await f.close();
    }
  });
}

test('a page request admitted before a concurrent first list cannot borrow that list', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      await f.control({hold: 'list_pages'});
      const listing = pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      await f.until(entries =>
        entries.some(
          entry => entry.event === 'held' && entry.name === 'list_pages',
        ),
      );
      const stale = pool.execute(
        'host-root',
        'take_snapshot',
        {pageId: 1},
        callContext(),
      );
      const held = (await f.trace()).find(entry => entry.event === 'held');
      assert.ok(held);
      await f.release(held.pid, 'list_pages');
      await listing;
      assert.match(text(await stale), /TAB_LIST_REQUIRED/);
      assert.equal(
        (await f.trace()).some(entry => entry.params?.name === 'take_snapshot'),
        false,
      );
      assert.equal(
        (
          await pool.execute(
            'host-root',
            'take_snapshot',
            {pageId: 1},
            callContext(),
          )
        ).isError,
        undefined,
      );
    } finally {
      await f.releaseAll();
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('close drains admitted bootstrap and does not leak its actor into another factory', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    await f.control({hold: 'tab_session'});
    const pending = pool.execute('host-root', 'list_pages', {}, callContext());
    await f.until(entries => entries.some(entry => entry.event === 'held'));
    let closed = false;
    const closing = pool.close().then(() => {
      closed = true;
    });
    await setImmediate();
    assert.equal(closed, false);
    const held = (await f.trace()).find(entry => entry.event === 'held');
    assert.ok(held);
    await f.release(held.pid, 'tab_session');
    await pending;
    await closing;
    assert.ok(
      f.connections.every(connection => !connection.transport.connected),
    );
    assert.match(
      text(
        await pool.execute(
          'host-next',
          'get_server_version',
          {},
          callContext('host-next'),
        ),
      ),
      /CLOSED/,
    );
    await f.control({hold: undefined});
    const next = await f.pool();
    try {
      assert.equal(
        (await next.execute('host-root', 'list_pages', {}, callContext()))
          .isError,
        undefined,
      );
    } finally {
      await next.close();
    }
  } finally {
    await f.close();
  }
});

test('ordinary SDK MCPTool errors, progress and abort survive the per-call actor path', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      await pool.execute('host-root', 'list_pages', {}, callContext());
      await f.control({callFailure: 'click2', progress: true});
      const updates: unknown[] = [];
      const failed = await pool.execute(
        'host-root',
        'click2',
        {pageId: 1},
        callContext('host-root', undefined, update => updates.push(update)),
      );
      assert.equal(failed.isError, true);
      assert.match(text(failed), /FIXTURE_TOOL_ERROR/);
      assert.ok(updates.length > 0);
      await f.control({hold: 'wait_for'});
      const controller = new AbortController();
      const pending = pool.execute(
        'host-root',
        'wait_for',
        {pageId: 1},
        callContext('host-root', controller.signal),
      );
      await f.until(entries =>
        entries.some(
          entry => entry.event === 'held' && entry.name === 'wait_for',
        ),
      );
      controller.abort();
      await assert.rejects(pending, {name: 'AbortError'});
      const held = (await f.trace()).find(
        entry => entry.event === 'held' && entry.name === 'wait_for',
      );
      assert.ok(held);
      await f.release(held.pid, 'wait_for');
      assert.equal(
        (await f.trace()).filter(entry => entry.params?.name === 'wait_for')
          .length,
        1,
      );
    } finally {
      await f.releaseAll();
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('public tab_session rejects setup/secret actions and returns info without a resume token', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      for (const params of [
        {action: 'resume', resumeToken: 'FIXTURE_RESUME_SECRET'},
        {action: 'bootstrap', client: 'omp', conversationId: 'attacker'},
        {action: 'info', includeResumeToken: true},
        {action: 'info', includeResumeToken: false},
        {action: 'info', resumeToken: 'FIXTURE_RESUME_SECRET'},
        {action: 'info', stateDir: '/foreign'},
      ]) {
        const result = await pool.execute(
          'host-root',
          'tab_session',
          params,
          callContext(),
        );
        assert.equal(result.isError, true);
        assert.doesNotMatch(
          text(result),
          /FIXTURE_RESUME_SECRET|attacker|foreign/,
        );
      }
      const info = await pool.execute(
        'host-root',
        'tab_session',
        {action: 'info'},
        callContext(),
      );
      assert.equal(info.isError, undefined);
      assert.deepEqual(
        (await f.trace())
          .filter(
            entry =>
              entry.params?.name === 'tab_session' &&
              entry.params.arguments?.action === 'info',
          )
          .map(entry => entry.params?.arguments),
        [{action: 'info'}],
      );
      assert.doesNotMatch(text(info), /FIXTURE_RESUME_SECRET|resumeToken/);
      assert.equal(
        (await f.trace()).filter(
          entry =>
            entry.params?.name === 'tab_session' &&
            entry.params.arguments?.action === 'resume',
        ).length,
        0,
      );
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('private session schemas reject retired manual capabilities before public projection and actor activation', async () => {
  const f = await fixture();
  const schema = {
    type: 'object',
    properties: {
      action: {type: 'string', enum: ['info', 'bootstrap']},
      client: {type: 'string', const: 'omp'},
      conversationId: {type: 'string'},
    },
    required: ['action'],
    additionalProperties: false,
  };
  try {
    for (const obsolete of [
      {
        ...schema,
        properties: {
          ...schema.properties,
          action: {type: 'string', enum: ['info', 'resume', 'bootstrap']},
        },
      },
      {
        ...schema,
        properties: {...schema.properties, resumeToken: {type: 'string'}},
      },
      {
        ...schema,
        properties: {
          ...schema.properties,
          includeResumeToken: {type: 'boolean'},
        },
      },
      {...schema, properties: {...schema.properties, client: {type: 'string'}}},
      {...schema, additionalProperties: true},
      {...schema, required: []},
    ]) {
      const tools = f.wireTools.map(tool =>
        tool.name === 'tab_session' ? {...tool, inputSchema: obsolete} : tool,
      );
      assert.throws(() => publicTools(tools), {
        code: 'BROWSER_CATALOG_INVALID',
      });
      const pool = await f.pool();
      const listing = spyOn(f.bridge, 'listTools').mockResolvedValue(tools);
      try {
        const rejected = await pool.execute(
          'schema-caller',
          'list_pages',
          {},
          callContext('schema-caller'),
        );
        assert.equal(rejected.isError, true);
        assert.match(text(rejected), /BROWSER_CATALOG_MISMATCH/);
        assert.equal(
          (await f.trace()).some(entry => entry.params?.name === 'tab_session'),
          false,
        );
      } finally {
        listing.mockRestore();
        await pool.close();
      }
    }
  } finally {
    await f.close();
  }
});

test('a real native actor lease denies a competing factory until the holder closes, then explicit retry restores', async () => {
  const f = await fixture();
  try {
    const holder = await f.pool();
    const contender = await f.pool();
    try {
      await holder.execute('host-root', 'list_pages', {}, callContext());
      const original = await holder.execute(
        'host-root',
        'tab_session',
        {action: 'info'},
        callContext(),
      );
      const denied = await contender.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      assert.match(JSON.stringify(denied), /SESSION_IN_USE/);
      const count = (await f.trace()).filter(
        entry => entry.params?.name === 'tab_session',
      ).length;
      await setImmediate();
      assert.equal(
        (await f.trace()).filter(entry => entry.params?.name === 'tab_session')
          .length,
        count,
      );
      await holder.close();
      assert.equal(
        (await contender.execute('host-root', 'list_pages', {}, callContext()))
          .isError,
        undefined,
      );
      const restored = await contender.execute(
        'host-root',
        'tab_session',
        {action: 'info'},
        callContext(),
      );
      assert.equal(
        restored.details.structuredContent.sessionId,
        original.details.structuredContent.sessionId,
      );
    } finally {
      await holder.close();
      await contender.close();
    }
  } finally {
    await f.close();
  }
});

test('aborting one waiter does not cancel shared bootstrap and close drains the remaining admitted caller', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      await f.control({hold: 'tab_session'});
      const controller = new AbortController();
      const cancelled = pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext('host-root', controller.signal),
      );
      const admitted = pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      await f.until(entries =>
        entries.some(
          entry => entry.event === 'held' && entry.name === 'tab_session',
        ),
      );
      controller.abort();
      await assert.rejects(cancelled, {name: 'AbortError'});
      let closed = false;
      const closing = pool.close().then(() => {
        closed = true;
      });
      await setImmediate();
      assert.equal(closed, false);
      await f.releaseAll();
      assert.equal((await admitted).isError, undefined);
      await closing;
      const calls = await f.trace();
      assert.equal(
        calls.filter(entry => entry.params?.name === 'tab_session').length,
        1,
      );
      assert.equal(
        calls.filter(
          entry => entry.event === 'effect' && entry.name === 'list_pages',
        ).length,
        1,
      );
      assert.ok(
        f.connections.every(connection => !connection.transport.connected),
      );
    } finally {
      await f.releaseAll();
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('same-ID recovery waits for native retirement while another ID remains independent', async () => {
  const f = await fixture();
  const teardownStarted = Promise.withResolvers<void>();
  const teardownAllowed = Promise.withResolvers<void>();
  try {
    const pool = await f.pool();
    try {
      await pool.execute('host-root', 'list_pages', {}, callContext());
      const actor = f.connections[0];
      const disconnect = f.bridge.disconnectServer;
      f.bridge.disconnectServer = async connection => {
        if (connection === actor) {
          teardownStarted.resolve();
          await teardownAllowed.promise;
        }
        await disconnect(connection);
      };
      const connect = f.bridge.connectToServer;
      let attempts = 0;
      f.bridge.connectToServer = async (...args) => {
        attempts++;
        return await connect(...args);
      };
      await f.control({dieAfterEffect: 'evaluate_script'});
      assert.equal(
        (
          await pool.execute(
            'host-root',
            'evaluate_script',
            {
              pageId: 1,
              function: '() => 1',
            },
            callContext(),
          )
        ).isError,
        true,
      );
      await teardownStarted.promise;
      await f.control({dieAfterEffect: undefined});
      let recovered = false;
      const recovery = pool
        .execute('host-root', 'list_pages', {}, callContext())
        .then(result => {
          recovered = true;
          return result;
        });
      const independent = await pool.execute(
        'host-other',
        'list_pages',
        {},
        callContext('host-other'),
      );
      assert.equal(independent.isError, undefined);
      assert.equal(
        attempts,
        1,
        'only the unrelated ID may connect before retirement',
      );
      assert.equal(recovered, false);
      teardownAllowed.resolve();
      assert.equal((await recovery).isError, undefined);
      assert.equal(attempts, 2);
    } finally {
      teardownAllowed.resolve();
      await pool.close();
    }
  } finally {
    teardownAllowed.resolve();
    await f.close();
  }
});

test('stale generation cannot reuse page IDs after reconnect even after another fresh list', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      const listed = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      const generation =
        listed.details.structuredContent.agentBrowser?.generation;
      assert.equal(typeof generation, 'string');
      await f.control({dieAfterEffect: 'click2'});
      const lost = await pool.execute(
        'host-root',
        'click2',
        {pageId: 1, browserGeneration: generation},
        callContext(),
      );
      assert.equal(lost.isError, true);
      await f.control({dieAfterEffect: undefined});
      const fresh = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      assert.notEqual(
        fresh.details.structuredContent.agentBrowser.generation,
        generation,
      );
      for (const {name, params} of [
        {name: 'list_pages', params: {}},
        {name: 'new_page', params: {url: 'https://example.test'}},
        {name: 'click2', params: {pageId: 1}},
      ]) {
        const result = await pool.execute(
          'host-root',
          name,
          {...params, browserGeneration: generation},
          callContext(),
        );
        assert.equal(result.isError, true);
        assert.equal(
          result.details.structuredContent.errorCode,
          'BROWSER_GENERATION_MISMATCH',
        );
      }
      assert.equal(
        (await f.trace()).filter(
          entry => entry.event === 'effect' && entry.name === 'click2',
        ).length,
        1,
      );
      assert.equal(
        (await f.trace()).some(
          entry => 'browserGeneration' in (entry.params?.arguments ?? {}),
        ),
        false,
      );
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('CDP admission loss rotates generation and cannot be repaired by an unrelated list for an old scenario', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      const listed = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      const generation =
        listed.details.structuredContent.agentBrowser?.generation;
      assert.equal(typeof generation, 'string');
      await f.control({
        responseTool: 'click2',
        response: {
          isError: true,
          content: [{type: 'text', text: 'TAB_LIST_REQUIRED'}],
          structuredContent: {errorCode: 'TAB_LIST_REQUIRED'},
        },
      });
      const denied = await pool.execute(
        'host-root',
        'click2',
        {pageId: 1, browserGeneration: generation},
        callContext(),
      );
      assert.notEqual(
        denied.details.structuredContent.agentBrowser.generation,
        generation,
      );
      assert.match(
        text(
          await pool.execute(
            'host-root',
            'take_snapshot',
            {pageId: 1},
            callContext(),
          ),
        ),
        /TAB_LIST_REQUIRED/,
      );
      await f.control({responseTool: undefined});
      const fresh = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      const stale = await pool.execute(
        'host-root',
        'click2',
        {pageId: 1, browserGeneration: generation},
        callContext(),
      );
      assert.equal(
        stale.details.structuredContent.errorCode,
        'BROWSER_GENERATION_MISMATCH',
      );
      const current = await pool.execute(
        'host-root',
        'click2',
        {
          pageId: 1,
          browserGeneration:
            fresh.details.structuredContent.agentBrowser.generation,
        },
        callContext(),
      );
      assert.equal(current.isError, undefined);
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('a list from before CDP admission loss cannot restore page admission after it completes late', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      const first = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      const generation =
        first.details.structuredContent.agentBrowser?.generation;
      assert.equal(typeof generation, 'string');
      await f.control({hold: 'list_pages'});
      const pending = pool.execute(
        'host-root',
        'list_pages',
        {browserGeneration: generation},
        callContext(),
      );
      await f.until(entries =>
        entries.some(
          entry => entry.event === 'held' && entry.name === 'list_pages',
        ),
      );
      await f.control({
        hold: undefined,
        responseTool: 'click2',
        response: {
          isError: true,
          content: [{type: 'text', text: 'TAB_LIST_REQUIRED'}],
          structuredContent: {errorCode: 'TAB_LIST_REQUIRED'},
        },
      });
      await pool.execute(
        'host-root',
        'click2',
        {pageId: 1, browserGeneration: generation},
        callContext(),
      );
      await f.releaseAll();
      await pending;
      const stale = await pool.execute(
        'host-root',
        'take_snapshot',
        {pageId: 1},
        callContext(),
      );
      assert.equal(stale.isError, true);
      assert.equal(
        stale.details.structuredContent.errorCode,
        'TAB_LIST_REQUIRED',
      );
      assert.equal(
        (await f.trace()).some(entry => entry.params?.name === 'take_snapshot'),
        false,
      );
    } finally {
      await f.releaseAll();
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('one cancelled version waiter cannot abort the shared actor and shutdown drains its surviving waiter', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      await f.control({hold: 'get_server_version'});
      const controller = new AbortController();
      const cancelled = pool.execute(
        'host-root',
        'get_server_version',
        {},
        callContext('host-root', controller.signal),
      );
      const surviving = pool.execute(
        'host-root',
        'get_server_version',
        {},
        callContext(),
      );
      await f.until(entries => entries.some(entry => entry.event === 'held'));
      controller.abort();
      await assert.rejects(cancelled, {name: 'AbortError'});
      const closing = pool.close();
      await f.releaseAll();
      assert.equal((await surviving).isError, undefined);
      await closing;
      assert.equal(f.connections.length, 1);
      assert.ok(
        f.connections.every(connection => !connection.transport.connected),
      );
      assert.equal(
        (await f.trace()).some(entry => entry.params?.name === 'tab_session'),
        false,
      );
    } finally {
      await f.releaseAll();
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('actor refuses removed or conflicting options before creating a child', async () => {
  const f = await fixture();
  try {
    for (const option of [
      '--workspace=/tmp/files',
      '--allowUnrestrictedPaths=false',
      '--experimentalToonFormat=false',
      '--experimentalDataFormat=toon',
      '--config=false',
      '--tabOwnershipDir=0',
    ]) {
      for (const env of [false, true]) {
        await assert.rejects(
          f.pool({
            ...f.config,
            args: [...f.config.args, ...(env ? [] : [option])],
            env: {CDM_EXTRA_ARGS: env ? option : ''},
          }),
          {code: 'BROWSER_PROFILE_UNSUPPORTED'},
        );
        assert.deepEqual(await f.trace(), []);
      }
    }
    await assert.rejects(
      f.pool({
        ...f.config,
        args: [...f.config.args, '--filesystemRoot=/tmp/argv'],
        env: {CDM_FILESYSTEM_ROOT: '/tmp/env'},
      }),
      {code: 'BROWSER_PROFILE_UNSUPPORTED'},
    );
    assert.deepEqual(await f.trace(), []);
  } finally {
    await f.close();
  }
});

test('actor isolates ambient launcher flags and config discovery without rewriting explicit restrictions', async () => {
  const f = await fixture();
  const before = {...process.env};
  const connect = f.bridge.connectToServer;
  const configs: unknown[] = [];
  f.bridge.connectToServer = async (...args) => {
    configs.push(args[1]);
    return await connect(...args);
  };
  process.env.CDM_FILESYSTEM_ROOT = '/unrelated';
  process.env.CDM_EXTRA_ARGS = '--config=/unrelated';
  process.env.CHROME_DEVTOOLS_MCP_CATEGORY_EXPERIMENTAL_THIRD_PARTY = '1';
  try {
    const config = {
      ...f.config,
      args: [
        ...f.config.args,
        '--javascript-evaluation=false',
        '--bring-pages-to-front=false',
        '--performance-crux=false',
        '--usage-statistics=false',
        '--blocked-url-pattern=private.example/*',
        '--experimental-structured-content=false',
      ],
      timeout: 0,
    };
    const saved = structuredClone(config);
    const pool = await f.pool(config);
    try {
      const result = await pool.execute(
        'host-root',
        'get_server_version',
        {},
        callContext(),
      );
      assert.deepEqual(config, saved);
      assert.equal(
        result.details.structuredContent.agentBrowser.structured,
        false,
      );
      assert.equal(
        result.details.structuredContent.agentBrowser.background,
        true,
      );
      assert.equal(configs.length, 1);
      const child = configs[0];
      assert.ok(child && typeof child === 'object');
      assert.deepEqual(Reflect.get(child, 'args'), config.args);
      assert.equal(Reflect.get(child, 'timeout'), 0);
      const env = Reflect.get(child, 'env');
      assert.equal(env.CDM_EXTRA_ARGS, '');
      assert.equal(env.CDM_FILESYSTEM_ROOT, '');
      assert.equal(env.CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY, '1');
      assert.equal(
        env.CHROME_DEVTOOLS_MCP_CATEGORY_EXPERIMENTAL_THIRD_PARTY,
        '',
      );
      const startup = (await f.trace()).find(
        entry => entry.event === 'native-startup',
      );
      assert.ok(startup);
      assert.deepEqual(startup.argv, config.args.slice(1));
      assert.deepEqual(startup.environment, {
        extra: '',
        root: '',
        discovery: '1',
        thirdParty: '',
      });
    } finally {
      await pool.close();
    }
  } finally {
    for (const key of [
      'CDM_FILESYSTEM_ROOT',
      'CDM_EXTRA_ARGS',
      'CHROME_DEVTOOLS_MCP_CATEGORY_EXPERIMENTAL_THIRD_PARTY',
    ]) {
      if (before[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = before[key];
      }
    }
    await f.close();
  }
});

test('scenario metadata respects explicit structured format and background choices without changing the profile', async () => {
  const f = await fixture();
  try {
    for (const entry of [
      {
        args: ['--experimentalStructuredContent=false'],
        structured: false,
        background: false,
      },
      {
        args: ['--experimental-structured-content=false'],
        structured: false,
        background: false,
      },
      {
        args: [
          '--experimentalStructuredContent=true',
          '--bringPagesToFront=false',
        ],
        structured: true,
        background: true,
      },
    ]) {
      const config = {...f.config, args: [...f.config.args, ...entry.args]};
      const before = structuredClone(config);
      const pool = await f.pool(config);
      try {
        const result = await pool.execute(
          'host-root',
          'get_server_version',
          {},
          callContext(),
        );
        const metadata = result.details.structuredContent.agentBrowser;
        assert.equal(metadata.structured, entry.structured);
        assert.equal(metadata.background, entry.background);
        assert.deepEqual(Object.keys(metadata).sort(), [
          'background',
          'generation',
          'structured',
        ]);
        assert.deepEqual(config, before);
      } finally {
        await pool.close();
      }
    }
  } finally {
    await f.close();
  }
});

test('wrapper rejects unknown arguments before actor work and strips only validated generation', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      const invalid = await pool.execute(
        'host-root',
        'new_page',
        {url: 'https://example.test', unexpected: true},
        callContext(),
      );
      assert.equal(invalid.isError, true);
      assert.deepEqual(await f.trace(), []);
      const listed = await pool.execute(
        'host-root',
        'list_pages',
        {},
        callContext(),
      );
      const generation =
        listed.details.structuredContent.agentBrowser?.generation;
      assert.equal(typeof generation, 'string');
      const result = await pool.execute(
        'host-root',
        'click2',
        {pageId: 1, browserGeneration: generation},
        callContext(),
      );
      assert.equal(result.isError, undefined);
      assert.deepEqual(result.details.structuredContent.args, {pageId: 1});
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

test('native MCP content, details, error and images survive removal of only the SDK structured duplicate', async () => {
  const f = await fixture();
  try {
    const pool = await f.pool();
    try {
      await pool.execute('host-root', 'list_pages', {}, callContext());
      const image = {type: 'image', data: 'aGVsbG8=', mimeType: 'image/png'};
      const originalFence = '```json\n{"snapshot":"safe"}\n```';
      const raw = {
        isError: true,
        content: [
          {type: 'text', text: 'Server content'},
          image,
          {type: 'text', text: originalFence},
        ],
        structuredContent: {snapshot: 'safe'},
        _meta: {fixture: 'retained'},
      };
      await f.control({responseTool: 'click2', response: raw});
      const result = await pool.execute(
        'host-root',
        'click2',
        {pageId: 1},
        callContext(),
      );
      assert.equal(result.isError, true);
      assert.deepEqual(result.content, [
        {type: 'text', text: 'Error: Server content'},
        image,
        {type: 'text', text: originalFence},
      ]);
      assert.deepEqual(result.details.rawContent, raw.content);
      assert.deepEqual(result.details.mcpMeta, raw._meta);
      assert.equal(result.details.isError, true);
      assert.equal(result.details.structuredContent.snapshot, 'safe');
      assert.equal(
        result.details.structuredContent.agentBrowser.structured,
        true,
      );
      assert.equal(
        result.details.structuredContent.agentBrowser.background,
        false,
      );
      assert.equal(
        result.details.structuredContent.agentBrowser.tools,
        undefined,
      );
      await f.control({
        response: {
          ...raw,
          isError: undefined,
          content: [
            {type: 'text', text: JSON.stringify(raw.structuredContent)},
          ],
        },
      });
      const echoed = await pool.execute(
        'host-root',
        'click2',
        {pageId: 1},
        callContext(),
      );
      assert.deepEqual(echoed.content, [
        {type: 'text', text: '{"snapshot":"safe"}'},
      ]);
    } finally {
      await pool.close();
    }
  } finally {
    await f.close();
  }
});

for (const code of [
  'STATE_UNSAFE',
  'STATE_CORRUPT',
  'STATE_IO',
  'STATE_CONFLICT',
  'IDENTITY_INVALID',
]) {
  test(`does not classify bootstrap text containing ${code} as a confirmed code`, async () => {
    const f = await fixture();
    try {
      const pool = await f.pool();
      try {
        await f.control({
          bootstrapFailure: `${code}: FIXTURE_RESUME_SECRET /private/fixture-state`,
        });
        const result = await pool.execute(
          'host-root',
          'list_pages',
          {},
          callContext(),
        );
        assert.equal(result.isError, true);
        assert.deepEqual(result.content, [
          {type: 'text', text: 'BROWSER_BOOTSTRAP_FAILED'},
        ]);
        assert.equal(
          result.details.structuredContent.errorCode,
          'BROWSER_BOOTSTRAP_FAILED',
        );
        assert.doesNotMatch(
          JSON.stringify(result),
          /FIXTURE_RESUME_SECRET|fixture-state/,
        );
        const calls = await f.trace();
        assert.equal(
          calls.some(
            entry =>
              entry.params?.name === 'list_pages' || entry.event === 'effect',
          ),
          false,
        );
      } finally {
        await pool.close();
      }
    } finally {
      await f.close();
    }
  });
}
