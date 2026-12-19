#!/usr/bin/env node
// Opt-in visible macOS acceptance. Never connects to an existing browser/profile.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import puppeteer from 'puppeteer';

import {resolveServerEntrypoint} from './lib/server-entry.mjs';

const plugin = path.resolve(import.meta.dirname, '../plugins/chrome-devtools');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, client, transport, observer, server, directory, mcpPid;
const requests = [];
const tabsOnly = process.argv.includes('--tabs-only');
let cleaning;
let stopRequested = false;
const children = new Set();
const childExits = new Map();
function track(child) {
  children.add(child);
  childExits.set(child, child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve() : once(child, 'exit').catch(() => {}));
  return child;
}
async function bounded(promise, label, ms = 15000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function until(read, predicate, label) {
  const end = Date.now() + 15000;
  do {
    const value = await read();
    if (predicate(value)) return value;
    await sleep(50);
  } while (Date.now() < end);
  throw new Error(`${label} timed out`);
}
async function cleanup() {
  return cleaning ??= (async () => {
    const errors = [];
    if (observer) {
      try { await observer.close(); } catch (error) { errors.push(error); }
    }
    if (client || transport) {
      try {
        await bounded(client ? client.close() : transport.close(), 'MCP cleanup', 3000);
      } catch (error) {
        errors.push(error);
        if (mcpPid) {
          try { process.kill(mcpPid, 'SIGKILL'); }
          catch (killError) { if (killError.code !== 'ESRCH') errors.push(killError); }
        }
        await bounded(transport.close(), 'MCP forced cleanup', 3000).catch(error => errors.push(error));
      }
    }
    if (browser) {
      try { await bounded(browser.close(), 'Chrome cleanup', 3000); }
      catch (error) { errors.push(error); }
    }
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    }
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      try { await bounded(childExits.get(child), 'owned process cleanup', 2000); }
      catch {
        child.kill('SIGKILL');
        await bounded(childExits.get(child), 'owned process kill', 2000).catch(error => errors.push(error));
      }
    }
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    if (directory) await fs.rm(directory, {recursive: true, force: true});
    if (errors.length) throw new AggregateError(errors, 'Fixture cleanup failed');
  })();
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  // Finish in-flight resource creation before cleanup, so a launch cannot orphan Chrome.
  process.once(signal, () => { stopRequested = true; process.exitCode = 1; });
}
const watchdog = setTimeout(() => {
  console.error('FAIL: acceptance deadline exceeded');
  cleanup().catch(error => console.error(error.message)).finally(() => process.exit(1));
}, 180000);

async function checkTabProbePressure(phase) {
  const check = track(spawn('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'],
    {stdio: ['ignore', 'pipe', 'pipe']}));
  let output = '';
  let diagnostics = '';
  check.stdout.on('data', chunk => { output += chunk; });
  check.stderr.on('data', chunk => { diagnostics += chunk; });
  await bounded(childExits.get(check), 'Darwin memory pressure check', 3000);
  console.log(JSON.stringify({phase, pressure: output.trim(), exitCode: check.exitCode}));
  assert.equal(check.exitCode, 0, `Darwin memory pressure unavailable: ${diagnostics}`);
  assert.equal(output.trim(), '1', 'Tab probe requires normal Darwin memory pressure (level 1)');
}

async function startObserver() {
  console.warn('ВНИМАНИЕ: изолированная проверка откроет тестовое окно и контрольное приложение; рабочий профиль не используется.');
  if (tabsOnly) await checkTabProbePressure('pressure-before-swift');
  const bundleId = `org.chromedevtools.fixture.${path.basename(directory)}`;
  const bundle = path.join(directory, 'PopupFocusControl.app');
  const contents = path.join(bundle, 'Contents');
  const executable = path.join(contents, 'MacOS', 'PopupFocusControl');
  await fs.mkdir(path.dirname(executable), {recursive: true});
  await fs.writeFile(path.join(contents, 'Info.plist'), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleExecutable</key><string>PopupFocusControl</string>
<key>CFBundleName</key><string>Private Popup Focus Control</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
</dict></plist>`);
  const compiler = track(spawn('/usr/bin/swiftc', [
    path.join(import.meta.dirname, 'fixtures/popup-focus-observer.swift'),
    '-o', executable, '-module-cache-path', path.join(directory, 'swift-module-cache'),
  ], {stdio: ['ignore', 'ignore', 'pipe'], env: {...process.env, TMPDIR: directory}}));
  let diagnostics = '';
  compiler.stderr.on('data', chunk => { diagnostics += chunk; });
  await bounded(childExits.get(compiler), 'owned control compilation', 60000);
  assert.equal(compiler.exitCode, 0, `Owned control compilation failed: ${diagnostics}`);
  // A Swift interpreter process is not a LaunchServices application. A real private
  // bundle is required for reliable foreground admission and frontmost PID identity.
  const launch = track(spawn('/usr/bin/open', ['-n', '-W', bundle, '--args', directory],
    {stdio: ['ignore', 'ignore', 'pipe']}));
  launch.stderr.on('data', chunk => process.stderr.write(chunk));
  const responseFile = path.join(directory, 'control-response.json');
  async function response() {
    try { return JSON.parse(await fs.readFile(responseFile, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
  }
  const initial = await until(response, value => value?.id === 0, 'LaunchServices control readiness');
  assert.equal(initial.bundleId, bundleId, 'Wrong owned control identity');
  assert.equal(initial.activationPolicy, 0, 'Control must be a regular application');
  console.log(JSON.stringify({phase: 'control-ready', ...initial}));
  let nextId = 0;
  const control = {
    pid: initial.pid,
    async call(action) {
      assert.equal(stopRequested, false, 'Fixture interrupted');
      if (action === 'foreground') {
        // LaunchServices can reactivate our exact bundle after Chrome takes focus;
        // a background app's self-activation request can be refused by macOS.
        const activation = track(spawn('/usr/bin/open', ['-a', bundle],
          {stdio: ['ignore', 'ignore', 'pipe']}));
        activation.stderr.on('data', chunk => process.stderr.write(chunk));
        await bounded(childExits.get(activation), 'LaunchServices foreground');
        return {...await send('snapshot'), launchServicesExit: activation.exitCode};
      }
      return send(action);
    },
    async close() {
      try { await send('terminate'); }
      finally {
        try { process.kill(initial.pid, 'SIGTERM'); }
        catch (error) { if (error.code !== 'ESRCH') throw error; }
      }
    },
  };
  async function send(action) {
    const id = ++nextId;
    const temporary = path.join(directory, 'control-request.tmp');
    await fs.writeFile(temporary, JSON.stringify({id, action}));
    await fs.rename(temporary, path.join(directory, 'control-request.json'));
    return until(response, value => value?.id === id, `NSWorkspace ${action}`);
  }
  return control;
}

async function call(name, args = {}) {
  assert.equal(stopRequested, false, 'Fixture interrupted');
  const result = await client.callTool({name, arguments: args}, undefined, {timeout: 20000});
  // Diagnostics deliberately exclude response text: captured destination queries are not logs.
  assert.notEqual(result.isError, true, `${name} returned an MCP error`);
  return result;
}
function text(result) {
  return result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
}
async function pages() {
  const result = await call('list_pages');
  assert.ok(Array.isArray(result.structuredContent?.pages), 'list_pages must expose structured pages');
  return result.structuredContent.pages;
}
async function buttonUid(pageId) {
  const snapshot = await call('take_snapshot', {pageId});
  const matches = [...text(snapshot).matchAll(/uid=([^\s]+) button "Preview"/g)];
  assert.equal(matches.length, 1, 'Expected one snapshot Preview button UID');
  return matches[0][1];
}

async function runTabProbe(monitor, origin, activationState) {
  observer = await startObserver();
  const sourceUrl = `${origin}/tab-a`;
  await call('new_page', {url: sourceUrl});
  await call('new_page', {url: `${origin}/tab-b`});
  const owned = await pages();
  const a = owned.find(page => page.url === sourceUrl);
  const b = owned.find(page => page.url === `${origin}/tab-b`);
  assert.equal(a?.ownership.state, 'self');
  assert.equal(b?.ownership.state, 'self');
  let source = (await browser.pages()).find(page => page.url() === sourceUrl);
  assert.ok(source);
  // URL используется только для первичной привязки уникальных синтетических страниц.
  const tabs = await monitor.evaluate(() => chrome.tabs.query({currentWindow: true}));
  let aTab = tabs.find(tab => tab.url === sourceUrl);
  let bTab = tabs.find(tab => tab.url === `${origin}/tab-b`);
  assert.ok(aTab && bTab && aTab.windowId === bTab.windowId);
  const windowId = aTab.windowId;
  const activate = tabId => monitor.evaluate(id => chrome.tabs.update(id, {active: true}), tabId);
  const visibility = () => source.evaluate(() => ({
    documentId: window.documentId, state: document.visibilityState,
    events: window.visibilityEvents.slice(),
  }));
  async function reset() {
    await source.evaluate(() => { window.visibilityEvents.length = 0; });
    await monitor.evaluate(() => { window.activationEvents.length = 0; window.windowFocusEvents.length = 0; });
    return observer.call('reset');
  }
  async function observe(phase, beforeRequests) {
    await sleep(1000);
    const observation = {phase, tabs: await activationState(), visibility: await visibility(),
      apps: await observer.call('snapshot'), gets: requests.length - beforeRequests};
    console.log(JSON.stringify(observation));
    return observation;
  }
  function noOSChange(value) {
    assert.equal(value.apps.frontPid, observer.pid, 'Control lost foreground');
    assert.deepEqual(value.apps.events, [], 'Transient application activation');
    assert.deepEqual(value.apps.spaceEvents, [], 'Active Space changed');
    assert.deepEqual(value.apps.windowEvents, [], 'Control window changed key state');
    assert.deepEqual(value.tabs.windowFocusEvents, [], 'Chrome window focus changed');
  }
  await observer.call('foreground');
  await until(() => observer.call('snapshot'),
    state => state.frontPid === observer.pid && state.controlKey, 'control key window admission');
  await reset();
  // Положительный контроль затрагивает только собственное окно Chrome и контрольное приложение.
  await monitor.evaluate(id => chrome.windows.update(id, {focused: true}), windowId);
  const chromeCalibration = await until(() => observer.call('snapshot'),
    state => state.frontPid === browser.process().pid &&
      state.confirmedForeground.includes(browser.process().pid), 'private Chrome foreground calibration');
  await until(activationState, state => state.windowFocusEvents.includes(windowId),
    'Chrome window focus observer calibration');
  console.log(JSON.stringify({phase: 'chrome-calibration', apps: chromeCalibration,
    tabs: await activationState()}));
  await observer.call('foreground');
  const calibration = await until(() => observer.call('snapshot'),
    state => state.frontPid === observer.pid && state.controlKey &&
      state.confirmedForeground.includes(observer.pid), 'control return calibration');
  const calibratedTabs = await until(activationState,
    state => state.windowFocusEvents.includes(-1), 'Chrome window blur observer calibration');
  console.log(JSON.stringify({phase: 'control-calibration', apps: calibration, tabs: calibratedTabs}));
  assert.ok(calibration.events.includes(browser.process().pid), 'Application activation observer missed Chrome');
  assert.ok(calibration.confirmedForeground.includes(browser.process().pid), 'Chrome foreground not confirmed');
  assert.ok(calibration.events.includes(observer.pid), 'Application activation observer missed control return');
  assert.ok(calibration.events.every(pid => [browser.process().pid, observer.pid].includes(pid)),
    'Another application intervened during calibration');
  assert.deepEqual(calibration.spaceEvents, [], 'Space changed during calibration');
  assert.ok(calibration.windowEvents.includes('resigned-key'), 'Control key-window observer missed departure');
  assert.ok(calibration.windowEvents.includes('became-key'), 'Control key-window observer missed return');
  assert.ok(calibratedTabs.windowFocusEvents.every(id => [windowId, -1].includes(id)),
    'Another Chrome window intervened during calibration');
  const foreign = (await activationState()).active;
  assert.equal(foreign.length, 1);
  assert.ok(![aTab.id, bTab.id].includes(foreign[0]), 'Startup must retain the synthetic foreign active tab');
  await reset();
  let count = requests.length;
  // Отрицательный контроль: select_page меняет адресата MCP, а не активную вкладку.
  await call('select_page', {pageId: b.id});
  const negative = await observe('foreign-active-select-page', count);
  assert.deepEqual(negative.tabs.active, foreign);
  assert.deepEqual(negative.tabs.events, []);
  assert.equal(negative.gets, 0);
  noOSChange(negative);
  console.log(JSON.stringify({phase: 'foreign-start', outcome: 'unsupported-no-production-route',
    mutationAttempted: false}));

  // Эталон только в собственном расширении; это не мост для рабочего профиля.
  await activate(aTab.id);
  await until(activationState, value => value.active[0] === aTab.id, 'source A active');
  noOSChange(await observe('source-active-after-mcp-init', requests.length));
  await reset();
  count = requests.length;
  await source.emulateFocusedPage(false);
  noOSChange(await observe('initial-emulation-disable-only', count));
  await until(visibility, value => value.state === 'visible', 'source A visible');
  const documentId = (await visibility()).documentId;
  await source.evaluate(() => { window.returnArmed = true; });
  for (const emulated of [false, true, false]) {
    await reset();
    count = requests.length;
    await source.emulateFocusedPage(emulated);
    noOSChange(await observe(`emulation-only-${emulated}`, count));
    await reset();
    count = requests.length;
    await activate(bTab.id);
    await until(activationState, value => value.active[0] === bTab.id, 'B active');
    const away = await observe(`mcp-A-to-B-harness-emulated-${emulated}`, count);
    noOSChange(away);
    assert.ok(away.tabs.events.some(event => event.tabId === bTab.id && event.windowId === windowId));
    await activate(aTab.id);
    await until(activationState, value => value.active[0] === aTab.id, 'A active');
    const back = await observe(`mcp-B-to-A-harness-emulated-${emulated}`, count);
    noOSChange(back);
    assert.equal(back.visibility.documentId, documentId, 'Source document replaced');
    assert.ok(back.tabs.events.some(event => event.tabId === aTab.id && event.windowId === windowId));
    const [hidden, visible] = back.visibility.events;
    const trustedReturnObserved = back.visibility.events.length === 2 &&
      hidden.state === 'hidden' && hidden.trusted && visible.state === 'visible' && visible.trusted && back.gets === 1;
    console.log(JSON.stringify({phase: 'mcp-session-return-evidence', harnessEmulated: emulated,
      trustedReturnObserved, productionReturnProven: false,
      limitation: trustedReturnObserved ? 'extension-reference-not-production-route' : 'no-real-return-under-mcp-emulation'}));
  }

  // Эмуляция принадлежит CDP-сессии MCP: другая сессия не может надёжно её выключить.
  await source.evaluate(() => { window.returnArmed = false; });
  await reset();
  count = requests.length;
  await bounded(client.close(), 'MCP close before clean reference', 3000);
  client = undefined;
  const cleanSourceUrl = `${sourceUrl}?fixture=unemulated-a`;
  [aTab, bTab] = await monitor.evaluate(async ({url, otherUrl, windowId}) => [
    await chrome.tabs.create({url, windowId, active: false}),
    await chrome.tabs.create({url: otherUrl, windowId, active: false}),
  ], {url: cleanSourceUrl, otherUrl: `${origin}/tab-b?fixture=unemulated-b`, windowId});
  assert.equal(aTab.windowId, windowId);
  assert.equal(bTab.windowId, windowId);
  const cleanTarget = await browser.waitForTarget(target => target.url() === cleanSourceUrl, {timeout: 15000});
  source = await cleanTarget.page();
  assert.ok(source, 'Fresh extension-created source missing');
  await until(() => source.evaluate(() => typeof window.documentId),
    value => value === 'string', 'clean source document ready');
  await activate(aTab.id);
  await until(visibility, value => value.state === 'visible', 'clean source A visible');
  noOSChange(await observe('clean-source-prepared-without-mcp-init', count));
  const cleanDocumentId = (await visibility()).documentId;
  await source.evaluate(() => { window.returnArmed = true; });
  await reset();
  count = requests.length;
  await activate(bTab.id);
  await until(visibility, value => value.state === 'hidden', 'clean A hidden');
  const cleanAway = await observe('clean-A-to-B-unemulated', count);
  noOSChange(cleanAway);
  assert.deepEqual(cleanAway.tabs.events.map(event => event.tabId), [bTab.id]);
  assert.deepEqual(cleanAway.visibility.events.map(event => [event.state, event.trusted]), [['hidden', true]]);
  assert.equal(cleanAway.gets, 0);
  await activate(aTab.id);
  await until(visibility, value => value.events.length === 2, 'clean A real return');
  const cleanBack = await observe('clean-B-to-A-unemulated', count);
  noOSChange(cleanBack);
  assert.equal(cleanBack.visibility.documentId, cleanDocumentId, 'Clean source document replaced');
  assert.deepEqual(cleanBack.tabs.events.map(event => event.tabId), [bTab.id, aTab.id]);
  assert.deepEqual(cleanBack.visibility.events.map(event => [event.state, event.trusted]),
    [['hidden', true], ['visible', true]], 'Real trusted hidden → visible required');
  assert.equal(cleanBack.gets, 1, 'Exactly one return-handler GET');
  assert.equal(requests[count].method, 'GET');
  assert.equal(requests[count].query, `?document=${cleanDocumentId}`);
  const duplicate = await monitor.evaluate(async ({url, windowId}) =>
    chrome.tabs.create({url, windowId, active: false}), {url: cleanSourceUrl, windowId});
  await reset();
  count = requests.length;
  await activate(duplicate.id);
  await until(visibility, value => value.state === 'hidden', 'same-URL neighbor hides A');
  await activate(aTab.id);
  await until(visibility, value => value.events.length === 2, 'same-URL return');
  const sameUrl = await observe('same-url-distinct-tab-id', count);
  noOSChange(sameUrl);
  assert.deepEqual(sameUrl.tabs.events.map(event => event.tabId), [duplicate.id, aTab.id]);
  assert.equal(sameUrl.gets, 1);
  await reset();
  count = requests.length;
  await monitor.evaluate(id => chrome.windows.update(id, {state: 'minimized'}), windowId);
  await until(visibility, value => value.state === 'hidden', 'minimized source hidden');
  const minimized = await observe('minimized-window', count);
  noOSChange(minimized);
  assert.equal(minimized.gets, 0);
  console.log(JSON.stringify({phase: 'support-decision', productionRoute: 'unproven',
    otherSpace: 'not-tested-no-space-switch', windowObservation: 'control-key-and-chrome-focus-events-only',
    safeSwitchSupported: false}));
  console.log('OBSERVED: isolated extension reference only; production switch NOT proven');
}

try {
  const entry = await resolveServerEntrypoint(plugin);
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cdm-popup-focus-'));
  const home = path.join(directory, 'home');
  await fs.mkdir(home);

  // Same supported stdio fixture setup as tests/ownership/harness.ts: private HOME,
  // private ownership store, normal new_page ownership, no issued/resumed credentials.
  async function connect(endpoint) {
    assert.equal(stopRequested, false, 'Fixture interrupted');
    const env = {...process.env, HOME: home,
      CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: '1',
      CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1',
      CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1'};
    for (const key of ['CDM_EXTRA_ARGS', 'CDM_FILESYSTEM_ROOT', 'PI_SESSION_ID']) delete env[key];
    transport = new StdioClientTransport({command: process.execPath,
      args: [entry, '--wsEndpoint', endpoint, '--tabOwnershipDir', path.join(directory, 'ownership'),
        '--bringPagesToFront=false', '--pageIdRouting', '--usageStatistics=false', '--experimentalStructuredContent'],
      env, stderr: 'pipe'});
    // Drain without logging potentially sensitive URLs.
    transport.stderr?.resume();
    client = new Client({name: 'private-popup-focus-fixture', version: '1'});
    const connecting = client.connect(transport);
    mcpPid = transport.pid;
    await bounded(connecting, 'candidate initialize');
    mcpPid = transport.pid;
    const tools = await client.listTools();
    assert.ok(tools.tools.find(tool => tool.name === 'click')?.inputSchema?.properties?.backgroundPopupUrl,
      'Packaged public click lacks backgroundPopupUrl');
    console.log(JSON.stringify({candidate: (await call('get_server_version')).structuredContent}));
  }

  if (process.argv.includes('--control-only')) {
    observer = await startObserver();
    const admission = await observer.call('foreground');
    console.log(JSON.stringify({phase: 'control-admission', ...admission}));
    assert.equal(admission.launchServicesExit, 0, 'LaunchServices control foreground failed');
    const actual = await until(() => observer.call('snapshot'),
      value => value.frontPid === observer.pid, 'owned control foreground');
    console.log(JSON.stringify({phase: 'control-foreground', ...actual}));
    console.log('PASS: owned LaunchServices foreground control');
  } else if (process.argv.includes('--schema-only')) {
    await connect('ws://127.0.0.1:1/devtools/browser/unreachable-fixture');
    console.log('PASS: packaged public click exposes backgroundPopupUrl (no Chrome launched)');
  } else {
    assert.equal(process.platform, 'darwin', 'Visible activation acceptance requires macOS');
    server = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://fixture.invalid');
      if (tabsOnly && url.pathname === '/return') {
        requests.push({method: request.method, query: url.search});
        response.writeHead(204);
        response.end();
      } else if (tabsOnly && ['/tab-a', '/tab-b'].includes(url.pathname)) {
        response.writeHead(200, {'Content-Type': 'text/html', 'Cache-Control': 'no-store'});
        response.end(`<!doctype html><title>Private tab visibility fixture</title>
<script>
window.documentId = crypto.randomUUID();
window.visibilityEvents = [];
window.returnArmed = false;
let wasHidden = document.visibilityState === 'hidden';
document.addEventListener('visibilitychange', event => {
  window.visibilityEvents.push({state: document.visibilityState, trusted: event.isTrusted});
  if (window.returnArmed && event.isTrusted && document.visibilityState === 'visible' && wasHidden) {
    fetch('/return?document=' + window.documentId);
  }
  wasHidden = document.visibilityState === 'hidden';
});
</script>`);
      } else if (url.pathname === '/destination') {
        requests.push({method: request.method, query: url.search});
        response.writeHead(200, {'Content-Type': 'text/html'});
        response.end('<title>Private preview destination</title>Preview only; no submission.');
      } else if (url.pathname === '/source') {
        response.writeHead(200, {'Content-Type': 'text/html'});
        response.end(`<!doctype html><title>Private Runner-shaped preview</title>
<form><input name="ref" value="branch"><button type="submit">Preview</button></form>
<script>
window.originalOpenDescriptor = Object.getOwnPropertyDescriptor(window, 'open');
window.submitCount = 0;
document.querySelector('form').addEventListener('submit', event => {
  event.preventDefault();
  window.submitCount++;
  const params = new URLSearchParams({ref: 'branch', var: 'x+y'});
  window.open('/destination?' + params, '_blank');
});
</script>`);
      } else { response.writeHead(204); response.end(); }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    assert.notEqual(server.address().port, 9333);

    const extension = path.join(directory, 'activation-extension');
    await fs.mkdir(extension);
    await fs.writeFile(path.join(extension, 'manifest.json'), JSON.stringify({
      manifest_version: 3, name: 'Private activation monitor', version: '1.0',
      ...(tabsOnly ? {permissions: ['tabs']} : {}),
      background: {service_worker: 'worker.js'},
    }));
    await fs.writeFile(path.join(extension, 'worker.js'), `chrome.runtime.onInstalled.addListener(() => chrome.tabs.create({url: 'monitor.html', active: false}));`);
    await fs.writeFile(path.join(extension, 'monitor.html'), '<!doctype html><title>Private activation monitor</title><script src="monitor.js"></script>');
    await fs.writeFile(path.join(extension, 'monitor.js'), `
window.activationEvents = [];
window.windowFocusEvents = [];
chrome.tabs.onActivated.addListener(info => activationEvents.push(info));
chrome.windows.onFocusChanged.addListener(id => windowFocusEvents.push(id));
window.readActivationState = async () => ({events: activationEvents.slice(), windowFocusEvents: windowFocusEvents.slice(),
  active: (await chrome.tabs.query({active: true, currentWindow: true})).map(tab => tab.id)});
`);
    assert.equal(stopRequested, false, 'Fixture interrupted');
    if (tabsOnly) {
      console.warn('ВНИМАНИЕ: будет запущен отдельный Chrome Beta с временным профилем для проверки вкладок.');
      await checkTabProbePressure('pressure-before-chrome');
    }
    browser = await puppeteer.launch({headless: false, pipe: false,
      ...(tabsOnly ? {channel: 'chrome-beta'} : {}),
      userDataDir: path.join(directory, 'chrome-profile'), defaultViewport: null,
      enableExtensions: [extension], timeout: 30000,
      args: ['--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check']});
    track(browser.process());
    const endpoint = browser.wsEndpoint();
    assert.equal(new URL(endpoint).hostname, '127.0.0.1');
    assert.notEqual(new URL(endpoint).port, '9333');
    const extensionTarget = await browser.waitForTarget(target =>
      target.type() === 'page' &&
      target.url().startsWith('chrome-extension://') &&
      target.url().endsWith('/monitor.html'),
    {timeout: 15000});
    const monitor = await extensionTarget.page();
    assert.ok(monitor, 'Persistent extension monitor missing');
    await monitor.waitForFunction('typeof window.readActivationState === "function"');
    const activationState = () => monitor.evaluate(() => window.readActivationState());
    await connect(endpoint);
    if (tabsOnly) {
      await runTabProbe(monitor, origin, activationState);
    } else {
    await call('new_page', {url: `${origin}/source`});
    const initialPages = await pages();
    const source = initialPages.find(page => page.url === `${origin}/source`);
    assert.ok(source && Number.isSafeInteger(source.id));
    assert.equal(source.ownership.state, 'self');
    assert.equal(source.selected, true);
    const sourcePage = (await browser.pages()).find(page => page.url() === `${origin}/source`);
    assert.ok(sourcePage);
    await sourcePage.bringToFront();
    const uid = await buttonUid(source.id);
    observer = await startObserver();

    async function beginMeasurement() {
      // Повторный bringToFront может отнять фокус у контрольного окна.
      const admission = await observer.call('foreground');
      console.log(JSON.stringify({phase: 'control-admission', ...admission}));
      assert.equal(admission.launchServicesExit, 0, 'LaunchServices control foreground failed');
      let lastState;
      await until(async () => lastState = await observer.call('snapshot'),
        state => state.frontPid === observer.pid,
        `owned control foreground (pid=${observer.pid}, launchServicesExit=${admission.launchServicesExit})`)
        .catch(error => { throw new Error(`${error.message}; last=${JSON.stringify(lastState)}`); });
      await sleep(300);
      await monitor.evaluate(() => { window.activationEvents.length = 0; });
      const before = await activationState();
      assert.equal(before.active.length, 1);
      const {frontPid} = await observer.call('reset');
      assert.equal(frontPid, observer.pid, 'Control lost focus before click');
      return {active: before.active, frontPid, requests: requests.length};
    }
    async function endMeasurement(before) {
      // Collect transient activations as well as final state, including delayed notifications.
      await sleep(1500);
      const tabs = await activationState();
      const apps = await observer.call('snapshot');
      assert.equal(requests.length - before.requests, 1, 'Exactly one destination request');
      assert.ok(requests[before.requests].method === 'GET' &&
        requests[before.requests].query === '?ref=branch&var=x%2By',
      'Destination must receive the exact synthetic GET query');
      return {tabs, apps};
    }
    const before = await beginMeasurement();
    const result = await call('click', {pageId: source.id, uid, backgroundPopupUrl: `${origin}/destination`});
    const mediated = await endMeasurement(before);
    console.log(JSON.stringify({phase: 'background-observed', requests: requests.length - before.requests,
      tabActivations: mediated.tabs.events.length, appActivations: mediated.apps.events.length,
      appActivationPids: mediated.apps.events, frontPid: mediated.apps.frontPid,
      expectedFrontPid: before.frontPid, chromePid: browser.process().pid}));
    assert.deepEqual(mediated.tabs.events, [], 'Background preview activated a Chrome tab');
    assert.deepEqual(mediated.apps.events, [], 'Background preview activated an application');
    assert.deepEqual(mediated.tabs.active, before.active, 'Active tab changed');
    assert.equal(mediated.apps.frontPid, before.frontPid, 'Frontmost application changed');
    const after = await pages();
    assert.equal(new Set(after.map(page => page.id)).size, after.length, 'Page IDs must be unique');
    const destinations = after.filter(page => page.url === `${origin}/destination?ref=branch&var=x%2By`);
    assert.equal(destinations.length, 1);
    const destination = destinations[0];
    assert.ok(Number.isSafeInteger(destination.id) && destination.id !== source.id);
    assert.equal(destination.ownership.state, 'unowned');
    assert.equal(destination.ownership.canClose, false);
    assert.equal(destination.selected, false);
    assert.equal(after.find(page => page.id === source.id)?.ownership.state, 'self');
    assert.deepEqual(after.filter(page => page.selected).map(page => page.id), [source.id]);
    assert.match(text(result), new RegExp(`\\b${destination.id}\\b`), 'Click must return the real new page ID');
    assert.ok(!text(result).includes('?ref='), 'Click diagnostics must not expose query');
    const descriptorRestored = await sourcePage.evaluate(() => {
      const current = Object.getOwnPropertyDescriptor(window, 'open');
      const original = window.originalOpenDescriptor;
      return ['value', 'get', 'set', 'writable', 'enumerable', 'configurable'].every(key => current[key] === original[key]);
    });
    assert.equal(descriptorRestored, true, 'window.open descriptor must be restored');
    assert.equal(await sourcePage.evaluate(() => window.submitCount), 1);
    console.log(JSON.stringify({phase: 'background', requests: 1, tabActivations: 0,
      appActivations: 0, sourceId: source.id, destinationId: destination.id}));

    // Separate positive-control interval, same restored button, actual ordinary MCP pointer click.
    const nativeBefore = await beginMeasurement();
    await call('click', {pageId: source.id, uid: await buttonUid(source.id)});
    const native = await endMeasurement(nativeBefore);
    assert.ok(native.tabs.events.length > 0, 'Native control failed to validate tabs.onActivated');
    assert.ok(native.apps.events.includes(browser.process().pid), 'Native control failed to validate Chrome application activation');
    assert.notDeepEqual(native.tabs.active, nativeBefore.active, 'Native popup must become active');
    // The control proves Chrome took focus, not that the user left it there afterward.
    assert.ok(native.apps.confirmedForeground.includes(browser.process().pid),
      'Private Chrome must be foreground when its native activation is observed');
    assert.equal(await sourcePage.evaluate(() => window.submitCount), 2, 'No duplicated activation');
    console.log(JSON.stringify({phase: 'native-control', requests: 1,
      tabActivations: native.tabs.events.length, appActivations: native.apps.events.length}));
    console.log('PASS: private packaged MCP popup acceptance; live Runner not exercised');
    }
  }
} catch (error) {
  console.error(`FAIL: ${error.message}`);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  try { await cleanup(); }
  catch (error) { console.error(`FAIL: ${error.message}`); process.exitCode = 1; }
}
