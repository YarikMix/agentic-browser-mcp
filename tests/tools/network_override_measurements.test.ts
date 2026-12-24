// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert/strict';
import {afterEach, describe, it} from 'node:test';
import sinon from 'sinon';

import type {McpContext} from '../../src/McpContext.js';
import {McpPage} from '../../src/McpPage.js';
import type {NetworkOverrideInput} from '../../src/network/NetworkOverrideRule.js';
import {PageNetworkOverrides} from '../../src/network/PageNetworkOverrides.js';
import {OwnershipError} from '../../src/ownership/types.js';
import {HeapSnapshotManager} from '../../src/processors/HeapSnapshotManager.js';
import {CDPSessionEvent} from '../../src/third_party/browser.js';
import {lighthouseAudit} from '../../src/tools/lighthouse.js';
import {startTrace, stopTrace} from '../../src/tools/performance.js';
import {
  createMockCDPSession,
  createMockMcpResponse,
  createMockPuppeteerBrowser,
  createMockPuppeteerConnection,
  createMockPuppeteerPage,
  createMockPuppeteerTarget,
  createMockRunnerResult,
  createMockServerConfig,
  createMockTabOwnershipContext,
  type MockMcpResponse,
} from '../mocks.js';
import {loadTraceAsBuffer} from '../trace-processing/fixtures/load.js';
import {createConnectedMcpContext} from '../utils.js';

const input: NetworkOverrideInput = {
  match: {url: 'https://api.test/measurement-only'},
  action: {type: 'fulfill', body: 'measurement-only-body'},
  delayMs: 60000,
};

type Measurement = 'start' | 'stop' | 'lighthouse';

async function setup() {
  const firstPptr = createMockPuppeteerPage();
  const secondPptr = createMockPuppeteerPage();
  const url = 'https://example.test/same-page';
  firstPptr.url.returns(url);
  secondPptr.url.returns(url);
  const firstTarget = createMockPuppeteerTarget({
    page: firstPptr,
    targetId: 'measurement-first',
    url,
  });
  const secondTarget = createMockPuppeteerTarget({
    page: secondPptr,
    targetId: 'measurement-second',
    url,
  });
  const connection = createMockPuppeteerConnection();
  const browser = createMockPuppeteerBrowser(connection);
  browser.targets.returns([firstTarget, secondTarget]);
  connection.send.withArgs('Target.getTargets').resolves({
    targetInfos: [firstTarget._getTargetInfo(), secondTarget._getTargetInfo()],
  });
  sinon.stub(McpPage.prototype, 'init').resolves();
  sinon.stub(McpPage.prototype, 'pptrPage').get(function (this: McpPage) {
    return this.target === firstTarget ? firstPptr : secondPptr;
  });
  const ownership = createMockTabOwnershipContext();
  const config = createMockServerConfig({
    performanceCrux: false,
    bringPagesToFront: false,
  });
  const context = await createConnectedMcpContext(browser, {
    tabOwnership: ownership,
    config,
    heapSnapshotManager: sinon.createStubInstance(HeapSnapshotManager),
  });
  const first = context.getPages().find(page => page.target === firstTarget);
  const second = context.getPages().find(page => page.target === secondTarget);
  assert.ok(first);
  assert.ok(second);
  const session = createMockCDPSession();
  firstPptr.createCDPSession.resolves(session);
  const saveFile = sinon
    .stub(context, 'saveFile')
    .resolves({filename: '/tmp/trace.json'});
  const saveTemporaryFile = sinon
    .stub(context, 'saveTemporaryFile')
    .resolves({filepath: '/tmp/report.json'});
  return {
    context,
    first,
    second,
    firstPptr,
    session,
    ownership,
    args: config.resolved,
    saveFile,
    saveTemporaryFile,
    async measure(
      kind: Measurement,
      page: McpPage,
      response = createMockMcpResponse(),
    ) {
      const result = createMockRunnerResult({runWarnings: []});
      await context.withOwnedPage(page.id, async () => {
        if (kind === 'start') {
          await startTrace(config.resolved).handler(
            {params: {reload: false, autoStop: false}, page},
            response,
            context,
          );
        } else if (kind === 'stop') {
          page.setIsRunningPerformanceTrace(true);
          const pptrPage = page === first ? firstPptr : secondPptr;
          pptrPage.tracing.stop.resolves(
            loadTraceAsBuffer('basic-trace.json.gz'),
          );
          await stopTrace(config.resolved).handler(
            {params: {filePath: '/tmp/trace.json'}, page},
            response,
            context,
          );
        } else {
          sinon.stub(page, 'lighthouseSnapshot').resolves(result);
          sinon.stub(page, 'restoreEmulation').resolves();
          await lighthouseAudit(config.resolved).handler(
            {params: {mode: 'snapshot'}, page},
            response,
            context,
          );
        }
      });
      return {response, result};
    },
  };
}

function warnings(response: MockMcpResponse) {
  return response.appendResponseLine
    .getCalls()
    .map(call => call.args[0])
    .filter(line => /network overrides/i.test(line));
}

describe('network override measurements', () => {
  const contexts: McpContext[] = [];
  afterEach(async () => {
    for (const context of contexts.splice(0)) {
      await context.disposeNetworkOverrides();
      context.dispose();
    }
  });

  async function createFixture() {
    const fixture = await setup();
    contexts.push(fixture.context);
    return fixture;
  }

  for (const kind of ['start', 'stop', 'lighthouse'] satisfies Measurement[]) {
    for (const target of ['first', 'second']) {
      it(`${kind} warns only for the target with active delayed fork rules, not its same-URL neighbor: ${target}`, async () => {
        const fixture = await createFixture();
        const {context, first, second, ownership} = fixture;
        await context.addNetworkOverride(first.id, input);
        const list = sinon
          .stub(context, 'listNetworkOverrides')
          .rejects(new Error('Measurement must not reacquire the guard'));
        const controllerList = sinon
          .stub(PageNetworkOverrides.prototype, 'list')
          .throws(new Error('Measurement must not copy rules'));
        ownership.withOwnedTab.resetHistory();
        ownership.withOwnedNetworkTab.resetHistory();
        const page = target === 'first' ? first : second;
        const {response, result} = await fixture.measure(kind, page);
        const lines = warnings(response);
        if (target === 'first') {
          assert.equal(lines.length, 1);
          assert.match(lines[0], /active/i);
          assert.doesNotMatch(lines[0], /api\.test|measurement-only-body/);
        } else {
          assert.deepEqual(lines, []);
        }
        sinon.assert.calledOnceWithExactly(
          ownership.withOwnedTab,
          page.targetId,
          sinon.match.func,
        );
        sinon.assert.notCalled(ownership.withOwnedNetworkTab);
        sinon.assert.notCalled(list);
        sinon.assert.notCalled(controllerList);
        if (kind === 'lighthouse') {
          assert.deepEqual(result.lhr.runWarnings, lines);
          const json = new TextDecoder().decode(
            fixture.saveTemporaryFile.firstCall.args[0],
          );
          assert.doesNotMatch(json, /api\.test|measurement-only-body/);
          if (target === 'first') {
            assert.match(json, /[Nn]etwork overrides/);
          }
        } else if (kind === 'stop') {
          sinon.assert.calledOnceWithExactly(
            fixture.saveFile,
            loadTraceAsBuffer('basic-trace.json.gz'),
            '/tmp/trace.json',
            '.json',
          );
          sinon.assert.calledOnceWithExactly(
            response.attachTraceSummary,
            context.recordedTraces()[0],
          );
          assert.equal(page.isRunningPerformanceTrace(), false);
        }
      });
    }
  }

  for (const kind of ['start', 'stop', 'lighthouse'] satisfies Measurement[]) {
    it(`${kind} has no warning after confirmed clear`, async () => {
      const fixture = await createFixture();
      const {context, first: page} = fixture;
      await context.addNetworkOverride(page.id, input);
      await context.clearNetworkOverrides(page.id);
      const {response, result} = await fixture.measure(kind, page);
      assert.deepEqual(warnings(response), []);
      if (kind === 'lighthouse') {
        assert.deepEqual(result.lhr.runWarnings, []);
      }
    });
  }

  for (const cleared of [false, true]) {
    for (const fails of [false, true]) {
      it(`honors ignoreCache with ${cleared ? 'cleared' : 'active'} rules after reload ${fails ? 'failure' : 'success'}`, async () => {
        const fixture = await createFixture();
        const {context, first: page, firstPptr, args} = fixture;
        await context.addNetworkOverride(page.id, input);
        if (cleared) {
          await context.clearNetworkOverrides(page.id);
        }
        if (fails) {
          firstPptr.goto.onSecondCall().rejects(new Error('Reload failed'));
        }
        const response = createMockMcpResponse();
        const action = context.withOwnedPage(page.id, async () => {
          await startTrace(args).handler(
            {params: {reload: true, autoStop: false, ignoreCache: true}, page},
            response,
            context,
          );
        });
        if (fails) {
          await assert.rejects(action, /Reload failed/);
        } else {
          await action;
        }
        sinon.assert.calledTwice(firstPptr.setCacheEnabled);
        sinon.assert.calledWithExactly(
          firstPptr.setCacheEnabled.firstCall,
          false,
        );
        sinon.assert.calledWithExactly(
          firstPptr.setCacheEnabled.secondCall,
          true,
        );
        assert.equal(warnings(response).length, cleared ? 0 : 1);
      });
    }
  }

  for (const params of [
    {reload: false, autoStop: false, ignoreCache: true},
    {reload: true, autoStop: false},
  ]) {
    it(`does not change cache policy for active rules with ${JSON.stringify(params)}`, async () => {
      const fixture = await createFixture();
      const {context, first: page, firstPptr, args} = fixture;
      await context.addNetworkOverride(page.id, input);
      const response = createMockMcpResponse();
      await context.withOwnedPage(page.id, async () => {
        await startTrace(args).handler({params, page}, response, context);
      });
      sinon.assert.notCalled(firstPptr.setCacheEnabled);
      assert.equal(warnings(response).length, 1);
    });
  }

  it('warns before trace parsing can fail and still saves the raw trace', async () => {
    const fixture = await createFixture();
    const {context, first: page, firstPptr, args, saveFile} = fixture;
    await context.addNetworkOverride(page.id, input);
    page.setIsRunningPerformanceTrace(true);
    const raw = new TextEncoder().encode('{}');
    firstPptr.tracing.stop.resolves(raw);
    const response = createMockMcpResponse();
    await assert.rejects(
      context.withOwnedPage(page.id, async () => {
        await stopTrace(args).handler(
          {params: {filePath: '/tmp/trace.json'}, page},
          response,
          context,
        );
      }),
      /parsing the trace/,
    );
    assert.equal(warnings(response).length, 1);
    sinon.assert.calledOnceWithExactly(
      saveFile,
      raw,
      '/tmp/trace.json',
      '.json',
    );
    assert.deepEqual(context.recordedTraces(), []);
  });

  for (const kind of ['start', 'stop', 'lighthouse'] satisfies Measurement[]) {
    for (const state of ['stopping', 'cleanup_failed', 'scope_lost']) {
      it(`${kind} reports unknown state after ${state} without leaking rules or reacquiring the guard`, async () => {
        const fixture = await createFixture();
        const {context, first: page, session, ownership} = fixture;
        await context.addNetworkOverride(page.id, input);
        let cleanup: Promise<void> | undefined;
        const detached = Promise.withResolvers<void>();
        if (state === 'scope_lost') {
          session.emit(CDPSessionEvent.Disconnected, undefined);
        } else if (state === 'stopping') {
          const entered = Promise.withResolvers<void>();
          session.detach.callsFake(() => {
            entered.resolve();
            return detached.promise;
          });
          cleanup = context.clearNetworkOverridesForConfigChange();
          await entered.promise;
        } else {
          session.send
            .withArgs('Fetch.disable')
            .rejects(new Error('https://api.test/measurement-only'));
          session.detach.rejects(new Error('measurement-only-body'));
          await assert.rejects(
            context.clearNetworkOverrides(page.id),
            /cleanup_failed/,
          );
        }
        ownership.withOwnedTab.resetHistory();
        ownership.withOwnedNetworkTab.resetHistory();
        const output = createMockMcpResponse();
        output.appendResponseLine.callsFake(() => detached.resolve());
        try {
          const {response, result} = await fixture.measure(kind, page, output);
          const lines = warnings(response);
          assert.equal(lines.length, 1);
          assert.match(lines[0], /unknown/i);
          assert.doesNotMatch(lines[0], /api\.test|measurement-only-body/);
          sinon.assert.calledOnceWithExactly(
            ownership.withOwnedTab,
            page.targetId,
            sinon.match.func,
          );
          sinon.assert.notCalled(ownership.withOwnedNetworkTab);
          if (kind === 'lighthouse') {
            assert.deepEqual(result.lhr.runWarnings, lines);
            const json = new TextDecoder().decode(
              fixture.saveTemporaryFile.firstCall.args[0],
            );
            assert.match(json, /unknown/i);
            assert.doesNotMatch(json, /api\.test|measurement-only-body/);
          }
        } finally {
          detached.resolve();
          await cleanup;
          session.send.withArgs('Fetch.disable').resolves({});
          session.detach.resolves();
          if (state === 'cleanup_failed') {
            await context.clearNetworkOverrides(page.id);
          }
        }
      });
    }
  }

  it(
    'keeps Lighthouse active after a real intercepted request completes during navigation',
    {timeout: 2000},
    async () => {
      const {
        context,
        first: page,
        session,
        ownership,
        args,
      } = await createFixture();
      await context.addNetworkOverride(page.id, {...input, delayMs: 0});
      const requestDone = Promise.withResolvers<void>();
      const navigationDone = Promise.withResolvers<void>();
      ownership.withOwnedNetworkRequest.callsFake(async (_target, action) => {
        try {
          await action();
        } finally {
          requestDone.resolve();
        }
      });
      const result = createMockRunnerResult({runWarnings: []});
      sinon.stub(page, 'lighthouseNavigation').callsFake(async () => {
        session.emit('Fetch.requestPaused', {
          requestId: 'measurement-fetch',
          frameId: 'measurement-frame',
          resourceType: 'Fetch',
          request: {
            url: 'https://api.test/measurement-only',
            method: 'GET',
            headers: {},
            initialPriority: 'High',
            referrerPolicy: 'no-referrer',
          },
        });
        await navigationDone.promise;
        return result;
      });
      sinon.stub(page, 'restoreEmulation').resolves();
      const response = createMockMcpResponse();
      const measurement = context.withOwnedPage(page.id, async () => {
        await lighthouseAudit(args).handler(
          {params: {mode: 'navigation'}, page},
          response,
          context,
        );
      });
      try {
        await requestDone.promise;
        sinon.assert.calledWithExactly(session.send, 'Fetch.fulfillRequest', {
          requestId: 'measurement-fetch',
          responseCode: 200,
          responseHeaders: [
            {name: 'content-type', value: 'application/json; charset=utf-8'},
            {name: 'cache-control', value: 'no-store'},
            {name: 'content-length', value: '21'},
          ],
          body: Buffer.from('measurement-only-body').toString('base64'),
        });
        assert.equal(
          context.networkOverrideMeasurementState(page.id),
          'active',
        );
      } finally {
        navigationDone.resolve();
        await measurement;
      }
      const lines = warnings(response);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /active/i);
      assert.deepEqual(result.lhr.runWarnings, lines);
      assert.equal(context.networkOverrideMeasurementState(page.id), 'unknown');
    },
  );

  it('cleans up rejected nested effects without losing the outer scope', async () => {
    const {context, first: page} = await createFixture();
    await context.addNetworkOverride(page.id, input);
    const failure = new Error('Measurement rejected');
    await assert.rejects(
      context.withOwnedPage(page.id, async () => {
        await assert.rejects(
          context.withOwnedPage(page.id, async () => {
            assert.equal(
              context.networkOverrideMeasurementState(page.id),
              'active',
            );
            throw failure;
          }),
          error => error === failure,
        );
        assert.equal(
          context.networkOverrideMeasurementState(page.id),
          'active',
        );
        throw failure;
      }),
      error => error === failure,
    );
    assert.equal(context.networkOverrideMeasurementState(page.id), 'unknown');
  });

  for (const firstToFinish of [0, 1]) {
    it(`retains overlapping effects until the last completion: ${firstToFinish}`, async () => {
      const {context, first: page} = await createFixture();
      await context.addNetworkOverride(page.id, input);
      const entered = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      const finish = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      const actions = finish.map((completion, index) =>
        context.withOwnedPage(page.id, async () => {
          entered[index].resolve();
          await completion.promise;
        }),
      );
      try {
        await Promise.all(entered.map(entry => entry.promise));
        assert.equal(
          context.networkOverrideMeasurementState(page.id),
          'active',
        );
        finish[firstToFinish].resolve();
        await actions[firstToFinish];
        assert.equal(
          context.networkOverrideMeasurementState(page.id),
          'active',
        );
      } finally {
        for (const completion of finish) {
          completion.resolve();
        }
        await Promise.all(actions);
      }
      assert.equal(context.networkOverrideMeasurementState(page.id), 'unknown');
    });
  }

  it('does not read another page, a missing page or state outside its active ownership scope', async () => {
    const fixture = await createFixture();
    const {context, first, second, ownership} = fixture;
    await context.addNetworkOverride(first.id, input);
    assert.equal(context.networkOverrideMeasurementState(first.id), 'unknown');
    await context.withOwnedPage(second.id, async () => {
      assert.equal(
        context.networkOverrideMeasurementState(first.id),
        'unknown',
      );
      assert.equal(context.networkOverrideMeasurementState(-1), 'unknown');
      assert.equal(
        context.networkOverrideMeasurementState(second.id),
        'inactive',
      );
    });
    ownership.withOwnedTab.rejects(new OwnershipError('TAB_OWNED_BY_OTHER'));
    const response = createMockMcpResponse();
    await assert.rejects(
      context.withOwnedPage(first.id, async () => {
        await startTrace(fixture.args).handler(
          {params: {reload: false, autoStop: false}, page: first},
          response,
          context,
        );
      }),
      /TAB_OWNED_BY_OTHER/,
    );
    sinon.assert.notCalled(response.appendResponseLine);
    assert.equal(context.networkOverrideMeasurementState(first.id), 'unknown');
  });
});
