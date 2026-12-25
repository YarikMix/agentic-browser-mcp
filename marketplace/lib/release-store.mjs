import childProcess from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';

import {readManagedLauncher} from '../../omp/launch-options.mjs';

import {inspectOmpPackage} from './omp-package.mjs';
import {probeRelease} from './probe.mjs';
import {resolveServerEntrypoint} from './server-entry.mjs';
import {checkPrivateState} from './transaction.mjs';

/** @typedef {{releaseId:string, pluginVersion:string, sourceCommit:string, contentHash:string, directory:string}} ReleaseRecord */

const marker = '{"format":"agentic-browser-omp-release-store","version":1}\n';
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const launcherTemplate = new URL('../stable-run.sh', import.meta.url);
const inside = (parent, child) =>
  child === parent || child.startsWith(parent + path.sep);

async function stat(file) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if (error.code === 'ENOENT') {return null;}
    throw error;
  }
}

async function physical(file) {
  if (await stat(file)) {return fs.realpath(file);}
  const parent = path.dirname(file);
  if (parent === file) {throw new Error('Cannot resolve destination');}
  return path.join(await physical(parent), path.basename(file));
}

async function directory(file, create = false) {
  if (create && !(await stat(file))) {await fs.mkdir(file, {mode: 0o700});}
  const info = await stat(file);
  if (!info?.isDirectory() || info.isSymbolicLink())
    {throw new Error('Unsafe managed directory');}
}

async function syncDirectory(file) {
  const handle = await fs.open(file, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function privateFile(file) {
  const info = await stat(file);
  if (
    !info?.isFile() ||
    info.isSymbolicLink() ||
    info.mode & 0o077 ||
    (process.getuid && info.uid !== process.getuid())
  )
    {throw new Error('Unsafe publication metadata');}
}

async function publicationSibling(stateDir, file, info) {
  if (info.nlink === 1) {return null;}
  if (info.nlink !== 2) {throw new Error('Unsafe publication hard link');}
  const root = path.join(stateDir, '.publications');
  const matches = [];
  for (const name of await fs.readdir(root)) {
    if (!name.startsWith('.') || !name.endsWith('.tmp') || !uuid.test(name.slice(1, -4))) {continue;}
    const candidate = path.join(root, name);
    if (candidate === file) {continue;}
    const sibling = await fs.lstat(candidate);
    if (sibling.dev === info.dev && sibling.ino === info.ino) {matches.push(candidate);}
  }
  if (matches.length !== 1) {throw new Error('Unsafe publication hard link');}
  return matches[0];
}

/** Проверяет пакет OMP без выполнения его кода и без чтения клиентских манифестов. */
export async function inspectPlugin(pluginDir) {
  const {sourceCommit: commit, ...plugin} = await inspectIdentity(pluginDir);
  await executable(plugin.directory, plugin.version, commit);
  return plugin;
}

async function inspectIdentity(pluginDir) {
  const root = await fs.realpath(pluginDir);
  if (path.dirname(root) === root) {throw new Error('Invalid plugin root');}
  await directory(root);
  const sourceFile = await fs.realpath(path.join(root, 'SOURCE.md'));
  if (!inside(root, sourceFile) || !(await fs.stat(sourceFile)).isFile())
    {throw new Error('Invalid release source');}
  const hash = await contentHash(root);
  const source = await fs.readFile(sourceFile, 'utf8');
  const commit = source.match(/^- Коммит: ([a-f0-9]{40})$/m)?.[1];
  const version = source.match(/^- Версия плагина: (.+)$/m)?.[1];
  if (
    !commit || typeof version !== 'string' || !safeId.test(version) ||
    !version.endsWith(`-y.${commit.slice(0, 7)}`)
  )
    {throw new Error('Invalid release identity');}
  return {version, sourceCommit: commit, directory: root, contentHash: hash};
}

async function executable(root, version, commit) {
  root = await fs.realpath(root);
  for (const file of ['bin/run.sh', 'server/package.json']) {
    const resolved = await fs.realpath(path.join(root, file));
    if (!inside(root, resolved) || !(await fs.stat(resolved)).isFile())
      {throw new Error('Invalid plugin asset');}
  }
  await resolveServerEntrypoint(root);
  for (const relative of [
    'ownership/session-state.mjs',
    'agentChrome/startup.mjs',
    'agentChrome/cdp.mjs',
    'agentChrome/recovery.mjs',
    'agentChrome/system.mjs',
  ]) {
    const file = path.join(root, 'server/out/Default/gen/src', relative);
    const info = await fs.lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || await fs.realpath(file) !== file) {
      throw new Error('Invalid OMP server module');
    }
  }
  const server = JSON.parse(
    await fs.readFile(path.join(root, 'server/package.json'), 'utf8'),
  );
  if (
    server.type !== 'module' || typeof server.version !== 'string' ||
    !safeId.test(server.version) ||
    version !== `${server.version}-y.${commit.slice(0, 7)}`
  )
    {throw new Error('Invalid OMP release identity');}
  await inspectOmpPackage(path.join(root, 'omp'), {
    version, upstreamVersion: server.version, sourceCommit: commit,
  });
}

async function sourceCommit(root) {
  return (
    (await fs.readFile(path.join(root, 'SOURCE.md'), 'utf8')).match(
      /^- Коммит: ([a-f0-9]{40})$/m,
    )?.[1] ?? null
  );
}

async function contentHash(root) {
  if (path.dirname(root) === root) {throw new Error('Invalid plugin root');}
  await directory(root);
  root = await fs.realpath(root);
  if (path.dirname(root) === root) {throw new Error('Invalid plugin root');}
  const hash = createHash('sha256');
  async function walk(relative) {
    const file = path.join(root, relative);
    const info = await fs.lstat(file);
    if ((process.getuid && info.uid !== process.getuid()) || (!info.isSymbolicLink() && info.mode & 0o022))
      {throw new Error('Foreign or writable plugin asset');}
    if (info.isSymbolicLink()) {
      const target = await fs.readlink(file);
      if (
        path.isAbsolute(target) ||
        !inside(root, path.resolve(path.dirname(file), target)) ||
        !inside(root, await fs.realpath(file))
      )
        {throw new Error('Unsafe plugin symlink');}
      hash.update(JSON.stringify([relative, 'link', target]));
    } else if (info.isDirectory()) {
      hash.update(JSON.stringify([relative, 'directory', info.mode & 0o111]));
      for (const name of (await fs.readdir(file)).sort())
        {await walk(path.join(relative, name));}
    } else if (info.isFile()) {
      if (info.nlink !== 1) {throw new Error('Unsafe plugin hard link');}
      hash.update(
        JSON.stringify([relative, 'file', info.mode & 0o111, info.size]),
      );
      hash.update(await fs.readFile(file));
    } else {throw new Error('Unsupported plugin asset');}
  }
  await walk('');
  return hash.digest('hex');
}

const sameNode = (left, right) =>
  left && right && left.dev === right.dev && left.ino === right.ino &&
  left.mode === right.mode && left.uid === right.uid;
const unchanged = (left, right) =>
  sameNode(left, right) && left.size === right.size &&
  left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;

async function readCatalogFile(file) {
  const before = await fs.lstat(file);
  await privateFile(file);
  if (before.nlink !== 1) {throw new Error('Unsafe OMP catalog hard link');}
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  const stable = info => info?.nlink === 1 && unchanged(before, info);
  try {
    if (!stable(await handle.stat()))
      {throw new Error('OMP catalog identity changed');}
    const bytes = await handle.readFile('utf8');
    if (!stable(await handle.stat()) || !stable(await stat(file)))
      {throw new Error('OMP catalog changed while reading');}
    return {file, info: before, bytes};
  } finally {
    await handle.close();
  }
}

async function releaseCatalogs(root) {
  const catalogs = [];
  for (const name of await fs.readdir(root)) {
    if (!/^omp-tools-[a-f0-9]{64}\.json$/.test(name)) {continue;}
    const entry = await readCatalogFile(path.join(root, name));
    let value;
    try {
      value = JSON.parse(entry.bytes);
    } catch {
      continue;
    }
    const match = typeof value?.key === 'string' &&
      /^([a-zA-Z0-9][a-zA-Z0-9._-]*-[a-f0-9]{64}):[a-f0-9]{64}$/.exec(value.key);
    if (
      !match || value.version !== 1 || !Array.isArray(value.tools) ||
      Object.keys(value).sort().join(',') !== 'key,tools,version' ||
      name !== `omp-tools-${createHash('sha256').update(value.key).digest('hex')}.json`
    ) {continue;}
    catalogs.push({...entry, releaseId: match[1]});
  }
  return catalogs;
}

async function runningCommands() {
  if (!process.getuid || !['darwin', 'linux'].includes(process.platform))
    {throw new Error('Process inspection unavailable');}
  try {
    const output = await new Promise((resolve, reject) => {
      childProcess.execFile(
        process.platform === 'darwin' ? '/bin/ps' : '/usr/bin/ps',
        ['-ww', '-U', String(process.getuid()), '-o',
          process.platform === 'darwin' ? 'pid=,command=' : 'pid=,args='],
        {encoding: 'utf8', timeout: 2000, maxBuffer: 4 * 1024 * 1024},
        (error, stdout, stderr) => {
          if (error || stderr) {reject(new Error('Process inspection failed'));}
          else {resolve(stdout);}
        },
      );
    });
    const lines = typeof output === 'string' && output.endsWith('\n')
      ? output.trimEnd().split('\n')
      : [];
    const rows = lines.map(line => /^\s*(\d+)\s+(.+)$/.exec(line));
    if (
      !rows.length || rows.some(row => !row) ||
      !rows.some(row => Number(row?.[1]) === process.pid)
    )
      {throw new Error('Incomplete process snapshot');}
    return output;
  } catch {
    // Ошибки execFile содержат argv и вывод: наружу передаём только причину отказа.
    throw new Error('Cannot safely inspect running releases');
  }
}

function mentionsPath(commands, file, directory = false) {
  let index = commands.indexOf(file);
  while (index !== -1) {
    const before = commands[index - 1];
    const after = commands[index + file.length];
    if (
      (index === 0 || /[\s"'=]/.test(before)) &&
      (directory || after === undefined || /[\s"']/.test(after))
    )
      {return true;}
    index = commands.indexOf(file, index + file.length);
  }
  return false;
}

export class ReleaseStore {
  #stages = new Map();
  constructor(stateDir) {
    this.stateDir = path.resolve(stateDir);
  }

  async #validateState() {
    const info = await stat(this.stateDir);
    if (!info) {return false;}
    await directory(this.stateDir);
    if ((info.mode & 0o7777) !== 0o700 || (process.getuid && info.uid !== process.getuid())) {
      throw new Error('Unsafe managed state directory');
    }
    const markerPath = path.join(this.stateDir, '.release-store.json');
    const markerStat = await stat(markerPath);
    if (!markerStat && (await fs.readdir(this.stateDir)).length === 0)
      {return false;}
    if (
      !markerStat?.isFile() ||
      markerStat.isSymbolicLink() || markerStat.nlink !== 1 || markerStat.mode & 0o077 ||
      (process.getuid && markerStat.uid !== process.getuid()) ||
      (await fs.readFile(markerPath, 'utf8')) !== marker
    )
      {throw new Error('Foreign state directory');}
    const allowed = new Set([
      '.release-store.json',
      'releases',
      '.records',
      '.staging',
      '.publications',
      'current',
      'run.sh',
      'update.lock',
      'client-sessions',
      'omp-browser.json',
    ]);
    for (const name of ['releases', '.records', '.staging'])
      {await directory(path.join(this.stateDir, name));}
    const publications = path.join(this.stateDir, '.publications');
    await directory(publications);
    const publicationInfo = await fs.lstat(publications);
    if (publicationInfo.mode & 0o077 || (process.getuid && publicationInfo.uid !== process.getuid())) {
      throw new Error('Unsafe publication directory');
    }
    await readManagedLauncher(path.join(this.stateDir, 'run.sh'), await fs.readFile(launcherTemplate));
    const sessions = await stat(path.join(this.stateDir, 'client-sessions'));
    if (sessions && (
      !sessions.isDirectory() || sessions.isSymbolicLink() ||
      (sessions.mode & 0o7777) !== 0o700 ||
      (process.getuid && sessions.uid !== process.getuid())
    )) {throw new Error('Unsafe client sessions directory');}
    const ompProfile = path.join(this.stateDir, 'omp-browser.json');
    if (await stat(ompProfile)) {
      await privateFile(ompProfile);
      if ((await fs.lstat(ompProfile)).nlink !== 1)
        {throw new Error('Unsafe OMP profile hard link');}
    }
    for (const name of await fs.readdir(this.stateDir)) {
      if (allowed.has(name)) {continue;}
      if (
        /^omp-tools-[a-f0-9]{64}\.json$/.test(name) ||
        /^\.omp-tools-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(name)
      ) {
        const file = path.join(this.stateDir, name);
        await privateFile(file);
        if ((await fs.lstat(file)).nlink !== 1)
          {throw new Error('Unsafe OMP catalog hard link');}
        continue;
      }
      if (/^\.omp-profile-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(name)) {
        const file = path.join(this.stateDir, name);
        await privateFile(file);
        if ((await fs.lstat(file)).nlink !== 1)
          {throw new Error('Unsafe temporary OMP profile');}
        continue;
      }
      if (
        /^\.launcher-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          name,
        )
      ) {
        const info = await stat(path.join(this.stateDir, name));
        if (!info) {continue;}
        if (
          !info.isFile() ||
          info.isSymbolicLink() ||
          info.mode & 0o077 ||
          (process.getuid && info.uid !== process.getuid())
        )
          {throw new Error('Foreign temporary launcher');}
        if (info.nlink !== 1) {
          const final = await stat(path.join(this.stateDir, 'run.sh'));
          if (
            info.nlink !== 2 ||
            !final?.isFile() ||
            final.isSymbolicLink() ||
            final.ino !== info.ino ||
            final.dev !== info.dev ||
            !(await fs.readFile(path.join(this.stateDir, name))).equals(
              await fs.readFile(launcherTemplate),
            )
          )
            {throw new Error('Foreign temporary launcher hard link');}
        }
        continue;
      }
      if (
        !/^\.current-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
          name,
        )
      )
        {throw new Error('Unexpected state entry');}
      const temporary = path.join(this.stateDir, name);
      const info = await stat(temporary);
      if (!info) {continue;}
      if (!info.isSymbolicLink()) {throw new Error('Foreign temporary current');}
      let target;
      try {
        target = await fs.readlink(temporary);
      } catch (error) {
        if (error.code === 'ENOENT') {continue;}
        throw error;
      }
      const match = /^releases\/([a-zA-Z0-9][a-zA-Z0-9._-]*)$/.exec(target);
      if (!match) {throw new Error('Unsafe temporary current target');}
      await this.#executable(match[1]);
    }
    return true;
  }

  async ensureState() {
    if (await this.#validateState()) {
      await directory(path.join(this.stateDir, '.publications'), true);
      await syncDirectory(this.stateDir);
      return;
    }
    await fs.mkdir(this.stateDir, {recursive: true, mode: 0o700});
    await directory(this.stateDir);
    if ((await fs.readdir(this.stateDir)).length)
      {throw new Error('Foreign state directory');}
    for (const name of [
      'releases', '.records', '.staging', '.publications',
    ])
      {await directory(path.join(this.stateDir, name), true);}
    await fs.writeFile(
      path.join(this.stateDir, '.release-store.json'),
      marker,
      {flag: 'wx', mode: 0o600},
    );
  }

  async #record(releaseId) {
    if (typeof releaseId !== 'string' || !safeId.test(releaseId))
      {throw new Error('Invalid release ID');}
    const file = path.join(this.stateDir, '.records', `${releaseId}.json`);
    await privateFile(file);
    const info = await fs.lstat(file);
    await publicationSibling(this.stateDir, file, info);
    const record = JSON.parse(await fs.readFile(file, 'utf8'));
    const root = path.join(this.stateDir, 'releases', releaseId);
    await directory(root);
    const identity = await fs.lstat(root);
    if (process.getuid && identity.uid !== process.getuid())
      {throw new Error('Foreign release directory');}
    const plugin = await inspectIdentity(root);
    if (
      record.releaseId !== releaseId ||
      record.pluginVersion !== plugin.version ||
      record.sourceCommit !== plugin.sourceCommit ||
      Object.keys(record).sort().join(',') !== 'contentHash,directory,pluginVersion,releaseId,sourceCommit' ||
      record.directory !== root ||
      record.contentHash !== plugin.contentHash ||
      releaseId !== `${record.pluginVersion}-${record.contentHash}` ||
      !unchanged(info, await stat(file)) ||
      !unchanged(identity, await stat(root))
    )
      {throw new Error('Release record integrity failure');}
    return {
      releaseId,
      pluginVersion: record.pluginVersion,
      sourceCommit: record.sourceCommit,
      contentHash: record.contentHash,
      directory: root,
    };
  }

  async #executable(releaseId) {
    const record = await this.#record(releaseId);
    await executable(record.directory, record.pluginVersion, record.sourceCommit);
    return record;
  }

  async readCurrent() {
    if (!(await this.#validateState())) {return null;}
    return this.#readCurrent();
  }

  async readRelease(releaseId) {
    if (!(await this.#validateState()))
      {throw new Error('Missing release store');}
    return this.#executable(releaseId);
  }

  async #readCurrent() {
    const current = path.join(this.stateDir, 'current');
    const info = await stat(current);
    if (!info) {return null;}
    if (!info.isSymbolicLink()) {throw new Error('Foreign current entry');}
    const target = await fs.readlink(current);
    const match = /^releases\/([a-zA-Z0-9][a-zA-Z0-9._-]*)$/.exec(target);
    if (!match) {throw new Error('Unsafe current target');}
    return this.#executable(match[1]);
  }

  async stage(pluginDir) {
    const plugin = await inspectPlugin(pluginDir);
    const destination = await physical(this.stateDir);
    if (
      inside(plugin.directory, destination) ||
      inside(destination, plugin.directory)
    )
      {throw new Error('Plugin and state directories overlap');}
    await this.checkPendingRelease(`${plugin.version}-${plugin.contentHash}`);
    await this.ensureState();
    const staged = path.join(this.stateDir, '.staging', randomUUID());
    try {
      await fs.cp(plugin.directory, staged, {
        recursive: true,
        dereference: false,
        verbatimSymlinks: true,
        force: false,
        errorOnExist: true,
      });
      await directory(staged);
      const copy = await inspectPlugin(staged);
      const content = copy.contentHash;
      if (
        content !== plugin.contentHash ||
        copy.version !== plugin.version ||
        content !== (await contentHash(plugin.directory))
      )
        {throw new Error('Plugin changed during staging');}
      const record = {
        releaseId: `${plugin.version}-${content}`,
        pluginVersion: plugin.version,
        sourceCommit: await sourceCommit(staged),
        contentHash: content,
        directory: staged,
      };
      this.#stages.set(staged, JSON.stringify(record));
      return record;
    } catch (error) {
      await fs.rm(staged, {recursive: true, force: true});
      throw error;
    }
  }

  async publish(record) {
    await this.#validateState();
    if (this.#stages.get(record.directory) !== JSON.stringify(record))
      {throw new Error('Unknown stage');}
    await this.checkPendingRelease(record.releaseId);
    await directory(record.directory);
    const result = await probeRelease(record);
    if (
      result.runtime.pluginVersion !== record.pluginVersion ||
      result.runtime.sourceCommit !== record.sourceCommit
    )
      {throw new Error('Probe and staged identity disagree');}
    if ((await contentHash(record.directory)) !== record.contentHash)
      {throw new Error('Stage changed during probe');}
    await this.#validateState();
    await this.#recoverPublications();
    const current = await this.#readCurrent();
    for (const name of await fs.readdir(path.join(this.stateDir, '.records'))) {
      if (!name.endsWith('.json')) {throw new Error('Unexpected release record');}
      const releaseId = name.slice(0, -5);
      const previous = releaseId === current?.releaseId
        ? current
        : await this.#executable(releaseId);
      if (
        previous.pluginVersion === record.pluginVersion &&
        previous.contentHash !== record.contentHash
      )
        {throw new Error('Version already published with different content');}
    }
    const final = {
      ...record,
      directory: path.join(this.stateDir, 'releases', record.releaseId),
    };
    if (await stat(final.directory)) {
      const existing = await this.#executable(record.releaseId);
      await this.discardStage(record);
      return existing;
    }
    if (
      await stat(
        path.join(this.stateDir, '.records', `${record.releaseId}.json`),
      )
    )
      {throw new Error('Unexpected release record');}
    const identity = await fs.lstat(record.directory);
    const intent = {
      format: 'chrome-devtools-publication',
      version: 1,
      releaseId: record.releaseId,
      pluginVersion: record.pluginVersion,
      sourceCommit: record.sourceCommit,
      contentHash: record.contentHash,
      stage: path.basename(record.directory),
      dev: identity.dev,
      ino: identity.ino,
    };
    await this.#writePublicationJson(
      path.join(this.stateDir, '.publications', `${record.releaseId}.json`),
      intent,
    );
    await this.#completePublication(intent);
    this.#stages.delete(record.directory);
    return final;
  }

  async #writePublicationJson(file, value) {
    const temporary = path.join(
      this.stateDir, '.publications', `.${randomUUID()}.tmp`,
    );
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(value) + '\n');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.link(temporary, file);
      await syncDirectory(path.dirname(file));
    } finally {
      await fs.rm(temporary, {force: true});
      await syncDirectory(path.dirname(temporary));
    }
  }

  async #publication(releaseId) {
    if (!safeId.test(releaseId)) {throw new Error('Invalid publication ID');}
    const file = path.join(
      this.stateDir, '.publications', `${releaseId}.json`,
    );
    await privateFile(file);
    await publicationSibling(this.stateDir, file, await fs.lstat(file));
    const intent = JSON.parse(await fs.readFile(file, 'utf8'));
    if (
      Object.keys(intent).sort().join(',') !==
        'contentHash,dev,format,ino,pluginVersion,releaseId,sourceCommit,stage,version' ||
      intent.format !== 'chrome-devtools-publication' ||
      intent.version !== 1 ||
      intent.releaseId !== releaseId ||
      !safeId.test(intent.pluginVersion) ||
      !/^[a-f0-9]{64}$/.test(intent.contentHash) ||
      releaseId !== `${intent.pluginVersion}-${intent.contentHash}` ||
      !/^[a-f0-9]{40}$/.test(intent.sourceCommit) ||
      !uuid.test(intent.stage) ||
      !Number.isSafeInteger(intent.dev) || intent.dev < 0 ||
      !Number.isSafeInteger(intent.ino) || intent.ino <= 0
    )
      {throw new Error('Invalid publication intent');}
    return intent;
  }

  async #completePublication(intent) {
    const stage = path.join(this.stateDir, '.staging', intent.stage);
    const final = path.join(this.stateDir, 'releases', intent.releaseId);
    const recordFile = path.join(
      this.stateDir, '.records', `${intent.releaseId}.json`,
    );
    const verify = async root => {
      const info = await stat(root);
      if (
        !info?.isDirectory() || info.isSymbolicLink() ||
        info.dev !== intent.dev || info.ino !== intent.ino
      )
        {throw new Error('Publication directory identity changed');}
      const plugin = await inspectPlugin(root);
      if (
        plugin.contentHash !== intent.contentHash ||
        plugin.version !== intent.pluginVersion ||
        (await sourceCommit(root)) !== intent.sourceCommit
      )
        {throw new Error('Publication content changed');}
    };
    if (!(await stat(final))) {
      await verify(stage);
      // Писатели держат update.lock; существующее назначение нельзя заменять.
      if ((await stat(recordFile)) || (await stat(final)))
        {throw new Error('Publication destination exists');}
      await fs.rename(stage, final);
      await syncDirectory(path.join(this.stateDir, 'releases'));
      await syncDirectory(path.join(this.stateDir, '.staging'));
    } else if (await stat(stage)) {
      throw new Error('Publication destination exists');
    }
    await verify(final);
    const record = {
      releaseId: intent.releaseId,
      pluginVersion: intent.pluginVersion,
      sourceCommit: intent.sourceCommit,
      contentHash: intent.contentHash,
      directory: final,
    };
    if (!(await stat(recordFile))) {
      try {
        await this.#writePublicationJson(recordFile, record);
      } catch (error) {
        if (error.code !== 'EEXIST') {throw error;}
      }
    }
    if (
      JSON.stringify(await this.#executable(intent.releaseId)) !==
      JSON.stringify(record)
    )
      {throw new Error('Publication record conflict');}
    for (const file of [recordFile, path.join(this.stateDir, '.publications', `${intent.releaseId}.json`)]) {
      const info = await fs.lstat(file);
      const sibling = await publicationSibling(this.stateDir, file, info);
      if (sibling) {
        if (!unchanged(info, await fs.lstat(file)) || !sameNode(info, await fs.lstat(sibling))) {
          throw new Error('Publication metadata changed before completion');
        }
        await fs.unlink(sibling);
        await syncDirectory(path.dirname(sibling));
      }
    }
  }

  async checkPendingRelease(releaseId) {
    if (!(await this.#validateState())) {return {versions: [], pending: false};}
    const current = await this.#readCurrent();
    const known = new Set();
    const versions = [];
    for (const name of await fs.readdir(path.join(this.stateDir, '.records'))) {
      if (!name.endsWith('.json')) {throw new Error('Unexpected release record');}
      const id = name.slice(0, -5);
      const record = id === current?.releaseId ? current : await this.#executable(id);
      if (!current && record.releaseId !== releaseId) {throw new Error('Missing current release');}
      known.add(record.releaseId);
      versions.push(record.pluginVersion);
    }
    const root = path.join(this.stateDir, '.publications');
    let pending = false;
    for (const name of await fs.readdir(root)) {
      if (name.startsWith('.') && name.endsWith('.tmp') && uuid.test(name.slice(1, -4))) {
        await privateFile(path.join(root, name));
        continue;
      }
      if (!name.endsWith('.json') || (await this.#publication(name.slice(0, -5))).releaseId !== releaseId) {
        throw new Error('Another release publication is unfinished');
      }
      pending = true;
    }
    if (known.has(releaseId) && current?.releaseId !== releaseId && !pending) {
      throw new Error('Retained release is not an update candidate');
    }
    if (pending) {known.add(releaseId);}
    for (const name of await fs.readdir(path.join(this.stateDir, 'releases'))) {
      if (!known.has(name)) {throw new Error('Unpaired release directory');}
    }
    return {versions, pending};
  }

  async #recoverPublications() {
    const root = path.join(this.stateDir, '.publications');
    for (const name of await fs.readdir(root)) {
      if (
        name.startsWith('.') && name.endsWith('.tmp') &&
        uuid.test(name.slice(1, -4))
      ) {
        await privateFile(path.join(root, name));
        continue;
      }
      if (!name.endsWith('.json'))
        {throw new Error('Unexpected publication metadata');}
      await this.#completePublication(await this.#publication(name.slice(0, -5)));
    }
  }

  async activate(record, expectedReleaseId) {
    await this.#validateState();
    const verified = await this.#executable(record.releaseId);
    if (verified.contentHash !== record.contentHash) {throw new Error('Invalid activation record');}
    const intentFile = path.join(this.stateDir, '.publications', `${record.releaseId}.json`);
    const intent = await stat(intentFile) ? await this.#publication(record.releaseId) : null;
    if (intent) {
      const info = await fs.lstat(verified.directory);
      if (intent.dev !== info.dev || intent.ino !== info.ino ||
          intent.contentHash !== verified.contentHash || intent.pluginVersion !== verified.pluginVersion ||
          intent.sourceCommit !== verified.sourceCommit) {throw new Error('Publication identity changed before activation');}
    }
    const current = await this.#readCurrent();
    if ((current?.releaseId ?? null) !== (expectedReleaseId ?? null)) {throw new Error('Current release changed');}
    if (current?.releaseId !== record.releaseId) {
      if (!intent) {throw new Error('Retained release cannot be activated');}
      const temporary = path.join(this.stateDir, `.current-${randomUUID()}`);
      await fs.symlink(`releases/${record.releaseId}`, temporary);
      try {
        await this.#validateState();
        if ((await this.#readCurrent())?.releaseId !== (expectedReleaseId ?? undefined)) {throw new Error('Current release changed');}
        await fs.rename(temporary, path.join(this.stateDir, 'current'));
        await syncDirectory(this.stateDir);
      } finally {
        await fs.rm(temporary, {force: true});
      }
    }
    if (intent) {
      await fs.unlink(intentFile);
      await syncDirectory(path.dirname(intentFile));
    }
  }

  /** Под update.lock сохраняет обе стороны перехода и откладывает занятые выпуски. */
  async prune(currentId, previousId) {
    if (
      typeof currentId !== 'string' || typeof previousId !== 'string' ||
      !safeId.test(currentId) || !safeId.test(previousId) ||
      currentId === previousId || !(await this.#validateState())
    )
      {throw new Error('Invalid retention pair');}
    const root = await fs.realpath(this.stateDir);
    await checkPrivateState(root);
    const releases = path.join(root, 'releases');
    const records = path.join(root, '.records');
    const staging = path.join(root, '.staging');
    const publications = path.join(root, '.publications');
    const lockFile = path.join(root, 'update.lock');
    const currentFile = path.join(root, 'current');
    await privateFile(lockFile);
    const lockInfo = await fs.lstat(lockFile);
    const lock = JSON.parse(await fs.readFile(lockFile, 'utf8'));
    if (lockInfo.nlink !== 1 || lock.schemaVersion !== 1 || lock.pid !== process.pid)
      {throw new Error('Retention requires the held update lock');}
    const markerFile = path.join(root, '.release-store.json');
    const markerInfo = await fs.lstat(markerFile);
    const currentInfo = await stat(currentFile);
    if (
      markerInfo.nlink !== 1 || !currentInfo?.isSymbolicLink() ||
      (process.getuid && currentInfo.uid !== process.getuid()) ||
      (await fs.readlink(currentFile)) !== `releases/${currentId}`
    )
      {throw new Error('Current release changed');}
    const parents = await Promise.all(
      [root, releases, records, staging, publications].map(async file => {
        await directory(file);
        const info = await fs.lstat(file);
        if (info.mode & 0o077 || (process.getuid && info.uid !== process.getuid()))
          {throw new Error('Unsafe retention directory');}
        return {file, info};
      }),
    );
    const ready = async () => {
      if (
        (await fs.readdir(root)).some(name => name.startsWith('.current-')) ||
        (await fs.readdir(publications)).length
      )
        {throw new Error('Release publication or switch is unfinished');}
    };
    await ready();
    const pairs = [];
    const versions = new Set();
    for (const name of (await fs.readdir(records)).sort()) {
      if (!name.endsWith('.json')) {throw new Error('Unexpected release record');}
      const id = name.slice(0, -5);
      if (!safeId.test(id)) {throw new Error('Invalid release ID');}
      const file = path.join(records, name);
      const release = path.join(releases, id);
      const recordInfo = await stat(file);
      const releaseInfo = await stat(release);
      const record = await this.#executable(id);
      if (versions.has(record.pluginVersion))
        {throw new Error('Version already published with different content');}
      versions.add(record.pluginVersion);
      const stored = JSON.parse(await fs.readFile(file, 'utf8'));
      if (
        stored.directory !== release &&
        stored.directory !== path.join(this.stateDir, 'releases', id)
      )
        {throw new Error('Release directory does not match its record');}
      pairs.push({id, file, release, recordInfo, releaseInfo, record});
    }
    if (
      !isDeepStrictEqual((await fs.readdir(releases)).sort(), pairs.map(pair => pair.id).sort())
    )
      {throw new Error('Unpaired release directory');}
    const protectedPairs = pairs.filter(pair => [currentId, previousId].includes(pair.id));
    if (protectedPairs.length !== 2) {throw new Error('Missing retention pair');}
    const verifyPair = async pair => {
      if (
        !unchanged(pair.recordInfo, await stat(pair.file)) ||
        !unchanged(pair.releaseInfo, await stat(pair.release))
      )
        {throw new Error('Retention pair identity changed');}
    };
    const guard = async () => {
      await checkPrivateState(root);
      if (
        (await fs.realpath(this.stateDir)) !== root ||
        !unchanged(markerInfo, await stat(markerFile)) ||
        !unchanged(lockInfo, await stat(lockFile)) ||
        !sameNode(currentInfo, await stat(currentFile)) ||
        (await fs.readlink(currentFile)) !== `releases/${currentId}`
      )
        {throw new Error('Retention ownership changed');}
      for (const parent of parents)
        {if (!sameNode(parent.info, await stat(parent.file)))
          {throw new Error('Retention directory changed');}}
      await ready();
      for (const pair of protectedPairs) {await verifyPair(pair);}
    };
    await guard();
    for (const pair of pairs) {await verifyPair(pair);}
    const candidates = pairs.filter(pair => ![currentId, previousId].includes(pair.id));
    if (!candidates.length) {return [];}
    const catalogs = await releaseCatalogs(root);
    const commands = await runningCommands();
    // process.title может скрыть путь к файлам, которые MCP ещё загрузит.
    for (const [command] of commands.matchAll(
      /^[ \t]*\d+[ \t]+chrome-devtools-mcp(?:[ \t].*)?$/gm,
    )) {
      if (!pairs.some(pair => mentionsPath(command, pair.release + path.sep, true)))
        {return candidates.map(pair => pair.id);}
    }
    if (
      [path.join(root, 'run.sh'), path.join(this.stateDir, 'run.sh')]
        .some(file => mentionsPath(commands, file))
    )
      {return candidates.map(pair => pair.id);}
    const deferred = [];
    // Писатели кооперируются через update.lock; карантин создаётся пустым эксклюзивно.
    await guard();
    for (const pair of pairs) {await verifyPair(pair);}
    for (const pair of candidates) {
      if (mentionsPath(commands, pair.release + path.sep, true)) {
        deferred.push(pair.id);
        continue;
      }
      await guard();
      await verifyPair(pair);
      const quarantine = path.join(staging, `retire-${randomUUID()}`);
      await fs.mkdir(quarantine, {mode: 0o700});
      await directory(quarantine);
      const quarantineInfo = await fs.lstat(quarantine);
      if (
        quarantineInfo.mode & 0o077 ||
        (process.getuid && quarantineInfo.uid !== process.getuid())
      )
        {throw new Error('Unsafe retirement directory');}
      await syncDirectory(staging);
      const detachedRecord = path.join(quarantine, 'record.json');
      const detachedRelease = path.join(quarantine, 'release');
      if ((await stat(detachedRecord)) || (await stat(detachedRelease)))
        {throw new Error('Retirement destination exists');}
      await guard();
      await verifyPair(pair);
      if (!sameNode(quarantineInfo, await stat(quarantine)))
        {throw new Error('Retirement directory changed');}
      await fs.rename(pair.file, detachedRecord);
      await syncDirectory(records);
      await syncDirectory(quarantine);
      try {
        await guard();
        if (
          !unchanged(pair.releaseInfo, await stat(pair.release)) ||
          !sameNode(quarantineInfo, await stat(quarantine)) ||
          !sameNode(pair.recordInfo, await stat(detachedRecord)) ||
          (await stat(detachedRelease))
        )
          {throw new Error('Retirement source changed');}
        await fs.rename(pair.release, detachedRelease);
      } catch (error) {
        try {
          if (unchanged(pair.releaseInfo, await stat(pair.release))) {
            await guard();
            if (
              !sameNode(quarantineInfo, await stat(quarantine)) ||
              !sameNode(pair.recordInfo, await stat(detachedRecord))
            )
              {throw new Error('Retirement rollback source changed');}
            // link не перезаписывает запись, появившуюся после отделения.
            await fs.link(detachedRecord, pair.file);
            await syncDirectory(records);
            await fs.unlink(detachedRecord);
            await syncDirectory(quarantine);
          }
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], 'Retirement rollback failed');
        }
        throw error;
      }
      await syncDirectory(releases);
      await syncDirectory(quarantine);
      await guard();
      if (
        !sameNode(quarantineInfo, await stat(quarantine)) ||
        !sameNode(pair.releaseInfo, await stat(detachedRelease)) ||
        !sameNode(pair.recordInfo, await stat(detachedRecord))
      )
        {throw new Error('Detached retirement pair changed');}
      await fs.rm(detachedRelease, {recursive: true});
      await syncDirectory(quarantine);
      await fs.unlink(detachedRecord);
      await syncDirectory(quarantine);
      await fs.rmdir(quarantine);
      await syncDirectory(staging);
      // Индексы не входят в immutable record и удаляются лишь после самого выпуска.
      for (const catalog of catalogs) {
        if (catalog.releaseId !== pair.id) {continue;}
        await guard();
        const current = await readCatalogFile(catalog.file);
        if (!unchanged(catalog.info, current.info) || catalog.bytes !== current.bytes)
          {throw new Error('OMP catalog changed before retirement');}
        await fs.unlink(catalog.file);
        await syncDirectory(root);
      }
    }
    return deferred;
  }

  async ensureLauncher() {
    await this.ensureState();
    const target = path.join(this.stateDir, 'run.sh');
    const template = await fs.readFile(fileURLToPath(launcherTemplate));
    const checkTarget = async () => Boolean(await readManagedLauncher(target, template));
    if (await checkTarget()) {return false;}
    const temporary = path.join(this.stateDir, `.launcher-${randomUUID()}`);
    try {
      const handle = await fs.open(temporary, 'wx', 0o700);
      let identity;
      try {
        await handle.writeFile(template);
        await handle.sync();
        identity = await handle.stat();
      } finally {
        await handle.close();
      }
      if (await checkTarget()) {return false;}
      await this.#validateState();
      const current = await fs.lstat(temporary);
      if (
        current.ino !== identity.ino ||
        current.dev !== identity.dev ||
        !(await fs.readFile(temporary)).equals(template)
      )
        {throw new Error('Temporary launcher changed');}
      try {
        await fs.link(temporary, target);
      } catch (error) {
        if (error.code !== 'EEXIST') {throw error;}
        if (await checkTarget()) {return false;}
        throw new Error('Launcher changed during publication');
      }
      return true;
    } finally {
      await fs.rm(temporary, {force: true});
      const directory = await fs.open(this.stateDir, 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  }

  async discardStage(record) {
    await this.#validateState();
    if (this.#stages.get(record.directory) !== JSON.stringify(record))
      {throw new Error('Unknown stage');}
    if (
      await stat(path.join(
        this.stateDir, '.publications', `${record.releaseId}.json`,
      ))
    ) {
      // Намерение владеет только своей исходной копией, не повторным stage того же кандидата.
      const intent = await this.#publication(record.releaseId);
      if (intent.stage === path.basename(record.directory)) {
        this.#stages.delete(record.directory);
        return;
      }
    }
    await directory(record.directory);
    await fs.rm(record.directory, {recursive: true});
    this.#stages.delete(record.directory);
  }
}
