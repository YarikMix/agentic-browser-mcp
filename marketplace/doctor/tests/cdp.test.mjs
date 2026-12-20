// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import net from 'node:net';
import {test} from 'node:test';

import {probeCdp, probePort} from '../../../src/agentChrome/cdp.mjs';

import {closedPort, httpService, tcpService} from './fixtures.mjs';

const options = {
  httpTimeoutMs: 200,
  tcpTimeoutMs: 200,
  maxBodyBytes: 65536,
};

for (const host of ['localhost', '127.0.0.1', '[::1]']) {
  test(`accepts Chrome advertising loopback websocket ${host}`, async t => {
    const {browserUrl, port} = await httpService(t, (request, response) => {
      assert.equal(request.url, '/json/version');
      response.end(JSON.stringify({
        Browser: 'Chrome/140.0.7339.0',
        webSocketDebuggerUrl: `ws://${host}:${port}/devtools/browser/private-id`,
      }));
    });
    const result = await probeCdp({...options, browserUrl});
    assert.equal(result.available, true);
    assert.equal(result.refused, false);
    assert.equal(result.webSocketUrl, `ws://127.0.0.1:${port}/devtools/browser/private-id`);
    assert.doesNotMatch(JSON.stringify(result), /private-id/);
    assert.equal(result.check.status, 'ok');
    assert.equal(result.check.stage, 'cdp');
    assert.doesNotMatch(JSON.stringify(result.check), /private-id/);
  });
}

test('classifies connection refusal separately and considers refused TCP port free', async () => {
  const browserUrl = await closedPort();
  const cdp = await probeCdp({...options, browserUrl});
  assert.equal(cdp.available, false);
  assert.equal(cdp.refused, true);
  assert.equal(cdp.check.code, 'cdp_refused');
  const port = await probePort({...options, browserUrl});
  assert.equal(port.free, true);
  assert.equal(port.check.code, 'port_free');
});

for (const status of [301, 404, 500]) {
  test(`rejects HTTP ${status} without following redirect`, async t => {
    const {browserUrl} = await httpService(t, (request, response) => {
      response.writeHead(status, {Location: 'http://invalid.example/secret'});
      response.end('private-body');
    });
    const result = await probeCdp({...options, browserUrl});
    assert.equal(result.available, false);
    assert.equal(result.refused, false);
    assert.equal(result.check.code, 'cdp_http_error');
    assert.doesNotMatch(JSON.stringify(result.check), /private-body|invalid.example/);
  });
}

for (const [name, payload] of [
  ['HTML', '<html>private-body</html>'],
  ['unrelated JSON', '{}'],
  ['non-Chrome browser', {Browser: 'Firefox/140.0', ws: 'ws://localhost:PORT/devtools/browser/private-id'}],
  ['external websocket host', {ws: 'ws://external.example:PORT/devtools/browser/private-id'}],
  ['different websocket port', {ws: 'ws://127.0.0.1:1/devtools/browser/private-id'}],
  ['websocket credentials', {ws: 'ws://user:secret@localhost:PORT/devtools/browser/private-id'}],
  ['wrong websocket path', {ws: 'ws://localhost:PORT/devtools/page/private-id'}],
  ['empty browser identifier', {ws: 'ws://localhost:PORT/devtools/browser/'}],
  ['websocket query', {ws: 'ws://localhost:PORT/devtools/browser/private-id?secret=1'}],
  ['websocket fragment', {ws: 'ws://localhost:PORT/devtools/browser/private-id#secret'}],
  ['non-websocket scheme', {ws: 'http://localhost:PORT/devtools/browser/private-id'}],
]) {
  test(`rejects ${name} without exposing response data`, async t => {
    const {browserUrl, port} = await httpService(t, (request, response) => {
      response.end(typeof payload === 'string' ? payload : JSON.stringify({
        Browser: payload.Browser ?? 'Chrome/140.0.7339.0',
        webSocketDebuggerUrl: payload.ws.replace('PORT', String(port)),
      }));
    });
    const result = await probeCdp({...options, browserUrl});
    assert.equal(result.available, false);
    assert.equal(result.refused, false);
    assert.equal(result.check.code, 'cdp_invalid_response');
    assert.doesNotMatch(JSON.stringify(result.check), /private-body|private-id|secret|external.example/);
  });
}

test('TCP listener is occupied even when it is not HTTP', async t => {
  const {browserUrl} = await tcpService(t);
  const result = await probePort({...options, browserUrl});
  assert.equal(result.free, false);
  assert.equal(result.check.code, 'port_occupied');
});

for (const code of ['EACCES', 'EPERM', 'ECONNRESET']) {
  test(`does not classify ${code} as refusal or free port`, async t => {
    t.mock.method(net.Socket.prototype, 'connect', function () {
      queueMicrotask(() => this.emit('error', Object.assign(new Error('private-error'), {code})));
      return this;
    });
    const browserUrl = 'http://127.0.0.1:1';
    const cdp = await probeCdp({...options, browserUrl});
    const port = await probePort({...options, browserUrl});
    assert.equal(cdp.refused, false);
    assert.equal(cdp.available, false);
    assert.equal(port.free, false);
    const accessDenied = code === 'EACCES' || code === 'EPERM';
    assert.equal(cdp.check.code, accessDenied ? 'cdp_access_denied' : 'cdp_connection_error');
    assert.equal(port.check.code, accessDenied ? 'port_access_denied' : 'port_connection_error');
    assert.doesNotMatch(JSON.stringify([cdp.check, port.check]), /private-error/);
  });
}

test('rejects body larger than 65536 bytes without exposing its contents', async t => {
  const {browserUrl} = await httpService(t, (request, response) => {
    response.end('s'.repeat(65537));
  });
  const result = await probeCdp({...options, browserUrl});
  assert.equal(result.available, false);
  assert.equal(result.check.code, 'cdp_body_too_large');
});

test('accepts valid JSON exactly at body limit', async t => {
  const {browserUrl, port} = await httpService(t, (request, response) => {
    const payload = JSON.stringify({
      Browser: 'Chrome/140.0.7339.0',
      webSocketDebuggerUrl: `ws://localhost:${port}/devtools/browser/private-id`,
    });
    response.end(payload + ' '.repeat(65536 - Buffer.byteLength(payload)));
  });
  const result = await probeCdp({...options, browserUrl});
  assert.equal(result.available, true);
});

test('times out unfinished HTTP body while TCP listener remains occupied', async t => {
  const {browserUrl} = await httpService(t, (request, response) => {
    response.writeHead(200);
    response.write('{');
  });
  const result = await probeCdp({...options, browserUrl, httpTimeoutMs: 60});
  assert.equal(result.available, false);
  assert.equal(result.refused, false);
  assert.equal(result.check.code, 'cdp_timeout');
  const port = await probePort({...options, browserUrl});
  assert.equal(port.free, false);
});

test('deadline also bounds server that never sends HTTP headers', async t => {
  const {browserUrl} = await tcpService(t);
  const result = await probeCdp({...options, browserUrl, httpTimeoutMs: 60});
  assert.equal(result.available, false);
  assert.equal(result.check.code, 'cdp_timeout');
});

test('receiving bytes does not reset the overall HTTP deadline', async t => {
  const {browserUrl} = await httpService(t, (request, response) => {
    response.write('{');
    const interval = setInterval(() => response.write(' '), 10);
    response.on('close', () => clearInterval(interval));
    const finalizer = setTimeout(() => response.end('}'), 400);
    response.on('close', () => clearTimeout(finalizer));
  });
  const result = await probeCdp({...options, browserUrl, httpTimeoutMs: 60});
  assert.equal(result.check.code, 'cdp_timeout');
});

test('incomplete response with a closed connection is not available', async t => {
  const {browserUrl} = await httpService(t, (request, response) => {
    response.writeHead(200, {'Content-Length': '1000'});
    response.flushHeaders();
    response.end('{');
  });
  const result = await probeCdp({...options, browserUrl});
  assert.equal(result.available, false);
  assert.equal(result.refused, false);
});

test('TCP deadline does not classify a stalled connection as free', async t => {
  t.mock.method(net.Socket.prototype, 'connect', function () {
    return this;
  });
  const result = await probePort({...options, browserUrl: 'http://127.0.0.1:1', tcpTimeoutMs: 20});
  assert.equal(result.free, false);
  assert.equal(result.check.code, 'port_timeout');
});
