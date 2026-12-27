// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {ClickObservation} from '../src/ClickDiagnostic.js';
import {TextSnapshot} from '../src/TextSnapshot.js';
import {
  CdpFrame,
  CDPSessionEvent,
  type HTTPRequest,
  type Protocol,
} from '../src/third_party/browser.js';
import {click} from '../src/tools/input.js';
import {readClickObservationMessage} from '../src/utils/clickObservation.js';
import {raceWithTimeout} from '../src/utils/raceWithTimeout.js';

import {
  createHandlerMocks,
  createMockClickObservation,
  createMockElementHandle,
  createMockPuppeteerPage,
} from './mocks.js';
import {serverHooks} from './server.js';
import {html, withMcpContext} from './utils.js';

describe('ClickDiagnostic', () => {
  const server = serverHooks();

  it('reports canceled submit and independent fetch', async () => {
    let submissions = 0;
    let release: (() => void) | undefined;
    server.addRoute('/click-api', (_request, response) => {
      submissions++;
      release = () => {
        response.writeHead(503, {'Content-Type': 'text/plain'});
        response.end('Fixture');
      };
    });
    server.addHtmlRoute(
      '/click-source',
      html`
        <form><button>Send</button></form>
        <script>
          document.querySelector('form').addEventListener('submit', event => {
            event.preventDefault();
            fetch('/click-api', {method: 'POST'});
          });
        </script>
      `,
    );
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.goto(server.getRoute('/click-source'));
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      const send = sinon.spy(target, 'click');
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      const first = response.clickDiagnostic;
      assert.ok(first);
      assert.equal(first.form?.defaultPrevented, true);
      assert.equal(first.network?.requests[0]?.method, 'POST');
      assert.equal(first.network?.requests[0]?.state, 'pending');
      assert.ok(release);
      release();
      await page.pptrPage.waitForNetworkIdle({idleTime: 20, timeout: 2000});
      const revision = await context.getNavigationOwnershipRevision(page.id);
      assert.ok(revision);
      const later = page.readClickDiagnostic(revision);
      assert.ok(later?.late?.network);
      assert.equal(later.late.network.requests[0]?.httpStatus, 503);
      assert.equal(first.late, undefined);
      assert.equal(submissions, 1);
      sinon.assert.calledOnce(send);
    });
  });

  it('ignores previous XHR and foreign frame', async () => {
    const f = await createMockClickObservation();
    try {
      f.request({id: 'previous', type: 'XHR'});
      f.request({id: 'previous-fetch', type: 'Fetch'});
      f.observation.dispatch();
      f.request({
        id: 'previous',
        type: 'XHR',
        method: 'GET',
        redirectStatus: 302,
      });
      f.response(200, 'previous');
      f.finished('previous');
      f.request({id: 'foreign', frameId: 'child'});
      f.request({id: 'stale', loaderId: 'previous'});
      f.request({id: 'own', type: 'XHR', method: 'PUT'});
      const first = f.observation.finish();
      assert.ok(first.network);
      assert.equal(first.network.observed, 1);
      assert.equal(first.network.requests.length, 1);
      assert.equal(first.network.requests[0]?.type, 'xhr');
      assert.equal(first.network.requests[0]?.method, 'PUT');
      assert.equal(first.network.requests[0]?.state, 'pending');
      assert.equal(first.network.requests[0]?.redirects, undefined);
      f.request({
        id: 'previous-fetch',
        type: 'Fetch',
        method: 'GET',
        redirectStatus: 307,
      });
      f.response(503, 'previous-fetch');
      f.finished('previous-fetch');
      f.response(200, 'own');
      f.finished('own');
      const later = f.observation.readLate('revision-a');
      assert.ok(later?.late?.network);
      assert.equal(later.late.network.observed, 1);
      assert.equal(later.late.network.requests.length, 1);
      assert.equal(later.late.network.requests[0]?.method, 'PUT');
      assert.equal(later.late.network.requests[0]?.state, 'finished');
      assert.equal(later.late.network.requests[0]?.httpStatus, 200);
      assert.equal(later.late.network.requests[0]?.redirects, undefined);
      assert.doesNotMatch(
        JSON.stringify(first),
        /PRIVATE|example|requestId|loaderId|frameId/,
      );
    } finally {
      f.observation.dispose();
    }
  });

  it('keeps original click facts when late network finishes', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      f.request();
      f.observation.returned();
      const first = f.observation.finish();
      const original = JSON.stringify(first);
      assert.equal(first.network?.requests[0]?.method, 'POST');
      assert.equal(first.network?.requests[0]?.state, 'pending');
      clock.tick(12);
      f.response();
      clock.tick(8);
      f.finished();
      const later = f.observation.readLate('revision-a');
      assert.equal(later?.late?.network?.requests[0]?.httpStatus, 503);
      assert.equal(later?.late?.network?.requests[0]?.responseMs, 12);
      assert.equal(later?.late?.network?.requests[0]?.completedMs, 20);
      assert.equal(later?.dispatch, 'returned');
      assert.equal(first.late, undefined);
      assert.equal(JSON.stringify(first), original);
      assert.strictEqual(f.observation.finish(), first);
      assert.equal(Object.isFrozen(first.network?.requests[0]), true);
      clock.tick(4980);
      assert.equal(
        f.observation.readLate('revision-a')?.late?.state,
        'complete',
      );
      assert.equal(f.session.listenerCount('Network.loadingFinished'), 0);
    } finally {
      f.observation.dispose();
      assert.equal(clock.countTimers(), 0);
      clock.restore();
    }
  });

  it('retains independent network evidence when DOM enrichment is disposed', async () => {
    const f = await createMockClickObservation();
    try {
      f.observation.disposeDom();
      f.observation.dispatch();
      f.request();
      f.observation.returned();
      const first = f.observation.finish();
      assert.equal(first.dispatch, 'returned');
      assert.equal(first.delivery, 'unknown');
      assert.equal(first.events, undefined);
      assert.equal(first.network?.observation, 'available');
      assert.equal(first.network?.requests[0]?.method, 'POST');
    } finally {
      f.observation.dispose();
    }
  });

  it('admits late requests at 4999ms but not 5000ms and never extends retention', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      clock.tick(10);
      f.observation.finish();
      clock.tick(4989);
      f.request({id: 'before'});
      clock.tick(1);
      f.request({id: 'boundary'});
      f.response(200, 'before');
      f.finished('before');
      assert.equal(
        f.observation.readLate('revision-a')?.late?.network?.requests.length,
        1,
      );
      clock.tick(55009);
      assert.ok(f.observation.readLate('revision-a'));
      clock.tick(1);
      assert.equal(f.observation.readLate('revision-a'), undefined);
      assert.equal(clock.countTimers(), 0);
    } finally {
      f.observation.dispose();
      clock.restore();
    }
  });

  for (const loss of [
    'close',
    'disconnect',
    'dispose',
    'revision',
    'document',
  ]) {
    it(`does not retain evidence after ${loss}`, async () => {
      const f = await createMockClickObservation();
      try {
        f.observation.dispatch();
        f.request();
        const first = f.observation.finish();
        if (loss === 'close') {
          f.page.emit('close', undefined);
        } else if (loss === 'disconnect') {
          f.session.emit(CDPSessionEvent.Disconnected, undefined);
        } else if (loss === 'dispose') {
          f.observation.dispose();
        } else if (loss === 'document') {
          f.frame._loaderId = 'replacement';
        }
        assert.equal(
          f.observation.readLate(
            loss === 'revision' ? 'changed' : 'revision-a',
          ),
          undefined,
        );
        assert.equal(first.network?.requests[0]?.state, 'pending');
        assert.equal(f.session.listenerCount('Network.loadingFinished'), 0);
      } finally {
        f.observation.dispose();
      }
    });
  }

  it('bounds records, transitions, counters and milliseconds across primary and late', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      for (let index = 0; index < 15; index++) {
        f.request({id: `initial-${index}`});
      }
      const first = f.observation.finish();
      f.request({id: 'last'});
      for (let index = 0; index < 65540; index++) {
        f.request({id: 'overflow'});
      }
      for (let index = 0; index < 12; index++) {
        f.session.emit('Page.navigatedWithinDocument', {
          frameId: 'main',
          url: `https://example.test/source#${index}`,
          navigationType: 'fragment',
        });
      }
      const late = f.observation.readLate('revision-a')?.late;
      assert.equal(first.network?.requests.length, 15);
      assert.equal(late?.network?.requests.length, 1);
      assert.equal(late?.network?.observed, 65535);
      assert.equal(late?.network?.dropped, 65535);
      assert.equal(late?.network?.truncated, true);
      assert.equal(late?.effects?.events.length, 8);
      assert.equal(late?.effects?.truncated, true);
    } finally {
      f.observation.dispose();
      clock.restore();
    }
  });

  it('clamps long primary timings without inventing a late completion', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    });
    const now = sinon.stub(performance, 'now').returns(0);
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      f.request();
      now.returns(86400001);
      f.response();
      f.finished();
      f.observation.returned();
      const first = f.observation.finish();
      assert.equal(first.elapsedMs, 86400000);
      assert.equal(first.network?.requests[0]?.responseMs, 86400000);
      assert.equal(first.network?.requests[0]?.completedMs, 86400000);
      assert.equal(first.network?.truncated, true);
      assert.notEqual(
        f.observation.readLate('revision-a')?.late?.state,
        'complete',
      );
    } finally {
      f.observation.dispose();
      now.restore();
      clock.restore();
    }
  });

  it('revokes a completed tail when its exact session disconnects after listener quiescence', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      f.observation.finish();
      clock.tick(5000);
      assert.equal(f.session.listenerCount('Network.loadingFinished'), 0);
      f.session.emit(CDPSessionEvent.Disconnected, undefined);
      assert.equal(f.observation.readLate('revision-a'), undefined);
      assert.equal(clock.countTimers(), 0);
    } finally {
      f.observation.dispose();
      clock.restore();
    }
  });

  it('preserves a memory-cache event when response disk-cache flags are false', async () => {
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      f.request();
      f.session.emit('Network.requestServedFromCache', {requestId: 'request'});
      f.session.emit('Network.responseReceived', {
        requestId: 'request',
        loaderId: 'old',
        frameId: 'main',
        type: 'Fetch',
        timestamp: 1,
        hasExtraInfo: false,
        response: {
          url: 'https://api.example.test/private',
          status: 200,
          statusText: 'Fixture',
          headers: {},
          mimeType: 'text/plain',
          charset: 'utf-8',
          connectionReused: false,
          connectionId: 1,
          encodedDataLength: 0,
          securityState: 'unknown',
          fromDiskCache: false,
          fromPrefetchCache: false,
        },
      });
      assert.equal(
        f.observation.finish().network?.requests[0]?.fromCache,
        true,
      );
    } finally {
      f.observation.dispose();
    }
  });

  it('does not retain a network tail after caller cancellation', async () => {
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      f.request();
      await f.observation.stop(AbortSignal.abort());
      const first = f.observation.finish();
      assert.equal(first.dispatch, 'attempted');
      assert.equal(first.network?.requests[0]?.state, 'pending');
      assert.equal(first.network?.observation, 'partial');
      assert.equal(f.observation.readLate('revision-a'), undefined);
    } finally {
      f.observation.dispose();
    }
  });

  it('disposes the network tail when caller cancellation arrives during asynchronous stop', async () => {
    let release: (() => void) | undefined;
    server.addRoute('/click-stop-api', (_request, response) => {
      release = () => response.end('Fixture');
    });
    server.addHtmlRoute(
      '/click-stop-source',
      "<button onclick=\"fetch('/click-stop-api', {method: 'POST'})\">Send</button>",
    );
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.goto(server.getRoute('/click-stop-source'));
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const frame = target.frame;
      assert.ok(frame instanceof CdpFrame);
      const session = frame._client();
      const requestListeners = session.listenerCount(
        'Network.requestWillBeSent',
      );
      const finishedListeners = session.listenerCount(
        'Network.loadingFinished',
      );
      const disconnectedListeners = session.listenerCount(
        CDPSessionEvent.Disconnected,
      );
      const bindingListeners = session.listenerCount('Runtime.bindingCalled');
      const revision = await context.getNavigationOwnershipRevision(page.id);
      assert.ok(revision);
      const observation = page.beginClick({
        count: 1,
        ownershipRevision: revision,
      });
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<{result: {type: 'undefined'}}>();
      let stopping: Promise<void> | undefined;
      const send = sinon.stub(session, 'send').callThrough();
      send
        .withArgs(
          'Runtime.callFunctionOn',
          sinon.match.has('functionDeclaration', 'function() { this.stop(); }'),
          sinon.match({timeout: 200}),
        )
        .callsFake(() => {
          started.resolve();
          return pending.promise;
        });
      try {
        await observation.prepare(target, controller.signal);
        await observation.arm(controller.signal);
        const request = page.pptrPage.waitForRequest(
          server.getRoute('/click-stop-api'),
          {timeout: 2000},
        );
        observation.dispatch();
        await target.click();
        observation.returned();
        await request;
        stopping = observation.stop(controller.signal);
        await raceWithTimeout(started.promise, {
          timeoutMs: 2000,
          createError: () => new Error('Expected asynchronous click stop'),
        });
        assert.equal(controller.signal.aborted, false);
        controller.abort();
        await stopping;
        const first = observation.finish();
        assert.equal(first.dispatch, 'returned');
        assert.equal(first.delivery, 'observed');
        assert.equal(first.network?.requests[0]?.method, 'POST');
        assert.equal(first.network?.requests[0]?.state, 'pending');
        assert.equal(first.network?.observation, 'partial');
        assert.equal(page.readClickDiagnostic(revision), undefined);
        assert.equal(
          session.listenerCount('Network.requestWillBeSent'),
          requestListeners,
        );
        assert.equal(
          session.listenerCount('Network.loadingFinished'),
          finishedListeners,
        );
        assert.equal(
          session.listenerCount(CDPSessionEvent.Disconnected),
          disconnectedListeners,
        );
        assert.equal(
          session.listenerCount('Runtime.bindingCalled'),
          bindingListeners,
        );
      } finally {
        controller.abort();
        pending.resolve({result: {type: 'undefined'}});
        await stopping;
        observation.dispose();
        release?.();
        send.restore();
      }
    });
  });

  it('accepts in-flight binding packets at the renderer stop barrier but rejects packets after stop or loss', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent('<button>Target</button>');
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const frame = target.frame;
      assert.ok(frame instanceof CdpFrame);
      const session = frame._client();
      let binding: Protocol.Runtime.BindingCalledEvent | undefined;
      const rememberBinding = (
        event: Protocol.Runtime.BindingCalledEvent,
      ): void => {
        if (event.name.startsWith('__agenticClick_')) {
          binding = event;
        }
      };
      session.on('Runtime.bindingCalled', rememberBinding);
      const observation = page.beginClick({count: 1});
      let next: ClickObservation | undefined;
      const send = sinon.stub(session, 'send').callThrough();
      try {
        await observation.prepare(target, new AbortController().signal);
        await observation.arm(new AbortController().signal);
        assert.ok(binding);
        const identity = {
          name: binding.name,
          executionContextId: binding.executionContextId,
        };
        const delayedPacket = (order: number): void => {
          session.emit('Runtime.bindingCalled', {
            ...identity,
            payload: JSON.stringify({
              kind: 'event',
              event: {
                order,
                type: 'click',
                target: 'other',
                trusted: true,
                cancelable: true,
                phase: 'capture',
                button: 0,
                count: 1,
                elapsedMs: 0,
              },
            }),
          });
          session.emit('Runtime.bindingCalled', {
            ...identity,
            payload: JSON.stringify({
              kind: 'settled',
              order,
              phase: 'complete',
              defaultPrevented: false,
            }),
          });
        };
        send
          .withArgs(
            'Runtime.callFunctionOn',
            sinon.match.has(
              'functionDeclaration',
              'function() { this.stop(); }',
            ),
            sinon.match({timeout: 200}),
          )
          .callsFake(async (): Promise<{result: {type: 'undefined'}}> => {
            delayedPacket(1);
            return {result: {type: 'undefined'}};
          });
        observation.dispatch();
        observation.returned();
        await observation.stop();
        const first = observation.finish();
        assert.equal(first.delivery, 'other-target');
        assert.ok(first.events);
        assert.equal(first.events.length, 1);
        assert.equal(first.events[0]?.phase, 'complete');
        delayedPacket(2);
        assert.equal(first.events.length, 1);
        next = page.beginClick({count: 1});
        await next.prepare(target, new AbortController().signal);
        await next.arm(new AbortController().signal);
        next.dispatch();
        delayedPacket(1);
        assert.ok(binding);
        const nextIdentity = {
          name: binding.name,
          executionContextId: binding.executionContextId,
        };
        session.emit('Runtime.executionContextsCleared', undefined);
        session.emit('Runtime.bindingCalled', {
          ...nextIdentity,
          payload: JSON.stringify({
            kind: 'event',
            event: {
              order: 1,
              type: 'click',
              target: 'target',
              trusted: true,
              cancelable: true,
              phase: 'capture',
              button: 0,
              count: 1,
              elapsedMs: 0,
            },
          }),
        });
        next.returned();
        const later = next.finish();
        assert.equal(later.events?.length, 0);
        assert.equal(later.delivery, 'unknown');
        assert.equal(first.events.length, 1);
      } finally {
        session.off('Runtime.bindingCalled', rememberBinding);
        observation.dispose();
        next?.dispose();
        send.restore();
      }
    });
  });

  it('does not retain a tail without a guarded ownership revision', async () => {
    const f = await createMockClickObservation({});
    try {
      f.observation.dispatch();
      f.request();
      assert.equal(f.observation.finish().network?.requests.length, 1);
      assert.equal(f.observation.readLate('revision-a'), undefined);
      assert.equal(f.session.listenerCount('Network.loadingFinished'), 0);
    } finally {
      f.observation.dispose();
    }
  });

  it('records canceled and blocked failures without an invented error class', async () => {
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      f.request();
      f.session.emit('Network.loadingFailed', {
        requestId: 'request',
        timestamp: 1,
        type: 'Fetch',
        errorText: 'PRIVATE',
        canceled: true,
        blockedReason: 'csp',
      });
      const first = f.observation.finish();
      assert.equal(first.network?.requests[0]?.state, 'failed');
      assert.equal(first.network?.requests[0]?.canceled, true);
      assert.equal(first.network?.requests[0]?.blocked, true);
      assert.equal(first.network?.requests[0]?.errorClass, undefined);
    } finally {
      f.observation.dispose();
    }
  });

  it('keeps a primary request window through the existing action wait after 5000ms', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      clock.tick(5001);
      f.request();
      assert.equal(f.observation.finish().network?.requests.length, 1);
      f.request({id: 'too-late'});
      assert.equal(
        f.observation.readLate('revision-a')?.late?.network,
        undefined,
      );
    } finally {
      f.observation.dispose();
      clock.restore();
    }
  });

  for (const child of [false, true]) {
    it(`reports only attributable dialog and popup facts (child=${child})`, async () => {
      const f = await createMockClickObservation();
      try {
        if (child) {
          const childFrame = createMockPuppeteerPage().mainFrame();
          f.page.frames.returns([f.page.mainFrame(), childFrame]);
        }
        f.observation.dispatch();
        f.session.emit('Page.javascriptDialogOpening', {
          frameId: child ? 'child' : 'main',
          url: 'https://example.test/source',
          type: 'alert',
          message: 'PRIVATE',
          hasBrowserHandler: true,
        });
        f.session.emit('Page.windowOpen', {
          url: 'https://other.test/PRIVATE',
          windowName: 'PRIVATE',
          windowFeatures: [],
          userGesture: true,
        });
        const first = f.observation.finish();
        assert.equal(
          first.effects?.observation,
          child ? 'partial' : 'available',
        );
        assert.deepEqual(
          first.effects?.events.map(event => event.type),
          child ? [] : ['dialog', 'popup'],
        );
        assert.doesNotMatch(
          JSON.stringify(first),
          /PRIVATE|other\.test|message|windowName/,
        );
      } finally {
        f.observation.dispose();
      }
    });
  }

  it('shares the eight-transition cap between redirects and document effects', async () => {
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      f.navigation();
      f.request({
        type: 'Document',
        loaderId: 'next',
        url: 'https://example.test/next',
      });
      for (let index = 0; index < 12; index++) {
        f.request({
          type: 'Document',
          loaderId: 'next',
          url: 'https://example.test/next',
          redirectStatus: 302,
        });
      }
      const first = f.observation.finish();
      assert.equal(first.network?.requests[0]?.redirects?.length, 7);
      assert.equal(first.effects?.events.length, 1);
      assert.equal(first.network?.truncated, true);
    } finally {
      f.observation.dispose();
    }
  });

  it('observes native XHR and beacon from one click on the original document', async () => {
    let submissions = 0;
    server.addRoute('/click-signals', (_request, response) => {
      submissions++;
      response.end('Fixture');
    });
    server.addHtmlRoute(
      '/click-signals-source',
      html`
        <button
          onclick="const xhr = new XMLHttpRequest(); xhr.open('POST', '/click-signals'); xhr.send(); navigator.sendBeacon('/click-signals', 'fixture')"
          >Send</button
        >
      `,
    );
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.goto(server.getRoute('/click-signals-source'));
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      await page.pptrPage.waitForNetworkIdle({idleTime: 20, timeout: 2000});
      const types = response.clickDiagnostic?.network?.requests.map(
        request => request.type,
      );
      assert.deepEqual(types?.sort(), ['beacon', 'xhr']);
      assert.equal(submissions, 2);
    });
  });

  it('observes a native popup without following the new target', async () => {
    server.addHtmlRoute('/click-popup', '<p>Fixture popup</p>');
    server.addHtmlRoute(
      '/click-popup-source',
      '<button onclick="window.open(\'/click-popup\')">Open</button>',
    );
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.goto(server.getRoute('/click-popup-source'));
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      const send = sinon.spy(target, 'click');
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      assert.ok(
        response.clickDiagnostic?.effects?.events.some(
          event => event.type === 'popup' && event.userGesture,
        ),
      );
      assert.equal(
        response.clickDiagnostic?.network?.requests.some(
          request => request.type === 'document',
        ),
        false,
      );
      sinon.assert.calledOnce(send);
    });
  });

  it('observes one interrupted real form POST without retrying submit', async () => {
    let submissions = 0;
    let method: string | undefined;
    server.addRoute('/click-interrupted', (request, response) => {
      submissions++;
      method = request.method;
      response.writeHead(200, {
        'Content-Type': 'text/html',
        'Content-Length': 1024,
      });
      response.write('<html><body>Fixture', () => {
        response.destroy();
      });
    });
    server.addHtmlRoute(
      '/click-interrupted-source',
      '<form method="POST" action="/click-interrupted" onsubmit="event.preventDefault();fetch(this.action,{method: this.method.toUpperCase()}).catch(() => {})"><button>Send</button></form>',
    );
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.goto(server.getRoute('/click-interrupted-source'));
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      const send = sinon.spy(target, 'click');
      const failed = Promise.withResolvers<void>();
      const onFailed = (request: HTTPRequest): void => {
        if (
          request.url() === server.getRoute('/click-interrupted') &&
          request.method() === 'POST'
        ) {
          failed.resolve();
        }
      };
      page.pptrPage.on('requestfailed', onFailed);
      const waitForAction = page.waitForEventsAfterAction.bind(page);
      sinon.stub(page, 'waitForEventsAfterAction').callsFake(async action => {
        const result = await waitForAction(action);
        await raceWithTimeout(failed.promise, {
          timeoutMs: 2000,
          createError: () =>
            new Error('Expected the interrupted form POST to fail'),
        });
        return result;
      });
      try {
        await click(args).handler(
          {params: {uid: 'fixture'}, page},
          response,
          context,
        );
        const report = response.clickDiagnostic;
        assert.equal(report?.dispatch, 'returned');
        assert.equal(report?.form?.submitObserved, true);
        assert.equal(report?.form?.defaultPrevented, true);
        assert.equal(
          report?.events?.filter(
            event =>
              event.type === 'submit' &&
              event.trusted &&
              event.target === 'form',
          ).length,
          1,
        );
        assert.equal(report?.network?.requests[0]?.state, 'failed');
        assert.equal(report?.network?.requests[0]?.type, 'fetch');
        assert.equal(report?.network?.requests[0]?.method, 'POST');
        assert.equal(report?.network?.requests[0]?.httpStatus, 200);
        assert.equal(submissions, 1);
        assert.equal(method, 'POST');
        sinon.assert.calledOnceWithExactly(send, {count: 1, button: undefined});
      } finally {
        page.pptrPage.off('requestfailed', onFailed);
      }
    });
  });

  for (const type of ['Fetch', 'XHR', 'Ping'] satisfies Array<
    'Fetch' | 'XHR' | 'Ping'
  >) {
    it(`records ${type}, cache and Service Worker without exposing transport data`, async () => {
      const f = await createMockClickObservation();
      try {
        f.observation.dispatch();
        f.request({type, method: 'PRIVATE'});
        f.response(200);
        f.finished();
        const first = f.observation.finish();
        assert.equal(
          first.network?.requests[0]?.type,
          type === 'Ping' ? 'beacon' : type.toLowerCase(),
        );
        assert.equal(first.network?.requests[0]?.method, 'other');
        assert.equal(first.network?.requests[0]?.state, 'finished');
        assert.equal(first.network?.requests[0]?.fromCache, true);
        assert.equal(first.network?.requests[0]?.fromServiceWorker, false);
        assert.doesNotMatch(
          JSON.stringify(first),
          /PRIVATE|api\.example|headers|postData|wallTime|connectionId/,
        );
      } finally {
        f.observation.dispose();
      }
    });
  }

  for (const [errorText, errorClass] of [
    ['net::ERR_NAME_NOT_RESOLVED', 'dns'],
    ['net::ERR_PROXY_CONNECTION_FAILED', 'proxy'],
    ['net::ERR_CERT_INVALID', 'tls'],
    ['net::ERR_CONNECTION_RESET', 'connection'],
    ['net::ERR_TIMED_OUT', 'network-timeout'],
    ['net::ERR_BLOCKED_BY_CLIENT', 'blocked'],
    ['net::ERR_ABORTED', 'aborted'],
    ['PRIVATE failure', undefined],
  ]) {
    it(`keeps a failed request separate from command success (${errorClass ?? 'unknown'})`, async () => {
      const f = await createMockClickObservation();
      try {
        f.observation.dispatch();
        f.request();
        f.failed(errorText);
        f.observation.returned();
        const first = f.observation.finish();
        assert.equal(first.dispatch, 'returned');
        assert.equal(first.network?.requests[0]?.state, 'failed');
        assert.equal(first.network?.requests[0]?.errorClass, errorClass);
        assert.equal(first.network?.requests[0]?.canceled, false);
        assert.doesNotMatch(JSON.stringify(first), /PRIVATE/);
      } finally {
        f.observation.dispose();
      }
    });
  }

  it('records a bound document request and stops at a cross-origin redirect', async () => {
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      f.navigation();
      f.request({
        type: 'Document',
        loaderId: 'next',
        url: 'https://example.test/next',
      });
      f.request({
        type: 'Document',
        loaderId: 'next',
        url: 'https://other.test/private',
        redirectStatus: 302,
      });
      f.request({id: 'foreign-document', type: 'Fetch', loaderId: 'next'});
      f.response(200, 'request', 'next');
      f.finished();
      const first = f.observation.finish();
      assert.equal(first.network?.requests.length, 1);
      assert.equal(first.network?.requests[0]?.type, 'document');
      assert.equal(first.network?.requests[0]?.redirects?.[0]?.httpStatus, 302);
      assert.equal(
        first.network?.requests[0]?.redirects?.[0]?.origin,
        'other-origin',
      );
      assert.equal(first.network?.requests[0]?.state, 'pending');
      assert.equal(first.network?.observation, 'partial');
      assert.equal(first.effects?.events[0]?.type, 'navigation-start');
      assert.notEqual(
        f.observation.readLate('revision-a')?.late?.state,
        'complete',
      );
    } finally {
      f.observation.dispose();
    }
  });

  it('does not add tracked completions after the source document is replaced', async () => {
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      f.request();
      f.frame._loaderId = 'replacement';
      f.response();
      f.finished();
      const first = f.observation.finish();
      assert.equal(first.network?.requests[0]?.state, 'pending');
      assert.equal(first.network?.requests[0]?.httpStatus, undefined);
      assert.equal(first.network?.observation, 'partial');
      assert.equal(f.observation.readLate('revision-a'), undefined);
    } finally {
      f.observation.dispose();
    }
  });

  it('keeps unavailable, empty and partial observations distinct', async () => {
    const missing = new ClickObservation({count: 1});
    missing.dispatch();
    assert.equal(missing.finish().network?.observation, 'unavailable');
    const f = await createMockClickObservation();
    try {
      f.observation.dispatch();
      const first = f.observation.finish();
      assert.equal(first.network?.observation, 'available');
      assert.equal(first.network?.observed, 0);
      f.request({frameId: ''});
      const later = f.observation.readLate('revision-a');
      assert.equal(later?.late?.network?.observation, 'partial');
      assert.equal(later?.late?.network?.dropped, 1);
      assert.notEqual(later?.late?.state, 'complete');
    } finally {
      f.observation.dispose();
    }
  });

  for (const background of [false, true]) {
    it(`submits one real local form to HTTP 503 without retry (background=${background})`, async () => {
      let submissions = 0;
      server.addRoute('/click-submit', (_request, response) => {
        submissions++;
        response.writeHead(503, {'Content-Type': 'text/html'});
        response.end('<p>Fixture failure</p>');
      });
      server.addHtmlRoute(
        '/click-form',
        '<form method="POST" action="/click-submit"><button>Send</button></form>',
      );
      await withMcpContext(async (response, context, args) => {
        const page = background
          ? await context.newPage(true)
          : context.getSelectedMcpPage();
        await page.init({emulateFocus: false});
        await page.pptrPage.goto(server.getRoute('/click-form'));
        using target = await page.pptrPage.$('button');
        assert.ok(target);
        sinon.stub(page, 'getElementByUid').resolves(target);
        const send = sinon.spy(target, 'click');
        await click(args).handler(
          {params: {uid: 'fixture'}, page},
          response,
          context,
        );
        assert.equal(response.clickDiagnostic?.dispatch, 'returned');
        assert.equal(
          response.clickDiagnostic?.network?.requests[0]?.type,
          'document',
        );
        assert.equal(
          response.clickDiagnostic?.network?.requests[0]?.httpStatus,
          503,
        );
        assert.equal(submissions, 1);
        assert.equal(response.error, undefined);
        sinon.assert.calledOnce(send);
        assert.equal(await context.getLateClickDiagnostic(page.id), undefined);
      });
    });
  }

  it('distinguishes pointer delivery from focus and form submission', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(html`
        <form>
          <button><span style="display:block;padding:20px">Send</span></button>
        </form>
        <script>
          document.querySelector('form').addEventListener('submit', () => {
            window.addEventListener('submit', event => event.preventDefault(), {
              once: true,
            });
          });
        </script>
      `);
      page.textSnapshot = await TextSnapshot.create(page);
      const target = [...page.textSnapshot.idToNode.values()].find(
        node => node.role === 'button',
      );
      assert.ok(target);
      await click(args).handler(
        {params: {uid: target.id}, page},
        response,
        context,
      );
      const report = response.clickDiagnostic;
      assert.ok(report);
      assert.equal(report.dispatch, 'returned');
      assert.equal(report.delivery, 'observed');
      assert.equal(report.form?.submitter, 'target');
      assert.equal(report.form?.defaultPrevented, true);
      assert.equal(
        report.events?.filter(event => event.type === 'click' && event.trusted)
          .length,
        1,
      );
      assert.ok(
        report.events?.some(
          event => event.type === 'click' && event.target === 'descendant',
        ),
      );
      assert.equal(report.target?.stable, true);
      assert.equal(report.target?.after?.connected, true);
      assert.doesNotMatch(JSON.stringify(report), /Send|<form|localhost/);
    });
  });

  it('records a cancelled submit when the form itself is the UID target', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(html`
        <form
          aria-label="Target form"
          style="width:320px;height:180px"
          onclick="if (event.target === this) this.requestSubmit(this.querySelector('button'))"
          onsubmit="event.preventDefault()"
        >
          <button>Submit</button>
        </form>
      `);
      page.textSnapshot = await TextSnapshot.create(page);
      const target = [...page.textSnapshot.idToNode.values()].find(
        node => node.role === 'form' && node.name === 'Target form',
      );
      assert.ok(target);
      await click(args).handler(
        {params: {uid: target.id}, page},
        response,
        context,
      );
      const report = response.clickDiagnostic;
      assert.ok(report);
      assert.equal(report.dispatch, 'returned');
      assert.equal(report.delivery, 'observed');
      assert.equal(report.form?.associated, true);
      assert.equal(report.form?.submitObserved, true);
      assert.equal(report.form?.submitter, 'other');
      assert.equal(report.form?.defaultPrevented, true);
      assert.equal(
        report.events?.find(event => event.type === 'submit')?.target,
        'form',
      );
      assert.equal(
        report.events?.find(event => event.type === 'click')?.target,
        'target',
      );
    });
  });

  it('records cancellation after bubbling', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(html`
        <form><button>Send</button></form>
        <script>
          document.querySelector('button').addEventListener('click', () => {
            window.addEventListener('click', event => event.preventDefault(), {
              once: true,
            });
          });
        </script>
      `);
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      const report = response.clickDiagnostic;
      assert.equal(report?.delivery, 'observed');
      const event = report?.events?.find(event => event.type === 'click');
      assert.equal(event?.phase, 'complete');
      assert.equal(event?.bubbleObserved, true);
      assert.equal(event?.defaultPrevented, true);
      assert.equal(report?.form?.submitObserved, undefined);
    });
  });

  it('does not promote a synthetic or unrelated click', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        '<button id="target">Target</button><button id="other">Other</button>',
      );
      using target = await page.pptrPage.$('#target');
      using other = await page.pptrPage.$('#other');
      assert.ok(target);
      assert.ok(other);
      const observation = page.beginClick({count: 1});
      try {
        await observation.prepare(target, new AbortController().signal);
        await observation.arm(new AbortController().signal);
        observation.dispatch();
        await target.evaluate(node => {
          if (node instanceof HTMLElement) {
            node.click();
          }
        });
        await other.click();
        observation.returned();
        await observation.stop();
        const report = observation.finish();
        assert.equal(report.delivery, 'other-target');
        assert.ok(
          report.events?.some(
            event => event.type === 'click' && !event.trusted,
          ),
        );
        assert.ok(
          report.events?.some(
            event =>
              event.type === 'click' &&
              event.trusted &&
              event.target === 'other',
          ),
        );
      } finally {
        observation.dispose();
      }
    });
  });

  it('does not promote a trusted event for another button', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        '<button oncontextmenu="event.preventDefault()">Target</button>',
      );
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const observation = page.beginClick({count: 1, button: 'left'});
      try {
        await observation.prepare(target, new AbortController().signal);
        await observation.arm(new AbortController().signal);
        observation.dispatch();
        await target.click({button: 'right'});
        observation.returned();
        await observation.stop();
        const report = observation.finish();
        assert.notEqual(report.delivery, 'observed');
        assert.ok(
          report.events?.some(event => event.trusted && event.button === 2),
        );
      } finally {
        observation.dispose();
      }
    });
  });

  it('identifies a trusted click on the associated form as another recipient', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        '<form style="position:fixed;inset:0"><button>Target</button></form>',
      );
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const observation = page.beginClick({count: 1});
      try {
        await observation.prepare(target, new AbortController().signal);
        await observation.arm(new AbortController().signal);
        observation.dispatch();
        await page.pptrPage.mouse.click(500, 500);
        observation.returned();
        await observation.stop();
        const report = observation.finish();
        assert.equal(report.delivery, 'other-target');
        assert.equal(report.form?.submitObserved, undefined);
      } finally {
        observation.dispose();
      }
    });
  });

  it('links a child UID to its native submit control without reading form values', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        '<form onsubmit="event.preventDefault()"><button><span>Target</span></button></form>',
      );
      using target = await page.pptrPage.$('span');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      assert.equal(response.clickDiagnostic?.delivery, 'observed');
      assert.equal(response.clickDiagnostic?.form?.associated, true);
      assert.equal(response.clickDiagnostic?.form?.submitter, 'control');
      assert.equal(response.clickDiagnostic?.form?.defaultPrevented, true);
    });
  });

  it('does not report an unknown custom form link as absent', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        '<form><custom-control style="display:block;width:100px;height:40px">Target</custom-control></form>',
      );
      using target = await page.pptrPage.$('custom-control');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      assert.equal(response.clickDiagnostic?.delivery, 'observed');
      assert.equal(response.clickDiagnostic?.form, undefined);
    });
  });

  for (const mode of ['dialog', 'navigation', 'cancellation']) {
    it(`keeps a single input across dialog, navigation and cancellation (${mode})`, async () => {
      if (mode === 'cancellation') {
        const {args, page, context, response} = createHandlerMocks();
        const {handle} = createMockElementHandle();
        const controller = new AbortController();
        page.getElementByUid.resolves(handle);
        handle.click.callsFake(async () => controller.abort());
        await click(args).handler(
          {params: {uid: 'fixture'}, page, signal: controller.signal},
          response,
          context,
        );
        sinon.assert.calledOnceWithExactly(handle.click, {
          count: 1,
          button: undefined,
        });
        sinon.assert.calledOnceWithMatch(response.setClickDiagnostic, {
          dispatch: 'returned',
        });
        return;
      }
      server.addHtmlRoute('/click-finish', '<p>Arrived</p>');
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(
          mode === 'dialog'
            ? '<button onclick="alert(\'fixture\')">Open</button>'
            : `<a href="${server.getRoute('/click-finish')}">Open</a>`,
        );
        using target = await page.pptrPage.$('button, a');
        assert.ok(target);
        sinon.stub(page, 'getElementByUid').resolves(target);
        const send = sinon.spy(target, 'click');
        const frame = target.frame;
        assert.ok(frame instanceof CdpFrame);
        const session = frame._client();
        const baseline = session.listenerCount('Runtime.bindingCalled');
        try {
          await click(args).handler(
            {params: {uid: 'fixture'}, page},
            response,
            context,
          );
          sinon.assert.calledOnce(send);
          const report = response.clickDiagnostic;
          assert.ok(report);
          assert.notEqual(report.dispatch, 'not-sent');
          assert.equal(report.delivery, 'observed');
          assert.equal(report.incomplete, true);
          assert.ok(
            report.effects?.events.some(
              event =>
                event.type ===
                (mode === 'dialog' ? 'dialog' : 'navigation-start'),
            ),
          );
          assert.equal(
            session.listenerCount('Runtime.bindingCalled'),
            baseline,
          );
        } finally {
          await page.getDialog()?.dismiss();
          page.clearDialog();
        }
      });
    });
  }

  it('keeps the observed recipient when the center hit changes before input', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(
        '<button style="position:fixed;left:200px;top:200px">Target</button>',
      );
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      await page.pptrPage.evaluate(() => {
        document.addEventListener(
          'pointermove',
          event => {
            if (event.isTrusted) {
              const cover = document.createElement('aside');
              cover.style.cssText = 'position:fixed;inset:0;z-index:10';
              document.body.append(cover);
            }
          },
          {once: true},
        );
      });
      sinon.stub(page, 'getElementByUid').resolves(target);
      const send = sinon.spy(target, 'click');
      await click(args).handler(
        {params: {uid: 'fixture'}, page},
        response,
        context,
      );
      assert.equal(response.clickDiagnostic?.target?.hit, 'target');
      assert.equal(response.clickDiagnostic?.delivery, 'other-target');
      assert.ok(
        response.clickDiagnostic?.events?.some(
          event =>
            event.type === 'click' && event.trusted && event.target === 'other',
        ),
      );
      sinon.assert.calledOnce(send);
    });
  });

  for (const targetKind of ['label', 'control']) {
    it(`recognizes the associated ${targetKind} without claiming a form submit`, async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(
          '<input id="check" type="checkbox"><label for="check">Check</label>',
        );
        using target = await page.pptrPage.$(
          targetKind === 'label' ? 'label' : 'input',
        );
        assert.ok(target);
        sinon.stub(page, 'getElementByUid').resolves(target);
        await click(args).handler(
          {params: {uid: 'fixture'}, page},
          response,
          context,
        );
        assert.equal(response.clickDiagnostic?.delivery, 'observed');
        assert.equal(response.clickDiagnostic?.form?.associated, false);
        assert.equal(response.clickDiagnostic?.form?.submitObserved, undefined);
      });
    });
  }

  for (const mode of ['invalid', 'foreign-submit', 'focus-down-up']) {
    it(`does not invent click delivery or submission from ${mode}`, async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(html`
          <form id="own"><input required /><button>Target</button></form>
          <form id="foreign"><button>Foreign</button></form>
          <script>
            window.addEventListener('submit', event => event.preventDefault());
          </script>
        `);
        using target = await page.pptrPage.$('#own button');
        assert.ok(target);
        if (mode === 'invalid') {
          sinon.stub(page, 'getElementByUid').resolves(target);
          await click(args).handler(
            {params: {uid: 'fixture'}, page},
            response,
            context,
          );
          assert.equal(response.clickDiagnostic?.form?.invalid, true);
          assert.equal(
            response.clickDiagnostic?.form?.submitObserved,
            undefined,
          );
          return;
        }
        const observation = page.beginClick({count: 1});
        try {
          await observation.prepare(target, new AbortController().signal);
          await observation.arm(new AbortController().signal);
          observation.dispatch();
          if (mode === 'foreign-submit') {
            await page.pptrPage.$eval('#foreign', node => {
              if (node instanceof HTMLFormElement) {
                node.requestSubmit();
              }
            });
          } else {
            await target.focus();
            await target.hover();
            await page.pptrPage.mouse.down();
            await page.pptrPage.mouse.move(500, 500);
            await page.pptrPage.mouse.up();
          }
          observation.returned();
          await observation.stop();
          const report = observation.finish();
          assert.notEqual(report.delivery, 'observed');
          assert.equal(report.form?.submitObserved, undefined);
        } finally {
          observation.dispose();
        }
      });
    });
  }

  for (const button of ['left', 'right'] satisfies Array<'left' | 'right'>) {
    it(`observes a native double ${button} sequence without a second input`, async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent(
          '<button oncontextmenu="event.preventDefault()">Target</button>',
        );
        using target = await page.pptrPage.$('button');
        assert.ok(target);
        sinon.stub(page, 'getElementByUid').resolves(target);
        const send = sinon.spy(target, 'click');
        await click(args).handler(
          {params: {uid: 'fixture', dblClick: true, button}, page},
          response,
          context,
        );
        const report = response.clickDiagnostic;
        assert.equal(report?.count, 2);
        assert.equal(report?.button, button);
        assert.equal(report?.delivery, 'observed');
        assert.ok(
          report?.events?.some(
            event =>
              event.type === (button === 'left' ? 'dblclick' : 'contextmenu') &&
              event.trusted,
          ),
        );
        sinon.assert.calledOnceWithExactly(send, {count: 2, button});
      });
    });
  }

  it('does not count a forwarded label click as a complete double sequence', async () => {
    await withMcpContext(async (response, context, args) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent(html`
        <input
          id="check"
          type="checkbox"
        />
        <label for="check">Target</label>
        <script>
          document.querySelector('label').addEventListener(
            'click',
            () => {
              const cover = document.createElement('aside');
              cover.style.cssText = 'position:fixed;inset:0;z-index:10';
              document.body.append(cover);
            },
            {once: true},
          );
        </script>
      `);
      using target = await page.pptrPage.$('label');
      assert.ok(target);
      sinon.stub(page, 'getElementByUid').resolves(target);
      await click(args).handler(
        {params: {uid: 'fixture', dblClick: true}, page},
        response,
        context,
      );
      assert.equal(response.clickDiagnostic?.delivery, 'partial');
      assert.ok(
        response.clickDiagnostic?.events?.some(
          event => event.type === 'click' && event.target === 'control',
        ),
      );
    });
  });

  for (const mode of ['frame', 'shadow']) {
    it(`marks partial ${mode} coverage without substituting a retargeted recipient`, async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        using target = await (async () => {
          if (mode === 'shadow') {
            return await page.pptrPage.evaluateHandle(() => {
              const host = document.createElement('div');
              const button = document.createElement('button');
              button.textContent = 'Target';
              document.body.append(host);
              host.attachShadow({mode: 'open'}).append(button);
              return button;
            });
          }
          await page.pptrPage.setContent(
            '<iframe srcdoc="<button>Target</button>"></iframe>',
          );
          const frame = page.pptrPage
            .frames()
            .find(frame => frame !== page.pptrPage.mainFrame());
          assert.ok(frame);
          return await frame.$('button');
        })();
        assert.ok(target);
        sinon.stub(page, 'getElementByUid').resolves(target);
        await click(args).handler(
          {params: {uid: 'fixture'}, page},
          response,
          context,
        );
        assert.equal(response.clickDiagnostic?.incomplete, true);
        assert.equal(response.clickDiagnostic?.target?.hit, 'unknown');
        assert.equal(response.clickDiagnostic?.delivery, 'observed');
      });
    });
  }

  it('cleans an abandoned installation before a later action can add facts', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent('<button>Target</button>');
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const frame = target.frame;
      assert.ok(frame instanceof CdpFrame);
      const session = frame._client();
      const baseline = session.listenerCount('Runtime.bindingCalled');
      const observation = page.beginClick({count: 1});
      const controller = new AbortController();
      const preparing = observation.prepare(target, controller.signal);
      controller.abort();
      await preparing;
      await observation.stop(controller.signal);
      const report = observation.finish();
      assert.equal(report.dispatch, 'not-sent');
      assert.equal(report.events, undefined);
      assert.equal(session.listenerCount('Runtime.bindingCalled'), baseline);
      await target.click();
      assert.equal(report.events, undefined);
      assert.equal(
        await frame
          .isolatedRealm()
          .evaluate(
            () =>
              Object.getOwnPropertyNames(globalThis).filter(key =>
                key.startsWith('__agenticClick_'),
              ).length,
          ),
        0,
      );
    });
  });

  it('bounds DOM records, removes its binding and freezes the first result', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent('<button>Target</button>');
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const frame = target.frame;
      assert.ok(frame instanceof CdpFrame);
      const world = frame.isolatedRealm();
      const countBindings = () =>
        world.evaluate(
          () =>
            Object.getOwnPropertyNames(globalThis).filter(key =>
              key.startsWith('__agenticClick_'),
            ).length,
        );
      const baseline = await countBindings();
      const observation = page.beginClick({count: 1});
      await observation.prepare(target, new AbortController().signal);
      await observation.arm(new AbortController().signal);
      observation.dispatch();
      await target.evaluate(node => {
        for (let i = 0; i < 40; i++) {
          node.dispatchEvent(new MouseEvent('click', {bubbles: true}));
        }
      });
      observation.returned();
      await observation.stop();
      const report = observation.finish();
      observation.dispose();
      assert.equal(report.events?.length, 32);
      assert.equal(report.truncated, true);
      assert.equal(report.incomplete, true);
      assert.notEqual(report.delivery, 'observed');
      assert.equal(await countBindings(), baseline);
      const initial = JSON.stringify(report);
      await target.click();
      assert.equal(JSON.stringify(report), initial);
    });
  });

  it('respects disabled JavaScript observation without suppressing native input', async () => {
    await withMcpContext(
      async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent('<button>Target</button>');
        using target = await page.pptrPage.$('button');
        assert.ok(target);
        sinon.stub(page, 'getElementByUid').resolves(target);
        const send = sinon.spy(target, 'click');
        await click(args).handler(
          {params: {uid: 'fixture'}, page},
          response,
          context,
        );
        assert.equal(response.clickDiagnostic?.dispatch, 'returned');
        assert.equal(response.clickDiagnostic?.delivery, 'unknown');
        assert.equal(response.clickDiagnostic?.events, undefined);
        assert.equal(response.clickDiagnostic?.incomplete, true);
        sinon.assert.calledOnce(send);
      },
      {},
      {javascriptEvaluation: false},
    );
  });

  for (const condition of ['disabled', 'stale', 'obscured']) {
    it(`reports ${condition} preparation without claiming dispatch or delivery`, async () => {
      await withMcpContext(async (response, context, args) => {
        const page = context.getSelectedMcpPage();
        await page.pptrPage.setContent('<button>Target</button>');
        using target = await page.pptrPage.$('button');
        assert.ok(target);
        await target.evaluate((node, condition) => {
          if (condition === 'disabled') {
            node.disabled = true;
          } else if (condition === 'stale') {
            node.remove();
          } else {
            const cover = document.createElement('aside');
            cover.style.cssText = 'position:fixed;inset:0;z-index:10';
            document.body.append(cover);
          }
        }, condition);
        page.pptrPage.setDefaultTimeout(150);
        sinon.stub(page, 'getElementByUid').resolves(target);
        const send = sinon.spy(target, 'click');
        await assert.rejects(
          click(args).handler(
            {params: {uid: 'fixture'}, page},
            response,
            context,
          ),
        );
        assert.equal(response.clickDiagnostic?.dispatch, 'not-sent');
        assert.equal(response.clickDiagnostic?.delivery, 'unknown');
        assert.equal(response.clickDiagnostic?.events, undefined);
        sinon.assert.notCalled(send);
      });
    });
  }

  it('never promotes unavailable observation to a miss', () => {
    const observation = new ClickObservation({count: 1});
    observation.dispatch();
    observation.returned();
    const report = observation.finish();
    assert.equal(report.dispatch, 'returned');
    assert.equal(report.delivery, 'unknown');
    assert.equal(report.incomplete, true);
    observation.dispose();
  });

  it('releases host listeners on expiry even while input is still pending', async () => {
    await withMcpContext(async (_response, context) => {
      const page = context.getSelectedMcpPage();
      await page.pptrPage.setContent('<button>Target</button>');
      using target = await page.pptrPage.$('button');
      assert.ok(target);
      const frame = target.frame;
      assert.ok(frame instanceof CdpFrame);
      const session = frame._client();
      const baseline = session.listenerCount('Runtime.bindingCalled');
      const observation = page.beginClick({count: 1});
      const timers = sinon.spy(globalThis, 'setTimeout');
      try {
        await observation.prepare(target, new AbortController().signal);
        await observation.arm(new AbortController().signal);
        observation.dispatch();
        const expiry = timers.getCalls().find(call => call.args[1] === 60000);
        assert.ok(expiry);
        expiry.args[0]();
        assert.equal(session.listenerCount('Runtime.bindingCalled'), baseline);
        const report = observation.finish();
        assert.equal(report.dispatch, 'attempted');
        assert.equal(report.incomplete, true);
      } finally {
        observation.dispose();
        timers.restore();
      }
    });
  });

  it('keeps a settled false separate from an early unknown cancellation', () => {
    assert.deepEqual(
      readClickObservationMessage(
        '{"kind":"settled","order":1,"phase":"bubble"}',
      ),
      {kind: 'settled', order: 1, phase: 'bubble'},
    );
    assert.deepEqual(
      readClickObservationMessage(
        '{"kind":"settled","order":1,"phase":"complete","defaultPrevented":false}',
      ),
      {kind: 'settled', order: 1, phase: 'complete', defaultPrevented: false},
    );
    assert.equal(
      readClickObservationMessage(
        '{"kind":"settled","order":1,"phase":"bubble","defaultPrevented":false}',
      ),
      undefined,
    );
  });

  it('rejects unbounded, contradictory and unsafe transport fields', () => {
    for (const payload of [
      '{',
      JSON.stringify({kind: 'overflow', dropped: 65536}),
      JSON.stringify({kind: 'overflow', dropped: -1}),
      JSON.stringify({kind: 'overflow', dropped: 1, url: 'SECRET'}),
      JSON.stringify({
        kind: 'event',
        event: {
          order: 1,
          type: 'click',
          target: 'target',
          trusted: true,
          cancelable: false,
          phase: 'capture',
          defaultPrevented: true,
          elapsedMs: 0,
        },
      }),
      JSON.stringify({
        kind: 'event',
        event: {
          order: 1,
          type: 'click',
          target: 'target',
          trusted: true,
          cancelable: true,
          phase: 'capture',
          elapsedMs: 86400001,
        },
      }),
      ' '.repeat(8193),
    ]) {
      assert.equal(readClickObservationMessage(payload), undefined);
    }
  });
});
