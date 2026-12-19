// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import http from 'node:http';
import net from 'node:net';

export const PROBE_DEFAULTS = Object.freeze({
  browserUrl: 'http://127.0.0.1:9333',
  httpTimeoutMs: 2000,
  tcpTimeoutMs: 1000,
  maxBodyBytes: 65536,
});

function check(stage, code, status, message) {
  return {stage, code: `${stage}_${code}`, status, message};
}

function connectionCode(error) {
  if (error.code === 'ECONNREFUSED') {
    return 'refused';
  }
  if (error.code === 'EACCES' || error.code === 'EPERM') {
    return 'access_denied';
  }
  return 'connection_error';
}

function isChromeEndpoint(body, port) {
  let version;
  try {
    version = JSON.parse(body);
  } catch {
    return false;
  }
  if (
    !version ||
    typeof version.Browser !== 'string' ||
    !/^Chrome\/\d+(?:\.\d+)*$/.test(version.Browser) ||
    typeof version.webSocketDebuggerUrl !== 'string'
  ) {
    return false;
  }
  try {
    const websocket = new URL(version.webSocketDebuggerUrl);
    return (
      websocket.protocol === 'ws:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(websocket.hostname) &&
      Number(websocket.port || 80) === port &&
      websocket.username === '' &&
      websocket.password === '' &&
      /^\/devtools\/browser\/[^/]+$/.test(websocket.pathname) &&
      websocket.search === '' &&
      websocket.hash === ''
    );
  } catch {
    return false;
  }
}

export async function probeCdp(options = {}) {
  const {browserUrl, httpTimeoutMs, maxBodyBytes} = {
    ...PROBE_DEFAULTS,
    ...options,
  };
  const target = new URL('/json/version', browserUrl);
  const port = Number(target.port || 80);
  return await new Promise(resolve => {
    let request;
    let settled = false;
    const finish = (code, message, available = false) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      request?.destroy();
      resolve({
        check: check('cdp', code, available ? 'ok' : 'failed', message),
        available,
        refused: code === 'refused',
      });
    };
    const deadline = setTimeout(
      () => finish('timeout', 'Истекло время ожидания CDP.'),
      httpTimeoutMs,
    );
    try {
      request = http.get(target, {agent: false}, response => {
        if (response.statusCode !== 200) {
          finish('http_error', 'Порт отвечает HTTP, но endpoint CDP недоступен.');
          response.destroy();
          return;
        }
        const chunks = [];
        let size = 0;
        response.on('data', chunk => {
          size += chunk.length;
          if (size > maxBodyBytes) {
            finish('body_too_large', 'Ответ CDP превышает допустимый размер.');
            return;
          }
          chunks.push(chunk);
        });
        response.on('error', () => {
          finish('connection_error', 'Не удалось полностью получить ответ CDP.');
        });
        response.on('end', () => {
          if (settled) {
            return;
          }
          if (isChromeEndpoint(Buffer.concat(chunks).toString('utf8'), port)) {
            finish('ready', 'CDP Chrome доступен.', true);
          } else {
            finish('invalid_response', 'Ответ не подтверждает endpoint CDP Chrome.');
          }
        });
      });
      request.on('error', error => {
        finish(connectionCode(error), 'Не удалось подключиться к CDP Chrome.');
      });
    } catch (error) {
      finish(connectionCode(error), 'Не удалось подключиться к CDP Chrome.');
    }
  });
}

export async function probePort(options = {}) {
  const {browserUrl, tcpTimeoutMs} = {...PROBE_DEFAULTS, ...options};
  const target = new URL(browserUrl);
  return await new Promise(resolve => {
    const socket = new net.Socket();
    let settled = false;
    const finish = (code, message, free = false, status = 'failed') => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(deadline);
      socket.destroy();
      resolve({check: check('port', code, status, message), free});
    };
    const deadline = setTimeout(
      () => finish('timeout', 'Истекло время проверки TCP-порта.'),
      tcpTimeoutMs,
    );
    socket.once('connect', () => {
      finish('occupied', 'TCP-порт занят.');
    });
    socket.on('error', error => {
      const code = connectionCode(error);
      if (code === 'refused') {
        finish('free', 'TCP-порт свободен.', true, 'ok');
      } else {
        finish(code, 'Не удалось проверить TCP-порт.');
      }
    });
    try {
      socket.connect({
        host: target.hostname.replace(/^\[|\]$/g, ''),
        port: Number(target.port || 80),
      });
    } catch (error) {
      finish(connectionCode(error), 'Не удалось проверить TCP-порт.');
    }
  });
}
