// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import {tmpdir} from 'node:os';
import path from 'node:path';

export function agentSystem(t, system, home) {
  const executable = '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta';
  t.mock.method(system, 'isTrustedFile', async (file, executable) => !executable || await system.isExecutable(file));
  t.mock.method(system, 'canonicalPath', async file => file);
  t.mock.method(system, 'profileLock', async () => null);
  t.mock.method(system, 'processInfo', async () => ({uid: 501, executable,
    command: `${executable} --remote-debugging-port=9333 --user-data-dir=${home}/chrome-agents --enable-features=WebMCP`}));
}

export const listenerOutput = {code: 0, stdout: 'p123\ncGoogle Chrome Beta\nu501\nf59\nn127.0.0.1:9333\n', failed: false, timedOut: false};

async function listen(t, server) {
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()));
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const {port} = server.address();
  return {server, port, browserUrl: `http://127.0.0.1:${port}`};
}

export function httpService(t, handler) {
  return listen(t, http.createServer(handler));
}

export function tcpService(t, handler = () => {}) {
  return listen(t, net.createServer(handler));
}

export async function closedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const {port} = server.address();
  await new Promise((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()));
  });
  return `http://127.0.0.1:${port}`;
}

export async function deferredService(t, handler, tcp = false) {
  const browserUrl = await closedPort();
  const {port} = new URL(browserUrl);
  const server = tcp ? net.createServer(handler) : http.createServer(handler);
  const sockets = new Set();
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const socket of sockets) {socket.destroy();}
    if (server.listening) {await new Promise(resolve => server.close(resolve));}
  });
  return {
    browserUrl,
    start: async () => {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(Number(port), '127.0.0.1', resolve);
      });
    },
  };
}

export async function stdioPlugin(t, scenario = {}, layout = 'build/src') {
  const root = await mkdtemp(path.join(tmpdir(), 'doctor plugin '));
  t.after(() => rm(root, {recursive: true, force: true}));
  await mkdir(path.join(root, 'omp'));
  await mkdir(path.join(root, 'bin'));
  await mkdir(path.join(root, 'server', layout, 'bin'), {recursive: true});
  await writeFile(path.join(root, 'server/package.json'), JSON.stringify({
    bin: {'chrome-devtools-mcp': `./${layout}/bin/chrome-devtools-mcp.js`},
  }));
  const manifest = {
    name: '@yarikmix/omp-agent-browser',
    version: '1.2.3-test',
    type: 'module',
    omp: {extensions: ['./extension.mjs']},
  };
  const manifestPath = path.join(root, 'omp/package.json');
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(path.join(root, 'SOURCE.md'), '# Откуда собран server/\n- Коммит: 8c6159ed34145b0010343e89996c508dbfbdabec\n- Версия плагина: 1.2.3-test\n');
  const launcher = path.join(root, 'bin/run.sh');
  const server = path.join(root, 'server', layout, 'bin/chrome-devtools-mcp.js');
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(launcher, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(server)} "$@"\n`);
  await writeFile(server, `
const fs = require('node:fs');
const readline = require('node:readline');
const root = ${JSON.stringify(root)};
const scenario = ${JSON.stringify(scenario)};
const messages = [];
const startup = {pid: process.pid, argv: process.argv.slice(2), filesystemRoot: process.env.CDM_FILESYSTEM_ROOT,
  extraArgs: process.env.CDM_EXTRA_ARGS,
  noConfig: process.env.CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY, noUpdate: process.env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS,
  telemetry: process.env.CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS};
fs.writeFileSync(root + '/startup.json', JSON.stringify(startup));
function save() {fs.writeFileSync(root + '/messages.json', JSON.stringify(messages));}
process.on('exit', () => fs.writeFileSync(root + '/exited', 'exit'));
if (scenario.ignoreTerm) process.on('SIGTERM', () => {});
if (scenario.earlyExit) process.exit(1);
if (scenario.overflow === 'stdout') process.stdout.write('SECRET_PAGE'.repeat(10000) + '\\n');
if (scenario.overflow === 'line') process.stdout.write('SECRET_PAGE'.repeat(10000));
if (scenario.overflow === 'stderr') process.stderr.write('SECRET_TOKEN'.repeat(10000));
if (scenario.invalidLine) process.stdout.write('SECRET_PAGE invalid\\n');
const input = readline.createInterface({input: process.stdin});
function reply(message, result) {
  const response = scenario.rpcError === message.method
    ? {jsonrpc: '2.0', id: message.id, error: {code: -32603, message: 'SECRET_TOKEN'}}
    : {jsonrpc: '2.0', id: message.id, result};
  if (scenario.badEnvelope === message.method) response.jsonrpc = '1.0';
  if (scenario.envelopeOverride) Object.assign(response, scenario.envelopeOverride);
  process.stdout.write(JSON.stringify(response) + '\\n');
  if (scenario.invalidAfterCall && message.method === 'tools/call') process.stdout.write('SECRET_PAGE invalid\\n');
}
input.on('line', line => {
  const message = JSON.parse(line); messages.push(message); save();
  if (scenario.timeout === message.method) return;
  if (message.method === 'initialize') reply(message, scenario.badInitialize ? {} : {
    protocolVersion: '2025-06-18', capabilities: {tools: {}}, serverInfo: {name: 'fixture', version: '1'}});
  if (message.method === 'tools/list') {
    const index = messages.filter(item => item.method === 'tools/list').length - 1;
    const pages = scenario.pages || [{tools: [{name: 'list_pages', inputSchema: {type: 'object'}}]}];
    reply(message, pages[Math.min(index, pages.length - 1)]);
  }
  if (message.method === 'tools/call') {
    if (scenario.extraMessages) {
      process.stdout.write(JSON.stringify({jsonrpc: '2.0', method: 'tools/call', id: 'server-request', params: {name: 'close_page'}}) + '\\n');
      process.stdout.write(JSON.stringify({jsonrpc: '2.0', method: 'notifications/tools/list_changed'}) + '\\n');
    }
    reply(message, scenario.callResult || {content: [{type: 'text', text: 'SECRET_PAGE'}]});
  }
});
input.on('close', () => {
  fs.writeFileSync(root + '/eof', 'eof');
  if (scenario.lateOverflow) process.stderr.write('SECRET_TOKEN'.repeat(10000));
  if (scenario.hangOnEof) setInterval(() => {}, 1000);
  else process.exit(0);
});
`);
  return {
    root, manifest, manifestPath, launcher, server,
    read: async name => JSON.parse(await readFile(path.join(root, name), 'utf8')),
  };
}
