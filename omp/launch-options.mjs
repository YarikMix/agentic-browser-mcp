/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createHash} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const booleans = new Set([
  'pageIdRouting',
  'devtoolsComments',
  'bringPagesToFront',
  'usageStatistics',
  'categoryExtensions',
  'categoryExperimentalThirdParty',
  'categoryExperimentalWebmcp',
  'javascriptEvaluation',
  'fileNavigations',
  'performanceCrux',
  'sourceMaps',
  'experimentalVision',
  'experimentalStructuredContent',
]);
const arrays = new Set([
  'filesystemRoot',
  'blockedUrlPattern',
  'allowedUrlPattern',
]);
const object = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = () => {
  throw Object.assign(new Error('BROWSER_PROFILE_UNSUPPORTED'), {
    code: 'BROWSER_PROFILE_UNSUPPORTED',
  });
};

// Точный отпечаток marketplace/stable-run.sh доступен и runtime-пакету без marketplace.
const managedLauncherHash =
  '9419ba98e73e1c86457d61b2aec7cb3b79fecfa1dc00876cd1c3de77fcab9fd2';

const sameFile = (left, right) =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.mode === right.mode &&
  left.uid === right.uid &&
  left.nlink === right.nlink &&
  left.size === right.size &&
  left.mtimeMs === right.mtimeMs &&
  left.ctimeMs === right.ctimeMs;

async function readLaunchFile(file, launcher = false) {
  let before;
  try {
    before = await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    (launcher && (before.mode & 0o7777) !== 0o700) ||
    (process.getuid && before.uid !== process.getuid())
  ) {
    fail();
  }
  let sibling;
  if (before.nlink !== 1) {
    if (!launcher || before.nlink !== 2) {
      fail();
    }
    const names = (await fs.readdir(path.dirname(file))).filter(name =>
      /^\.launcher-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
        name,
      ),
    );
    const matches = [];
    for (const name of names) {
      const candidate = path.join(path.dirname(file), name);
      if (sameFile(before, await fs.lstat(candidate))) {
        matches.push(candidate);
      }
    }
    if (matches.length !== 1) {
      fail();
    }
    [sibling] = matches;
  }
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!sameFile(before, await handle.stat())) {
      fail();
    }
    const bytes = await handle.readFile();
    if (
      !sameFile(before, await handle.stat()) ||
      !sameFile(before, await fs.lstat(file)) ||
      (sibling && !sameFile(before, await fs.lstat(sibling)))
    ) {
      fail();
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

/** Не исправляет права и не принимает ссылки вместо приватного launcher. */
export async function readManagedLauncher(file, expected) {
  try {
    const bytes = await readLaunchFile(file, true);
    if (
      bytes &&
      (createHash('sha256').update(bytes).digest('hex') !==
        managedLauncherHash ||
        (expected && !bytes.equals(expected)))
    ) {
      fail();
    }
    return bytes;
  } catch {
    throw Object.assign(new Error('Unsafe managed launcher'), {
      code: 'BROWSER_PROFILE_UNSUPPORTED',
    });
  }
}

/** Читает только native OMP sources; отсутствие не означает повреждение. */
export async function readGenericConfig(userFile, projectFile) {
  const files = [
    userFile,
    path.join(path.dirname(userFile), '.mcp.json'),
    projectFile,
    path.join(path.dirname(projectFile), '.mcp.json'),
  ];
  const sources = [];
  for (const file of files) {
    const bytes = await readLaunchFile(file);
    const config = bytes ? JSON.parse(bytes) : {};
    if (
      !object(config) ||
      (config.mcpServers !== undefined && !object(config.mcpServers)) ||
      ['disabledServers', 'enabledServers'].some(
        key =>
          config[key] !== undefined &&
          (!Array.isArray(config[key]) ||
            config[key].some(value => typeof value !== 'string')),
      ) ||
      (config.mcpServers?.['chrome-devtools'] !== undefined &&
        !object(config.mcpServers['chrome-devtools']))
    ) {
      fail();
    }
    sources.push({file, bytes, config});
  }
  const user = sources[0].config;
  // Только primary user denylist действует на все источники. Project disable
  // не доказывает отсутствие маршрута при другом контексте загрузки хоста.
  if (!user.disabledServers?.includes('chrome-devtools')) {
    const forced = user.enabledServers?.includes('chrome-devtools');
    for (const {config} of sources) {
      const route = config.mcpServers?.['chrome-devtools'];
      const disabled =
        route?.enabled === false ||
        (typeof route?.enabled === 'string' &&
          ['false', '0'].includes(route.enabled.toLowerCase()));
      if (forced || (route && !disabled)) {
        fail();
      }
    }
  }
  return sources.map(({file, bytes}) => ({file, bytes}));
}

/** Один буквальный разбор argv и extra; исходные строки остаются для отпечатка. */
export function parseLaunchOptions(args, env = {}, timeout) {
  if (
    !Array.isArray(args) ||
    args.some(
      value => typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value),
    ) ||
    !object(env) ||
    (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout < 0))
  ) {
    fail();
  }
  for (const [key, value] of Object.entries(env)) {
    if (
      !['CDM_FILESYSTEM_ROOT', 'CDM_EXTRA_ARGS'].includes(key) ||
      typeof value !== 'string' ||
      /[\x00-\x08\x0e-\x1f\x7f]/.test(value) ||
      (key === 'CDM_FILESYSTEM_ROOT' && /[\x09-\x0d]/.test(value))
    ) {
      fail();
    }
  }
  if (env.CDM_FILESYSTEM_ROOT && !path.isAbsolute(env.CDM_FILESYSTEM_ROOT)) {
    fail();
  }
  const extra = env.CDM_EXTRA_ARGS?.trim();
  const argv = extra ? [...args, ...extra.split(/\s+/u)] : args;
  const effective = new Map();
  const rootSources = new Set(env.CDM_FILESYSTEM_ROOT ? ['env'] : []);
  for (let index = 0; index < argv.length; index++) {
    const source = index < args.length ? 'argv' : 'extra';
    const match = /^--([a-zA-Z][a-zA-Z0-9-]*)(?:=(.*))?$/.exec(argv[index]);
    if (!match) {
      fail();
    }
    const negative = match[1].startsWith('no-');
    const name = (negative ? match[1].slice(3) : match[1]).replace(
      /-([a-zA-Z])/g,
      (_, letter) => letter.toUpperCase(),
    );
    let value = match[2];
    if (booleans.has(name)) {
      if (negative) {
        if (value !== undefined) {
          fail();
        }
        effective.set(name, false);
        continue;
      }
      if (value === undefined && ['true', 'false'].includes(argv[index + 1])) {
        value = argv[++index];
      }
      if (value !== undefined && value !== 'true' && value !== 'false') {
        fail();
      }
      effective.set(name, value !== 'false');
      continue;
    }
    if (negative) {
      fail();
    }
    if (arrays.has(name)) {
      if (
        match[1] !== name &&
        match[1] !==
          name.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`)
      ) {
        fail();
      }
      const values = [];
      if (value !== undefined) {
        values.push(value);
      }
      while (index + 1 < argv.length && !argv[index + 1].startsWith('-')) {
        if (
          name === 'filesystemRoot' &&
          (index + 1 < args.length ? 'argv' : 'extra') !== source
        ) {
          fail();
        }
        values.push(argv[++index]);
      }
      if (!values.length || values.some(value => !value)) {
        fail();
      }
      if (name === 'filesystemRoot') {
        if (values.some(value => !path.isAbsolute(value))) {
          fail();
        }
        rootSources.add(source);
      }
      effective.set(name, [...(effective.get(name) ?? []), ...values]);
      continue;
    }
    if (
      !['browserUrl', 'idleTimeout', 'screencastFps'].includes(name) ||
      effective.has(name)
    ) {
      fail();
    }
    value ??= argv[++index];
    if (!value || value.startsWith('-')) {
      fail();
    }
    if (name === 'browserUrl') {
      let endpoint;
      try {
        endpoint = new URL(value);
      } catch {
        fail();
      }
      if (
        endpoint.protocol !== 'http:' ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname) ||
        !endpoint.port ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash ||
        endpoint.pathname !== '/'
      ) {
        fail();
      }
    } else if (name === 'idleTimeout') {
      const duration = /^(\d+)([smh])$/.exec(value);
      const ms = duration
        ? Number(duration[1]) * {s: 1000, m: 60000, h: 3600000}[duration[2]]
        : 0;
      if (!ms || ms > 2_147_483_647) {
        fail();
      }
    } else if (
      !/^[1-9]\d*$/.test(value) ||
      !Number.isSafeInteger(Number(value))
    ) {
      fail();
    }
    effective.set(name, value);
  }
  if (
    !effective.has('browserUrl') ||
    effective.get('pageIdRouting') !== true ||
    rootSources.size > 1 ||
    (effective.has('blockedUrlPattern') && effective.has('allowedUrlPattern'))
  ) {
    fail();
  }
  return {argv, effective, hasRoot: rootSources.size > 0};
}

/** Не переписываем сохранённые args/env и не добавляем timeout по умолчанию. */
export function validateLaunchOptions(args, env = {}, timeout) {
  parseLaunchOptions(args, env, timeout);
  return {
    args: [...args],
    env: {...env},
    ...(timeout === undefined ? {} : {timeout}),
  };
}

/** Не наследуем чужие корни, extra, opt-in категорию и discovery config. */
export function launchEnvironment(env = {}) {
  return {
    ...env,
    CDM_EXTRA_ARGS: env.CDM_EXTRA_ARGS ?? '',
    CDM_FILESYSTEM_ROOT: env.CDM_FILESYSTEM_ROOT ?? '',
    CHROME_DEVTOOLS_MCP_CATEGORY_EXPERIMENTAL_THIRD_PARTY: '',
    CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY: '1',
  };
}

/** Запускает сервер в том же процессе, в том числе по пути через symlink. */
export async function launchServer([server, ...args]) {
  const env = {
    CDM_FILESYSTEM_ROOT: process.env.CDM_FILESYSTEM_ROOT ?? '',
    CDM_EXTRA_ARGS: process.env.CDM_EXTRA_ARGS ?? '',
  };
  let parsed;
  try {
    parsed = parseLaunchOptions(args, env);
  } catch {
    process.stderr.write('BROWSER_PROFILE_UNSUPPORTED\n');
    process.exit(1);
  }
  const argv = [process.argv[0], server];
  const root = env.CDM_FILESYSTEM_ROOT;
  if (root) {
    argv.push('--filesystemRoot', root);
  } else if (!parsed.hasRoot) {
    argv.push(
      '--filesystemRoot',
      path.join(
        process.env.TMPDIR || '/tmp',
        `omp-browser-${process.getuid()}`,
      ),
    );
  }
  // Не разрываем опцию и её значение на границе argv/extra файловым default.
  argv.push(...parsed.argv);
  Object.assign(process.env, launchEnvironment(env));
  process.argv = argv;
  await import(pathToFileURL(server).href);
}
