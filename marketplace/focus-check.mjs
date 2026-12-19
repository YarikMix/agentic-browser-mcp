#!/usr/bin/env node
// Ручная проверка --bringPagesToFront=false на macOS против агентского браузера (порт 9333).
// Запуск: node focus-check.mjs <путь к out/Default/gen/src/bin/chrome-devtools-mcp.js>
// Код 0 — схема без background/bringToFront, лишний параметр отклонён, окно браузера не вышло вперёд.
import {execSync, spawn} from 'node:child_process';
import readline from 'node:readline';

const BIN = process.argv[2];
const BROWSER_URL = 'http://127.0.0.1:9333';
const MARK = 'about:blank#bring-pages-to-front-check';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const front = () =>
  execSync('lsappinfo info -only name "$(lsappinfo front)"')
    .toString()
    .match(/"LSDisplayName"="([^"]*)"/)?.[1] ?? '?';
const frontPid = () => execSync('lsappinfo info -only pid "$(lsappinfo front)"').toString().match(/"pid"=(\d+)/)?.[1];
const browserPid = execSync('lsof -nP -iTCP:9333 -sTCP:LISTEN -t').toString().trim().split('\n')[0];

if (!BIN) {
  console.error('Укажи путь к out/Default/gen/src/bin/chrome-devtools-mcp.js');
  process.exit(2);
}
try {
  await fetch(`${BROWSER_URL}/json/version`);
} catch {
  console.error(`Агентский браузер на ${BROWSER_URL} не отвечает: запусти ~/bin/chrome-agents`);
  process.exit(2);
}

const child = spawn(
  process.execPath,
  [BIN, '--browserUrl', BROWSER_URL, '--pageIdRouting', '--bringPagesToFront=false'],
  {stdio: ['pipe', 'pipe', 'pipe'], env: {...process.env, CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1'}},
);
let stderr = '';
child.stderr.on('data', d => {
  stderr += d;
});
const pending = new Map();
readline.createInterface({input: child.stdout}).on('line', line => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const resolve = pending.get(msg.id);
  if (resolve) {
    pending.delete(msg.id);
    resolve(msg);
  }
});
let nextId = 0;
const send = msg => child.stdin.write(`${JSON.stringify({jsonrpc: '2.0', ...msg})}\n`);
const rpc = (method, params) =>
  new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => reject(new Error(`${method}: нет ответа за 60 с\n${stderr}`)), 60000);
    pending.set(id, msg => {
      clearTimeout(timer);
      resolve(msg);
    });
    send({id, method, params});
  });
const call = (name, args) => rpc('tools/call', {name, arguments: args});
const text = msg =>
  msg.error ? `JSON-RPC error: ${msg.error.message}` : (msg.result?.content ?? []).map(c => c.text).join('\n');
const rejected = msg => Boolean(msg.error) || msg.result?.isError === true;

let pageId;
const checks = [];
try {
  await rpc('initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'focus-check', version: '0'}});
  send({method: 'notifications/initialized', params: {}});

  const tools = (await rpc('tools/list', {})).result.tools;
  const props = name => Object.keys(tools.find(t => t.name === name)?.inputSchema?.properties ?? {});
  checks.push(['new_page без background в схеме', !props('new_page').includes('background')]);
  checks.push(['select_page без bringToFront в схеме', !props('select_page').includes('bringToFront')]);

  const strict = await call('new_page', {url: MARK, background: false});
  checks.push(['new_page с background: false отклонён', rejected(strict)]);
  console.log(`ответ на background: false → ${text(strict).split('\n')[0].slice(0, 160)}`);
  if (!rejected(strict)) pageId = Number(text(strict).match(/(\d+): about:blank#bring-pages-to-front-check/)?.[1]) || undefined;

  const before = front();
  const beforePid = frontPid();
  checks.push(['перед замером впереди не агентский браузер', beforePid !== browserPid]);
  const opened = await call('new_page', {url: MARK});
  await sleep(1500);
  const afterNewPage = front();
  pageId = Number(text(opened).match(/(\d+): about:blank#bring-pages-to-front-check/)?.[1]) || undefined;
  if (!pageId) throw new Error(`не нашёл свою вкладку в ответе new_page:\n${text(opened)}`);
  await call('select_page', {pageId});
  await sleep(1500);
  const afterSelect = front();

  console.log(`передний план до:             ${before}`);
  console.log(`после new_page:               ${afterNewPage}`);
  console.log(`после select_page:            ${afterSelect}`);
  checks.push(['окно не вышло вперёд после new_page', afterNewPage === before]);
  checks.push(['окно не вышло вперёд после select_page', afterSelect === before]);
} finally {
  if (pageId) await call('close_page', {pageId}).catch(() => {});
  child.kill();
}
for (const [name, ok] of checks) console.log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
const ok = checks.length === 6 && checks.every(([, v]) => v);
console.log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
