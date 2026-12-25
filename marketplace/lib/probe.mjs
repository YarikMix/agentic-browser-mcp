import {spawn} from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';

import {publicTools} from '../../omp/catalog.mjs';
import {launchEnvironment, parseLaunchOptions} from '../../omp/launch-options.mjs';

import {inspectPlugin} from './release-store.mjs';
import {resolveServerEntrypoint} from './server-entry.mjs';

/** @typedef {import('../../src/serverInfo.js').ServerRuntimeInfo} ServerRuntimeInfo */

export async function probeStdio(root, args, timeoutMs = 30000, options = {}) {
  await resolveServerEntrypoint(root);
  parseLaunchOptions(args, {
    CDM_EXTRA_ARGS: options.env?.CDM_EXTRA_ARGS ?? '',
    CDM_FILESYSTEM_ROOT: options.env?.CDM_FILESYSTEM_ROOT ?? '',
  }, timeoutMs);
  const env = {
    ...process.env,
    CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1',
    CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1',
    ...launchEnvironment(options.env),
  };
  const child = spawn('sh', [
    path.join(root, 'bin/run.sh'),
    ...args,
  ], {
    cwd: root,
    env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let closed = false;
  const close = new Promise(resolve =>
    child.once('close', () => {
      closed = true;
      resolve();
    }),
  );
  let timer;
  let failed;
  let counter = 0;
  let buffer = '';
  let bytes = 0;
  const pending = new Map();
  const failure = new Promise((resolve, reject) => {
    failed = () => reject(new Error('Plugin stdio probe failed'));
    if (timeoutMs !== 0) {
      timer = setTimeout(
        () => reject(new Error('Plugin stdio probe timed out')),
        timeoutMs,
      );
    }
  });
  child.on('error', failed);
  child.on('exit', failed);
  child.stdin.on('error', failed);
  child.stdout.on('error', failed);
  child.stderr.on('error', failed);
  child.stderr.on('data', () => {});
  child.stdout.on('data', chunk => {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) {
      failed();
      return;
    }
    buffer += chunk.toString('utf8');
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const message = JSON.parse(line);
        if (
          !message ||
          message.jsonrpc !== '2.0' ||
          !pending.has(message.id) ||
          !Object.hasOwn(message, 'result') ||
          Object.hasOwn(message, 'error')
        )
          {throw new Error();}
        const resolve = pending.get(message.id);
        pending.delete(message.id);
        resolve(message.result);
      } catch {
        failed();
      }
    }
  });
  function send(message) {
    child.stdin.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n');
  }
  function rpc(method, params) {
    return new Promise(resolve => {
      const id = ++counter;
      pending.set(id, resolve);
      send({id, method, params});
    });
  }
  const run = async () => {
    const initialize = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: {name: 'chrome-devtools-update-probe', version: '1'},
    });
    if (initialize?.protocolVersion !== '2025-06-18' || !initialize?.serverInfo)
      {throw new Error('Invalid initialize response');}
    send({method: 'notifications/initialized', params: {}});
    const tools = (await rpc('tools/list', {}))?.tools;
    if (!Array.isArray(tools)) {throw new Error('Invalid tools response');}
    const versionTool =
      options.requireVersion !== false &&
      tools.find(tool => tool.name === 'get_server_version');
    const version = versionTool
      ? await rpc('tools/call', {name: 'get_server_version', arguments: {}})
      : null;
    const repeated = versionTool
      ? await rpc('tools/call', {name: 'get_server_version', arguments: {}})
      : null;
    if (options.bootstrap) {publicTools(tools);}
    const bootstrap = options.bootstrap
      ? await rpc('tools/call', {
          name: 'tab_session',
          arguments: {action: 'bootstrap', client: 'omp', conversationId: 'release-package-check'},
        })
      : undefined;
    if (buffer.length) {throw new Error('Unexpected stdout');}
    return {initialize, tools, version, repeated, bootstrap};
  };
  try {
    return await Promise.race([run(), failure]);
  } finally {
    clearTimeout(timer);
    pending.clear();
    const kill = signal => {
      if (child.pid) {
        try {
          process.kill(-child.pid, signal);
        } catch (error) {
          if (error.code !== 'ESRCH') {throw error;}
        }
      }
    };
    if (!closed) {kill('SIGTERM');}
    const force = setTimeout(() => kill('SIGKILL'), 100);
    await close;
    clearTimeout(force);
    child.stdout.removeAllListeners('data');
    child.stdin.destroy();
  }
}

export const hasTool = (tools, name) => tools.some(tool => tool.name === name);
export const toolProperty = (tools, name, key) =>
  tools.find(tool => tool.name === name)?.inputSchema?.properties?.[key];
export const hasHiddenFocus = tools =>
  ['new_page', 'select_page'].every((name, index) => {
    const properties = tools.find(tool => tool.name === name)?.inputSchema?.properties;
    return properties && !Object.hasOwn(properties, index === 0 ? 'background' : 'bringToFront');
  });
export const hasRightButton = (tools, name) =>
  isDeepStrictEqual(toolProperty(tools, name, 'button')?.enum, ['left', 'right']);
export const hasNativeVideo = tools => {
  for (const name of ['screencast_start', 'screencast_stop']) {
    const schema = tools.find(tool => tool.name === name)?.inputSchema;
    const properties = schema?.properties;
    const keys = name === 'screencast_start' ? ['filePath', 'pageId'] : ['pageId'];
    if (schema?.type !== 'object' || schema.additionalProperties !== false ||
        !isDeepStrictEqual(schema.required, ['pageId']) ||
        !isDeepStrictEqual(Object.keys(properties ?? {}).sort(), keys) ||
        properties.pageId?.type !== 'number') {return false;}
  }
  const filePath = toolProperty(tools, 'screencast_start', 'filePath');
  const video = filePath?.description;
  return filePath?.type === 'string' && typeof video === 'string' &&
    video.includes('.mp4') && !video.toLowerCase().includes('.webm');
};

function verifySchemas(tools, vision) {
  publicTools(tools);
  if (!hasHiddenFocus(tools)) {throw new Error('Focus schema check failed');}
  if (!hasRightButton(tools, 'click') || (vision && !hasRightButton(tools, 'click_at')))
    {throw new Error('Click schema check failed');}
  if (!hasNativeVideo(tools) || !hasTool(tools, 'list_extensions'))
    {throw new Error('MP4 or extension schema check failed');}
}

export function verifyRuntime(result, manifestVersion, upstream, commit) {
  const tool = result.tools.find(tool => tool.name === 'get_server_version');
  const info = result.version?.structuredContent;
  let text;
  try {
    text = JSON.parse(result.version?.content?.[0]?.text);
  } catch {
    throw new Error('Invalid runtime metadata');
  }
  const fields = [
    'upstreamVersion',
    'pluginVersion',
    'sourceCommit',
    'buildKind',
    'pid',
    'startedAt',
    'nodeVersion',
  ].sort();
  if (
    !tool?.annotations?.readOnlyHint ||
    tool.inputSchema?.additionalProperties !== false ||
    Object.keys(tool.inputSchema?.properties ?? {}).length ||
    !info ||
    !isDeepStrictEqual(Object.keys(info).sort(), fields) ||
    info.pluginVersion !== manifestVersion ||
    info.upstreamVersion !== upstream ||
    !commit ||
    info.sourceCommit !== commit ||
    manifestVersion !== `${upstream}-y.${commit.slice(0, 7)}` ||
    info.buildKind !== 'release' ||
    result.initialize.serverInfo.version !== manifestVersion ||
    !Number.isSafeInteger(info.pid) ||
    info.pid <= 0 ||
    typeof info.startedAt !== 'string' ||
    !Number.isFinite(Date.parse(info.startedAt)) ||
    !/^v\d+\.\d+\.\d+/.test(info.nodeVersion ?? '') ||
    result.version.isError === true ||
    result.version.content?.length !== 1 ||
    result.version.content[0].type !== 'text' ||
    !isDeepStrictEqual(info, text) ||
    !isDeepStrictEqual(result.version, result.repeated)
  )
    {throw new Error('Release runtime identity check failed');}
  return {
    upstreamVersion: info.upstreamVersion,
    pluginVersion: info.pluginVersion,
    sourceCommit: info.sourceCommit,
    buildKind: info.buildKind,
    pid: info.pid,
    startedAt: info.startedAt,
    nodeVersion: info.nodeVersion,
  };
}

/** @returns {Promise<{runtime:ServerRuntimeInfo}>} */
export async function probePlugin(pluginDir, timeoutMs = 30000) {
  if (
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0
  )
    {throw new Error('Invalid probe options');}
  return probeVerifiedPlugin(await inspectPlugin(pluginDir), timeoutMs);
}

/** Сверяет ожидаемую stage identity при последней полной проверке перед запуском. */
export async function probeRelease(record) {
  const plugin = await inspectPlugin(record.directory);
  if (plugin.version !== record.pluginVersion || plugin.contentHash !== record.contentHash) {
    throw new Error('Stage changed before probe');
  }
  return probeVerifiedPlugin(plugin, 30000, record.sourceCommit);
}

async function probeVerifiedPlugin(plugin, timeoutMs, expectedCommit) {
  const root = plugin.directory;
  const upstream = JSON.parse(await fs.readFile(path.join(root, 'server/package.json'), 'utf8')).version;
  const source = await fs.readFile(path.join(root, 'SOURCE.md'), 'utf8');
  const commit = source.match(/^- Коммит: ([a-f0-9]{40})$/m)?.[1] ?? null;
  if (expectedCommit !== undefined && commit !== expectedCommit) {
    throw new Error('Stage changed before probe');
  }
  const args = [
    '--browserUrl',
    'http://127.0.0.1:1',
    '--pageIdRouting',
    '--bringPagesToFront=false',
    '--usageStatistics=false',
    '--categoryExtensions=true',
  ];
  const base = await probeStdio(root, args, timeoutMs);
  if (!hasTool(base.tools, 'get_server_version'))
    {throw new Error('Release has no runtime identity API');}
  verifySchemas(base.tools, false);
  const runtime = verifyRuntime(base, plugin.version, upstream, commit);
  const vision = await probeStdio(
    root,
    [...args, '--experimentalVision=true'],
    timeoutMs,
  );
  verifySchemas(vision.tools, true);
  verifyRuntime(vision, plugin.version, upstream, commit);
  return {runtime};
}
