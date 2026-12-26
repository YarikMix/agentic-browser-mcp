#!/usr/bin/env node
// Видимая приёмка macOS по отдельному разрешению, без подключения к существующему браузеру или профилю.
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {log} from 'node:console';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import {createRequire} from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {debuglog} from 'node:util';
import puppeteer from 'puppeteer';

import {inspectPlugin} from './lib/release-store.mjs';
import {resolveServerEntrypoint} from './lib/server-entry.mjs';
import {inspectSwitchAssets} from './lib/switch-assets.mjs';

const plugin = path.resolve(import.meta.dirname, '../plugins/chrome-devtools');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let browser, client, transport, server, directory, mcpPid;
const requests = [];
const tabsOnly = process.argv.includes('--tabs-only');
const bridgeOnly = process.argv.includes('--bridge-only');
const switchTab = process.argv.includes('--switch-tab');
const checkpoints = process.argv.includes('--checkpoints');
const documentRequests = [];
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
    if (predicate(value)) {return value;}
    await sleep(50);
  } while (Date.now() < end);
  throw new Error(`${label} timed out`);
}
async function cleanup() {
  cleaning ??= (async () => {
    const errors = [];
    if (watchingInput) {
      process.stdin.off('data', receiveCheckpointInput);
      process.stdin.off('error', recordInputError);
      process.stdin.pause();
      watchingInput = false;
    }
    if (client || transport) {
      try {
        await bounded(client ? client.close() : transport.close(), 'MCP cleanup', 3000);
      } catch (error) {
        errors.push(error);
        if (mcpPid) {
          try { process.kill(mcpPid, 'SIGKILL'); }
          catch (killError) { if (killError.code !== 'ESRCH') {errors.push(killError);} }
        }
        await bounded(transport.close(), 'MCP forced cleanup', 3000).catch(error => errors.push(error));
      }
    }
    if (browser) {
      try { await bounded(browser.close(), 'Chrome cleanup', 3000); }
      catch (error) { errors.push(error); }
    }
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {child.kill('SIGTERM');}
    }
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) {continue;}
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
    if (directory) {await fs.rm(directory, {recursive: true, force: true});}
    if (errors.length) {throw new AggregateError(errors, 'Fixture cleanup failed');}
  })();
  return cleaning;
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  // Finish in-flight resource creation before cleanup, so a launch cannot orphan Chrome.
  process.once(signal, () => { stopRequested = true; process.exitCode = 1; });
}
const watchdog = setTimeout(() => {
  console.error('FAIL: acceptance deadline exceeded');
  cleanup().catch(error => console.error(error.message)).finally(() => process.exit(1));
}, switchTab ? 300000 : 180000);

async function checkTabProbePressure(phase) {
  const check = track(spawn('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'],
    {stdio: ['ignore', 'pipe', 'pipe']}));
  let output = '';
  let diagnostics = '';
  check.stdout.on('data', chunk => { output += chunk; });
  check.stderr.on('data', chunk => { diagnostics += chunk; });
  await bounded(childExits.get(check), 'Darwin memory pressure check', 3000);
  log(JSON.stringify({phase, pressure: output.trim(), exitCode: check.exitCode}));
  assert.equal(check.exitCode, 0, `Darwin memory pressure unavailable: ${diagnostics}`);
  assert.equal(output.trim(), '1', 'Tab probe requires normal Darwin memory pressure (level 1)');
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
async function pages(ownership = 'all') {
  const result = await call('list_pages', {ownership});
  const entries = result.structuredContent?.pages;
  assert.ok(Array.isArray(entries) || (ownership === 'mine' && entries === undefined),
    'list_pages must expose structured pages');
  return entries ?? [];
}
function assertOwnedPage(receipt, entries, origin) {
  assert.ok(Number.isSafeInteger(receipt?.id) && receipt.id > 0 &&
    typeof receipt.targetId === 'string' && receipt.targetId.length > 0, 'Invalid created page coordinates');
  const matches = entries.filter(page => page.id === receipt.id || page.targetId === receipt.targetId);
  assert.equal(matches.length, 1, 'Created page identity is missing or ambiguous');
  const [page] = matches;
  assert.equal(page.id, receipt.id, 'Created page ID changed');
  assert.equal(page.targetId, receipt.targetId, 'Created target ID changed');
  assert.equal(page.ownership?.state, 'self', 'Created page owner changed');
  assert.equal(page.ownership.canClose, true, 'Created page cannot be closed by this owner');
  assert.equal(new URL(page.url).origin, origin, 'Created page origin changed');
  return page;
}
async function closeOwnedPage(receipt, origin) {
  const entries = await pages();
  if (!entries.some(page => page.id === receipt.id || page.targetId === receipt.targetId)) {return;}
  assertOwnedPage(receipt, await pages('mine'), origin);
  await call('close_page', {pageId: receipt.id});
  assert.equal((await pages()).some(page => page.targetId === receipt.targetId), false,
    'Closed target is still present');
}
async function buttonUid(pageId) {
  const snapshot = await call('take_snapshot', {pageId});
  const matches = [...text(snapshot).matchAll(/uid=([^\s]+) button "Preview"/g)];
  assert.equal(matches.length, 1, 'Expected one snapshot Preview button UID');
  return matches[0][1];
}

async function createPrivateWindow(monitor) {
  const startup = await monitor.evaluate(() => chrome.windows.create({
    focused: false, type: 'normal', url: 'about:blank',
  }));
  assert.equal(startup.focused, false);
  assert.equal(startup.tabs.length, 1);
  assert.ok(Number.isSafeInteger(startup.tabs[0].id));
  return startup;
}

async function runPopupProbe(monitor, origin) {
  const epoch = await monitor.evaluate(() => globalThis.readSignals().epoch);
  assert.equal(typeof epoch, 'string', 'Independent monitor identity unavailable');
  const startup = await createPrivateWindow(monitor);
  const blankId = startup.tabs[0].id;
  await call('new_page', {url: `${origin}/source`});
  const initialPages = await pages();
  const source = initialPages.find(page => page.url === `${origin}/source`);
  assert.ok(source && Number.isSafeInteger(source.id));
  assert.equal(source.ownership.state, 'self');
  assert.equal(source.selected, true);
  const sourcePage = (await browser.pages()).find(page => page.url() === `${origin}/source`);
  assert.ok(sourcePage);

  // В единственном окне временного профиля есть только стартовая вкладка и источник.
  const tabId = await monitor.evaluate(async ({windowId, blankId}) => {
    const tabs = await chrome.tabs.query({windowId});
    if (tabs.length !== 2 || !tabs.some(tab => tab.id === blankId)) {
      throw new Error('Unexpected tabs in private popup window');
    }
    const other = tabs.find(tab => tab.id !== blankId);
    if (!Number.isSafeInteger(other?.id)) {throw new Error('Popup source tab missing');}
    await chrome.tabs.update(other.id, {active: true});
    return other.id;
  }, {windowId: startup.id, blankId});
  const state = () => monitor.evaluate(async windowId => {
    const win = await chrome.windows.get(windowId, {populate: true});
    const active = win.tabs.filter(tab => tab.active).map(tab => tab.id);
    return {...globalThis.readSignals(), activeTabs: active, focused: win.focused};
  }, startup.id);
  const before = await until(state, value => value.active.at(-1)?.tabId === tabId,
    'Private popup source activation');
  function verifyBackground(current) {
    assert.equal(current.epoch, epoch, 'Popup monitor restarted');
    assert.equal(current.focused, false, 'Popup window took focus');
    assert.deepEqual(current.focus, [], 'Chrome window focus changed');
    assert.deepEqual(current.activeTabs, [tabId], 'Popup source is no longer active');
    assert.deepEqual(current.active, before.active, 'Background preview activated a Chrome tab');
  }
  verifyBackground(before);
  const uid = await buttonUid(source.id);
  await bridgeCheckpoint('before-popup');
  verifyBackground(await state());
  assert.equal(requests.length, 0);
  const result = await call('click', {pageId: source.id, uid, backgroundPopupUrl: `${origin}/destination`});
  await sleep(1500);
  await bridgeCheckpoint('after-popup');
  verifyBackground(await state());
  assert.equal(requests.length, 1, 'Exactly one destination request');
  assert.ok(requests[0].method === 'GET' && requests[0].query === '?ref=branch&var=x%2By',
    'Destination must receive the exact synthetic GET query');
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
  verifyBackground(await state());
  log(JSON.stringify({phase: 'background', requests: 1, tabActivations: 0,
    chromeFocusEvents: 0, sourceId: source.id, destinationId: destination.id}));
  log('OBSERVED: background popup; OS foreground requires external samples');
}
async function bridgeCheckpoint(step) {
  assert.equal(stopRequested, false, 'Fixture interrupted');
  const flushed = Promise.withResolvers();
  const acknowledged = Promise.withResolvers();
  let received = '';
  let timer;
  const onData = chunk => {
    received += chunk.toString('utf8');
    if (received === `${step}\n`) {
      pendingInput = undefined;
      acknowledged.resolve();
    } else if (received.includes('\n') || received.length > step.length) {
      acknowledged.reject(new Error('Checkpoint acknowledgement does not match the current step'));
    }
  };
  const onEnd = () => acknowledged.reject(new Error('Checkpoint input ended before acknowledgement'));
  const onError = error => acknowledged.reject(error);
  if (checkpoints) {
    watchCheckpointInput();
    assert.ok(!earlyInput, 'Checkpoint acknowledgement arrived before the current step');
    pendingInput = onData;
    process.stdin.once('end', onEnd);
    process.stdin.once('close', onEnd);
    process.stdin.once('error', onError);
    timer = setTimeout(() => acknowledged.reject(new Error(
      'Checkpoint acknowledgement timed out after 10s',
    )), 10000);
  }
  try {
    process.stdout.write(`${JSON.stringify({phase: 'checkpoint', step})}\n`, error => {
      if (error) {flushed.reject(error);} else {flushed.resolve();}
    });
    if (checkpoints) {
      if (process.stdin.readableEnded || process.stdin.destroyed) {onEnd();}
      await Promise.all([flushed.promise, acknowledged.promise]);
      assert.ok(!earlyInput, 'Checkpoint acknowledgement arrived before the next step');
    } else {
      await flushed.promise;
    }
    assert.equal(stopRequested, false, 'Fixture interrupted');
  } finally {
    if (checkpoints) {
      clearTimeout(timer);
      pendingInput = undefined;
      process.stdin.off('end', onEnd);
      process.stdin.off('close', onEnd);
      process.stdin.off('error', onError);
    }
  }
}

// Между шагами ввод нельзя буферизовать как подтверждение будущего замера.
let watchingInput = false;
let earlyInput = false;
let pendingInput;
function receiveCheckpointInput(chunk) {
  if (pendingInput) {pendingInput(chunk);}
  else {earlyInput = true;}
}
function recordInputError() {
  earlyInput = true;
}
function watchCheckpointInput() {
  if (watchingInput) {return;}
  watchingInput = true;
  earlyInput = process.stdin.readableLength > 0;
  process.stdin.on('error', recordInputError);
  process.stdin.on('data', receiveCheckpointInput);
}

async function writeBridgeMonitor(extension) {
  await fs.mkdir(extension);
  await fs.writeFile(path.join(extension, 'manifest.json'), JSON.stringify({
    manifest_version: 3, name: 'Private bridge monitor', version: '1.0',
    background: {service_worker: 'worker.js'},
  }));
  await fs.writeFile(path.join(extension, 'worker.js'), `
const signals = globalThis.signals = {focus: [], active: []};
const epoch = crypto.randomUUID();
chrome.windows.onFocusChanged.addListener(id => signals.focus.push(id));
chrome.tabs.onActivated.addListener(info => signals.active.push(info));
globalThis.readSignals = () => {
  if (globalThis.signals !== signals) {throw new Error('Independent monitor signals were replaced');}
  return {epoch, focus: signals.focus.slice(), active: signals.active.slice()};
};
`);
}

async function loadSourceBridge() {
  // Тот же исходный transpileModule, что в OMP fixture; GN/staging не читаются.
  const ts = createRequire(import.meta.url)('@typescript/old/lib/typescript.js');
  const stripTypes = source => {
    const result = ts.transpileModule(source, {compilerOptions: {
      module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023,
    }, reportDiagnostics: true});
    assert.equal(result.diagnostics?.length ?? 0, 0, 'Invalid bridge source');
    return result.outputText;
  };
  const sourceRoot = path.resolve(import.meta.dirname, '../src');
  const originSource = await fs.readFile(path.join(sourceRoot, 'utils/tabSwitchOrigin.ts'), 'utf8');
  const originModule = `data:text/javascript;base64,${Buffer.from(stripTypes(originSource)).toString('base64')}`;
  const loggerSource = stripTypes(await fs.readFile(path.join(sourceRoot, 'utils/logger.ts'), 'utf8'));
  assert.equal(/from\s+['"]\./.test(loggerSource), false, 'Unexpected logger source dependency');
  const loggerModule = `data:text/javascript;base64,${Buffer.from(loggerSource).toString('base64')}`;
  const diagnosticSource = stripTypes(await fs.readFile(path.join(sourceRoot, 'utils/errorHandling.ts'), 'utf8'))
    .replace("'./logger.js'", JSON.stringify(loggerModule))
    .replace("'./tabSwitchOrigin.js'", JSON.stringify(originModule));
  assert.equal(/from\s+['"]\./.test(diagnosticSource), false, 'Unexpected diagnostic source dependency');
  const diagnosticModule = `data:text/javascript;base64,${Buffer.from(diagnosticSource).toString('base64')}`;
  const tabDiagnosticSource = stripTypes(await fs.readFile(path.join(sourceRoot, 'TabDiagnostics.ts'), 'utf8'));
  assert.equal(/\b(?:import|from)\s*(?:['"]|\()/.test(tabDiagnosticSource), false, 'Unexpected tab diagnostic source dependency');
  const tabDiagnosticModule = `data:text/javascript;base64,${Buffer.from(tabDiagnosticSource).toString('base64')}`;
  const source = await fs.readFile(path.join(sourceRoot, 'TabSwitchBridge.ts'), 'utf8');
  const bridgeSource = stripTypes(source)
    .replace("'./TabDiagnostics.js'", JSON.stringify(tabDiagnosticModule))
    .replace("'./utils/tabSwitchOrigin.js'", JSON.stringify(originModule))
    .replace("'./utils/errorHandling.js'", JSON.stringify(diagnosticModule));
  assert.equal(/from\s+['"]\./.test(bridgeSource), false, 'Unexpected bridge source dependency');
  const bridgeModule = `data:text/javascript;base64,${Buffer.from(bridgeSource).toString('base64')}`;
  const visibilitySource = stripTypes(await fs.readFile(path.join(sourceRoot, 'TabVisibility.ts'), 'utf8'))
    .replace("'./TabDiagnostics.js'", JSON.stringify(tabDiagnosticModule));
  assert.equal(/from\s+['"]\./.test(visibilitySource), false, 'Unexpected visibility source dependency');
  const visibilityModule = `data:text/javascript;base64,${Buffer.from(visibilitySource).toString('base64')}`;
  return {...await import(originModule), ...await import(bridgeModule), ...await import(visibilityModule)};
}

function safeBridgeFailure(error, seen = new Set()) {
  if (!error || typeof error !== 'object') {return {message: 'Non-error failure'};}
  if (seen.has(error)) {return {message: 'Cyclic cause'};}
  seen.add(error);
  const safeText = value => String(value)
    .replace(/\b(?:https?|wss?|chrome(?:-extension|-error|-untrusted)?|devtools|file|data|blob|view-source):[^\s"'<>]+/gi, '[url]')
    .replace(/\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b/gi, '[nonce]')
    .replace(/\b[a-p]{32}\b/g, '[extension-id]')
    .replace(/(?:\/Users\/|\/private\/|\/tmp\/|\/var\/)[^\s"'<>]+/g, '[path]')
    .replace(/\b(password|authorization|token|cookie|secret)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]');
  const value = {
    name: safeText(error.name ?? 'Error'),
    message: safeText(error.message ?? error.text ?? 'Protocol exception details'),
  };
  if (typeof error.stage === 'string') {value.stage = safeText(error.stage);}
  if (typeof error.effectPossible === 'boolean') {value.effectPossible = error.effectPossible;}
  if (error.cause !== undefined) {value.cause = safeBridgeFailure(error.cause, seen);}
  if (Array.isArray(error.errors)) {value.errors = error.errors.map(item => safeBridgeFailure(item, seen));}
  if (Array.isArray(error.cleanupErrors) && error.cleanupErrors.length) {
    value.cleanupErrors = error.cleanupErrors.map(item => safeBridgeFailure(item, seen));
  }
  return value;
}

async function activateObservedBridge(
  bridge,
  runtime,
  {pair, fromPage, toPage, fromTabId, toTabId},
) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('Bridge visibility deadline exceeded')),
    5000,
  );
  const pages = [fromPage, toPage];
  const onNavigation = frame => {
    if (pages.some(page => page.mainFrame() === frame)) {
      controller.abort(new Error('Bridge document changed during switching'));
    }
  };
  const onClose = () =>
    controller.abort(new Error('Bridge target closed during switching'));
  for (const page of pages) {
    page.on('framenavigatednewdocument', onNavigation);
    page.on('close', onClose);
  }
  const observations = [];
  const cleanupErrors = [];
  let failure;
  try {
    await bridge.withObservation(controller.signal, async () => {
      try {
        await bridge.verify(pair, fromTabId, controller.signal);
        observations.push(
          await runtime.observeTabVisibility(
            fromPage,
            'visible',
            controller.signal,
          ),
        );
        observations.push(
          await runtime.observeTabVisibility(toPage, 'hidden', controller.signal),
        );
        for (const observation of observations) {
          await observation.arm();
        }
        for (const observation of observations) {
          await observation.assertInitial();
        }
        const proofs = Promise.all(
          observations.map(observation => observation.confirm()),
        );
        void proofs.catch(error => controller.abort(error));
        controller.signal.throwIfAborted();
        assert.equal(stopRequested, false, 'Fixture interrupted');
        await bridge.activate(pair, fromTabId, toTabId, controller.signal);
        await proofs;
        await bridge.verify(pair, toTabId, controller.signal);
        for (const observation of observations) {
          await observation.confirm();
        }
        controller.signal.throwIfAborted();
      } catch (cause) {
        failure = {cause};
      } finally {
        for (const observation of observations) {
          try {
            await observation.dispose();
          } catch (error) {
            cleanupErrors.push(error);
          }
        }
      }
      if (cleanupErrors.length) {
        throw new AggregateError(
          cleanupErrors,
          'Bridge visibility cleanup failed',
          {cause: failure?.cause},
        );
      }
      if (failure) {
        throw failure.cause;
      }
      controller.signal.throwIfAborted();
      await bridge.verify(pair, toTabId, controller.signal);
      controller.signal.throwIfAborted();
    });
  } finally {
    clearTimeout(timer);
    for (const page of pages) {
      page.off('framenavigatednewdocument', onNavigation);
      page.off('close', onClose);
    }
  }
}

async function runBridgeProbe(monitor, origin, runtime) {
  const bridge = new runtime.TabSwitchBridge(browser._connection);
  let previous = await monitor.evaluate(() => globalThis.readSignals());
  assert.equal(typeof previous.epoch, 'string', 'Independent monitor identity unavailable');
  async function readSignals() {
    assert.equal(stopRequested, false, 'Fixture interrupted');
    const current = await monitor.evaluate(() => globalThis.readSignals());
    assert.equal(current.epoch, previous.epoch, 'Independent monitor restarted');
    assert.deepEqual(current.focus, [], 'Chrome window focus changed');
    assert.deepEqual(current.active.slice(0, previous.active.length), previous.active,
      'Independent monitor lost activation history');
    previous = current;
    return current;
  }
  const startup = await createPrivateWindow(monitor);
  const neighborId = startup.tabs[0].id;
  const neighborTarget = await browser.waitForTarget(target =>
    target.type() === 'page' && target.url() === 'about:blank', {timeout: 5000});
  const neighbor = await neighborTarget.page();
  assert.ok(neighbor, 'Private neighbor target missing');
  await neighbor.goto(`${origin}/tab-a`);
  const neighborDocument = await neighbor.evaluate(() => window.documentId);
  async function checkNeighbor() {
    assert.equal(await neighbor.evaluate(() => window.documentId), neighborDocument);
    const window = await monitor.evaluate(id => chrome.windows.get(id, {populate: true}), startup.id);
    assert.equal(window.focused, false);
    assert.equal(window.tabs.length, 1);
    assert.equal(window.tabs[0].id, neighborId);
    assert.equal(window.tabs[0].active, true);
  }
  await readSignals();
  await bridgeCheckpoint('before-pair');
  await readSignals();
  let pair;
  let first;
  let second;
  let documentId;
  let secondDocumentId;
  let primary;
  const cleanupErrors = [];
  try {
    const creationSignal = AbortSignal.timeout(30000);
    await bridge.withObservation(creationSignal, async () => {
      pair = await bridge.createPair(creationSignal);
      const {first: a, second: b} = pair;
      const window = await monitor.evaluate(id => chrome.windows.get(id, {populate: true}), pair.windowId);
      assert.equal(window.focused, false);
      assert.equal(window.state, 'normal');
      assert.deepEqual(window.tabs.map(tab => tab.id).sort(), [a.tabId, b.tabId].sort());
      const firstTarget = await browser.waitForTarget(target => target._targetId === a.targetId, {timeout: 5000});
      const secondTarget = await browser.waitForTarget(target => target._targetId === b.targetId, {timeout: 5000});
      first = await firstTarget.page();
      second = await secondTarget.page();
      assert.ok(first && second);
      // Одинаковые адреса не участвуют в привязке native ID к target ID.
      await first.goto(`${origin}/tab-a`);
      await second.goto(`${origin}/tab-a`);
      documentId = await first.evaluate(() => {
        window.visibilityEvents.length = 0;
        window.returnArmed = true;
        return window.documentId;
      });
      secondDocumentId = await second.evaluate(() => {
        window.visibilityEvents.length = 0;
        return window.documentId;
      });
      assert.equal(await first.evaluate(() => document.visibilityState), 'visible');
      assert.equal(await second.evaluate(() => document.visibilityState), 'hidden');
      await bridge.verify(pair, a.tabId, creationSignal);
    });
    const {first: a, second: b} = pair;
    const activationStart = (await readSignals()).active.length;
    const documentsBefore = documentRequests.length;
    const before = requests.length;
    await checkNeighbor();
    await bridgeCheckpoint('A');
    await readSignals();
    await activateObservedBridge(bridge, runtime, {
      pair, fromPage: first, toPage: second, fromTabId: a.tabId, toTabId: b.tabId,
    });
    await readSignals();
    await checkNeighbor();
    await bridgeCheckpoint('B');
    await readSignals();
    await activateObservedBridge(bridge, runtime, {
      pair, fromPage: second, toPage: first, fromTabId: b.tabId, toTabId: a.tabId,
    });
    await until(() => requests.length - before, value => value === 1, 'bridge return handler');
    const evidence = await first.evaluate(() => ({documentId: window.documentId,
      events: window.visibilityEvents.slice(), state: document.visibilityState}));
    const other = await second.evaluate(() => ({documentId: window.documentId,
      events: window.visibilityEvents.slice(), state: document.visibilityState}));
    const signals = await readSignals();
    const activations = signals.active.slice(activationStart).map(event => event.tabId);
    const returnGets = requests.length - before;
    assert.deepEqual(activations, [b.tabId, a.tabId]);
    assert.equal(returnGets, 1);
    assert.equal(requests[before].method, 'GET');
    assert.equal(requests[before].query, `?document=${documentId}`);
    assert.equal(documentRequests.length, documentsBefore, 'A document was reloaded');
    assert.equal(evidence.documentId, documentId);
    assert.equal(other.documentId, secondDocumentId);
    assert.deepEqual(evidence.events.map(event => [event.state, event.trusted]), [['hidden', true], ['visible', true]]);
    assert.deepEqual(other.events.map(event => [event.state, event.trusted]), [['visible', true], ['hidden', true]]);
    assert.equal(evidence.state, 'visible');
    assert.equal(other.state, 'hidden');
    await bridge.verify(pair, a.tabId, AbortSignal.timeout(10000));
    await checkNeighbor();
    await bridgeCheckpoint('return');
    await readSignals();
    log(JSON.stringify({phase: 'source-bridge-return', hiddenControl: true, boundTargets: 2,
      activations: activations.length, returnGets, sameUrl: true, documentPreserved: true,
      isolatedVisibilityConfirmed: true}));
  } catch (error) {
    primary = error;
  } finally {
    if (pair) {
      try {
        const root = await browser.target().createCDPSession();
        try {
          for (const member of [pair.second, pair.first]) {
            try {
              const {targetInfo} = await root.send('Target.getTargetInfo', {targetId: member.targetId});
              assert.equal(targetInfo.targetId, member.targetId);
              const {success} = await root.send('Target.closeTarget', {targetId: member.targetId});
              assert.equal(success, true);
            } catch (error) {cleanupErrors.push(error);}
          }
        } finally {
          try {await root.detach();} catch (error) {cleanupErrors.push(error);}
        }
      } catch (error) {cleanupErrors.push(error);}
    }
    try {
      await readSignals();
      await checkNeighbor();
      if (pair && cleanupErrors.length === 0) {
        await bridgeCheckpoint('after-pair-closed');
        await readSignals();
        await checkNeighbor();
      }
    } catch (error) {cleanupErrors.push(error);}
  }
  if (cleanupErrors.length) {
    throw new AggregateError(cleanupErrors, 'Bridge probe cleanup failed', {cause: primary});
  }
  if (primary) {throw primary;}
  log(JSON.stringify({phase: 'source-bridge-cleanup', chromeFocusEvents: previous.focus.length,
    monitorContinuous: true, neighborUnchanged: true, externalFrontmostAcceptanceRequired: true}));
  log('PASS: source bridge Chrome evidence only; external frontmost samples required');
}

async function inspectSwitchPackage(root) {
  // Эталон пакета независим от исходного моста, активы checkout не подмешиваются.
  await inspectSwitchAssets(path.join(root, 'tab-switch-extension'), 'bfgpgdnbokiknlpbanikkdicainnhmja');
  return inspectPlugin(root);
}

async function connectSwitchCandidate(entry, identity, home, endpoint) {
  const env = {...process.env, HOME: home, TMPDIR: directory,
    CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: '1',
    CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1'};
  for (const key of ['CDM_EXTRA_ARGS', 'CDM_FILESYSTEM_ROOT', 'PI_SESSION_ID', 'NODE_DEBUG', 'DEBUG', 'NODE_OPTIONS']) {delete env[key];}
  const channel = new StdioClientTransport({command: process.execPath,
    args: [entry, '--wsEndpoint', endpoint, '--tabOwnershipDir', path.join(directory, 'ownership'),
      '--bringPagesToFront=false', '--pageIdRouting', '--usageStatistics=false', '--experimentalStructuredContent'],
    env, stderr: 'pipe'});
  const connection = new Client({name: 'private-switch-tab-fixture', version: '1'});
  channel.stderr?.resume();
  try {
    await bounded(connection.connect(channel), 'switch candidate initialize');
    const {tools} = await connection.listTools();
    for (const [name, field, type, forbidden] of [
      ['new_page', 'url', 'string', 'background'],
      ['select_page', 'pageId', 'number', 'bringToFront'],
    ]) {
      const schema = tools.find(tool => tool.name === name)?.inputSchema;
      assert.equal(schema?.properties?.[field]?.type, type, `Invalid ${name} schema`);
      assert.ok(schema.required?.includes(field), `Missing explicit ${name} argument`);
      assert.equal(schema.additionalProperties, false, `${name} must reject unknown arguments`);
      assert.equal(Object.hasOwn(schema.properties, forbidden), false, `Foreground ${name} argument exposed`);
    }
    for (const [name, fields, type] of [
      ['open_tab_pair', ['firstUrl', 'secondUrl'], 'string'],
      ['switch_tab', ['fromPageId', 'pageId'], 'integer'],
    ]) {
      const schema = tools.find(tool => tool.name === name)?.inputSchema;
      assert.ok(schema, `Tab switch tool missing: ${name}`);
      for (const field of fields) {
        assert.equal(schema.properties?.[field]?.type, type, `Invalid ${name} schema`);
        assert.ok(schema.required?.includes(field), `Missing explicit ${name} argument`);
      }
    }
    const result = await connection.callTool({name: 'get_server_version', arguments: {}});
    assert.notEqual(result.isError, true);
    const version = result.structuredContent;
    assert.equal(version?.pluginVersion, identity.version, 'Candidate version mismatch');
    assert.equal(version?.buildKind, 'release', 'Candidate must be a release');
    const source = await fs.readFile(path.join(identity.directory, 'SOURCE.md'), 'utf8');
    assert.equal(version?.sourceCommit, source.match(/^- Коммит: ([a-f0-9]{40})$/m)?.[1], 'Candidate source mismatch');
    assert.equal(version?.upstreamVersion, identity.version.split('-y.')[0]);
    return {connection, channel};
  } catch (error) {
    const cleanupErrors = [];
    try {await bounded(connection.close(), 'failed candidate cleanup', 3000);}
    catch (cleanupError) {cleanupErrors.push(cleanupError);}
    try {await bounded(channel.close(), 'failed candidate transport cleanup', 3000);}
    catch (cleanupError) {
      cleanupErrors.push(cleanupError);
      if (channel.pid) {
        try {process.kill(channel.pid, 'SIGKILL');}
        catch (killError) {if (killError.code !== 'ESRCH') {cleanupErrors.push(killError);}}
      }
    }
    if (cleanupErrors.length) {throw new AggregateError(cleanupErrors, 'Candidate cleanup failed', {cause: error});}
    throw error;
  }
}

async function runBackgroundSelectionProbe(monitor, origin) {
  const state = () => monitor.evaluate(async () => ({
    ...globalThis.readSignals(),
    windows: (await chrome.windows.getAll({populate: true})).map(window => ({
      id: window.id, focused: window.focused, state: window.state,
      activeTabs: window.tabs.filter(tab => tab.active).map(tab => tab.id),
    })).sort((a, b) => a.id - b.id),
  }));
  const initial = await state();
  assert.ok(typeof initial.epoch === 'string' && initial.epoch.length > 0,
    'Independent selection monitor identity unavailable');
  assert.ok(Array.isArray(initial.focus) && Array.isArray(initial.active),
    'Independent selection monitor signals unavailable');
  assert.deepEqual(initial.focus, [], 'Chrome focus changed before selection');
  assert.ok(initial.windows.length > 0 && initial.windows.every(window =>
    window.focused === false && window.state === 'normal' && window.activeTabs.length === 1),
  'Selection requires inactive normal fixture windows');
  async function verifyBackground() {
    const current = await state();
    assert.equal(current.epoch, initial.epoch, 'Independent selection monitor restarted or missing');
    assert.deepEqual(current.focus, [], 'Chrome focus changed during selection');
    assert.deepEqual(current.active, initial.active, 'Background selection activated a Chrome tab');
    assert.deepEqual(current.windows, initial.windows, 'Background selection changed fixture windows');
  }
  async function checkpoint(step) {
    await verifyBackground();
    await bridgeCheckpoint(step);
    await verifyBackground();
  }
  const before = await pages();
  assert.ok(before.length > 0, 'Selection neighbor must be listed before creation');
  const beforeTargets = before.map(page => page.targetId).sort();
  const created = [];
  async function open(args) {
    assert.equal(stopRequested, false, 'Fixture interrupted');
    const result = await client.callTool({name: 'new_page', arguments: args}, undefined, {timeout: 20000});
    const receipt = result.structuredContent?.createdPage;
    if (receipt !== undefined) {
      assert.ok(Number.isSafeInteger(receipt?.id) && receipt.id > 0 &&
        typeof receipt.targetId === 'string' && receipt.targetId.length > 0,
      'new_page returned invalid created coordinates');
      assert.equal(before.some(page => page.id === receipt.id || page.targetId === receipt.targetId), false,
        'new_page returned an existing neighbor');
      assert.equal(created.some(page => page.id === receipt.id || page.targetId === receipt.targetId), false,
        'new_page returned repeated or conflicting created coordinates');
      created.push({id: receipt.id, targetId: receipt.targetId});
    }
    return result;
  }
  async function verifySelection(receipt) {
    const owned = await pages('mine');
    for (const member of created) {assertOwnedPage(member, owned, origin);}
    assert.deepEqual(owned.filter(page => page.selected).map(page => page.id), [receipt.id],
      'select_page did not confirm the exact owned selection');
  }
  let primary;
  const cleanupErrors = [];
  try {
    await checkpoint('before-new-page-rejected');
    const rejected = await open({url: `${origin}/tab-a`, background: false});
    await checkpoint('after-new-page-rejected');
    assert.equal(rejected.isError, true, 'new_page must reject foreground arguments');
    assert.equal(created.length, 0, 'Rejected new_page created a page');
    assert.deepEqual((await pages()).map(page => page.targetId).sort(), beforeTargets,
      'Rejected new_page changed the fixture pages');
    for (const [index, label] of ['A', 'B'].entries()) {
      await checkpoint(`before-new-page-${label}`);
      const opened = await open({url: `${origin}/tab-a`});
      await checkpoint(`after-new-page-${label}`);
      assert.notEqual(opened.isError, true, 'new_page returned an MCP error');
      assert.equal(created.length, index + 1, 'new_page must return one distinct confirmed createdPage');
      assert.deepEqual((await pages()).map(page => page.targetId).sort(),
        [...beforeTargets, ...created.map(page => page.targetId)].sort(),
        'new_page changed targets beyond its confirmed createdPage');
      await verifySelection(created[index]);
    }
    const [first, second] = created;
    await checkpoint('before-select-page-rejected');
    await verifySelection(second);
    const forbidden = await client.callTool({name: 'select_page', arguments: {pageId: first.id, bringToFront: true}});
    await checkpoint('after-select-page-rejected');
    assert.equal(forbidden.isError, true, 'select_page must reject foreground arguments');
    await verifySelection(second);
    await checkpoint('before-select-page');
    await verifySelection(second);
    const selected = await client.callTool({name: 'select_page', arguments: {pageId: first.id}}, undefined, {timeout: 20000});
    await checkpoint('after-select-page');
    assert.notEqual(selected.isError, true, 'select_page returned an MCP error');
    await verifySelection(first);
  } catch (error) {
    primary = error;
  } finally {
    for (let index = created.length - 1; index >= 0; index--) {
      try {await closeOwnedPage(created[index], origin);}
      catch (error) {cleanupErrors.push(error);}
    }
    try {
      await checkpoint('after-selection-closed');
      assert.deepEqual((await pages()).map(page => page.targetId).sort(), beforeTargets,
        'Selection cleanup did not restore the original fixture targets');
    } catch (error) {cleanupErrors.push(error);}
  }
  if (cleanupErrors.length) {
    throw new AggregateError(cleanupErrors, 'Background selection cleanup failed', {cause: primary});
  }
  if (primary) {throw primary;}
  log(JSON.stringify({phase: 'background-selection-confirmed', exactCreatedPage: true,
    tabActivations: 0, chromeFocusEvents: 0, externalFrontmostAcceptanceRequired: true}));
}

async function runSwitchTabMode(root) {
  const identity = await inspectSwitchPackage(root);
  assert.ok(!(debuglog('puppeteer:protocol:SEND ►').enabled || debuglog('puppeteer:protocol:RECV ◀').enabled),
    'Protocol logging must be disabled');
  const entry = await resolveServerEntrypoint(identity.directory);
  directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cdm-switch-tab-')));
  const home = path.join(directory, 'home');
  await fs.mkdir(home, {mode: 0o700});
  const profile = path.join(home, 'chrome-profile');
  await fs.mkdir(profile, {mode: 0o700});
  // Проверка схем завершается до запуска Chrome.
  if (process.argv.includes('--schema-only')) {
    const candidate = await connectSwitchCandidate(entry, identity, home,
      'ws://127.0.0.1:1/devtools/browser/00000000-0000-4000-8000-000000000000');
    client = candidate.connection;
    transport = candidate.channel;
    assert.deepEqual(await inspectSwitchPackage(root), identity, 'Candidate changed during schema check');
    log('PASS: switch-tab schema verified; no Chrome launched; live support unverified');
    return;
  }
  assert.ok(checkpoints, 'Live switch-tab requires external --checkpoints; no unattended acceptance');
  assert.equal(process.platform, 'darwin');
  watchCheckpointInput();
  // Холодный старт ранее забирал фокус ещё до пары: внешнее наблюдение начинается до запуска.
  console.warn('ВНИМАНИЕ: только отдельно разрешённый видимый запуск; cold start может забрать фокус до пары.');
  await checkTabProbePressure('pressure-before-switch-chrome');
  server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://fixture.invalid');
    if (url.pathname === '/return') {
      requests.push({method: request.method, query: url.search});
      response.writeHead(200, {'Content-Type': 'text/plain'});
      response.end('returned after click');
    } else if (['/tab-a', '/tab-b'].includes(url.pathname)) {
      documentRequests.push({method: request.method});
      response.writeHead(200, {'Content-Type': 'text/html', 'Cache-Control': 'no-store'});
      response.end(`<!doctype html><title>Private pair</title><button>Preview</button><output>waiting</output>
<script>
window.documentId = crypto.randomUUID(); window.visibilityEvents = []; window.clicks = 0; window.returnArmed = false;
let hidden = document.visibilityState === 'hidden';
document.querySelector('button').addEventListener('click', event => { if (event.isTrusted) {window.clicks++;} });
document.addEventListener('visibilitychange', async event => {
  window.visibilityEvents.push({state: document.visibilityState, trusted: event.isTrusted});
  if (window.returnArmed && event.isTrusted && hidden && document.visibilityState === 'visible') {
    document.querySelector('output').textContent = await (await fetch('/return?document=' + window.documentId)).text();
  }
  hidden = document.visibilityState === 'hidden';
});
</script>`);
    } else {response.writeHead(204); response.end();}
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  assert.notEqual(server.address().port, 9333);
  const extension = path.join(directory, 'independent-monitor');
  await writeBridgeMonitor(extension);
  assert.equal(stopRequested, false, 'Fixture interrupted');
  browser = await puppeteer.launch({headless: false, pipe: false, channel: 'chrome-beta',
    userDataDir: profile, defaultViewport: null, waitForInitialPage: false,
    env: {...process.env, HOME: home, TMPDIR: directory},
    enableExtensions: [extension, path.join(identity.directory, 'tab-switch-extension')], timeout: 30000,
    args: ['--remote-debugging-port=0', '--enable-automation', '--no-first-run', '--no-default-browser-check', '--no-startup-window']});
  track(browser.process());
  const endpoint = browser.wsEndpoint();
  assert.match(endpoint, /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9-]{36}$/);
  assert.notEqual(new URL(endpoint).port, '9333');
  const session = await browser.target().createCDPSession();
  try {
    const {arguments: argv} = await session.send('Browser.getBrowserCommandLine');
    assert.equal(argv[0], '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta');
    assert.equal(argv.filter(arg => arg === '--remote-debugging-port=0').length, 1);
    assert.equal(argv.filter(arg => arg.startsWith('--user-data-dir=')).length, 1);
    assert.ok(argv.includes(`--user-data-dir=${profile}`) && argv.includes('--enable-automation'));
    assert.equal(argv.some(arg => /^--headless(?:=|$)/.test(arg)), false);
  } finally {await session.detach();}
  const monitorTarget = await browser.waitForTarget(target =>
    target.type() === 'service_worker' && target.url().endsWith('/worker.js'), {timeout: 15000});
  const monitor = await monitorTarget.worker();
  assert.ok(monitor, 'Independent monitor unavailable');
  const initial = await monitor.evaluate(() => globalThis.readSignals());
  assert.equal(typeof initial.epoch, 'string');
  async function signals() {
    const current = await monitor.evaluate(() => globalThis.readSignals());
    assert.equal(current.epoch, initial.epoch, 'Independent monitor restarted');
    assert.deepEqual(current.focus, [], 'Chrome focus changed, including cold startup');
    return current;
  }
  const neighborWindow = await monitor.evaluate(() => chrome.windows.create({focused: false, type: 'normal', url: 'about:blank'}));
  assert.equal(neighborWindow.focused, false);
  const neighborTarget = await browser.waitForTarget(target => target.type() === 'page' && target.url() === 'about:blank');
  const neighbor = await neighborTarget.page();
  await neighbor.goto(`${origin}/tab-a`);
  const neighborDocument = await neighbor.evaluate(() => window.documentId);
  async function checkNeighbor() {
    assert.equal(await neighbor.evaluate(() => window.documentId), neighborDocument);
    const window = await monitor.evaluate(id => chrome.windows.get(id, {populate: true}), neighborWindow.id);
    assert.equal(window.focused, false);
    assert.equal(window.tabs.length, 1);
    assert.equal(window.tabs[0].id, neighborWindow.tabs[0].id);
    assert.equal(window.tabs[0].active, true);
    await signals();
  }
  const candidate = await connectSwitchCandidate(entry, identity, home, endpoint);
  client = candidate.connection; transport = candidate.channel; mcpPid = transport.pid;
  await call('list_pages', {ownership: 'mine'});
  await runBackgroundSelectionProbe(monitor, origin);
  await checkNeighbor();
  for (const sameUrl of [false, true]) {
    log(JSON.stringify({phase: 'switch-case', sameUrl}));
    let pair;
    let pairWindow;
    let secondActor;
    let primary;
    const cleanupErrors = [];
    try {
      await checkNeighbor();
      const windowsBefore = await monitor.evaluate(() => chrome.windows.getAll());
      await bridgeCheckpoint('before-pair');
      await signals();
      pair = (await call('open_tab_pair', {firstUrl: `${origin}/tab-a`, secondUrl: `${origin}/${sameUrl ? 'tab-a' : 'tab-b'}`})).structuredContent?.tabPair;
      assert.ok(pair && pair.activePageId === pair.first.id);
      assert.notEqual(pair.first.id, pair.second.id);
      const createdWindows = await monitor.evaluate(ids => chrome.windows.getAll({populate: true})
        .then(windows => windows.filter(window => !ids.includes(window.id))), windowsBefore.map(window => window.id));
      assert.equal(createdWindows.length, 1, 'Only the new pair window may appear');
      pairWindow = createdWindows[0].id;
      assert.equal(createdWindows[0].focused, false);
      assert.equal(createdWindows[0].state, 'normal');
      assert.equal(createdWindows[0].tabs.length, 2);
      const nativeA = createdWindows[0].tabs.find(tab => tab.active);
      const nativeB = createdWindows[0].tabs.find(tab => !tab.active);
      assert.ok(nativeA && nativeB);
      const owned = await pages();
      const neighborEntry = owned.find(page => page.targetId === neighborTarget._targetId);
      assert.ok(neighborEntry && ![pair.first.id, pair.second.id].includes(neighborEntry.id));
      const beforeForeign = (await signals()).active.length;
      const foreignFrom = await client.callTool({name: 'switch_tab', arguments: {fromPageId: neighborEntry.id, pageId: pair.second.id}});
      assert.equal(foreignFrom.isError, true, 'Foreign from must refuse');
      assert.equal((await signals()).active.length, beforeForeign, 'Foreign from caused activation');
      for (const member of [pair.first, pair.second]) {
        assert.equal(owned.find(page => page.id === member.id)?.targetId, member.targetId);
        assert.equal(owned.find(page => page.id === member.id)?.ownership.state, 'self');
      }
      // Привязка только по receipt targetId, в том числе при одинаковых URL.
      const first = await (await browser.waitForTarget(target => target._targetId === pair.first.targetId)).page();
      const second = await (await browser.waitForTarget(target => target._targetId === pair.second.targetId)).page();
      assert.equal(await first.evaluate(() => document.visibilityState), 'visible');
      assert.equal(await second.evaluate(() => document.visibilityState), 'hidden');
      const beforeId = await first.evaluate(() => {window.visibilityEvents.length = 0; window.returnArmed = true; return window.documentId;});
      const secondId = await second.evaluate(() => {window.visibilityEvents.length = 0; return window.documentId;});
      const beforeDocuments = documentRequests.length;
      const beforeGets = requests.length;
      const activeStart = (await signals()).active.length;
      await bridgeCheckpoint('A');
      await checkNeighbor();
      const wrong = await client.callTool({name: 'switch_tab', arguments: {fromPageId: pair.second.id, pageId: pair.first.id}});
      assert.equal(wrong.isError, true, 'Wrong from must refuse');
      assert.equal((await signals()).active.length, activeStart, 'Wrong from caused activation');
      async function switchTo(fromPageId, pageId) {
        await call('list_pages', {ownership: 'mine'});
        const result = await call('switch_tab', {fromPageId, pageId});
        assert.deepEqual(result.structuredContent?.tabSwitch, {fromPageId, activePageId: pageId, visibility: 'confirmed'});
      }
      await switchTo(pair.first.id, pair.second.id);
      await checkNeighbor();
      await bridgeCheckpoint('B');
      await signals();
      await call('click', {pageId: pair.second.id, uid: await buttonUid(pair.second.id)});
      assert.equal(await second.evaluate(() => window.clicks), 1);
      secondActor = await connectSwitchCandidate(entry, identity, home, endpoint);
      const foreignList = await secondActor.connection.callTool({name: 'list_pages', arguments: {ownership: 'all'}});
      assert.notEqual(foreignList.isError, true);
      const foreignPage = foreignList.structuredContent?.pages?.find(page => page.targetId === pair.second.targetId);
      assert.ok(foreignPage && Number.isSafeInteger(foreignPage.id));
      const read = await secondActor.connection.callTool({name: 'take_snapshot', arguments: {pageId: foreignPage.id}});
      assert.notEqual(read.isError, true, 'Synthetic second actor read failed');
      await switchTo(pair.second.id, pair.first.id);
      await until(() => first.evaluate(() => document.querySelector('output').textContent), value => value === 'returned after click', 'real return UI');
      const evidence = await first.evaluate(() => ({documentId: window.documentId, events: window.visibilityEvents.slice()}));
      assert.deepEqual(evidence.events.map(event => event.state), ['hidden', 'visible']);
      assert.ok(evidence.events.every(event => event.trusted));
      assert.equal(evidence.documentId, beforeId);
      const secondEvidence = await second.evaluate(() => ({documentId: window.documentId, events: window.visibilityEvents.slice()}));
      assert.equal(secondEvidence.documentId, secondId);
      assert.deepEqual(secondEvidence.events.map(event => [event.state, event.trusted]), [['visible', true], ['hidden', true]]);
      assert.equal(await first.evaluate(() => document.visibilityState), 'visible');
      assert.equal(await second.evaluate(() => document.visibilityState), 'hidden');
      assert.equal(documentRequests.length, beforeDocuments);
      assert.equal(requests.length - beforeGets, 1);
      assert.equal(requests[beforeGets].method, 'GET');
      assert.equal(requests[beforeGets].query, `?document=${beforeId}`);
      assert.equal(await second.evaluate(() => window.clicks), 1);
      assert.deepEqual((await signals()).active.slice(activeStart).map(event => event.tabId), [nativeB.id, nativeA.id]);
      await checkNeighbor();
      await bridgeCheckpoint('return');
      await signals();
      // Лишняя вкладка создаётся неактивной только в собственном тестовом окне.
      assert.ok(Number.isSafeInteger(pairWindow));
      const extra = await monitor.evaluate(windowId => chrome.tabs.create({windowId, active: false, url: 'about:blank'}), pairWindow);
      try {
        await call('list_pages', {ownership: 'mine'});
        const beforeNegative = (await signals()).active.length;
        const refused = await client.callTool({name: 'switch_tab', arguments: {fromPageId: pair.first.id, pageId: pair.second.id}});
        assert.equal(refused.isError, true, 'Extra tab must invalidate pair');
        assert.equal((await signals()).active.length, beforeNegative, 'Extra-tab refusal activated a tab');
      } finally {await monitor.evaluate(id => chrome.tabs.remove(id), extra.id);}
    } catch (error) {
      primary = error;
    } finally {
      if (secondActor) {
        try {await bounded(secondActor.connection.close(), 'second actor cleanup', 3000);}
        catch (error) {cleanupErrors.push(error);}
      }
      if (pair) {
        for (const member of [pair.second, pair.first]) {
          try {await closeOwnedPage(member, origin);}
          catch (error) {cleanupErrors.push(error);}
        }
      }
      try {
        await checkNeighbor();
        if (pair && cleanupErrors.length === 0) {await bridgeCheckpoint('after-pair-closed'); await checkNeighbor();}
      } catch (error) {cleanupErrors.push(error);}
    }
    if (cleanupErrors.length) {throw new AggregateError(cleanupErrors, 'Switch probe cleanup failed', {cause: primary});}
    if (primary) {throw primary;}
    log(JSON.stringify({phase: 'switch-case-confirmed', sameUrl, clicks: 1, returnGets: 1,
      documentPreserved: true, realUI: true, chromeFocusEvents: 0}));
  }
  assert.deepEqual(await inspectSwitchPackage(root), identity, 'Candidate changed during acceptance');
  log('OBSERVED: packaged command evidence only; external five-sample acceptance required per case; other Space untested');
}

async function runPrivateProbe() {
  assert.ok(!bridgeOnly || !process.argv.includes('--schema-only'),
    'Bridge admission cannot be combined with --schema-only');
  assert.ok(process.argv.includes('--schema-only') || checkpoints,
    'Live popup or bridge requires external --checkpoints');
  let bridgeRuntime;
  if (bridgeOnly) {
    bridgeRuntime = await loadSourceBridge();
    await inspectSwitchAssets(path.join(plugin, 'tab-switch-extension'), bridgeRuntime.TAB_SWITCH_EXTENSION_ID);
  }
  const entry = bridgeOnly ? undefined : await resolveServerEntrypoint(plugin);
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cdm-popup-focus-'));
  const home = path.join(directory, 'home');
  await fs.mkdir(home);

  // Same supported stdio fixture setup as tests/ownership/harness.ts: private HOME,
  // private ownership store, normal new_page ownership, no issued/resumed credentials.
  async function connect(endpoint) {
    assert.equal(stopRequested, false, 'Fixture interrupted');
    const env = {...process.env, HOME: home,
      CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: '1',
      CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1'};
    for (const key of ['CDM_EXTRA_ARGS', 'CDM_FILESYSTEM_ROOT', 'PI_SESSION_ID']) {delete env[key];}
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
    log(JSON.stringify({candidate: (await call('get_server_version')).structuredContent}));
  }

  if (process.argv.includes('--schema-only')) {
    await connect('ws://127.0.0.1:1/devtools/browser/unreachable-fixture');
    log('PASS: packaged public click exposes backgroundPopupUrl (no Chrome launched)');
  } else {
    assert.equal(process.platform, 'darwin', 'Visible activation acceptance requires macOS');
    if (checkpoints) {watchCheckpointInput();}
    console.warn('ВНИМАНИЕ: запуск отдельного видимого Chrome с временным профилем может перехватить фокус.');
    await checkTabProbePressure('pressure-before-chrome');
    server = http.createServer((request, response) => {
      const url = new URL(request.url, 'http://fixture.invalid');
      if (bridgeOnly && url.pathname === '/return') {
        requests.push({method: request.method, query: url.search});
        response.writeHead(204);
        response.end();
      } else if (bridgeOnly && ['/tab-a', '/tab-b'].includes(url.pathname)) {
        documentRequests.push({method: request.method});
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

    let productionExtension;
    if (bridgeOnly) {
      productionExtension = path.join(directory, 'tab-switch-extension');
      await fs.cp(path.join(plugin, 'tab-switch-extension'), productionExtension, {recursive: true, verbatimSymlinks: true});
      await inspectSwitchAssets(productionExtension, bridgeRuntime.TAB_SWITCH_EXTENSION_ID);
    }
    const extension = path.join(directory, 'activation-extension');
    await writeBridgeMonitor(extension);
    assert.equal(stopRequested, false, 'Fixture interrupted');
    browser = await puppeteer.launch({headless: false, pipe: false,
      ...(bridgeOnly ? {channel: 'chrome-beta'} : {}),
      userDataDir: path.join(directory, 'chrome-profile'), defaultViewport: null,
      enableExtensions: [extension, ...(productionExtension ? [productionExtension] : [])], timeout: 30000,
      waitForInitialPage: false, env: {...process.env, HOME: home, TMPDIR: directory},
      ...(bridgeOnly ? {targetFilter: target => {
        const url = target.url();
        if (!url.startsWith(bridgeRuntime.TAB_SWITCH_ORIGIN)) {return true;}
        return bridgeRuntime.isTabSwitchMarker(url);
      }} : {}),
      args: ['--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--no-startup-window']});
    track(browser.process());
    const endpoint = browser.wsEndpoint();
    assert.equal(new URL(endpoint).hostname, '127.0.0.1');
    assert.notEqual(new URL(endpoint).port, '9333');
    const monitorTarget = await browser.waitForTarget(target =>
      target.type() === 'service_worker' && target.url().startsWith('chrome-extension://') &&
      target.url().endsWith('/worker.js'), {timeout: 15000});
    const monitor = await monitorTarget.worker();
    assert.ok(monitor, 'Independent MV3 monitor missing');
    if (bridgeOnly) {
      await runBridgeProbe(monitor, origin, bridgeRuntime);
    } else {
      await connect(endpoint);
      await runPopupProbe(monitor, origin);
    }
  }
}

try {
  assert.ok(!process.argv.some(arg => arg === '--control-only' || arg.startsWith('--control-only=')),
    '--control-only has been removed');
  assert.ok(!tabsOnly || bridgeOnly || switchTab,
    'Use --bridge-only or --switch-tab instead of the retired tabs experiment');
  const pluginFlags = process.argv.filter(arg => arg === '--plugin-dir').length;
  for (const name of ['--switch-tab', '--bridge-only', '--plugin-dir', '--tabs-only', '--schema-only', '--checkpoints']) {
    assert.ok(!process.argv.some(arg => arg.startsWith(name + '=')), `Use exact ${name} argument`);
  }
  assert.ok(!pluginFlags || switchTab, '--plugin-dir requires explicit --switch-tab');
  assert.ok(!switchTab || !bridgeOnly,
    'Switch-tab cannot be combined with --bridge-only');
  if (switchTab) {
    assert.equal(pluginFlags, 1, 'Switch-tab requires one absolute --plugin-dir');
    const root = process.argv[process.argv.indexOf('--plugin-dir') + 1];
    assert.ok(typeof root === 'string' && path.isAbsolute(root), 'Switch-tab requires absolute --plugin-dir');
    await runSwitchTabMode(root);
  } else {
    await runPrivateProbe();
  }
} catch (error) {
  if (bridgeOnly || switchTab) {
    console.error(JSON.stringify({phase: switchTab ? 'switch-tab-failure' : 'source-bridge-failure', ...safeBridgeFailure(error)}));
    console.error(switchTab ? 'FAIL: switch-tab admission failed' : 'FAIL: source bridge admission failed');
  } else {
    console.error(`FAIL: ${error.message}`);
  }
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  try { await cleanup(); }
  catch (error) {
    if (bridgeOnly || switchTab) {console.error(JSON.stringify({phase: 'bridge-cleanup-failure', ...safeBridgeFailure(error)}));}
    else {console.error(`FAIL: ${error.message}`);}
    process.exitCode = 1;
  }
}
