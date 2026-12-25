/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';

/** @typedef {{name:string, description:string, inputSchema:object, annotations:{readOnlyHint:boolean}}} PublicTool */

const required = [
  'get_server_version',
  'tab_session',
  'list_pages',
  'new_page',
];
const object = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const fail = (code = 'BROWSER_CATALOG_INVALID') => {
  throw Object.assign(new Error(code), {code});
};
const digest = value => createHash('sha256').update(value).digest('hex');
const infoDescription = 'Read the current browser session information.';
const infoSchema = {
  type: 'object',
  properties: {action: {type: 'string', enum: ['info']}},
  required: ['action'],
  additionalProperties: false,
};

function canonical(value) {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (object(value) && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map(key => [key, canonical(value[key])]),
    );
  }
  fail();
}

function toolData(tool) {
  if (
    !object(tool) ||
    typeof tool.name !== 'string' ||
    !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool.name) ||
    (tool.description !== undefined && typeof tool.description !== 'string') ||
    !object(tool.inputSchema) ||
    tool.inputSchema.type !== 'object' ||
    !object(tool.inputSchema.properties) ||
    (tool.annotations?.readOnlyHint !== undefined &&
      typeof tool.annotations.readOnlyHint !== 'boolean')
  ) {
    fail();
  }
  return {
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: canonical(tool.inputSchema),
    annotations: {readOnlyHint: tool.annotations?.readOnlyHint === true},
  };
}

function sortedTools(tools, project) {
  if (!Array.isArray(tools)) {
    fail();
  }
  const names = new Set();
  const result = tools.map(tool => {
    if (names.has(tool?.name)) {
      fail();
    }
    names.add(tool?.name);
    return project(tool);
  });
  if (required.some(name => !names.has(name))) {
    fail();
  }
  return result.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
}

/** Проверяет приватный bootstrap до удаления его схемы из публичных данных. */
export function publicTools(tools) {
  return sortedTools(tools, tool => {
    const data = toolData(tool);
    if (tool.name === 'tab_session') {
      const schema = tool.inputSchema;
      const properties = schema.properties;
      if (
        schema.additionalProperties !== false ||
        !isDeepStrictEqual(schema.required, ['action']) ||
        Object.keys(properties).sort().join(',') !==
          'action,client,conversationId' ||
        properties.action?.type !== 'string' ||
        !isDeepStrictEqual(properties.action.enum, ['info', 'bootstrap']) ||
        properties.client?.type !== 'string' ||
        properties.client.const !== 'omp' ||
        properties.conversationId?.type !== 'string'
      ) {
        fail();
      }
      data.description = infoDescription;
      data.inputSchema = canonical(infoSchema);
      data.annotations.readOnlyHint = true;
    }
    return data;
  });
}

function storedTools(tools) {
  const result = sortedTools(tools, toolData);
  const tab = result.find(tool => tool.name === 'tab_session');
  if (
    !isDeepStrictEqual(result, tools) ||
    !isDeepStrictEqual(tab.inputSchema, infoSchema) ||
    tab.description !== infoDescription ||
    tab.annotations.readOnlyHint !== true
  ) {
    fail();
  }
  return result;
}

/** В ключе открыта только immutable identity; весь профиль представлен отпечатком. */
export function catalogKey(releaseId, profile) {
  if (
    typeof releaseId !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]*-[a-f0-9]{64}$/.test(releaseId)
  ) {
    fail();
  }
  const value = {
    args: profile.command === 'sh' ? profile.args.slice(1) : profile.args,
    env: profile.env ?? {},
    ...(profile.timeout === undefined ? {} : {timeout: profile.timeout}),
  };
  return `${releaseId}:${digest(JSON.stringify(canonical(value)))}`;
}

export function catalogPath(files, releaseId, profile) {
  return path.join(
    files.stateDir,
    `omp-tools-${digest(catalogKey(releaseId, profile))}.json`,
  );
}

function privateNode(info, directory = false) {
  if (
    !(directory ? info.isDirectory() : info.isFile()) ||
    info.isSymbolicLink() ||
    info.mode & 0o077 ||
    (!directory && info.nlink !== 1) ||
    (process.getuid && info.uid !== process.getuid())
  ) {
    fail('BROWSER_CATALOG_UNSAFE');
  }
}

const sameNode = (left, right) =>
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.uid === right.uid &&
  left.mode === right.mode;
const same = (left, right) =>
  sameNode(left, right) &&
  left.nlink === right.nlink &&
  left.size === right.size &&
  left.mtimeMs === right.mtimeMs &&
  left.ctimeMs === right.ctimeMs;

async function readFile(files, file) {
  const directory = await fs.lstat(files.stateDir);
  privateNode(directory, true);
  const before = await fs.lstat(file);
  privateNode(before);
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    privateNode(opened);
    if (!same(before, opened)) {
      fail('BROWSER_CATALOG_UNSAFE');
    }
    const bytes = await handle.readFile('utf8');
    if (
      !same(before, await handle.stat()) ||
      !same(before, await fs.lstat(file)) ||
      !sameNode(directory, await fs.lstat(files.stateDir))
    ) {
      fail('BROWSER_CATALOG_UNSAFE');
    }
    return {bytes, info: before};
  } finally {
    await handle.close();
  }
}

export async function readCatalog(files, releaseId, profile) {
  try {
    const {bytes} = await readFile(
      files,
      catalogPath(files, releaseId, profile),
    );
    const catalog = JSON.parse(bytes);
    if (
      !object(catalog) ||
      Object.keys(catalog).sort().join(',') !== 'key,tools,version' ||
      catalog.version !== 1 ||
      catalog.key !== catalogKey(releaseId, profile)
    ) {
      fail();
    }
    return storedTools(catalog.tools);
  } catch (error) {
    if (error.code === 'BROWSER_CATALOG_UNSAFE') {
      throw error;
    }
    if (error.code === 'ELOOP' || error.code === 'EACCES') {
      fail('BROWSER_CATALOG_UNSAFE');
    }
    fail();
  }
}

/** Пишет только в приватный state под update.lock, не заменяя небезопасные объекты. */
export async function writeCatalog(files, releaseId, profile, tools) {
  const key = catalogKey(releaseId, profile);
  const file = catalogPath(files, releaseId, profile);
  const bytes =
    JSON.stringify({version: 1, key, tools: storedTools(tools)}) + '\n';
  const state = await fs.lstat(files.stateDir);
  privateNode(state, true);
  let previous;
  try {
    previous = await readFile(files, file);
    if (previous.bytes === bytes) {
      return;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
  const temporary = path.join(files.stateDir, `.omp-tools-${randomUUID()}`);
  let identity;
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      identity = await handle.stat();
      await handle.writeFile(bytes);
      await handle.sync();
      identity = await handle.stat();
    } finally {
      await handle.close();
    }
    if (!sameNode(state, await fs.lstat(files.stateDir))) {
      fail('BROWSER_CATALOG_UNSAFE');
    }
    const staged = await readFile(files, temporary);
    if (!same(identity, staged.info) || staged.bytes !== bytes) {
      fail('BROWSER_CATALOG_UNSAFE');
    }
    let current;
    try {
      current = await readFile(files, file);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
    if (
      (previous ? !current || !same(previous.info, current.info) : current) ||
      !sameNode(state, await fs.lstat(files.stateDir))
    ) {
      fail('BROWSER_CATALOG_UNSAFE');
    }
    await fs.rename(temporary, file);
    const directory = await fs.open(files.stateDir, 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    if (identity) {
      let current;
      try {
        current = await fs.lstat(temporary);
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      }
      if (current) {
        privateNode(current);
        if (!sameNode(identity, current)) {
          fail('BROWSER_CATALOG_UNSAFE');
        }
        await fs.unlink(temporary);
      }
    }
  }
}
