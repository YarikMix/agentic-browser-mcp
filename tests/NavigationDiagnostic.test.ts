// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {McpResponse} from '../src/McpResponse.js';
import {
  NavigationObservation,
  classifyNavigationNetError,
} from '../src/NavigationDiagnostic.js';
import {CDPSessionEvent, type Protocol} from '../src/third_party/browser.js';
import {listPages, navigatePage} from '../src/tools/pages.js';

import {
  createMockBrowserCDPSession,
  createMockPuppeteerPage,
  createMockMcpPage,
  createMockMcpContext,
  createMockParsedArguments,
  createMockServerConfig,
} from './mocks.js';

function fixture() {
  const page = createMockPuppeteerPage();
  page.isClosed.returns(false);
  const session = createMockBrowserCDPSession();
  const observation = new NavigationObservation(
    {
      operation: 'navigate_page',
      mode: 'url',
      url: 'https://example.test/document',
      timeoutMs: 10000,
      ownershipRevision: 'revision-a',
    },
    {
      page,
      session,
      frameId: 'main',
      loaderId: 'old',
      disconnectedEvent: CDPSessionEvent.Disconnected,
    },
  );
  function start(loaderId = 'loader', frameId = 'main') {
    session.emit('Page.frameStartedNavigating', {
      frameId,
      loaderId,
      url: 'https://example.test/document',
      navigationType: 'differentDocument',
    });
  }
  function request(
    requestId = 'request',
    loaderId = 'loader',
    frameId = 'main',
    type: Protocol.Network.ResourceType = 'Document',
    redirectStatus?: number,
  ) {
    const response = {
      url: 'https://example.test/document',
      status: redirectStatus ?? 200,
      statusText: 'Fixture',
      headers: {},
      mimeType: 'text/html',
      charset: 'utf-8',
      connectionReused: false,
      connectionId: 1,
      encodedDataLength: 0,
      securityState: 'unknown',
    } satisfies Protocol.Network.Response;
    session.emit('Network.requestWillBeSent', {
      requestId,
      loaderId,
      frameId,
      type,
      documentURL: 'https://example.test/document',
      timestamp: 1,
      wallTime: 1,
      request: {
        url: 'https://example.test/document',
        method: 'GET',
        headers: {},
        initialPriority: 'VeryHigh',
        referrerPolicy: 'no-referrer',
      },
      initiator: {type: 'other'},
      redirectHasExtraInfo: false,
      ...(redirectStatus ? {redirectResponse: response} : {}),
    });
  }
  function response(status = 200, reused = false) {
    session.emit('Network.responseReceived', {
      requestId: 'request',
      loaderId: 'loader',
      type: 'Document',
      timestamp: 1.1,
      hasExtraInfo: false,
      response: {
        url: 'https://example.test/document',
        status,
        statusText: 'Fixture',
        headers: {'x-fixture': 'fixture-header-marker'},
        mimeType: 'text/html',
        charset: 'utf-8',
        connectionReused: reused,
        connectionId: 1,
        encodedDataLength: 0,
        securityState: 'unknown',
        fromDiskCache: true,
        fromServiceWorker: true,
        timing: {
          requestTime: 1,
          proxyStart: -1,
          proxyEnd: -1,
          dnsStart: reused ? -1 : 0,
          dnsEnd: reused ? -1 : 5,
          connectStart: reused ? -1 : 5,
          connectEnd: reused ? -1 : 20,
          sslStart: reused ? -1 : 10,
          sslEnd: reused ? -1 : 20,
          workerStart: -1,
          workerReady: -1,
          workerFetchStart: -1,
          workerRespondWithSettled: -1,
          sendStart: 20,
          sendEnd: 20,
          receiveHeadersStart: 30,
          receiveHeadersEnd: 1000,
        },
      },
    });
  }
  function fail(
    errorText = 'net::ERR_NAME_NOT_RESOLVED',
    requestId = 'request',
  ) {
    session.emit('Network.loadingFailed', {
      requestId,
      timestamp: 2,
      type: 'Document',
      errorText,
      canceled: false,
    });
  }
  function lifecycle(name: string, loaderId = 'loader') {
    session.emit('Page.lifecycleEvent', {
      frameId: 'main',
      loaderId,
      name,
      timestamp: 2,
    });
  }
  return {
    page,
    session,
    observation,
    start,
    request,
    response,
    fail,
    lifecycle,
  };
}

function timeout() {
  const error = new Error('SECRET net::ERR_CERT_INVALID');
  error.name = 'TimeoutError';
  return {cause: error};
}

describe('NavigationDiagnostic', () => {
  it('keeps the first timeout immutable and reports a late DNS event without changing its cause', () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });
    try {
      const f = fixture();
      f.observation.dispatch();
      f.start();
      f.request();
      const initial = f.observation.finish({error: timeout()});
      assert.ok(initial);
      assert.equal(initial.netError, undefined);
      f.fail();
      const next = f.observation.readLate('revision-a');
      assert.ok(next?.late);
      assert.equal(next.late.netError, 'net::ERR_NAME_NOT_RESOLVED');
      assert.equal(next.reason, 'load-timeout');
      assert.equal(initial.netError, undefined);
      assert.equal(initial.reason, 'load-timeout');
      assert.equal(clock.countTimers(), 1);
      f.observation.dispose();
      assert.equal(clock.countTimers(), 0);
    } finally {
      clock.restore();
    }
  });

  it('keeps a late DNS failure during awaited initScript cleanup out of the initial timeout and returns it on mine-list', async () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });
    const f = fixture();
    const page = createMockMcpPage({id: 7, pptrPage: f.page});
    const context = createMockMcpContext({selectedPage: page});
    const args = createMockParsedArguments();
    const response = new McpResponse(createMockServerConfig());
    const cleanupStarted = Promise.withResolvers<void>();
    const cleanup = Promise.withResolvers<void>();
    const error = timeout().cause;
    page.beginNavigation.returns(f.observation);
    f.page.evaluateOnNewDocument.resolves({identifier: 'fixture-script'});
    f.page.goto.callsFake(async () => {
      f.start();
      f.request();
      throw error;
    });
    f.page.removeScriptToEvaluateOnNewDocument.callsFake(async () => {
      cleanupStarted.resolve();
      await cleanup.promise;
    });
    const navigation = navigatePage(args)
      .handler(
        {
          params: {
            type: 'url',
            url: 'https://example.test/document',
            initScript: 'void 0',
          },
          page,
        },
        response,
        context,
      )
      .then(
        () => assert.fail('Expected the original navigation timeout'),
        actual => assert.strictEqual(actual, error),
      );
    try {
      await cleanupStarted.promise;
      clock.tick(12);
      f.fail();
      clock.tick(5);
      cleanup.reject(new Error('Synthetic script cleanup failure'));
      await navigation;
      const initial = response.navigationDiagnostic;
      assert.ok(initial);
      assert.equal(initial.netError, undefined);
      assert.equal(initial.reason, 'load-timeout');
      assert.equal(initial.outcome, 'uncertain');
      assert.equal(initial.elapsedMs, 0);
      assert.equal(initial.cleanupFailed, true);
      assert.equal(f.session.listenerCount('Network.loadingFailed'), 0);
      context.getPageOwnership.resolves({
        state: 'self',
        ownerSessionId: 'fixture-owner',
        canClose: true,
      });
      context.getLateNavigationDiagnostic.callsFake(async () =>
        f.observation.readLate('revision-a'),
      );
      const listing = new McpResponse(createMockServerConfig());
      await listPages(args).handler(
        {params: {ownership: 'mine'}},
        listing,
        context,
      );
      const result = await listing.handle(context);
      const next = Reflect.get(result.structuredContent, 'pages')[0]
        .navigationDiagnostic;
      assert.equal(next.reason, 'load-timeout');
      assert.equal(next.netError, undefined);
      assert.equal(next.late.netError, 'net::ERR_NAME_NOT_RESOLVED');
      assert.equal(next.late.state, 'complete');
      assert.equal(initial.netError, undefined);
      assert.equal(clock.countTimers(), 1);
    } finally {
      cleanup.resolve();
      await navigation;
      f.observation.dispose();
      clock.restore();
    }
  });

  for (const closed of [false, true]) {
    it(`publishes success only after initScript cleanup and preserves beforeunload order (closed=${closed})`, async () => {
      const f = fixture();
      const page = createMockMcpPage({id: 7, pptrPage: f.page});
      const context = createMockMcpContext({selectedPage: page});
      const response = new McpResponse(createMockServerConfig());
      const append = sinon.spy(response, 'appendResponseLine');
      const cleanupStarted = Promise.withResolvers<void>();
      const cleanup = Promise.withResolvers<void>();
      page.beginNavigation.returns(f.observation);
      f.page.evaluateOnNewDocument.resolves({identifier: 'fixture-script'});
      page.waitForEventsAfterAction.callsFake(async action => {
        await action(new AbortController().signal);
        return {dialogHandled: true};
      });
      f.page.removeScriptToEvaluateOnNewDocument.callsFake(async () => {
        cleanupStarted.resolve();
        await cleanup.promise;
      });
      const navigation = navigatePage(createMockParsedArguments()).handler(
        {
          params: {type: 'reload', initScript: 'void 0'},
          page,
        },
        response,
        context,
      );
      try {
        await cleanupStarted.promise;
        sinon.assert.notCalled(append);
        if (closed) {
          f.page.emit('close', undefined);
        }
        cleanup.resolve();
        await navigation;
        assert.equal(response.error, undefined);
        if (closed) {
          assert.equal(response.navigationDiagnostic?.outcome, 'failed');
          assert.equal(response.navigationDiagnostic?.reason, 'closed');
          sinon.assert.calledOnceWithExactly(
            append,
            'Accepted a beforeunload dialog.',
          );
        } else {
          assert.equal(response.navigationDiagnostic, undefined);
          sinon.assert.calledWithExactly(
            append.firstCall,
            'Successfully reloaded the page.',
          );
          sinon.assert.calledWithExactly(
            append.secondCall,
            'Accepted a beforeunload dialog.',
          );
        }
        sinon.assert.calledOnceWithExactly(
          f.page.removeScriptToEvaluateOnNewDocument,
          'fixture-script',
        );
      } finally {
        cleanup.resolve();
        await navigation;
        f.observation.dispose();
      }
    });
  }

  it('measures download after header completion, not after the first byte', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start();
    f.request();
    f.response(503);
    f.session.emit('Network.loadingFinished', {
      requestId: 'request',
      timestamp: 2.5,
      encodedDataLength: 0,
    });
    const d = f.observation.finish({});
    assert.equal(d?.timing?.ttfbMs, 30);
    assert.equal(d?.timing?.downloadMs, 500);
  });

  it('does not publish or discard an initial failure while cleanup is still pending', () => {
    const f = fixture();
    const error = timeout();
    f.observation.dispatch();
    f.start();
    f.request();
    f.observation.markFailure(error);
    assert.equal(f.observation.readLate('revision-a'), undefined);
    f.fail();
    const initial = f.observation.finish({error});
    assert.equal(initial?.reason, 'load-timeout');
    assert.equal(
      f.observation.readLate('revision-a')?.late?.netError,
      'net::ERR_NAME_NOT_RESOLVED',
    );
    f.observation.dispose();
  });

  it('does not restart the 60000 ms deadline after asynchronous cleanup', () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });
    try {
      const f = fixture();
      f.observation.dispatch();
      f.start();
      f.request();
      f.observation.markFailure(timeout());
      clock.tick(59999);
      f.observation.finish({error: timeout()});
      assert.ok(f.observation.readLate('revision-a'));
      clock.tick(1);
      assert.equal(f.observation.readLate('revision-a'), undefined);
      assert.equal(clock.countTimers(), 0);
    } finally {
      clock.restore();
    }
  });

  it('expires at 60000 ms without extending retention on reads', () => {
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance'],
    });
    try {
      const f = fixture();
      f.observation.dispatch();
      f.start();
      f.request();
      f.observation.finish({error: timeout()});
      clock.tick(59999);
      assert.equal(
        f.observation.readLate('revision-a')?.late?.state,
        'pending',
      );
      clock.tick(1);
      assert.equal(f.observation.readLate('revision-a'), undefined);
      assert.equal(f.session.listenerCount('Network.loadingFailed'), 0);
      assert.equal(f.page.listenerCount('close'), 0);
    } finally {
      clock.restore();
    }
  });

  for (const invalidate of [
    'revision',
    'navigation',
    'disconnect',
    'close',
    'dispose',
  ]) {
    it(`invalidates retained evidence on ${invalidate}`, () => {
      const f = fixture();
      f.observation.dispatch();
      f.start();
      f.request();
      f.observation.finish({error: timeout()});
      if (invalidate === 'revision') {
        assert.equal(f.observation.readLate('revision-b'), undefined);
      } else if (invalidate === 'navigation') {
        f.start('other-loader');
      } else if (invalidate === 'disconnect') {
        f.session.emit(CDPSessionEvent.Disconnected, undefined);
        assert.equal(f.page.isClosed(), false);
      } else if (invalidate === 'close') {
        f.page.emit('close', undefined);
      } else {
        f.observation.dispose();
      }
      assert.equal(f.observation.readLate('revision-a'), undefined);
      assert.equal(f.session.listenerCount('Network.loadingFailed'), 0);
      assert.equal(f.session.listenerCount(CDPSessionEvent.Disconnected), 0);
      assert.equal(f.page.listenerCount('close'), 0);
    });
  }

  it('does not retain an unknown request or attribute iframe, XHR and identical-URL old requests', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start('iframe-loader', 'iframe');
    f.request('iframe', 'iframe-loader', 'iframe');
    f.start();
    f.request('xhr', 'loader', 'main', 'XHR');
    f.request('old', 'old');
    f.fail('net::ERR_CONNECTION_REFUSED', 'old');
    f.fail('net::ERR_NAME_NOT_RESOLVED', 'iframe');
    const d = f.observation.finish({error: timeout()});
    assert.equal(d?.requests, 0);
    assert.equal(d?.netError, undefined);
    assert.equal(f.observation.readLate('revision-a'), undefined);
    f.observation.dispose();
  });

  it('discards ambiguous network facts when parallel navigation replaces the candidate loader', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start();
    f.request();
    f.response(503);
    f.start('parallel');
    f.fail('net::ERR_NAME_NOT_RESOLVED');
    const d = f.observation.finish({error: timeout()});
    assert.equal(d?.netError, undefined);
    assert.equal(d?.httpStatus, undefined);
    assert.equal(d?.requests, undefined);
    assert.equal(d?.reason, 'superseded');
    assert.equal(f.observation.readLate('revision-a'), undefined);
  });

  it('does not assign a network cause without observation or invoke exception getters', () => {
    let getters = 0;
    const error = Object.defineProperty({}, 'name', {
      get() {
        getters++;
        return 'TimeoutError';
      },
    });
    const observation = new NavigationObservation({
      operation: 'new_page',
      mode: 'url',
    });
    observation.dispatch();
    const d = observation.finish({error: {cause: error}});
    assert.equal(d?.reason, 'unknown');
    assert.equal(d?.observation, 'unavailable');
    assert.equal(d?.netError, undefined);
    assert.equal(getters, 0);
  });

  it('drops listeners and retention if the expiry timer cannot be allocated', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start();
    f.request();
    sinon.stub(globalThis, 'setTimeout').throws(new Error('timer unavailable'));
    const d = f.observation.finish({error: timeout()});
    assert.equal(d?.reason, 'load-timeout');
    assert.equal(f.observation.readLate('revision-a'), undefined);
    assert.equal(f.session.listenerCount('Network.loadingFailed'), 0);
  });

  for (const [code, expected] of [
    ['net::ERR_NAME_NOT_RESOLVED', 'dns'],
    ['net::ERR_DNS_TIMED_OUT', 'dns'],
    ['net::ERR_PROXY_CONNECTION_FAILED', 'proxy'],
    ['net::ERR_TUNNEL_CONNECTION_FAILED', 'proxy'],
    ['net::ERR_CERT_AUTHORITY_INVALID', 'tls'],
    ['net::ERR_SSL_PROTOCOL_ERROR', 'tls'],
    ['net::ERR_INTERNET_DISCONNECTED', 'connection'],
    ['net::ERR_CONNECTION_REFUSED', 'connection'],
    ['net::ERR_CONNECTION_RESET', 'connection'],
    ['net::ERR_TIMED_OUT', 'network-timeout'],
    ['net::ERR_BLOCKED_BY_CLIENT', 'blocked'],
    ['net::ERR_ABORTED', 'aborted'],
    ['net::ERR_SECRET_TOKEN', 'unknown'],
    ['Error: net::ERR_NAME_NOT_RESOLVED', 'unknown'],
    ['net::ERR_NAME_NOT_RESOLVED\nSECRET', 'unknown'],
  ]) {
    it(`classifies only an exact trusted network code: ${code}`, () => {
      assert.equal(classifyNavigationNetError(code), expected);
    });
  }

  for (const reused of [false, true]) {
    it(`keeps zero durations, omits unavailable phases and reports cache/SW (reused=${reused})`, () => {
      const f = fixture();
      f.observation.dispatch();
      f.start();
      f.request();
      f.response(200, reused);
      const d = f.observation.finish({error: timeout()});
      assert.equal(d?.httpStatus, 200);
      assert.equal(d?.netError, undefined);
      assert.equal(d?.fromCache, true);
      assert.equal(d?.fromServiceWorker, true);
      assert.equal(d?.timing?.proxyMs, undefined);
      assert.equal(d?.timing?.dnsMs, reused ? undefined : 5);
      assert.equal(d?.timing?.sendMs, 0);
      assert.equal(d?.timing?.ttfbMs, 30);
      assert.doesNotMatch(
        JSON.stringify(d),
        /fixture-header-marker|https:|requestTime/,
      );
      f.observation.dispose();
    });
  }

  it('bounds redirects/events while keeping the final status outside the event ring', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start();
    f.request();
    for (let i = 0; i < 9; i++) {
      f.request('request', 'loader', 'main', 'Document', 302);
    }
    for (let i = 0; i < 33; i++) {
      f.lifecycle('DOMContentLoaded');
    }
    f.response(503);
    const d = f.observation.finish({});
    assert.equal(d?.outcome, 'http-error');
    assert.equal(d?.httpStatus, 503);
    assert.equal(d?.redirects?.length, 8);
    assert.ok(d && d.events && d.events.length <= 32);
    assert.equal(d.truncated, true);
    assert.equal(f.session.listenerCount('Network.responseReceived'), 0);
  });

  it('reports only new late redirects and preserves the initial confirmed request count', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start();
    f.request();
    const initial = f.observation.finish({error: timeout()});
    f.request('request', 'loader', 'main', 'Document', 302);
    const next = f.observation.readLate('revision-a');
    assert.equal(initial?.requests, 1);
    assert.equal(initial?.redirects, undefined);
    assert.equal(next?.late?.requests, 2);
    assert.deepEqual(
      next?.late?.redirects?.map(redirect => redirect.httpStatus),
      [302],
    );
    assert.equal(next?.late?.state, 'updated');
    f.observation.dispose();
  });

  it('reports commit, DCL and late load without confusing the same loader with a new navigation', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start();
    f.request();
    f.response();
    f.observation.finish({error: timeout()});
    f.session.emit('Page.frameNavigated', {
      frame: {
        id: 'main',
        loaderId: 'loader',
        url: 'https://example.test/document',
        domainAndRegistry: 'example.test',
        securityOrigin: 'https://example.test',
        mimeType: 'text/html',
        secureContextType: 'Secure',
        crossOriginIsolatedContextType: 'NotIsolated',
        gatedAPIFeatures: [],
      },
      type: 'Navigation',
    });
    f.lifecycle('DOMContentLoaded');
    f.lifecycle('load');
    const d = f.observation.readLate('revision-a');
    assert.equal(d?.late?.committed, true);
    assert.equal(d?.late?.domContentLoaded, true);
    assert.equal(d?.late?.loaded, true);
    assert.equal(d?.late?.state, 'complete');
    assert.equal(f.session.listenerCount('Network.loadingFailed'), 0);
    f.observation.dispose();
  });

  it('bounds counters and elapsed durations and distinguishes resource failures from the document', () => {
    const clock = sinon.useFakeTimers({toFake: ['performance']});
    try {
      const f = fixture();
      f.observation.dispatch();
      f.start();
      f.request();
      for (let i = 0; i < 65536; i++) {
        f.request('resource', 'loader', 'main', 'Image');
        f.fail('net::ERR_CONNECTION_RESET', 'resource');
      }
      clock.tick(86400001);
      f.response(503);
      const d = f.observation.finish({});
      assert.equal(d?.resources?.failed.image, 65535);
      assert.equal(d?.netError, undefined);
      assert.equal(d?.elapsedMs, 86400000);
      assert.equal(d?.truncated, true);
    } finally {
      clock.restore();
    }
  });

  it('does not claim ordinary success after a same-request network failure following an API response', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start();
    f.request();
    f.response(200);
    f.fail('net::ERR_CONNECTION_RESET');
    assert.equal(f.observation.navigationFailed, true);
    const d = f.observation.finish({});
    assert.equal(d?.outcome, 'failed');
    assert.equal(d?.httpStatus, 200);
    assert.equal(d?.reason, 'connection');
  });

  it('retains late status, not mutable references from the published snapshot', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start();
    f.request();
    const d = f.observation.finish({error: timeout()});
    assert.ok(d);
    assert.equal(Object.isFrozen(d), true);
    f.response(200);
    assert.equal(f.observation.readLate('revision-a')?.late?.httpStatus, 200);
    assert.equal(d.httpStatus, undefined);
    f.observation.dispose();
  });

  it('keeps cancellation and blockedReason as separate trusted facts', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start();
    f.request();
    f.session.emit('Network.loadingFailed', {
      requestId: 'request',
      timestamp: 2,
      type: 'Document',
      errorText: 'SECRET',
      canceled: true,
      blockedReason: 'csp',
    });
    const d = f.observation.finish({error: timeout()});
    assert.equal(d?.canceled, true);
    assert.equal(d?.blockedReason, 'csp');
    assert.equal(d?.netError, undefined);
    assert.equal(d?.reason, 'blocked');
  });

  it('does not report waiting for commit after a confirmed load', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start();
    f.request();
    f.response();
    f.lifecycle('load');
    const d = f.observation.finish({error: timeout()});
    assert.equal(d?.loaded, true);
    assert.equal(d?.stage, 'post-action');
  });

  it('recognizes same-document history without inventing a request', () => {
    const f = fixture();
    f.observation.dispatch();
    f.session.emit('Page.navigatedWithinDocument', {
      frameId: 'main',
      url: 'https://example.test/document#next',
      navigationType: 'historyApi',
    });
    assert.equal(f.observation.confirmedTransition, true);
    assert.equal(f.observation.finish({}), undefined);
    assert.equal(f.session.listenerCount('Network.loadingFailed'), 0);
  });

  it('recognizes BFCache commit without inventing network status', () => {
    const f = fixture();
    f.observation.dispatch();
    f.session.emit('Page.frameNavigated', {
      frame: {
        id: 'main',
        loaderId: 'cached',
        url: 'https://example.test/document',
        domainAndRegistry: 'example.test',
        securityOrigin: 'https://example.test',
        mimeType: 'text/html',
        secureContextType: 'Secure',
        crossOriginIsolatedContextType: 'NotIsolated',
        gatedAPIFeatures: [],
      },
      type: 'BackForwardCacheRestore',
    });
    assert.equal(f.observation.confirmedTransition, true);
    const d = f.observation.finish({cleanupFailed: true});
    assert.equal(d?.committed, true);
    assert.equal(d?.httpStatus, undefined);
    assert.equal(d?.requests, 0);
  });

  it('keeps 204 separate from a trusted abort and never turns it into DNS', () => {
    const f = fixture();
    f.observation.dispatch();
    f.start();
    f.request();
    f.response(204);
    f.fail('net::ERR_ABORTED');
    const d = f.observation.finish({error: {cause: new Error('original')}});
    assert.equal(d?.httpStatus, 204);
    assert.equal(d?.reason, 'aborted');
    assert.equal(d?.outcome, 'failed');
  });
});
