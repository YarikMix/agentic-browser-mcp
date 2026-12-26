/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {
  cp,
  mkdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {describe, it} from 'node:test';
import vm from 'node:vm';

import {installation} from './installations.js';

async function checker(
  mode: string,
  strict: boolean,
  layout = 'out/Default/gen/src',
  damage?:
    | 'host'
    | 'helper'
    | 'bridge-updater'
    | 'bridge-state'
    | 'startup'
    | 'cdp'
    | 'recovery'
    | 'system'
    | 'version'
    | 'catalog'
    | 'scenario'
    | 'catalog-link'
    | 'scenario-link'
    | 'browser-api'
    | 'scenario-version'
    | 'bridge'
    | 'bridge-key'
    | 'bridge-name'
    | 'bridge-permissions'
    | 'bridge-link'
    | 'bridge-extra'
    | 'bridge-version',
  checkNodePath = false,
  schemaDamage?: {
    tool: string;
    property?: string;
    pageIdBound?: {minimum?: number; exclusiveMinimum?: number};
    cookie?:
      'required' | 'strict' | 'selection' | 'confirmDomain' | 'readOnlyHint';
  },
) {
  const f = await installation(mode, undefined, layout);
  try {
    await mkdir(path.join(f.root, 'marketplace'));
    await cp(
      'marketplace/check-server.mjs',
      path.join(f.root, 'marketplace/check-server.mjs'),
    );
    await cp('marketplace/lib', path.join(f.root, 'marketplace/lib'), {
      recursive: true,
    });
    await mkdir(path.join(f.root, 'src/agentChrome'), {recursive: true});
    await cp(
      'src/agentChrome/bridge-state.mjs',
      path.join(f.root, 'src/agentChrome/bridge-state.mjs'),
    );
    await mkdir(path.join(f.root, 'omp'));
    for (const name of ['launch-options.mjs', 'catalog.mjs']) {
      await cp(`omp/${name}`, path.join(f.root, `omp/${name}`));
    }
    await mkdir(path.join(f.root, 'plugins'));
    await cp(f.plugin, path.join(f.root, 'plugins/chrome-devtools'), {
      recursive: true,
    });
    if (schemaDamage) {
      const entry = path.join(
        f.root,
        'plugins/chrome-devtools/server',
        layout,
        'bin/chrome-devtools-mcp.js',
      );
      await writeFile(
        entry,
        `
const damage = ${JSON.stringify(schemaDamage)};
const originalWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...args) => {
  const message = JSON.parse(String(chunk));
  if (message.result?.tools) {
    const tools = message.result.tools;
    if (damage.tool === 'mock_network' || damage.tool === 'remove_network_mock') {
      tools.push({name: damage.tool, inputSchema: {type: 'object', properties: {}}});
    } else if (damage.pageIdBound) {
      const target = tools.find(tool => tool.name === damage.tool);
      if (target) target.inputSchema.properties.pageId = {type: 'integer', ...damage.pageIdBound};
    } else if (damage.cookie) {
      const target = tools.find(tool => tool.name === damage.tool);
      if (target) {
        const schema = target.inputSchema;
        if (damage.cookie === 'required') schema.required = schema.required.filter(key => key !== damage.property);
        if (damage.cookie === 'strict') schema.additionalProperties = true;
        if (damage.cookie === 'selection') schema.properties.selection.oneOf[0].additionalProperties = true;
        if (damage.cookie === 'confirmDomain') schema.properties.selection.oneOf[1].required = ['kind'];
        if (damage.cookie === 'readOnlyHint') target.annotations.readOnlyHint = !target.annotations.readOnlyHint;
      }
    } else if (damage.property) {
      const target = tools.find(tool => tool.name === damage.tool);
      if (target) delete target.inputSchema.properties[damage.property];
    } else {
      message.result.tools = tools.filter(tool => tool.name !== damage.tool);
    }
  }
  return originalWrite(JSON.stringify(message) + '\\n', ...args);
};
` + (await readFile(entry, 'utf8')),
      );
    }
    if (checkNodePath) {
      await mkdir(path.join(f.root, 'parent-bin'));
      await writeFile(
        path.join(f.root, 'parent-bin/ffmpeg'),
        '#!/bin/sh\nexit 99\n',
        {mode: 0o700},
      );
      const entry = path.join(
        f.root,
        'plugins/chrome-devtools/server',
        layout,
        'bin/chrome-devtools-mcp.js',
      );
      await writeFile(
        entry,
        `
import {spawnSync} from 'node:child_process';
import checkFs from 'node:fs';
import checkPath from 'node:path';
if (process.env.PATH.split(checkPath.delimiter)[0] === checkPath.join(checkPath.dirname(process.env.HOME), 'bin')) {
  const node = spawnSync('node', ['--version'], {encoding: 'utf8'});
  const bin = process.env.PATH.split(checkPath.delimiter)[0];
  checkFs.appendFileSync(process.env.CDM_PROBE_TRACE, JSON.stringify({
    noFfmpegNode: true,
    nodeStatus: node.status,
    nodeVersion: node.stdout?.trim(),
    searchPath: process.env.PATH,
    home: process.env.HOME,
    binEntries: checkFs.readdirSync(bin),
    nodeTarget: checkFs.existsSync(checkPath.join(bin, 'node'))
      ? checkFs.realpathSync(checkPath.join(bin, 'node')) : null,
  }) + '\\n');
}
` + (await readFile(entry, 'utf8')),
      );
    }
    if (strict) {
      const plugin = path.join(f.root, 'plugins/chrome-devtools');
      const bridge = path.join(plugin, 'tab-switch-extension');
      await cp('plugins/chrome-devtools/tab-switch-extension', bridge, {
        recursive: true,
      });
      if (damage === 'bridge') {
        await rm(path.join(bridge, 'control.js'));
      } else if (damage === 'bridge-link') {
        await rm(path.join(bridge, 'marker.html'));
        await symlink('control.html', path.join(bridge, 'marker.html'));
      } else if (damage === 'bridge-extra') {
        await writeFile(path.join(bridge, 'worker.js'), '');
      } else if (
        damage === 'bridge-key' ||
        damage === 'bridge-name' ||
        damage === 'bridge-permissions' ||
        damage === 'bridge-version'
      ) {
        const file = path.join(bridge, 'manifest.json');
        const value = JSON.parse(await readFile(file, 'utf8'));
        if (damage === 'bridge-key') {
          value.key = 'unrelated-public-key';
        }
        if (damage === 'bridge-name') {
          value.name = 'Unrelated extension';
        }
        if (damage === 'bridge-permissions') {
          value.permissions = ['tabs'];
        }
        if (damage === 'bridge-version') {
          value.version = '1.1';
        }
        await writeFile(file, JSON.stringify(value));
      }
      const omp = path.join(plugin, 'omp');
      await mkdir(omp, {recursive: true});
      for (const name of [
        'extension.mjs',
        'session-pool.mjs',
        'launch-options.mjs',
        'catalog.mjs',
      ]) {
        await cp(path.join('omp', name), path.join(omp, name));
      }
      const manifest = JSON.parse(await readFile('omp/package.json', 'utf8'));
      manifest.version = '1.11.0-y.1234567';
      delete manifest.engines;
      if (damage === 'version') {
        manifest.version = '1.11.0-y.7654321';
      }
      delete manifest.devDependencies;
      await writeFile(path.join(omp, 'package.json'), JSON.stringify(manifest));
      const helper = path.join(
        plugin,
        'server/out/Default/gen/src/ownership/session-state.mjs',
      );
      await mkdir(path.dirname(helper), {recursive: true});
      await cp('src/ownership/session-state.mjs', helper);
      const startup = path.join(
        plugin,
        'server/out/Default/gen/src/agentChrome',
      );
      await mkdir(startup, {recursive: true});
      for (const name of ['startup', 'cdp', 'recovery', 'system']) {
        if (damage === name) {
          await rm(path.join(startup, `${name}.mjs`));
        } else {
          await cp(
            `src/agentChrome/${name}.mjs`,
            path.join(startup, `${name}.mjs`),
          );
        }
      }
      if (damage === 'bridge-updater' || damage === 'bridge-state') {
        await rm(
          path.join(
            plugin,
            'server/out/Default/gen/src',
            damage === 'bridge-updater'
              ? 'TabBridgeUpdate.js'
              : 'agentChrome/bridge-state.mjs',
          ),
        );
      }
      if (damage === 'host') {
        await rm(path.join(omp, 'session-pool.mjs'));
      }
      if (damage === 'helper') {
        await rm(helper);
      }
      if (damage === 'catalog' || damage === 'scenario') {
        await rm(path.join(omp, `${damage}.mjs`));
      } else if (damage === 'catalog-link' || damage === 'scenario-link') {
        const file = path.join(omp, `${damage.split('-')[0]}.mjs`);
        await cp(file, path.join(omp, 'linked.mjs'));
        await rm(file);
        await symlink('linked.mjs', file);
      } else if (damage === 'scenario-version') {
        const file = path.join(omp, 'scenario.mjs');
        await writeFile(
          file,
          (await readFile(file, 'utf8')).replaceAll(
            '1.11.0-y.1234567',
            '1.11.0-y.7654321',
          ),
        );
      }
    }
    if (damage === 'browser-api') {
      const file = path.join(
        f.root,
        'plugins/chrome-devtools/omp/package.json',
      );
      const manifest = JSON.parse(await readFile(file, 'utf8'));
      manifest.browserApi = 1;
      await writeFile(file, JSON.stringify(manifest));
    }
    const tracePath = path.join(f.root, 'trace');
    const {promise, resolve} = Promise.withResolvers<{
      code: number;
      output: string;
    }>();
    execFile(
      process.execPath,
      [
        path.join(f.root, 'marketplace/check-server.mjs'),
        ...(strict ? ['--require-version'] : []),
      ],
      {
        cwd: f.root,
        env: {
          ...process.env,
          CDM_PROBE_TRACE: tracePath,
          CDM_EXTRA_ARGS: '--config private',
          PATH: `${path.join(f.root, 'parent-bin')}${path.delimiter}${process.env.PATH ?? ''}`,
        },
        timeout: 15000,
      },
      (error, stdout, stderr) => {
        resolve({
          code: error ? Number(error.code) : 0,
          output: stdout + stderr,
        });
      },
    );
    const result = await promise;
    let trace = [];
    try {
      trace = (await readFile(tracePath, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
    } catch (error) {
      if (!(
        error instanceof Error &&
        'code' in error &&
        error.code === 'ENOENT'
      )) {
        throw error;
      }
    }
    for (const start of trace.filter(item => item.pid)) {
      assert.throws(() => process.kill(start.pid, 0));
      assert.equal(start.discovery, '1');
      assert.equal(start.statistics, '1');
      assert.deepEqual(start.argv, [
        '--browserUrl',
        'http://127.0.0.1:1',
        '--pageIdRouting',
        '--bringPagesToFront=false',
        '--usageStatistics=false',
        '--categoryExtensions=true',
      ]);
    }
    assert.equal(trace.filter(item => item.pid).length, damage ? 0 : 4);
    return {...result, trace};
  } finally {
    await f.cleanup();
  }
}

async function checkpointFixture(checkpoints: boolean) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', chunk => {
    text += chunk;
  });
  const source = await readFile(
    'marketplace/background-popup-focus-check.mjs',
    'utf8',
  );
  const start = source.indexOf('async function bridgeCheckpoint(');
  const end = source.indexOf('\nasync function writeBridgeMonitor(', start);
  assert.ok(start >= 0 && end > start, 'Checkpoint handshake is missing');
  const timers = new Set<() => void>();
  const context = vm.createContext({
    process: {stdin: input, stdout: output},
    checkpoints,
    stopRequested: false,
    assert,
    Promise,
    setTimeout: (callback: () => void) => {
      timers.add(callback);
      return callback;
    },
    clearTimeout: (callback: () => void) => timers.delete(callback),
  });
  vm.runInContext(source.slice(start, end), context);
  return {
    input,
    output,
    text: () => text,
    expire: () => {
      for (const callback of timers) {
        callback();
      }
    },
    call: (step: string) =>
      vm.runInContext(`bridgeCheckpoint(${JSON.stringify(step)})`, context),
  };
}

describe('bridge admission checkpoints', () => {
  it('flushes a normal milestone without waiting on stdin', async () => {
    const f = await checkpointFixture(false);
    f.input.end();
    await f.call('before-pair');
    assert.deepEqual(JSON.parse(f.text()), {
      phase: 'checkpoint',
      step: 'before-pair',
    });
    assert.equal(f.input.listenerCount('data'), 0);
  });

  it('accepts a split acknowledgement and releases the step listeners', async () => {
    const f = await checkpointFixture(true);
    const pending = f.call('A');
    assert.deepEqual(JSON.parse(f.text()), {phase: 'checkpoint', step: 'A'});
    f.input.write('A');
    f.input.write('\n');
    await pending;
    assert.equal(f.input.listenerCount('end'), 0);
    assert.equal(f.input.listenerCount('error'), 1);
    assert.equal(f.input.listenerCount('close'), 0);
  });

  for (const response of ['B\n', 'A\nB\n', 'A\r\n']) {
    it(`refuses a mismatched or pre-acknowledged checkpoint ${JSON.stringify(response)}`, async () => {
      const f = await checkpointFixture(true);
      const pending = assert.rejects(f.call('A'), /Checkpoint acknowledgement/);
      f.input.write(response);
      await pending;
      assert.equal(f.input.listenerCount('end'), 0);
    });
  }

  it('rejects an after-popup acknowledgement sent during the click', async () => {
    const f = await checkpointFixture(true);
    const before = f.call('before-popup');
    f.input.write('before-popup\n');
    await before;
    f.input.write('after-popup\n');
    await assert.rejects(f.call('after-popup'), /Checkpoint acknowledgement/);
  });

  it('accepts a fresh acknowledgement after each popup checkpoint', async () => {
    const f = await checkpointFixture(true);
    for (const step of ['before-popup', 'after-popup']) {
      const pending = f.call(step);
      f.input.write(`${step}\n`);
      await pending;
      assert.equal(f.input.listenerCount('data'), 1);
    }
  });

  it('refuses EOF while waiting for checkpoint acknowledgement', async () => {
    const f = await checkpointFixture(true);
    const pending = assert.rejects(f.call('B'), /Checkpoint input ended/);
    f.input.end();
    await pending;
    assert.equal(f.input.listenerCount('end'), 0);
  });

  it('refuses a checkpoint that never receives an acknowledgement', async () => {
    const f = await checkpointFixture(true);
    const pending = assert.rejects(
      f.call('return'),
      /Checkpoint acknowledgement timed out/,
    );
    f.expire();
    await pending;
    assert.equal(f.input.listenerCount('end'), 0);
    assert.equal(f.input.listenerCount('error'), 1);
    assert.equal(f.input.listenerCount('close'), 0);
  });
});

describe('independent bridge monitor', () => {
  it('installs worker listeners directly and refuses replaced signal history', async () => {
    const source = await readFile(
      'marketplace/background-popup-focus-check.mjs',
      'utf8',
    );
    const start = source.indexOf('async function writeBridgeMonitor(');
    const end = source.indexOf('\nasync function loadSourceBridge(', start);
    assert.ok(
      start >= 0 && end > start,
      'Independent bridge monitor is missing',
    );
    const files = new Map<string, string>();
    const setup = vm.createContext({
      fs: {
        mkdir: async () => {},
        writeFile: async (file: string, contents: string) => {
          files.set(path.basename(file), contents);
        },
      },
      path,
      Promise,
    });
    vm.runInContext(source.slice(start, end), setup);
    await vm.runInContext('writeBridgeMonitor("private-monitor")', setup);
    assert.deepEqual([...files.keys()].sort(), ['manifest.json', 'worker.js']);
    const manifest = JSON.parse(files.get('manifest.json') ?? 'null');
    assert.deepEqual(manifest.background, {service_worker: 'worker.js'});
    assert.equal(manifest.permissions, undefined);
    const focus = new Set<(value: number) => void>();
    const active = new Set<
      (value: {tabId: number; windowId: number}) => void
    >();
    const context = vm.createContext({
      crypto: {randomUUID: () => 'monitor-instance'},
      chrome: {
        windows: {
          onFocusChanged: {
            addListener: (fn: (value: number) => void) => focus.add(fn),
          },
        },
        tabs: {
          onActivated: {
            addListener: (
              fn: (value: {tabId: number; windowId: number}) => void,
            ) => active.add(fn),
          },
        },
      },
    });
    const worker = files.get('worker.js');
    assert.ok(worker);
    vm.runInContext(worker, context);
    for (const listener of focus) {
      listener(7);
    }
    for (const listener of active) {
      listener({tabId: 12, windowId: 7});
    }
    const observation = vm.runInContext(
      'JSON.stringify(readSignals())',
      context,
    );
    assert.deepEqual(JSON.parse(observation), {
      epoch: 'monitor-instance',
      focus: [7],
      active: [{tabId: 12, windowId: 7}],
    });
    vm.runInContext('globalThis.signals = {focus: [], active: []}', context);
    assert.throws(
      () => vm.runInContext('readSignals()', context),
      /signals were replaced/,
    );
  });
});

async function selectionFixture(failure = '', checkpoint = 'after-new-page-A') {
  const source = await readFile(
    'marketplace/background-popup-focus-check.mjs',
    'utf8',
  );
  const helpersStart = source.indexOf('async function call(');
  const helpersEnd = source.indexOf('async function buttonUid(', helpersStart);
  const start = source.indexOf('async function runBackgroundSelectionProbe(');
  const end = source.indexOf('async function runSwitchTabMode(', start);
  assert.ok(
    start >= 0 && end > start,
    'Packaged background selection scenario is missing',
  );
  const origin = 'http://127.0.0.1:43210';
  const neighbor = {
    id: 11,
    targetId: 'neighbor',
    url: `${origin}/tab-a`,
    ownership: {state: 'self', canClose: true},
    selected: true,
  };
  const first = {
    id: 22,
    targetId: 'created-a',
    url: neighbor.url,
    ownership: {state: 'self', canClose: true},
    selected: false,
  };
  const second = {...first, id: 33, targetId: 'created-b'};
  const pages = [neighbor];
  const calls: Array<{name: string; arguments: Record<string, unknown>}> = [];
  const selections: Array<{
    pageId: number;
    forbidden: boolean;
    before: number[];
    after: number[];
  }> = [];
  const checkpoints: string[] = [];
  const output: string[] = [];
  const signals: {
    epoch: string;
    focus: number[];
    active: Array<{tabId: number; windowId: number}>;
  } = {
    epoch: 'monitor',
    focus: [],
    active: [{tabId: 7, windowId: 3}],
  };
  let openings = 0;
  const select = (selected: typeof first) => {
    for (const page of pages) {
      page.selected = page === selected;
    }
  };
  const client = {
    async callTool(request: {
      name: string;
      arguments: Record<string, unknown>;
    }) {
      calls.push(request);
      if (request.name === 'list_pages') {
        if (failure === 'missing-pages') {
          return {content: [], structuredContent: {}};
        }
        if (failure === 'empty-pages') {
          return {content: [], structuredContent: {pages: []}};
        }
        return {
          content: [],
          structuredContent: {
            pages: pages.filter(
              page =>
                request.arguments.ownership !== 'mine' ||
                page.ownership.state === 'self',
            ),
          },
        };
      }
      if (request.name === 'new_page') {
        if (
          'background' in request.arguments &&
          failure !== 'strict-creation'
        ) {
          return {isError: true, content: []};
        }
        const page = openings++ === 0 ? first : second;
        assert.equal(pages.includes(page), false, 'Creation was repeated');
        pages.push(page);
        select(page);
        if (failure === 'extra-page') {
          pages.push({
            ...first,
            id: 44,
            targetId: 'unexpected',
            selected: false,
          });
        }
        if (
          failure === 'creation-unknown' ||
          (failure === 'second-creation-unknown' && page === second)
        ) {
          throw new Error('creation outcome unknown');
        }
        let receipt = failure === 'neighbor-receipt' ? neighbor : page;
        if (page === second) {
          if (failure === 'duplicate-receipt') {
            receipt = first;
          }
          if (failure === 'duplicate-target') {
            receipt = {...second, targetId: first.targetId};
          }
          if (failure === 'duplicate-page-id') {
            receipt = {...second, id: first.id};
          }
        }
        return {
          content: [],
          isError:
            failure === 'creation-error' ||
            failure === 'strict-creation' ||
            (failure === 'second-creation-error' && page === second),
          structuredContent:
            failure === 'missing-receipt' ||
            (failure === 'second-missing-receipt' && page === second)
              ? {}
              : {
                  createdPage: {id: receipt.id, targetId: receipt.targetId},
                },
        };
      }
      if (request.name === 'select_page') {
        const page = pages.find(page => page.id === request.arguments.pageId);
        assert.ok(page);
        const before = pages.filter(page => page.selected).map(page => page.id);
        const forbidden = 'bringToFront' in request.arguments;
        if (forbidden) {
          if (failure === 'forbidden-select-changed') {
            select(page);
          }
        } else {
          if (failure === 'select-unknown') {
            throw new Error('selection outcome unknown');
          }
          if (failure !== 'select-no-op' && failure !== 'select-error') {
            select(page);
          }
        }
        selections.push({
          pageId: page.id,
          forbidden,
          before,
          after: pages.filter(page => page.selected).map(page => page.id),
        });
        return {content: [], isError: forbidden || failure === 'select-error'};
      }
      if (request.name === 'close_page') {
        const page = pages.find(page => page.id === request.arguments.pageId);
        assert.ok(page);
        assert.notEqual(page, neighbor);
        if (failure === 'close-error') {
          return {content: [], isError: true};
        }
        if (failure !== 'close-no-effect') {
          pages.splice(pages.indexOf(page), 1);
        }
        return {content: []};
      }
      throw new Error(`Unexpected tool ${request.name}`);
    },
  };
  const monitor = {
    evaluate: async () => ({
      ...signals,
      focus: [...signals.focus],
      active: [...signals.active],
      windows: [{id: 3, focused: false, state: 'normal', activeTabs: [7]}],
    }),
  };
  const bridgeCheckpoint = async (step: string) => {
    checkpoints.push(step);
    if (step !== checkpoint) {
      return;
    }
    if (failure === 'frontmost') {
      throw new Error('External foreground changed');
    }
    if (failure === 'missing-signal') {
      signals.epoch = '';
    }
    if (failure === 'restart') {
      signals.epoch = 'replacement';
    }
    if (failure === 'focus') {
      signals.focus.push(3);
    }
    if (failure === 'activation') {
      signals.active.push({tabId: 8, windowId: 3});
    }
    if (failure === 'identity') {
      first.targetId = 'replacement';
    }
    if (failure === 'foreign') {
      first.ownership.state = 'other';
    }
    if (failure === 'origin') {
      first.url = 'https://other.test/';
    }
  };
  const run = new Function(
    'client',
    'assert',
    'bridgeCheckpoint',
    'log',
    `let stopRequested = false;\n${source.slice(helpersStart, helpersEnd)}\n${source.slice(start, end)}\nreturn runBackgroundSelectionProbe;`,
  )(client, assert, bridgeCheckpoint, (line: string) => output.push(line));
  return {
    calls,
    selections,
    checkpoints,
    output,
    pages,
    run: () => run(monitor, origin),
  };
}

describe('packaged background selection', () => {
  it('changes the confirmed owned selection from B to A despite identical URLs and closes both distinct receipts', async () => {
    const f = await selectionFixture();
    await f.run();
    assert.equal(
      f.calls.filter(
        call => call.name === 'new_page' && !('background' in call.arguments),
      ).length,
      2,
    );
    assert.deepEqual(f.selections, [
      {pageId: 22, forbidden: true, before: [33], after: [33]},
      {pageId: 22, forbidden: false, before: [33], after: [22]},
    ]);
    assert.deepEqual(
      f.calls
        .filter(call => call.name === 'close_page')
        .map(call => call.arguments),
      [{pageId: 33}, {pageId: 22}],
    );
    assert.deepEqual(
      f.pages.map(page => page.targetId),
      ['neighbor'],
    );
    assert.deepEqual(f.checkpoints, [
      'before-new-page-rejected',
      'after-new-page-rejected',
      'before-new-page-A',
      'after-new-page-A',
      'before-new-page-B',
      'after-new-page-B',
      'before-select-page-rejected',
      'after-select-page-rejected',
      'before-select-page',
      'after-select-page',
      'after-selection-closed',
    ]);
    assert.match(f.output.join('\n'), /background-selection-confirmed/);
  });

  for (const failure of ['select-error', 'select-unknown', 'select-no-op']) {
    it(`never reports success or retries ${failure} despite unchanged external foreground`, async () => {
      const f = await selectionFixture(failure);
      await assert.rejects(f.run(), /select_page|selection outcome unknown/);
      assert.equal(
        f.calls.filter(
          call =>
            call.name === 'select_page' && !('bringToFront' in call.arguments),
        ).length,
        1,
      );
      assert.deepEqual(
        f.calls
          .filter(call => call.name === 'close_page')
          .map(call => call.arguments),
        [{pageId: 33}, {pageId: 22}],
      );
      assert.doesNotMatch(f.output.join('\n'), /confirmed|PASS/);
    });
  }

  it('refuses a rejected foreground argument that itself selected A before the positive call', async () => {
    const f = await selectionFixture('forbidden-select-changed');
    await assert.rejects(f.run(), /select_page/);
    assert.deepEqual(f.selections, [
      {pageId: 22, forbidden: true, before: [33], after: [22]},
    ]);
    assert.equal(
      f.calls.filter(
        call =>
          call.name === 'select_page' && !('bringToFront' in call.arguments),
      ).length,
      0,
    );
    assert.deepEqual(
      f.calls
        .filter(call => call.name === 'close_page')
        .map(call => call.arguments),
      [{pageId: 33}, {pageId: 22}],
    );
    assert.doesNotMatch(f.output.join('\n'), /confirmed|PASS/);
  });

  for (const failure of ['creation-error', 'strict-creation', 'extra-page']) {
    it(`accounts for the first receipt even after ${failure}`, async () => {
      const f = await selectionFixture(failure);
      await assert.rejects(f.run(), /new_page|created|cleanup/i);
      assert.equal(
        f.calls.filter(call => call.name === 'select_page').length,
        0,
      );
      assert.deepEqual(
        f.calls
          .filter(call => call.name === 'close_page')
          .map(call => call.arguments),
        [{pageId: 22}],
      );
      assert.doesNotMatch(f.output.join('\n'), /confirmed|PASS/);
    });
  }

  it('tracks and closes both distinct receipts when the second creation returns an error', async () => {
    const f = await selectionFixture('second-creation-error');
    await assert.rejects(f.run(), /new_page/);
    assert.equal(f.calls.filter(call => call.name === 'select_page').length, 0);
    assert.deepEqual(
      f.calls
        .filter(call => call.name === 'close_page')
        .map(call => call.arguments),
      [{pageId: 33}, {pageId: 22}],
    );
    assert.deepEqual(
      f.pages.map(page => page.targetId),
      ['neighbor'],
    );
    assert.doesNotMatch(f.output.join('\n'), /confirmed|PASS/);
  });

  for (const failure of [
    'second-creation-unknown',
    'second-missing-receipt',
    'duplicate-receipt',
    'duplicate-target',
    'duplicate-page-id',
  ]) {
    it(`closes only the first confirmed target once after ${failure}`, async () => {
      const f = await selectionFixture(failure);
      await assert.rejects(f.run());
      assert.equal(
        f.calls.filter(
          call => call.name === 'new_page' && !('background' in call.arguments),
        ).length,
        2,
      );
      assert.equal(
        f.calls.filter(call => call.name === 'select_page').length,
        0,
      );
      assert.deepEqual(
        f.calls
          .filter(call => call.name === 'close_page')
          .map(call => call.arguments),
        [{pageId: 22}],
      );
      assert.deepEqual(
        f.pages.map(page => page.targetId),
        ['neighbor', 'created-b'],
      );
      assert.doesNotMatch(f.output.join('\n'), /confirmed|PASS/);
    });
  }

  for (const failure of [
    'creation-unknown',
    'missing-receipt',
    'neighbor-receipt',
    'identity',
    'foreign',
    'origin',
  ]) {
    it(`does not guess cleanup identity or repeat creation after ${failure}`, async () => {
      const f = await selectionFixture(failure);
      await assert.rejects(f.run());
      assert.equal(
        f.calls.filter(
          call => call.name === 'new_page' && !('background' in call.arguments),
        ).length,
        1,
      );
      assert.equal(
        f.calls.filter(call => call.name === 'close_page').length,
        0,
      );
      assert.doesNotMatch(f.output.join('\n'), /confirmed|PASS/);
    });
  }

  for (const checkpoint of [
    'before-new-page-rejected',
    'after-new-page-rejected',
    'before-new-page-A',
    'after-new-page-A',
    'before-new-page-B',
    'after-new-page-B',
    'before-select-page-rejected',
    'after-select-page-rejected',
    'before-select-page',
    'after-select-page',
  ]) {
    for (const failure of [
      'missing-signal',
      'restart',
      'focus',
      'activation',
      'frontmost',
    ]) {
      it(`refuses ${failure} at ${checkpoint}`, async () => {
        const f = await selectionFixture(failure, checkpoint);
        await assert.rejects(f.run());
        assert.doesNotMatch(f.output.join('\n'), /confirmed|PASS/);
        if (checkpoint === 'before-new-page-rejected') {
          assert.equal(
            f.calls.filter(call => call.name === 'new_page').length,
            0,
          );
        }
      });
    }
  }

  for (const failure of ['missing-pages', 'empty-pages']) {
    it(`does not create or close pages without baseline identity: ${failure}`, async () => {
      const f = await selectionFixture(failure);
      await assert.rejects(f.run(), /pages|neighbor/);
      assert.equal(
        f.calls.filter(call => call.name !== 'list_pages').length,
        0,
      );
      assert.doesNotMatch(f.output.join('\n'), /confirmed|PASS/);
    });
  }

  for (const failure of ['close-error', 'close-no-effect']) {
    it(`does not report success or repeat either close after ${failure}`, async () => {
      const f = await selectionFixture(failure);
      await assert.rejects(f.run(), /cleanup/i);
      assert.deepEqual(
        f.calls
          .filter(call => call.name === 'close_page')
          .map(call => call.arguments),
        [{pageId: 33}, {pageId: 22}],
      );
      assert.doesNotMatch(f.output.join('\n'), /confirmed|PASS/);
    });
  }
});

describe('OMP package launcher', () => {
  for (const scenario of ['default', 'environment', 'argument']) {
    it(`preserves the ${scenario} filesystem root without client templates`, async () => {
      const f = await installation('release', undefined, 'out/Default/gen/src');
      try {
        await cp(
          'plugins/chrome-devtools/bin/run.sh',
          path.join(f.plugin, 'bin/run.sh'),
        );
        await writeFile(
          path.join(
            f.plugin,
            'server/out/Default/gen/src/bin/chrome-devtools-mcp.js',
          ),
          'console.log(JSON.stringify(process.argv.slice(2)));',
        );
        const root = path.join(f.root, 'explicit files');
        const base = ['--browserUrl=http://127.0.0.1:1', '--pageIdRouting'];
        const args = [
          ...base,
          ...(scenario === 'argument' ? ['--filesystemRoot', root] : []),
        ];
        const {promise, resolve, reject} = Promise.withResolvers<string>();
        execFile(
          'sh',
          [path.join(f.plugin, 'bin/run.sh'), ...args],
          {
            env: {
              ...process.env,
              CDM_FILESYSTEM_ROOT: scenario === 'environment' ? root : '',
              CDM_EXTRA_ARGS: '--bringPagesToFront=true',
              TMPDIR: f.root,
            },
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
        const result = await promise;
        const roots = [
          '--filesystemRoot',
          scenario === 'default'
            ? path.join(f.root, `omp-browser-${process.getuid?.()}`)
            : root,
        ];
        const expected =
          scenario === 'argument' ? [...base, ...roots] : [...roots, ...base];
        assert.deepEqual(JSON.parse(result), [
          ...expected,
          '--bringPagesToFront=true',
        ]);
      } finally {
        await f.cleanup();
      }
    });
  }
});

describe('packaged checker CLI', () => {
  for (const layout of ['out/Default/gen/src']) {
    for (const strict of [false, true]) {
      it(`preserves all four supported profiles in ${layout} with strict=${strict}`, async () => {
        const result = await checker('release', strict, layout);
        assert.equal(result.code, 0, result.output);
        assert.match(result.output, /PASS/);
        assert.equal(
          result.trace.filter(item => item.method === 'tools/call').length,
          strict ? 9 : 0,
        );
      });
    }
  }

  for (const strict of [false, true]) {
    it(`refuses API 1 before launching even with strict=${strict}`, async () => {
      const result = await checker(
        'release',
        strict,
        'out/Default/gen/src',
        'browser-api',
      );
      assert.equal(result.code, 1, result.output);
      assert.equal(result.trace.length, 0);
    });
  }

  for (const strict of [false, true]) {
    it(`keeps PATH node invokable without inheriting parent binaries with strict=${strict}`, async () => {
      const result = await checker(
        'release',
        strict,
        'out/Default/gen/src',
        undefined,
        true,
      );
      const probes = result.trace.filter(item => item.noFfmpegNode);
      assert.equal(probes.length, 1);
      const probe = probes[0];
      assert.equal(probe.nodeStatus, 0, 'no-ffmpeg PATH must resolve node');
      assert.equal(probe.nodeVersion, process.version);
      assert.equal(path.basename(probe.home), 'home');
      assert.deepEqual(probe.searchPath.split(path.delimiter), [
        path.join(path.dirname(probe.home), 'bin'),
        '/usr/bin',
        '/bin',
      ]);
      assert.deepEqual(probe.binEntries, ['node']);
      assert.equal(probe.nodeTarget, await realpath(process.execPath));
      assert.equal(result.code, 0, result.output);
      if (strict) {
        assert.match(result.output, /OK   packaged tab switch extension/);
      }
    });
  }

  for (const damage of [
    {tool: 'screencast_start', property: 'filePath'},
    {tool: 'take_snapshot', property: 'selector'},
    {tool: 'click', property: 'backgroundPopupUrl'},
    {tool: 'click', property: 'dblClick'},
    {tool: 'click', property: 'includeSnapshot'},
    {tool: 'manage_page_ownership'},
    {tool: 'manage_page_ownership', property: 'confirm'},
    {tool: 'manage_page_ownership', property: 'transferToken'},
    {tool: 'open_devtools'},
    {tool: 'get_devtools_comments'},
    {tool: 'get_devtools_comments', property: 'includeTransmitted'},
    {tool: 'resolve_devtools_comment'},
    {tool: 'reveal_in_devtools'},
    {tool: 'add_network_override'},
    {tool: 'add_network_override', property: 'action'},
    {tool: 'list_network_overrides'},
    {tool: 'remove_network_override'},
    {tool: 'clear_network_overrides'},
    {tool: 'mock_network'},
    {tool: 'remove_network_mock'},
  ]) {
    it(`rejects fork schema regression ${damage.tool}.${damage.property ?? '*'}`, async () => {
      const result = await checker(
        'release',
        true,
        'out/Default/gen/src',
        undefined,
        false,
        damage,
      );
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /FAIL fork tool schemas/);
      assert.match(result.output, /OK   release runtime identity/);
    });
  }

  it('rejects missing or weakened cookie schemas', async () => {
    const damages: Array<{
      tool: string;
      property?: string;
      cookie?:
        'required' | 'strict' | 'selection' | 'confirmDomain' | 'readOnlyHint';
    }> = [{tool: 'list_cookies'}, {tool: 'delete_cookies'}];
    for (const tool of ['list_cookies', 'delete_cookies']) {
      for (const property of ['domain', 'pageId']) {
        damages.push({tool, property});
        damages.push({tool, property, cookie: 'required'});
      }
      damages.push({tool, cookie: 'strict'});
      damages.push({tool, cookie: 'readOnlyHint'});
    }
    damages.push(
      {tool: 'delete_cookies', property: 'selection'},
      {tool: 'delete_cookies', property: 'selection', cookie: 'required'},
      {tool: 'delete_cookies', cookie: 'selection'},
      {tool: 'delete_cookies', cookie: 'confirmDomain'},
    );
    for (const damage of damages) {
      const result = await checker(
        'release',
        true,
        'out/Default/gen/src',
        undefined,
        false,
        damage,
      );
      assert.notEqual(result.code, 0, JSON.stringify(damage));
      assert.match(result.output, /FAIL fork tool schemas/);
    }
  });

  for (const tool of ['list_cookies', 'delete_cookies']) {
    const bounds: Array<{
      label: string;
      bound: {minimum?: number; exclusiveMinimum?: number};
    }> = [
      {label: 'zero', bound: {minimum: 0}},
      {label: 'negative inclusive', bound: {minimum: -1}},
      {label: 'negative exclusive', bound: {exclusiveMinimum: -1}},
      {label: 'missing bound', bound: {}},
    ];
    for (const {label, bound} of bounds) {
      it(`rejects ${tool} pageId schema allowing ${label}`, async () => {
        const result = await checker(
          'release',
          true,
          'out/Default/gen/src',
          undefined,
          false,
          {tool, pageIdBound: bound},
        );
        assert.notEqual(result.code, 0, JSON.stringify(bound));
        assert.match(result.output, /FAIL fork tool schemas/);
      });
    }
  }

  for (const mode of ['browser-window', 'legacy-video']) {
    it(`rejects the obsolete recording schema ${mode}`, async () => {
      const result = await checker(mode, true, 'out/Default/gen/src');
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /FAIL/);
    });
  }

  it('rejects noisy extraArgs stdout without exposing child output', async () => {
    const result = await checker('checker-noisy', false);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /FAIL/);
    assert.match(result.output, /extraArgs/);
    assert.equal(result.output.includes('private sentinel'), false);
  });

  for (const damage of [
    'host',
    'helper',
    'bridge-updater',
    'bridge-state',
    'startup',
    'cdp',
    'recovery',
    'system',
  ] as const) {
    it(`strictly refuses missing ${damage} assets`, async () => {
      const result = await checker(
        'release',
        true,
        'out/Default/gen/src',
        damage,
      );
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /FAIL/);
    });
  }

  for (const damage of [
    'catalog',
    'scenario',
    'catalog-link',
    'scenario-link',
    'browser-api',
    'scenario-version',
  ] as const) {
    it(`strictly refuses invalid browser contract ${damage}`, async () => {
      const result = await checker(
        'release',
        true,
        'out/Default/gen/src',
        damage,
      );
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /FAIL OMP host assets and release identity/);
    });
  }

  it('strictly refuses a mismatched OMP manifest version with otherwise valid assets', async () => {
    const result = await checker(
      'release',
      true,
      'out/Default/gen/src',
      'version',
    );
    assert.equal(result.code, 1, result.output);
    assert.match(
      result.output,
      /FAIL OMP(?: 19)? host assets and release identity/,
    );
    assert.equal(result.trace.length, 0);
    assert.doesNotMatch(result.output, /OK   release runtime identity/);
  });

  const bridgeDamages: Array<Parameters<typeof checker>[3]> = [
    'bridge',
    'bridge-key',
    'bridge-name',
    'bridge-permissions',
    'bridge-link',
    'bridge-extra',
    'bridge-version',
  ];
  for (const damage of bridgeDamages) {
    it(`strictly refuses unsafe tab switch package ${damage}`, async () => {
      const result = await checker(
        'release',
        true,
        'out/Default/gen/src',
        damage,
      );
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /FAIL packaged tab switch extension/);
    });
  }

  for (const mode of [
    'session-resume',
    'session-token',
    'session-token-flag',
    'session-client',
  ]) {
    it(`rejects obsolete private session schema ${mode}`, async () => {
      const result = await checker(mode, true, 'out/Default/gen/src');
      assert.notEqual(result.code, 0);
      assert.doesNotMatch(result.output, /FIXTURE_RESUME_SECRET/);
      assert.equal(
        result.trace.some(entry => entry.params?.name === 'tab_session'),
        false,
      );
    });
  }

  it('strictly refuses a release without automatic bootstrap schema', async () => {
    const result = await checker('bootstrap-missing', true);
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /FAIL/);
  });
});
