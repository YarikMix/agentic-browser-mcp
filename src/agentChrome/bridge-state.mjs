// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import childProcess from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const names = ['control.html', 'control.js', 'manifest.json', 'marker.html'];
const manifestKey =
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA4sn51HxGKK7IO5m03b/W2TpCOuV27GHtuOJ3sLxdFac3MEG5OoRdD2TkO6u8/jdoRwgL91Qqg43qwQFID8L5KZxWjefU426ooev+Bv7HxY7aGGvbgdk56p9Xuv8gsvXdyn/KWSAgHp+u2mooYiGrkMBlZCoET8wZXYsp1hjW3zk3kDDY1MsgspSxM4BVzjNqu64SwiR1efI/sATs0bOu8BhLPTmRSFO/vpU/mPhEtiffQ1f6mDL5Kg5x0jooc3DwZr18oamByz/NlFHzcHyyzRU0VPvGFPRfija4OORcGKRxXsdyNwR+QZDcF3TdkgMQCWImieHLFj/AZen+8DgTKwIDAQAB';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;
const attemptIdPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
// Штатный main a486919c2d8e9fad953ad8b4818604c3e4b81ec3, ровно четыре исходных файла 1.1.
const previousPayloadHash =
  'd1cf225fe9a3280b1ad9e68589cdb8d1ca192eb2ca6ba354eaa814b1b0456da9';
const releasePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]*-[a-f0-9]{64}$/;
const temporaryPattern =
  /^\.(?:prepare|write)-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const inside = (root, file) =>
  file === root || file.startsWith(root + path.sep);
const fail = () => {
  throw new Error('Unsafe managed tab bridge state');
};
const object = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const keys = (value, expected) =>
  object(value) && Object.keys(value).sort().join(',') === expected;
const same = (a, b) =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.mode === b.mode &&
  a.uid === b.uid &&
  a.nlink === b.nlink &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs &&
  a.ctimeMs === b.ctimeMs;

async function stat(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function directory(file, mode) {
  const info = await fs.lstat(file);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o7777) !== mode ||
    (await fs.realpath(file)) !== file
  ) {
    fail();
  }
  return info;
}

async function read(file, privateMode, limit = 1024 * 1024) {
  const before = await fs.lstat(file);
  if (
    !before.isFile() ||
    before.isSymbolicLink() ||
    before.nlink !== 1 ||
    before.uid !== process.getuid?.() ||
    before.size > limit ||
    (privateMode === undefined
      ? before.mode & 0o022
      : (before.mode & 0o7777) !== privateMode) ||
    (await fs.realpath(file)) !== file
  ) {
    fail();
  }
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    if (!same(before, await handle.stat())) {
      fail();
    }
    const bytes = await handle.readFile();
    if (
      bytes.length > limit ||
      !same(before, await handle.stat()) ||
      !same(before, await fs.lstat(file))
    ) {
      fail();
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

async function syncDirectory(file) {
  const handle = await fs.open(
    file,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function write(root, name, value) {
  await directory(root, 0o700);
  const final = path.join(root, name);
  if (await stat(final)) {
    await read(final, 0o600);
  }
  const temporary = path.join(root, `.write-${randomUUID()}`);
  const handle = await fs.open(
    temporary,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  let identity;
  try {
    await handle.writeFile(JSON.stringify(value) + '\n');
    await handle.sync();
    identity = await handle.stat();
  } finally {
    await handle.close();
  }
  await directory(root, 0o700);
  if (!same(identity, await fs.lstat(temporary))) {
    fail();
  }
  if (await stat(final)) {
    await read(final, 0o600);
  }
  await fs.rename(temporary, final);
  await syncDirectory(root);
}

/** Общий отпечаток выпуска: установщик и сервер проверяют одни и те же байты. */
export async function contentHash(root) {
  if (path.dirname(root) === root) {
    throw new Error('Invalid plugin root');
  }
  const info = await fs.lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Unsafe managed directory');
  }
  root = await fs.realpath(root);
  if (path.dirname(root) === root) {
    throw new Error('Invalid plugin root');
  }
  const hash = createHash('sha256');
  async function walk(relative) {
    const file = path.join(root, relative);
    const info = await fs.lstat(file);
    if (
      (process.getuid && info.uid !== process.getuid()) ||
      (!info.isSymbolicLink() && info.mode & 0o022)
    ) {
      throw new Error('Foreign or writable plugin asset');
    }
    if (info.isSymbolicLink()) {
      const target = await fs.readlink(file);
      if (
        path.isAbsolute(target) ||
        !inside(root, path.resolve(path.dirname(file), target)) ||
        !inside(root, await fs.realpath(file))
      ) {
        throw new Error('Unsafe plugin symlink');
      }
      hash.update(JSON.stringify([relative, 'link', target]));
    } else if (info.isDirectory()) {
      hash.update(JSON.stringify([relative, 'directory', info.mode & 0o111]));
      for (const name of (await fs.readdir(file)).sort()) {
        await walk(path.join(relative, name));
      }
    } else if (info.isFile()) {
      if (info.nlink !== 1) {
        throw new Error('Unsafe plugin hard link');
      }
      hash.update(
        JSON.stringify([relative, 'file', info.mode & 0o111, info.size]),
      );
      hash.update(await fs.readFile(file));
    } else {
      throw new Error('Unsupported plugin asset');
    }
  }
  await walk('');
  return hash.digest('hex');
}

/** Вывод процессов остаётся только внутри доверенной границы. */
export async function runningCommands() {
  if (!process.getuid || !['darwin', 'linux'].includes(process.platform)) {
    throw new Error('Process inspection unavailable');
  }
  try {
    const output = await new Promise((resolve, reject) => {
      childProcess.execFile(
        process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps',
        [
          '-ww',
          '-U',
          String(process.getuid()),
          '-o',
          process.platform === 'darwin' ? 'pid=,command=' : 'pid=,args=',
        ],
        {encoding: 'utf8', timeout: 2000, maxBuffer: 4 * 1024 * 1024},
        (error, stdout, stderr) => {
          if (error || stderr) {
            reject(new Error('Process inspection failed'));
          } else {
            resolve(stdout);
          }
        },
      );
    });
    const rows =
      typeof output === 'string' && output.endsWith('\n')
        ? output
            .trimEnd()
            .split('\n')
            .map(line => /^\s*(\d+)\s+(.+)$/.exec(line))
        : [];
    if (
      !rows.length ||
      rows.some(row => !row) ||
      !rows.some(row => Number(row?.[1]) === process.pid)
    ) {
      throw new Error('Incomplete process snapshot');
    }
    return output;
  } catch {
    throw new Error('Cannot safely inspect running releases');
  }
}

export function mentionsPath(commands, file, directory = false) {
  let index = commands.indexOf(file);
  while (index !== -1) {
    const before = commands[index - 1];
    const after = commands[index + file.length];
    if (
      (index === 0 || /[\s"'=]/.test(before)) &&
      (directory || after === undefined || /[\s"']/.test(after))
    ) {
      return true;
    }
    index = commands.indexOf(file, index + file.length);
  }
  return false;
}

export async function readTabBridgePayload(
  root,
  version = '1.2',
  privateCopy = false,
) {
  const info = await fs.lstat(root);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid?.() ||
    info.mode & 0o022 ||
    (await fs.realpath(root)) !== root ||
    (privateCopy && (info.mode & 0o7777) !== 0o500) ||
    (await fs.readdir(root)).sort().join(',') !== names.join(',')
  ) {
    fail();
  }
  const files = {};
  const bytes = new Map();
  for (const name of names) {
    const value = await read(
      path.join(root, name),
      privateCopy ? 0o400 : undefined,
    );
    if (!value.length) {
      fail();
    }
    files[name] = digest(value);
    bytes.set(name, value);
  }
  const manifest = JSON.parse(bytes.get('manifest.json').toString('utf8'));
  if (
    !keys(manifest, 'key,manifest_version,name,version') ||
    manifest.manifest_version !== 3 ||
    manifest.name !== 'Agentic Browser Tab Switch' ||
    manifest.version !== version ||
    manifest.key !== manifestKey
  ) {
    fail();
  }
  const id = [
    ...createHash('sha256')
      .update(Buffer.from(manifest.key, 'base64'))
      .digest()
      .subarray(0, 16),
  ]
    .map(byte => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15)))
    .join('');
  if (
    id !== 'bfgpgdnbokiknlpbanikkdicainnhmja' ||
    !same(info, await fs.lstat(root))
  ) {
    fail();
  }
  return {files, bytes, payloadHash: digest(JSON.stringify(files))};
}

function intentValid(value) {
  return (
    keys(value, 'files,payloadHash,profileHash,protocol,releaseId,version') &&
    value.version === '1.2' &&
    value.protocol === 3 &&
    releasePattern.test(value.releaseId) &&
    hashPattern.test(value.payloadHash) &&
    hashPattern.test(value.profileHash) &&
    keys(value.files, names.join(',')) &&
    names.every(name => hashPattern.test(value.files[name])) &&
    digest(JSON.stringify(value.files)) === value.payloadHash
  );
}

function attemptValid(value) {
  return (
    keys(value, 'attemptId,payloadHash,phase,releaseId,version') &&
    value.version === 1 &&
    attemptIdPattern.test(value.attemptId) &&
    releasePattern.test(value.releaseId) &&
    hashPattern.test(value.payloadHash) &&
    ['pending', 'verified'].includes(value.phase)
  );
}

async function readAttemptDirectory(root, attemptId) {
  await directory(root, 0o700);
  const entries = await fs.readdir(root);
  if (entries.length > 2) {
    fail();
  }
  let completion;
  for (const name of entries) {
    const bytes = await read(path.join(root, name), 0o600);
    if (name === 'completed.json') {
      completion = JSON.parse(bytes);
      if (
        !attemptValid(completion) ||
        completion.phase !== 'verified' ||
        (attemptId !== undefined && completion.attemptId !== attemptId)
      ) {
        fail();
      }
    } else if (!name.startsWith('.write-') || !temporaryPattern.test(name)) {
      fail();
    }
  }
  return completion;
}

async function clearPublicationTemps(root) {
  for (const name of await fs.readdir(root)) {
    if (name.startsWith('.write-') && temporaryPattern.test(name)) {
      await read(path.join(root, name), 0o600);
      await fs.unlink(path.join(root, name));
    }
  }
  await syncDirectory(root);
}

async function clearRetiredAttempt(root) {
  const retired = path.join(root, '.retired-attempt');
  if (!(await stat(retired))) {
    return;
  }
  await readAttemptDirectory(retired);
  for (const name of await fs.readdir(retired)) {
    await fs.unlink(path.join(retired, name));
  }
  await fs.rmdir(retired);
  await syncDirectory(root);
}

async function retireAttempt(root, attemptId) {
  const source = path.join(root, `attempt-${attemptId}`);
  await readAttemptDirectory(source, attemptId);
  await clearRetiredAttempt(root);
  // После rename поздний писатель старой попытки не сможет создать квитанцию по прежнему пути.
  await fs.rename(source, path.join(root, '.retired-attempt'));
  await syncDirectory(root);
  await clearRetiredAttempt(root);
}

/** Адресная allowlist не разрешает произвольные записи в release-store. */
export async function validateTabBridgeState(root) {
  if (!(await stat(root))) {
    return;
  }
  await directory(root, 0o700);
  let attemptDirectories = 0;
  for (const name of await fs.readdir(root)) {
    const file = path.join(root, name);
    if (name === 'intent.json' || name === 'attempt.json') {
      const value = JSON.parse(await read(file, 0o600));
      if (
        !(name === 'intent.json'
          ? intentValid(value)
          : attemptValid(value) && value.phase === 'pending')
      ) {
        fail();
      }
    } else if (
      name.startsWith('attempt-') &&
      attemptIdPattern.test(name.slice(8))
    ) {
      if (++attemptDirectories > 2) {
        fail();
      }
      await readAttemptDirectory(file, name.slice(8));
    } else if (name === '.retired-attempt') {
      await readAttemptDirectory(file);
    } else if (hashPattern.test(name)) {
      const payload = await readTabBridgePayload(file, '1.2', true);
      if (payload.payloadHash !== name) {
        fail();
      }
    } else if (temporaryPattern.test(name)) {
      const info = await fs.lstat(file);
      if (name.startsWith('.write-')) {
        await read(file, 0o600);
      } else {
        await directory(file, info.mode & 0o7777);
        if (![0o700, 0o500].includes(info.mode & 0o7777)) {
          fail();
        }
        for (const child of await fs.readdir(file)) {
          if (!names.includes(child)) {
            fail();
          }
          const childInfo = await fs.lstat(path.join(file, child));
          if (![0o600, 0o400].includes(childInfo.mode & 0o7777)) {
            fail();
          }
          await read(path.join(file, child), childInfo.mode & 0o7777);
        }
      }
    } else {
      fail();
    }
  }
}

export class InstalledTabBridgeState {
  constructor(root, releaseDirectory, build) {
    this.root = root;
    this.releaseDirectory = releaseDirectory;
    this.build = build;
  }

  async enabled() {
    const bridge = path.join(this.root, 'tab-switch');
    if (!(await stat(bridge))) {
      return false;
    }
    await validateTabBridgeState(bridge);
    return Boolean(await stat(path.join(bridge, 'intent.json')));
  }

  async #release() {
    const root = await fs.realpath(this.root);
    if (root !== this.root) {
      fail();
    }
    await directory(root, 0o700);
    if (
      (await read(path.join(root, '.release-store.json'), 0o600)).toString() !==
      '{"format":"agentic-browser-omp-release-store","version":1}\n'
    ) {
      fail();
    }
    const id = path.basename(this.releaseDirectory);
    if (
      !releasePattern.test(id) ||
      this.releaseDirectory !== path.join(root, 'releases', id) ||
      this.build.buildKind !== 'release'
    ) {
      fail();
    }
    for (const name of ['releases', '.records', '.staging', '.publications']) {
      await directory(path.join(root, name), 0o700);
    }
    const releaseInfo = await fs.lstat(this.releaseDirectory);
    if (
      !releaseInfo.isDirectory() ||
      releaseInfo.isSymbolicLink() ||
      releaseInfo.uid !== process.getuid?.() ||
      releaseInfo.mode & 0o022 ||
      (await fs.realpath(this.releaseDirectory)) !== this.releaseDirectory
    ) {
      fail();
    }
    const current = await fs.lstat(path.join(root, 'current'));
    if (
      !current.isSymbolicLink() ||
      current.uid !== process.getuid?.() ||
      (await fs.readlink(path.join(root, 'current'))) !== `releases/${id}`
    ) {
      fail();
    }
    const lock = path.join(root, 'update.lock');
    if (await stat(lock)) {
      const value = JSON.parse(await read(lock, 0o600));
      if (
        !keys(value, 'pid,schemaVersion') ||
        value.schemaVersion !== 1 ||
        value.pid !== process.pid
      ) {
        fail();
      }
    }
    const release = JSON.parse(
      await read(path.join(root, '.records', `${id}.json`), 0o600),
    );
    if (
      !keys(
        release,
        'contentHash,directory,pluginVersion,releaseId,sourceCommit',
      ) ||
      release.directory !== this.releaseDirectory ||
      release.releaseId !== id ||
      release.pluginVersion !== this.build.pluginVersion ||
      release.sourceCommit !== this.build.sourceCommit ||
      id !== `${release.pluginVersion}-${release.contentHash}`
    ) {
      fail();
    }
    return {root, id, release, current};
  }

  async #profile() {
    const bytes = await read(path.join(this.root, 'omp-browser.json'), 0o600);
    const value = JSON.parse(bytes);
    if (
      !['args,env,format,version', 'args,env,format,timeout,version'].includes(
        Object.keys(value).sort().join(','),
      ) ||
      value.format !== 'omp-agent-browser-profile' ||
      value.version !== 1
    ) {
      fail();
    }
    return {bytes, value};
  }

  async assertCurrent() {
    const {id} = await this.#release();
    const intent = JSON.parse(
      await read(path.join(this.root, 'tab-switch/intent.json'), 0o600),
    );
    const {bytes} = await this.#profile();
    if (
      !intentValid(intent) ||
      intent.releaseId !== id ||
      intent.profileHash !== digest(bytes)
    ) {
      fail();
    }
  }

  async assertUpdateLock() {
    await directory(this.root, 0o700);
    const lock = JSON.parse(
      await read(path.join(this.root, 'update.lock'), 0o600),
    );
    if (
      !keys(lock, 'pid,schemaVersion') ||
      lock.pid !== process.pid ||
      lock.schemaVersion !== 1
    ) {
      fail();
    }
  }

  async prepare() {
    const {root, id, release} = await this.#release();
    await this.assertUpdateLock();
    if ((await contentHash(this.releaseDirectory)) !== release.contentHash) {
      fail();
    }
    const source = (
      await read(path.join(this.releaseDirectory, 'SOURCE.md'))
    ).toString('utf8');
    if (
      !source.includes(`- Коммит: ${this.build.sourceCommit}\n`) ||
      !source.includes(`- Версия плагина: ${this.build.pluginVersion}\n`)
    ) {
      fail();
    }
    const {bytes: profileBytes, value: profile} = await this.#profile();
    const url = pathToFileURL(
      path.join(this.releaseDirectory, 'omp/launch-options.mjs'),
    ).href;
    const {parseLaunchOptions, readManagedLauncher} = await import(url);
    const {effective} = parseLaunchOptions(
      profile.args,
      profile.env,
      profile.timeout,
    );
    if (
      !/^http:\/\/127\.0\.0\.1:9333\/?$/.test(
        effective.get('browserUrl') ?? '',
      ) ||
      effective.get('categoryExtensions') !== true ||
      !(await readManagedLauncher(path.join(root, 'run.sh')))
    ) {
      fail();
    }
    const payload = await readTabBridgePayload(
      path.join(this.releaseDirectory, 'tab-switch-extension'),
    );
    const bridge = path.join(root, 'tab-switch');
    if (!(await stat(bridge))) {
      await fs.mkdir(bridge, {mode: 0o700});
      await syncDirectory(root);
    }
    await validateTabBridgeState(bridge);
    const destination = path.join(bridge, payload.payloadHash);
    if (!(await stat(destination))) {
      const temporary = path.join(bridge, `.prepare-${randomUUID()}`);
      await fs.mkdir(temporary, {mode: 0o700});
      for (const [name, bytes] of payload.bytes) {
        const handle = await fs.open(path.join(temporary, name), 'wx', 0o400);
        try {
          await handle.writeFile(bytes);
          await handle.sync();
        } finally {
          await handle.close();
        }
      }
      await fs.chmod(temporary, 0o500);
      await syncDirectory(temporary);
      await readTabBridgePayload(temporary, '1.2', true);
      await this.#release();
      await fs.rename(temporary, destination);
      await syncDirectory(bridge);
    }
    const copy = await readTabBridgePayload(destination, '1.2', true);
    if (copy.payloadHash !== payload.payloadHash) {
      fail();
    }
    await this.#release();
    if (digest((await this.#profile()).bytes) !== digest(profileBytes)) {
      fail();
    }
    await clearPublicationTemps(bridge);
    await write(bridge, 'intent.json', {
      releaseId: id,
      profileHash: digest(profileBytes),
      payloadHash: payload.payloadHash,
      files: payload.files,
      version: '1.2',
      protocol: 3,
    });
  }

  async resolve() {
    await this.assertCurrent();
    const {release} = await this.#release();
    if ((await contentHash(this.releaseDirectory)) !== release.contentHash) {
      fail();
    }
    const intent = JSON.parse(
      await read(path.join(this.root, 'tab-switch/intent.json'), 0o600),
    );
    const source = await readTabBridgePayload(
      path.join(this.releaseDirectory, 'tab-switch-extension'),
    );
    const copy = path.join(this.root, 'tab-switch', intent.payloadHash);
    const payload = await readTabBridgePayload(copy, '1.2', true);
    if (
      payload.payloadHash !== intent.payloadHash ||
      source.payloadHash !== intent.payloadHash ||
      JSON.stringify(payload.files) !== JSON.stringify(intent.files)
    ) {
      fail();
    }
    await this.assertCurrent();
    return copy;
  }

  async checkExisting(directory, version) {
    const existing = await readTabBridgePayload(directory, version);
    if (version === '1.1') {
      if (existing.payloadHash !== previousPayloadHash) {
        fail();
      }
    } else if (version === '1.2') {
      const expected = await readTabBridgePayload(
        path.join(this.releaseDirectory, 'tab-switch-extension'),
      );
      if (existing.payloadHash !== expected.payloadHash) {
        fail();
      }
    }
  }

  async #attempt() {
    const file = path.join(this.root, 'tab-switch/attempt.json');
    if (!(await stat(file))) {
      return undefined;
    }
    const value = JSON.parse(await read(file, 0o600));
    if (!attemptValid(value) || value.phase !== 'pending') {
      fail();
    }
    return value;
  }

  async #completed(attempt) {
    const completion = await readAttemptDirectory(
      path.join(this.root, 'tab-switch', `attempt-${attempt.attemptId}`),
      attempt.attemptId,
    );
    if (!completion) {
      return false;
    }
    if (
      completion.releaseId !== attempt.releaseId ||
      completion.payloadHash !== attempt.payloadHash
    ) {
      fail();
    }
    return true;
  }

  async pending() {
    const attempt = await this.#attempt();
    return attempt !== undefined && !(await this.#completed(attempt));
  }

  async pendingAttempt() {
    await this.assertCurrent();
    const attempt = await this.#attempt();
    if (!attempt || (await this.#completed(attempt))) {
      return undefined;
    }
    const intent = JSON.parse(
      await read(path.join(this.root, 'tab-switch/intent.json'), 0o600),
    );
    if (
      attempt.releaseId !== intent.releaseId ||
      attempt.payloadHash !== intent.payloadHash
    ) {
      fail();
    }
    return attempt;
  }

  async verified() {
    await this.assertCurrent();
    const attempt = await this.#attempt();
    if (!attempt || !(await this.#completed(attempt))) {
      return false;
    }
    const intent = JSON.parse(
      await read(path.join(this.root, 'tab-switch/intent.json'), 0o600),
    );
    return (
      attempt.releaseId === intent.releaseId &&
      attempt.payloadHash === intent.payloadHash
    );
  }

  async fence() {
    await this.assertCurrent();
    if (await this.pending()) {
      fail();
    }
    const intent = JSON.parse(
      await read(path.join(this.root, 'tab-switch/intent.json'), 0o600),
    );
    const root = path.join(this.root, 'tab-switch');
    const previous = await this.#attempt();
    await clearPublicationTemps(root);
    await clearRetiredAttempt(root);
    for (const name of await fs.readdir(root)) {
      if (
        name.startsWith('attempt-') &&
        attemptIdPattern.test(name.slice(8)) &&
        name.slice(8) !== previous?.attemptId
      ) {
        await retireAttempt(root, name.slice(8));
      }
    }
    const attempt = {
      version: 1,
      attemptId: randomUUID(),
      releaseId: intent.releaseId,
      payloadHash: intent.payloadHash,
      phase: 'pending',
    };
    await fs.mkdir(path.join(root, `attempt-${attempt.attemptId}`), {
      mode: 0o700,
    });
    await syncDirectory(root);
    await write(root, 'attempt.json', attempt);
    if (previous) {
      await retireAttempt(root, previous.attemptId);
    }
    return attempt;
  }

  async complete(attempt) {
    if (!attemptValid(attempt) || attempt.phase !== 'pending') {
      fail();
    }
    await this.assertCurrent();
    const current = await this.#attempt();
    if (
      !current ||
      current.attemptId !== attempt.attemptId ||
      current.releaseId !== attempt.releaseId ||
      current.payloadHash !== attempt.payloadHash
    ) {
      fail();
    }
    // Каталог старой попытки удаляется, а поздний писатель не создаёт его заново.
    await write(
      path.join(this.root, 'tab-switch', `attempt-${attempt.attemptId}`),
      'completed.json',
      {
        ...attempt,
        phase: 'verified',
      },
    );
  }

  async legacyProcesses() {
    const commands = await runningCommands();
    const releases =
      path.join(await fs.realpath(this.root), 'releases') + path.sep;
    for (const line of commands.slice(0, -1).split('\n')) {
      const match = /^\s*(\d+)\s+([\s\S]+)$/.exec(line);
      if (Number(match[1]) === process.pid) {
        continue;
      }
      const command = match[2];
      // Только ASCII-пробелы ps считаются заполнением; остальные суффиксы сохраняются.
      const title = command.replace(/ +$/, '');
      // Суффикс обозначает кооперацию, но не даёт никаких прав на установку.
      if (title === 'chrome-devtools-mcp tab-bridge-lease-v1') {
        continue;
      }
      if (
        title === 'chrome-devtools-mcp' ||
        mentionsPath(command, path.join(this.root, 'run.sh')) ||
        mentionsPath(command, releases, true)
      ) {
        return true;
      }
      if (/^chrome-devtools-mcp(?:\s|$)/.test(command)) {
        fail();
      }
    }
    return false;
  }
}
