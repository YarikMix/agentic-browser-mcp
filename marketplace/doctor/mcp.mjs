// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import childProcess from 'node:child_process';
import {mkdtemp, readFile, realpath, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {StringDecoder} from 'node:string_decoder';

import {inspectPlugin as inspectRelease} from '../lib/release-store.mjs';
import {resolveServerEntrypoint} from '../lib/server-entry.mjs';

export const MCP_DEFAULTS = Object.freeze({
  browserUrl: 'http://127.0.0.1:9333',
  timeoutMs: 20000,
  maxStdoutBytes: 262144,
  maxStderrBytes: 65536,
  shutdownTimeoutMs: 1000,
});

function check(stage, code, status, message) {
  return {stage, code: `${stage}_${code}`, status, message};
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export async function inspectPlugin(pluginRoot) {
  const target = {pluginRoot, version: null};
  const failure = (code, message) => ({
    checks: [check('plugin', code, 'failed', message)], target, runnable: false,
  });
  const root = await realpath(pluginRoot).catch(() => null);
  const asset = async relative => {
    if (!root) {throw new Error('Invalid plugin root');}
    const file = await realpath(path.join(root, relative));
    if (!file.startsWith(root + path.sep) || !(await stat(file)).isFile()) {
      throw new Error('Invalid plugin asset');
    }
    return file;
  };
  let source;
  try {
    source = await readFile(await asset('omp/package.json'), 'utf8');
  } catch {
    return failure('manifest_unreadable', 'Не удалось прочитать manifest плагина.');
  }
  let manifest;
  try {
    manifest = JSON.parse(source);
  } catch {
    return failure('manifest_invalid', 'Manifest плагина содержит некорректный JSON.');
  }
  if (record(manifest) && typeof manifest.version === 'string') {
    target.version = manifest.version;
  }
  if (!record(manifest) || manifest.name !== '@yarikmix/omp-agent-browser' ||
      typeof manifest.version !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(manifest.version) ||
      manifest.type !== 'module' || manifest.browserApi !== 2 || !record(manifest.omp) ||
      !Array.isArray(manifest.omp.extensions) || manifest.omp.extensions.length !== 1 ||
      manifest.omp.extensions[0] !== './extension.mjs') {
    return failure('contract_unsupported', 'Контракт запуска плагина не поддерживается.');
  }
  for (const [relative, code, message] of [
    ['bin/run.sh', 'launcher_missing', 'Локальный launcher плагина отсутствует.'],
  ]) {
    try {
      await asset(relative);
    } catch {
      return failure(code, message);
    }
  }
  try {
    const source = await readFile(await asset('SOURCE.md'), 'utf8');
    if (source.match(/^- Версия плагина: (.+)$/m)?.[1] !== manifest.version ||
        !/^- Коммит: [a-f0-9]{40}$/m.test(source)) {
      return failure('source_invalid', 'SOURCE не подтверждает версию и происхождение пакета OMP.');
    }
  } catch {
    return failure('source_invalid', 'SOURCE пакета OMP отсутствует или недопустим.');
  }
  try {
    await resolveServerEntrypoint(pluginRoot);
  } catch {
    return failure('server_missing', 'Локальный MCP server плагина отсутствует или его entrypoint недопустим.');
  }
  try {
    await inspectRelease(root);
  } catch {
    return failure('contract_unsupported', 'Нужен полный проверенный пакет OMP API 2 с согласованной identity и обычными GN-модулями.');
  }
  return {checks: [check('plugin', 'ready', 'ok', 'Локальные файлы и контракт запуска плагина доступны.')], target, runnable: true};
}

class ProbeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

class StdioSession {
  #child;
  #pending = new Map();
  #nextId = 0;
  #failure;
  #buffer = '';
  #decoder = new StringDecoder('utf8');
  #stdoutBytes = 0;
  #stderrBytes = 0;
  #deadline;
  #protocolDone = false;

  constructor(child, options, protocolDeadline) {
    this.#child = child;
    this.#deadline = setTimeout(() => this.fail('timeout', 'Истекло время протокольной проверки MCP с резервом на завершение процесса.'), Math.max(0, protocolDeadline - performance.now()));
    child.on('error', () => this.fail('spawn_failed', 'Не удалось запустить локальный MCP.'));
    child.on('exit', () => {
      if (!this.#protocolDone) {this.fail('exited', 'MCP завершился до окончания проверки.');}
    });
    child.stdin.on('error', () => this.fail('write_failed', 'Не удалось отправить запрос MCP.'));
    child.stdout.on('error', () => this.fail('read_failed', 'Не удалось прочитать поток MCP.'));
    child.stderr.on('error', () => this.fail('read_failed', 'Не удалось прочитать поток MCP.'));
    child.stdout.on('data', chunk => {
      this.#stdoutBytes += chunk.length;
      if (this.#stdoutBytes > options.maxStdoutBytes) {
        this.fail('stdout_limit', 'Поток stdout MCP превышает допустимый размер.');
        return;
      }
      if (this.#failure) {return;}
      this.#buffer += this.#decoder.write(chunk);
      let newline;
      while ((newline = this.#buffer.indexOf('\n')) !== -1) {
        const line = this.#buffer.slice(0, newline);
        this.#buffer = this.#buffer.slice(newline + 1);
        this.#receive(line);
        if (this.#failure) {break;}
      }
    });
    child.stdout.on('end', () => {
      if (this.#buffer.trim()) {this.fail('invalid_json', 'MCP прислал незавершённую строку протокола.');}
    });
    child.stderr.on('data', chunk => {
      this.#stderrBytes += chunk.length;
      if (this.#stderrBytes > options.maxStderrBytes) {this.fail('stderr_limit', 'Поток stderr MCP превышает допустимый размер.');}
    });
  }

  fail(code, message) {
    this.#failure ??= new ProbeError(code, message);
    for (const {reject} of this.#pending.values()) {reject(this.#failure);}
    this.#pending.clear();
  }

  #receive(line) {
    let response;
    try {
      response = JSON.parse(line);
    } catch {
      this.fail('invalid_json', 'MCP прислал строку, не соответствующую JSON.');
      return;
    }
    if (!record(response) || response.jsonrpc !== '2.0') {
      this.fail('invalid_response', 'Ответ MCP не соответствует JSON-RPC 2.0.');
      return;
    }
    // Server notifications and requests never schedule client tool calls.
    if (typeof response.method === 'string') {return;}
    const pending = this.#pending.get(response.id);
    const hasResult = Object.hasOwn(response, 'result');
    const hasError = Object.hasOwn(response, 'error');
    if (!pending || hasResult === hasError) {
      this.fail('invalid_response', 'Ответ MCP не соответствует ожидаемому запросу.');
      return;
    }
    if (hasError) {
      if (!record(response.error) || typeof response.error.code !== 'number' || typeof response.error.message !== 'string') {
        this.fail('invalid_response', 'Ошибка MCP имеет некорректную форму.');
      } else {
        this.fail('rpc_error', 'MCP вернул ошибку JSON-RPC.');
      }
      return;
    }
    this.#pending.delete(response.id);
    pending.resolve(response.result);
  }

  #write(message) {
    try {
      this.#child.stdin.write(`${JSON.stringify(message)}\n`, error => {
        if (error) {this.fail('write_failed', 'Не удалось отправить запрос MCP.');}
      });
    } catch {
      this.fail('write_failed', 'Не удалось отправить запрос MCP.');
    }
  }

  async request(method, params) {
    if (this.#failure) {throw this.#failure;}
    const id = ++this.#nextId;
    return await new Promise((resolve, reject) => {
      this.#pending.set(id, {resolve, reject});
      this.#write({jsonrpc: '2.0', id, method, params});
    });
  }

  initialized() {
    if (this.#failure) {throw this.#failure;}
    this.#write({jsonrpc: '2.0', method: 'notifications/initialized'});
  }

  stop() {
    this.#protocolDone = true;
    clearTimeout(this.#deadline);
  }

  get failure() {
    return this.#failure;
  }
}

function requireResult(valid, code, message) {
  if (!valid) {throw new ProbeError(code, message);}
}

function contentBlock(value) {
  if (!record(value)) {return false;}
  switch (value.type) {
    case 'text': return typeof value.text === 'string';
    case 'image':
    case 'audio': return typeof value.data === 'string' && typeof value.mimeType === 'string';
    case 'resource_link': return typeof value.uri === 'string' && typeof value.name === 'string';
    case 'resource': return record(value.resource) && typeof value.resource.uri === 'string' &&
      (typeof value.resource.text === 'string' || typeof value.resource.blob === 'string');
    default: return false;
  }
}

async function protocol(session, cdpAvailable, checks) {
  const initialized = await session.request('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'browser-doctor', version: '1'},
  });
  requireResult(record(initialized) && initialized.protocolVersion === '2025-06-18' &&
    record(initialized.capabilities) && record(initialized.serverInfo) &&
    typeof initialized.serverInfo.name === 'string' && typeof initialized.serverInfo.version === 'string',
  'initialize_invalid', 'MCP вернул некорректный результат initialize.');
  session.initialized();
  checks.push(check('mcp', 'initialized', 'ok', 'MCP stdio инициализирован.'));
  const cursors = new Set();
  let cursor;
  let found = false;
  for (let page = 0; page < 20; page++) {
    const result = await session.request('tools/list', cursor === undefined ? {} : {cursor});
    requireResult(record(result) && Array.isArray(result.tools) && result.tools.every(tool =>
      record(tool) && typeof tool.name === 'string' && tool.name.length > 0 &&
      record(tool.inputSchema) && tool.inputSchema.type === 'object') &&
      (result.nextCursor === undefined || (typeof result.nextCursor === 'string' && result.nextCursor.length > 0)),
    'tools_invalid', 'MCP вернул некорректный список инструментов.');
    found ||= result.tools.some(tool => tool.name === 'list_pages');
    cursor = result.nextCursor;
    if (cursor === undefined) {break;}
    requireResult(!cursors.has(cursor), 'cursor_repeated', 'MCP повторил cursor списка инструментов.');
    cursors.add(cursor);
    requireResult(page < 19, 'page_limit', 'Список инструментов MCP превышает 20 страниц.');
  }
  requireResult(found, 'list_pages_missing', 'В MCP отсутствует инструмент list_pages.');
  checks.push(check('mcp', 'tools_ready', 'ok', 'MCP предоставляет инструмент list_pages.'));
  if (!cdpAvailable) {
    checks.push(check('mcp', 'call_skipped', 'skipped', 'Вызов list_pages пропущен: CDP недоступен.'));
    return false;
  }
  const result = await session.request('tools/call', {name: 'list_pages', arguments: {}});
  requireResult(record(result) && Array.isArray(result.content) && result.content.every(contentBlock) &&
    (result.isError === undefined || typeof result.isError === 'boolean') &&
    (result.structuredContent === undefined || record(result.structuredContent)),
  'call_invalid', 'MCP вернул некорректный результат list_pages.');
  requireResult(result.isError !== true, 'call_error', 'Инструмент list_pages сообщил об ошибке.');
  checks.push(check('mcp', 'call_ok', 'ok', 'Инструмент list_pages успешно выполнен.'));
  return true;
}

async function waitForClose(closed, deadline) {
  let timer;
  try {
    return await Promise.race([closed.then(() => true), new Promise(resolve => {
      timer = setTimeout(() => resolve(false), Math.max(0, deadline - performance.now()));
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function cleanup(child, closed, timeoutMs, deadline) {
  const waitDeadline = remainingWaits => Math.min(performance.now() + timeoutMs, deadline - remainingWaits * timeoutMs);
  try {
    child.stdin.end();
    if (await waitForClose(closed, waitDeadline(2))) {return true;}
    child.kill('SIGTERM');
    if (await waitForClose(closed, waitDeadline(1))) {return true;}
    child.kill('SIGKILL');
    return await waitForClose(closed, waitDeadline(0));
  } finally {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
}

export async function probeMcp(pluginRoot, cdpAvailable, options = {}) {
  const settings = {...MCP_DEFAULTS, ...options};
  const deadline = performance.now() + settings.timeoutMs;
  // Reserve three bounded cleanup waits while leaving at least half for protocol.
  const shutdownTimeoutMs = Math.min(settings.shutdownTimeoutMs, settings.timeoutMs / 6);
  const protocolDeadline = deadline - 3 * shutdownTimeoutMs;
  const inspected = await inspectPlugin(pluginRoot);
  const checks = [...inspected.checks];
  if (!inspected.runnable) {return {checks, ready: false};}
  let directory;
  let child;
  let closed;
  let session;
  let ready = false;
  let cleaned = true;
  try {
    directory = await mkdtemp(path.join(tmpdir(), 'browser-doctor-'));
    child = childProcess.spawn('sh', [path.resolve(pluginRoot, 'bin/run.sh'),
      '--browserUrl', settings.browserUrl, '--pageIdRouting', '--bringPagesToFront=false',
      '--usageStatistics=false', '--categoryExtensions=true'], {
      shell: false, stdio: ['pipe', 'pipe', 'pipe'],
      env: {...process.env,
        CDM_EXTRA_ARGS: '', CDM_FILESYSTEM_ROOT: directory,
        CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1',
        CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: '1',
        CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1',
      },
    });
    closed = new Promise(resolve => child.once('close', resolve));
    session = new StdioSession(child, settings, protocolDeadline);
    ready = await protocol(session, cdpAvailable, checks);
  } catch (error) {
    if (error instanceof ProbeError) {checks.push(check('mcp', error.code, 'failed', error.message));}
    else {checks.push(check('mcp', child ? 'probe_failed' : 'spawn_failed', 'failed', 'Не удалось выполнить локальную проверку MCP.'));}
  } finally {
    session?.stop();
    try {
      if (child) {cleaned = await cleanup(child, closed, shutdownTimeoutMs, deadline);}
    } catch {
      cleaned = false;
    }
    try {
      if (directory) {await rm(directory, {recursive: true, force: true});}
    } catch {
      cleaned = false;
    }
    if (session?.failure) {
      if (!checks.some(item => item.code === `mcp_${session.failure.code}`)) {
        checks.push(check('mcp', session.failure.code, 'failed', session.failure.message));
      }
      ready = false;
    }
    checks.push(check('mcp', cleaned ? 'cleanup_ok' : 'cleanup_failed', cleaned ? 'ok' : 'failed',
      cleaned ? 'Собственный процесс MCP и временные файлы очищены.' : 'Не удалось подтвердить очистку собственного MCP и временных файлов.'));
  }
  return {checks, ready: ready && cleaned};
}
