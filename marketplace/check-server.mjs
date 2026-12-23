#!/usr/bin/env node
// Проверка собранного сервера плагина по MCP stdio через bin/run.sh. Браузер не нужен.
// Проверяет штатные аргументы OMP, адрес браузера заменён на заведомо пустой порт.
// Проверяет обычный запуск, отсутствие ffmpeg, extraArgs и явный legacy recorder. Бинарник ffmpeg не нужен.
// Запуск из корня репозитория: node marketplace/check-server.mjs. Код 0 — все проверки прошли.
import {log} from 'node:console';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {OMP_RUNTIME_FILES} from './lib/omp-package.mjs';
import {probeStdio, verifyRuntime, hasTool, toolProperty, hasHiddenFocus, hasNativeVideo, hasRightButton} from './lib/probe.mjs';
import {inspectPlugin} from './lib/release-store.mjs';

function hasTabSwitchExtension(directory) {
  try {
    const files = ['control.html', 'control.js', 'manifest.json', 'marker.html'];
    const info = fs.lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() ||
        fs.readdirSync(directory).sort().join(',') !== files.join(',')) {return false;}
    for (const file of files) {
      const stat = fs.lstatSync(path.join(directory, file));
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) {return false;}
    }
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    if (Object.keys(manifest).sort().join(',') !== 'key,manifest_version,name,version' ||
        manifest.manifest_version !== 3 || manifest.version !== '1.1' ||
        manifest.name !== 'Agentic Browser Tab Switch' || typeof manifest.key !== 'string') {
      return false;
    }
    const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest();
    const id = [...digest.subarray(0, 16)].map(byte =>
      String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join('');
    return id === 'bfgpgdnbokiknlpbanikkdicainnhmja';
  } catch {
    return false;
  }
}

const ROOT = path.resolve(import.meta.dirname, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'chrome-devtools');
const source = fs.readFileSync(path.join(PLUGIN, 'SOURCE.md'), 'utf8');
const version = source.match(/^- Версия плагина: ([^\r\n]+)$/m)?.[1];
const requireVersion = process.argv.includes('--require-version');
const upstreamVersion = requireVersion
  ? JSON.parse(fs.readFileSync(path.join(PLUGIN, 'server', 'package.json'), 'utf8')).version
  : null;
const sourceCommit = requireVersion
  ? source.match(/^- Коммит: ([a-f0-9]{40})$/m)?.[1] ?? null
  : null;
const args = [
  '--browserUrl', 'http://127.0.0.1:1',
  '--pageIdRouting', '--bringPagesToFront=false',
  '--usageStatistics=false', '--categoryExtensions=true',
];

// Переменная окружения маскирует статистику в рантайме, поэтому проверяем и аргумент.
const staticChecks = [['в аргументах OMP есть --usageStatistics=false', args.includes('--usageStatistics=false')]];
if (requireVersion) {
  staticChecks.push(['packaged tab switch extension',
    hasTabSwitchExtension(path.join(PLUGIN, 'tab-switch-extension'))]);
  try {
    const directory = path.join(PLUGIN, 'omp');
    const regular = file => {
      const info = fs.lstatSync(file);
      return info.isFile() && !info.isSymbolicLink();
    };
    let identityValid = false;
    try {
      await inspectPlugin(PLUGIN);
      identityValid = true;
    } catch {
      // Отказ статической проверки не раскрывает исходный код candidate.
    }
    staticChecks.push(['OMP host assets and release identity',
      identityValid &&
      fs.readdirSync(directory).sort().join(',') === OMP_RUNTIME_FILES.join(','),
    ]);
    staticChecks.push(['production session-state helper',
      regular(path.join(PLUGIN, 'server/out/Default/gen/src/ownership/session-state.mjs')) &&
      ['startup', 'cdp', 'recovery', 'system'].every(name =>
        regular(path.join(PLUGIN, `server/out/Default/gen/src/agentChrome/${name}.mjs`))),
    ]);
  } catch {
    staticChecks.push(['OMP host assets and production session-state helper', false]);
  }
}

function hasBootstrap(result) {
  try {
    const schema = result.tools.find(tool => tool.name === 'tab_session')?.inputSchema;
    const text = result.bootstrap?.structuredContent?.message ?? result.bootstrap?.content?.[0]?.text;
    const value = JSON.parse(text);
    return schema?.additionalProperties === false &&
      schema.properties?.action?.enum?.includes('bootstrap') &&
      schema.properties?.client?.type === 'string' &&
      schema.properties?.conversationId?.type === 'string' &&
      !result.bootstrap?.isError && Object.keys(value).sort().join(',') === 'sessionId,status' &&
      ['created', 'existing', 'resumed'].includes(value.status) &&
      typeof value.sessionId === 'string' && value.sessionId.length > 0;
  } catch { return false; }
}

function hasCookieSchemas(tools) {
  const strictObject = (schema, required) =>
    schema?.type === 'object' && schema.additionalProperties === false &&
    required.every(key => schema.required?.includes(key));
  for (const [name, readOnlyHint] of [['list_cookies', true], ['delete_cookies', false]]) {
    const tool = tools.find(tool => tool.name === name);
    const schema = tool?.inputSchema;
    if (tool?.annotations?.readOnlyHint !== readOnlyHint ||
        !strictObject(schema, ['pageId', 'domain', ...(readOnlyHint ? [] : ['selection'])]) ||
        schema.properties?.pageId?.type !== 'integer' || schema.properties.pageId.exclusiveMinimum !== 0 ||
        schema.properties?.domain?.type !== 'string') {return false;}
    if (readOnlyHint) {continue;}
    const variants = schema.properties.selection?.oneOf ?? schema.properties.selection?.anyOf;
    if (!Array.isArray(variants) || variants.length !== 2) {return false;}
    const one = variants.find(item => item.properties?.kind?.const === 'one');
    const all = variants.find(item => item.properties?.kind?.const === 'all');
    if (!strictObject(one, ['kind', 'name']) || one.properties?.name?.type !== 'string' ||
        one.properties?.path?.type !== 'string' ||
        !strictObject(all, ['kind', 'confirmDomain']) || all.properties?.confirmDomain?.type !== 'string') {return false;}
    const partitionVariants = one.properties.partitionKey?.anyOf;
    if (!Array.isArray(partitionVariants) || partitionVariants.length !== 2 ||
        !partitionVariants.some(item => item.type === 'null')) {return false;}
    const partition = partitionVariants.find(item => item.type === 'object');
    if (!strictObject(partition, ['sourceOrigin', 'hasCrossSiteAncestor']) ||
        partition.properties?.sourceOrigin?.type !== 'string' ||
        partition.properties?.hasCrossSiteAncestor?.type !== 'boolean') {return false;}
  }
  return true;
}

function hasForkSchemas(tools) {
  const property = (name, key, type) => toolProperty(tools, name, key)?.type === type;
  const ownership = toolProperty(tools, 'manage_page_ownership', 'action')?.enum;
  return property('screencast_start', 'browserWindow', 'boolean') &&
    property('take_snapshot', 'selector', 'string') &&
    property('click', 'uid', 'string') &&
    property('click', 'dblClick', 'boolean') &&
    property('click', 'includeSnapshot', 'boolean') &&
    property('click', 'backgroundPopupUrl', 'string') &&
    hasRightButton(tools, 'click') &&
    property('manage_page_ownership', 'pageId', 'number') &&
    Array.isArray(ownership) && ownership.join(',') === 'adopt,release,offer,accept,cancel' &&
    property('manage_page_ownership', 'confirm', 'boolean') &&
    property('manage_page_ownership', 'transferToken', 'string') &&
    hasTool(tools, 'open_devtools') &&
    property('get_devtools_comments', 'timeout', 'integer') &&
    property('get_devtools_comments', 'includeTransmitted', 'boolean') &&
    property('resolve_devtools_comment', 'threadId', 'string') &&
    property('resolve_devtools_comment', 'replyText', 'string') &&
    property('reveal_in_devtools', 'panelName', 'string') &&
    property('reveal_in_devtools', 'uid', 'string') &&
    property('reveal_in_devtools', 'reqid', 'number') &&
    ['add_network_override', 'list_network_overrides', 'remove_network_override', 'clear_network_overrides']
      .every(name => property(name, 'pageId', 'integer')) &&
    property('add_network_override', 'match', 'object') &&
    toolProperty(tools, 'add_network_override', 'action') !== undefined &&
    property('remove_network_override', 'ruleId', 'string') &&
    !hasTool(tools, 'mock_network') && !hasTool(tools, 'remove_network_mock') &&
    hasCookieSchemas(tools);
}

const base = {...process.env, CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1', CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: '1'};
delete base.CDM_FILESYSTEM_ROOT;
delete base.CDM_EXTRA_ARGS;
const fsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cdm-check-'));
fs.mkdirSync(path.join(fsRoot, 'home'), {mode: 0o700});
fs.mkdirSync(path.join(fsRoot, 'tmp'), {mode: 0o700});
const nodeBin = path.join(fsRoot, 'bin');
fs.mkdirSync(nodeBin, {mode: 0o700});
fs.symlinkSync(process.execPath, path.join(nodeBin, 'node'));
base.HOME = path.join(fsRoot, 'home');
base.TMPDIR = path.join(fsRoot, 'tmp');

const runs = [
  [
    'как у пользователя',
    {...base, CDM_FILESYSTEM_ROOT: fsRoot, CDM_EXTRA_ARGS: ''},
    r => [
      ['инструментов больше нуля', r.tools.length > 0],
      ['у focus tools нет background/bringToFront', hasHiddenFocus(r.tools)],
      ['list_extensions есть', hasTool(r.tools, 'list_extensions')],
      ['open_tab_pair есть', hasTool(r.tools, 'open_tab_pair')],
      ['switch_tab есть с явными IDs', hasTool(r.tools, 'switch_tab') && toolProperty(r.tools, 'switch_tab', 'fromPageId') !== undefined && toolProperty(r.tools, 'switch_tab', 'pageId') !== undefined],
      ['screencast_start есть', hasTool(r.tools, 'screencast_start')],
      ['screencast_stop есть', hasTool(r.tools, 'screencast_stop')],
      ['по умолчанию встроенная запись MP4', hasNativeVideo(r.tools)],
      ['click поддерживает left/right', hasRightButton(r.tools, 'click')],
    ],
  ],
  [
    'без ffmpeg',
    {...base, PATH: `${nodeBin}:/usr/bin:/bin`, CDM_FFMPEG_DIRS: ''},
    r => [
      ['screencast_start есть без ffmpeg', hasTool(r.tools, 'screencast_start')],
      ['screencast_stop есть без ffmpeg', hasTool(r.tools, 'screencast_stop')],
      ['без ffmpeg встроенная запись MP4', hasNativeVideo(r.tools)],
      ['нет предупреждения про ffmpeg', !r.ffmpegWarning],
    ],
  ],
  [
    'extraArgs переопределяет флаг плагина',
    {...base, CDM_EXTRA_ARGS: '--bringPagesToFront=true'},
    r => [
      ['у new_page есть background', toolProperty(r.tools, 'new_page', 'background') !== undefined],
      ['у select_page есть bringToFront', toolProperty(r.tools, 'select_page', 'bringToFront') !== undefined],
    ],
  ],
  [
    'legacy recorder только по явному extraArgs',
    {...base, CDM_EXTRA_ARGS: '--experimentalScreencast=true --experimentalFfmpegPath /not-used/ffmpeg'},
    r => [
      ['legacy поддерживает WebM', toolProperty(r.tools, 'screencast_start', 'filePath')?.description.includes('.webm') === true],
    ],
  ],
  [
    'координатный клик',
    {...base, CDM_EXTRA_ARGS: '--experimentalVision=true'},
    r => [['click_at поддерживает left/right', hasRightButton(r.tools, 'click_at')]],
  ],
];

log('— статические проверки');
const checks = [];
for (const [name, ok] of staticChecks) {
  checks.push(ok);
  log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
}
for (const [index, [title, env, verify]] of runs.entries()) {
  log(`— ${title}`);
  try {
    const r = await probeStdio(PLUGIN, args, 30000, {
      env,
      requireVersion,
      bootstrap: requireVersion && index === 0,
      command: 'sh',
      launcher: path.join(PLUGIN, 'bin/run.sh'),
    });
    if (requireVersion) {verifyRuntime(r, version, upstreamVersion, sourceCommit);}
    if (requireVersion && index === 0) {
      checks.push(hasBootstrap(r));
      log(`${checks.at(-1) ? 'OK  ' : 'FAIL'} automatic bootstrap schema and packaged state helper`);
    }
    log(`инструментов: ${r.tools.length}`);
    for (const [name, ok] of [...verify(r), ['fork tool schemas', hasForkSchemas(r.tools)], ...(requireVersion ? [['release runtime identity', true]] : [])]) {
      checks.push(ok);
      log(`${ok ? 'OK  ' : 'FAIL'} ${name}`);
    }
  } catch (e) {
    checks.push(false);
    console.error(`${title}: ${e.message}`);
  }
}
fs.rmSync(fsRoot, {recursive: true, force: true});
const ok = checks.every(Boolean);
log(`проверок: ${checks.length}`);
log(ok ? 'PASS' : 'FAIL');
process.exit(ok ? 0 : 1);
