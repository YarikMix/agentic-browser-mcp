/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {cp, mkdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {describe, it} from 'node:test';

import {probePlugin} from '../../marketplace/lib/probe.mjs';

import {installation, version} from './installations.js';

describe('isolated plugin stdio probe', () => {
  it('launches a GN package through the tracked launcher without a legacy fallback', async () => {
    const f = await installation('release', version, 'out/Default/gen/src');
    try {
      await cp(
        'plugins/chrome-devtools/bin/run.sh',
        path.join(f.plugin, 'bin/run.sh'),
      );
      assert.equal(
        (await probePlugin(f.plugin, 'release', 5000)).runtime?.pluginVersion,
        version,
      );
    } finally {
      await f.cleanup();
    }
  });
  it('validates release identity using two independent processes and safe exact argv', async () => {
    const f = await installation();
    const before = process.env.CDM_PROBE_TRACE;
    const extra = process.env.CDM_EXTRA_ARGS;
    const filesystemRoot = process.env.CDM_FILESYSTEM_ROOT;
    try {
      process.env.CDM_PROBE_TRACE = path.join(f.root, 'trace');
      process.env.CDM_EXTRA_ARGS =
        '--browserUrl http://real-browser.invalid --config private';
      process.env.CDM_FILESYSTEM_ROOT = '/private/unrelated-workspace';
      const result = await probePlugin(f.plugin, 'release', 2000);
      assert.equal(result.runtime?.pluginVersion, version);
      const trace = (await readFile(process.env.CDM_PROBE_TRACE, 'utf8'))
        .trim()
        .split('\n')
        .map(line => JSON.parse(line));
      const starts = trace.filter(item => item.pid);
      assert.equal(starts.length, 2);
      assert.notEqual(starts[0].pid, starts[1].pid);
      const base = [
        '--browserUrl',
        'http://127.0.0.1:1',
        '--pageIdRouting',
        '--bringPagesToFront=false',
        '--usageStatistics=false',
        '--categoryExtensions=true',
      ];
      assert.deepEqual(starts[0].argv, base);
      assert.deepEqual(starts[1].argv, [...base, '--experimentalVision=true']);
      for (const start of starts) {
        assert.equal(start.extra, '');
        assert.equal(start.filesystemRoot, '');
        assert.equal(start.discovery, '1');
        assert.equal(start.statistics, '1');
        assert.equal(start.updates, '1');
        assert.throws(() => process.kill(start.pid, 0));
      }
      for (const call of trace.filter(item => item.method === 'tools/call')) {
        assert.equal(call.params.name, 'get_server_version');
      }
    } finally {
      if (before === undefined) {
        delete process.env.CDM_PROBE_TRACE;
      } else {
        process.env.CDM_PROBE_TRACE = before;
      }
      if (extra === undefined) {
        delete process.env.CDM_EXTRA_ARGS;
      } else {
        process.env.CDM_EXTRA_ARGS = extra;
      }
      if (filesystemRoot === undefined) {
        delete process.env.CDM_FILESYSTEM_ROOT;
      } else {
        process.env.CDM_FILESYSTEM_ROOT = filesystemRoot;
      }
      await f.cleanup();
    }
  });
  it('does not use old client manifests as launch instructions', async () => {
    const f = await installation();
    try {
      await mkdir(path.join(f.plugin, '.claude-plugin'));
      await writeFile(
        path.join(f.plugin, '.claude-plugin/plugin.json'),
        JSON.stringify({
          mcpServers: {
            'chrome-devtools': {
              command: 'untrusted',
              args: ['--config', '/private/config'],
            },
          },
        }),
      );
      assert.equal(
        (await probePlugin(f.plugin, 'release', 2000)).runtime?.pluginVersion,
        version,
      );
    } finally {
      await f.cleanup();
    }
  });
  for (const kind of ['release', 'legacy-recovery']) {
    it(`rejects missing runtime identity even for ${kind}`, async () => {
      const f = await installation('legacy');
      try {
        await assert.rejects(
          probePlugin(f.plugin, kind, 2000),
          /runtime identity API/,
        );
      } finally {
        await f.cleanup();
      }
    });
  }
  for (const mode of [
    'mismatch',
    'initialize-version',
    'wrong-sha',
    'development',
    'bad-json',
    'exit',
    'hang',
    'noisy',
    'schema',
    'focus',
    'mp4',
    'browser-window',
    'legacy-video',
    'extensions',
    'vision',
    'bad-rpc',
    'session-resume',
    'session-token',
    'session-token-flag',
    'session-client',
  ]) {
    it(`rejects ${mode} and cleans up its own process`, async () => {
      const f = await installation(mode);
      const before = process.env.CDM_PROBE_TRACE;
      try {
        process.env.CDM_PROBE_TRACE = path.join(f.root, 'trace');
        await assert.rejects(
          probePlugin(f.plugin, 'release', mode === 'hang' ? 1000 : 5000),
          error => {
            assert.ok(error instanceof Error);
            assert.equal(error.message.includes('private sentinel'), false);
            return true;
          },
        );
        const trace = (await readFile(process.env.CDM_PROBE_TRACE, 'utf8'))
          .trim()
          .split('\n')
          .map(line => JSON.parse(line));
        for (const start of trace.filter(item => item.pid)) {
          assert.throws(() => process.kill(start.pid, 0));
        }
      } finally {
        if (before === undefined) {
          delete process.env.CDM_PROBE_TRACE;
        } else {
          process.env.CDM_PROBE_TRACE = before;
        }
        await f.cleanup();
      }
    });
  }
  it('rejects mismatched modern recovery identity', async () => {
    const f = await installation('mismatch');
    try {
      await assert.rejects(probePlugin(f.plugin, 'legacy-recovery', 2000));
    } finally {
      await f.cleanup();
    }
  });
});
