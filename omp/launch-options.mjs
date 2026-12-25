/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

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
