/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  readMCPConfigFile,
  setServerDisabled,
} from '@oh-my-pi/pi-coding-agent/mcp';
import {
  getMCPConfigPath,
  getPluginsLockfile,
  getPluginsNodeModules,
} from '@oh-my-pi/pi-utils';
import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';

import {probeStdio, verifyRuntime} from '../marketplace/lib/probe.mjs';
import {
  ReleaseStore,
  inspectPlugin,
} from '../marketplace/lib/release-store.mjs';
import {
  acquireUpdateLock,
  checkPrivateState,
} from '../marketplace/lib/transaction.mjs';

import {readCatalog, publicTools, writeCatalog} from './catalog.mjs';
import {parseLaunchOptions} from './launch-options.mjs';
import {
  actorOptions,
  managedPaths,
  readManagedProfile,
  validateLaunchOptions,
} from './session-pool.mjs';

const packageName = '@yarikmix/omp-agent-browser';
const codes = new Set([
  'OMP_BROWSER_ARGUMENTS_INVALID',
  'OMP_BROWSER_PROFILE_UNSUPPORTED',
  'OMP_BROWSER_PLUGIN_CONFLICT',
  'OMP_BROWSER_UPDATE_PENDING',
  'OMP_BROWSER_INSTALL_FAILED',
]);
const refuse = (code = 'OMP_BROWSER_INSTALL_FAILED') => {
  throw Object.assign(new Error(code), {code});
};
const object = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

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

async function nativeFile(file, privateProfile = false) {
  const info = await stat(file);
  if (!info) {
    return null;
  }
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    (privateProfile && (info.mode & 0o077 || info.nlink !== 1)) ||
    (process.getuid && info.uid !== process.getuid())
  ) {
    refuse();
  }
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (opened.ino !== info.ino || opened.dev !== info.dev) {
      refuse();
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

async function hostAssets(root, version, retained = false) {
  const directory = path.join(root, 'omp');
  const info = await stat(directory);
  if (!info?.isDirectory() || info.isSymbolicLink()) {
    refuse();
  }
  // Состав и stamp уже проверены inspectPlugin либо retained record/hash.
  const manifest = JSON.parse(
    await fs.readFile(path.join(directory, 'package.json'), 'utf8'),
  );
  if (
    manifest.version !== version ||
    !isDeepStrictEqual(manifest.omp, {extensions: ['./extension.mjs']})
  ) {
    refuse();
  }
  let helper = path.join(
    root,
    'server/out/Default/gen/src/ownership/session-state.mjs',
  );
  let helperInfo = await stat(helper);
  if (!helperInfo && retained) {
    // Старый путь допустим только внутри повторно проверенного immutable release.
    helper = path.join(
      root,
      'server/out/Default/gen/skills/agent-browser/scripts/session-state.mjs',
    );
    helperInfo = await stat(helper);
  }
  if (
    !helperInfo?.isFile() ||
    helperInfo.isSymbolicLink() ||
    (await fs.realpath(helper)) !== helper
  ) {
    refuse();
  }
  if (!retained) {
    for (const name of ['startup', 'cdp', 'recovery', 'system']) {
      const module = path.join(
        root,
        `server/out/Default/gen/src/agentChrome/${name}.mjs`,
      );
      const info = await stat(module);
      if (
        !info?.isFile() ||
        info.isSymbolicLink() ||
        (await fs.realpath(module)) !== module
      ) {
        refuse();
      }
    }
  }
  return manifest;
}

function terminalJournal(journal, stateDir, id) {
  const keys = (value, names) =>
    object(value) &&
    Object.keys(value).sort().join(',') === names.sort().join(',');
  const safePath = value =>
    typeof value === 'string' &&
    path.isAbsolute(value) &&
    path.normalize(value) === value &&
    !/[\x00-\x1f\x7f]/.test(value);
  const hash = value =>
    typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const release = value =>
    value === null ||
    (typeof value === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9._-]*-[a-f0-9]{64}$/.test(value));
  const stages = new Set([
    'prepared',
    'migration-intent',
    'migration-ready',
    'marketplace-update-started',
    'marketplace-updated',
    'plugin-update-started',
    'claude-updated',
    'candidate-verified',
    'activation-intent',
    'complete',
    'failed',
    'rollback-intent',
    'rolled-back',
  ]);
  return (
    keys(journal, [
      'schemaVersion',
      'id',
      'stateDir',
      'configPath',
      'codexServer',
      'beforeHash',
      'afterHash',
      'backup',
      'configMode',
      'oldEntrypoint',
      'previousReleaseId',
      'recoveryReleaseId',
      'finalReleaseId',
      'legacyIdentity',
      'intents',
      'claude',
      'rollbackConfig',
      'rollbackTargetId',
      'stage',
      'history',
    ]) &&
    journal.schemaVersion === 1 &&
    journal.id === id &&
    journal.stateDir === stateDir &&
    safePath(stateDir) &&
    safePath(journal.configPath) &&
    typeof journal.codexServer === 'string' &&
    Boolean(journal.codexServer) &&
    !/[\x00-\x1f\x7f]/.test(journal.codexServer) &&
    hash(journal.beforeHash) &&
    hash(journal.afterHash) &&
    journal.backup === 'config.before' &&
    Number.isInteger(journal.configMode) &&
    journal.configMode >= 0 &&
    journal.configMode <= 0o777 &&
    safePath(journal.oldEntrypoint) &&
    ['complete', 'rolled-back'].includes(journal.stage) &&
    Array.isArray(journal.history) &&
    journal.history.length > 0 &&
    journal.history.length <= 64 &&
    journal.history.every(stage => stages.has(stage)) &&
    journal.history.at(-1) === journal.stage &&
    [
      'previousReleaseId',
      'recoveryReleaseId',
      'finalReleaseId',
      'rollbackTargetId',
    ].every(key => release(journal[key])) &&
    keys(journal.intents, [
      'migration',
      'activation',
      'launcherCreated',
      'rollback',
    ]) &&
    Object.values(journal.intents).every(value => typeof value === 'boolean') &&
    keys(journal.claude, ['marketplace', 'plugin']) &&
    Object.values(journal.claude).every(value =>
      ['not-started', 'started', 'complete'].includes(value),
    ) &&
    [null, 'original', 'stable'].includes(journal.rollbackConfig) &&
    (journal.legacyIdentity === null ||
      (keys(journal.legacyIdentity, [
        'directory',
        'dev',
        'ino',
        'contentHash',
      ]) &&
        safePath(journal.legacyIdentity.directory) &&
        Number.isSafeInteger(journal.legacyIdentity.dev) &&
        Number.isSafeInteger(journal.legacyIdentity.ino) &&
        hash(journal.legacyIdentity.contentHash))) &&
    (!journal.intents.migration ||
      Boolean(journal.recoveryReleaseId && journal.legacyIdentity)) &&
    (!journal.intents.activation || Boolean(journal.finalReleaseId)) &&
    (!journal.intents.rollback ||
      Boolean(journal.rollbackConfig && journal.rollbackTargetId))
  );
}

async function pendingTransactions(stateDir) {
  const root = path.join(stateDir, 'transactions');
  if (!(await stat(root))) {
    return;
  }
  for (const id of await fs.readdir(root)) {
    if (
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
        id,
      )
    ) {
      refuse('OMP_BROWSER_UPDATE_PENDING');
    }
    const directory = path.join(root, id);
    const info = await fs.lstat(directory);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      info.mode & 0o077 ||
      (process.getuid && info.uid !== process.getuid())
    ) {
      refuse('OMP_BROWSER_UPDATE_PENDING');
    }
    const file = path.join(directory, 'journal.json');
    const journalInfo = await fs.lstat(file);
    if (
      !journalInfo.isFile() ||
      journalInfo.nlink !== 1 ||
      journalInfo.isSymbolicLink() ||
      journalInfo.mode & 0o077 ||
      (process.getuid &&
        (info.uid !== process.getuid() || journalInfo.uid !== process.getuid()))
    ) {
      refuse('OMP_BROWSER_UPDATE_PENDING');
    }
    let bytes;
    const handle = await fs.open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const opened = await handle.stat();
      if (opened.ino !== journalInfo.ino || opened.dev !== journalInfo.dev) {
        refuse('OMP_BROWSER_UPDATE_PENDING');
      }
      bytes = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
    let journal;
    try {
      journal = JSON.parse(bytes);
    } catch {
      refuse('OMP_BROWSER_UPDATE_PENDING');
    }
    if (
      JSON.stringify(journal) + '\n' !== bytes ||
      !terminalJournal(journal, stateDir, id)
    ) {
      refuse('OMP_BROWSER_UPDATE_PENDING');
    }
    // Проверяем только журнал; прежние клиентские конфиги и backup не открываем.
  }
}

async function routeProfile(route, candidate, files, current) {
  if (
    !object(route) ||
    Object.keys(route).some(
      key =>
        !['type', 'command', 'args', 'env', 'enabled', 'timeout'].includes(key),
    ) ||
    (route.type !== undefined && route.type !== 'stdio') ||
    route.command !== 'sh' ||
    !Array.isArray(route.args) ||
    !path.isAbsolute(route.args[0] ?? '')
  ) {
    refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
  }
  const origin = route.args[0];
  if (origin === files.launcher) {
    if (
      !current ||
      !(await nativeFile(origin))?.equals(
        await fs.readFile(
          new URL('../marketplace/stable-run.sh', import.meta.url),
        ),
      )
    ) {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
  } else if (origin === path.join(candidate.directory, 'bin/run.sh')) {
    if (
      !(await nativeFile(origin))?.equals(
        await fs.readFile(
          new URL('../plugins/chrome-devtools/bin/run.sh', import.meta.url),
        ),
      )
    ) {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
  } else {
    refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
  }
  for (const value of Object.values(route.env ?? {})) {
    if (typeof value !== 'string' || /\$\{|\$[A-Za-z_]|^!/.test(value)) {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
  }
  try {
    return validateLaunchOptions(
      route.args.slice(1),
      route.env ?? {},
      route.timeout,
    );
  } catch {
    refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
  }
}

async function pluginState(target, storedProfile) {
  const link = path.join(getPluginsNodeModules(), packageName);
  const info = await stat(link);
  if (
    info &&
    (!info.isSymbolicLink() || (await fs.readlink(link)) !== target)
  ) {
    refuse('OMP_BROWSER_PLUGIN_CONFLICT');
  }
  const bytes = await nativeFile(getPluginsLockfile());
  const config = bytes ? JSON.parse(bytes) : {};
  const registration = config.plugins?.[packageName];
  if (registration && !info && !storedProfile) {
    refuse('OMP_BROWSER_PLUGIN_CONFLICT');
  }
  return {link, linked: Boolean(info), registration};
}

async function preflight(options, store, files) {
  const current = await store.readCurrent();
  const directory = await fs.realpath(options.pluginDir);
  let retained;
  if (await stat(files.stateDir)) {
    const releases = await fs.realpath(path.join(files.stateDir, 'releases'));
    if (path.dirname(directory) === releases) {
      retained = await store.readRelease(path.basename(directory));
    }
  }
  const candidate = retained
    ? {
        directory,
        version: retained.pluginVersion,
        contentHash: retained.contentHash,
      }
    : await inspectPlugin(options.pluginDir);
  const releaseId = `${candidate.version}-${candidate.contentHash}`;
  const manifest = await hostAssets(
    candidate.directory,
    candidate.version,
    retained?.kind === 'release',
  );
  if (await stat(files.stateDir)) {
    await checkPrivateState(files.stateDir);
  }
  await pendingTransactions(files.stateDir);
  const configPath = getMCPConfigPath('user');
  const configBytes = await nativeFile(configPath);
  const config = await readMCPConfigFile(configPath);
  const profileInfo = await stat(files.profile);
  let storedProfile;
  if (profileInfo) {
    const stored = await readManagedProfile();
    storedProfile = {
      args: stored.args.slice(1),
      env: stored.env,
      ...(stored.timeout === undefined ? {} : {timeout: stored.timeout}),
    };
  }
  const nativeRoute = config.mcpServers?.['chrome-devtools'];
  let profile = nativeRoute
    ? await routeProfile(nativeRoute, candidate, files, current)
    : undefined;
  if (options.profile) {
    const bytes = await nativeFile(options.profile, true);
    if (!bytes) {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
    const explicitConfig = await readMCPConfigFile(options.profile);
    const explicit = await routeProfile(
      explicitConfig.mcpServers?.['chrome-devtools'],
      candidate,
      files,
      current,
    );
    if (profile && !isDeepStrictEqual(profile, explicit)) {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
    profile ??= explicit;
  }
  profile ??= config.disabledServers?.includes('chrome-devtools')
    ? storedProfile
    : undefined;
  if (!profile) {
    refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
  }
  const webMcp = '--categoryExperimentalWebmcp';
  const enabled = `${webMcp}=true`;
  const withWebMcp = {...profile, args: [enabled, ...profile.args]};
  // Отключённый generic route может содержать профиль до явного включения WebMCP.
  if (
    !options.profile &&
    config.disabledServers?.includes('chrome-devtools') &&
    isDeepStrictEqual(storedProfile, withWebMcp)
  ) {
    profile = storedProfile;
  }
  const {effective} = parseLaunchOptions(
    profile.args,
    profile.env,
    profile.timeout,
  );
  const explicitWebMcp = effective.has('categoryExperimentalWebmcp');
  if (explicitWebMcp && manifest.webMcpProfile !== true) {
    refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
  }
  if (options.enableWebMcp) {
    // Не перекрываем явный запрет из argv или CDM_EXTRA_ARGS.
    if (
      manifest.webMcpProfile !== true ||
      effective.get('categoryExperimentalWebmcp') === false
    ) {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
    if (!explicitWebMcp) {
      profile = withWebMcp;
    }
  }
  const target = path.join(files.stateDir, 'current/omp');
  const plugin = await pluginState(target, storedProfile);
  let catalog;
  try {
    catalog = await readCatalog(files, releaseId, profile);
  } catch (error) {
    if (error.code !== 'BROWSER_CATALOG_INVALID') {
      throw error;
    }
  }
  return {
    catalog,
    candidate,
    current,
    retained,
    configPath,
    configBytes,
    genericDisabled: config.disabledServers?.includes('chrome-devtools'),
    nativeRoute,
    profile,
    storedProfile,
    target,
    plugin,
    unchanged:
      current?.contentHash === candidate.contentHash &&
      isDeepStrictEqual(storedProfile, profile) &&
      config.disabledServers?.includes('chrome-devtools') &&
      plugin.linked &&
      plugin.registration?.enabled === true &&
      plugin.registration.version === candidate.version,
  };
}

async function publishProfile(file, profile) {
  const bytes =
    JSON.stringify({
      format: 'omp-agent-browser-profile',
      version: 1,
      ...profile,
    }) + '\n';
  if ((await nativeFile(file))?.toString() === bytes) {
    return;
  }
  const temporary = path.join(
    path.dirname(file),
    `.omp-profile-${randomUUID()}`,
  );
  try {
    const handle = await fs.open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(temporary, file);
    const directory = await fs.open(path.dirname(file), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await fs.rm(temporary, {force: true});
  }
}

async function nativeLink(target) {
  const child = Bun.spawn(['omp', 'plugin', 'link', target], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [, , status] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
    child.exited,
  ]);
  if (status !== 0) {
    refuse();
  }
}

export async function installOmpBrowser(options, dependencies = {}) {
  let lock;
  let stage;
  let store;
  try {
    if (
      !object(options) ||
      Object.keys(options).some(
        key => !['pluginDir', 'profile', 'apply', 'enableWebMcp'].includes(key),
      ) ||
      !path.isAbsolute(options.pluginDir ?? '') ||
      (options.profile !== undefined && !path.isAbsolute(options.profile)) ||
      (options.enableWebMcp !== undefined &&
        typeof options.enableWebMcp !== 'boolean') ||
      (options.apply !== undefined && typeof options.apply !== 'boolean')
    ) {
      refuse('OMP_BROWSER_ARGUMENTS_INVALID');
    }
    const files = managedPaths();
    store = new ReleaseStore(files.stateDir);
    let plan = await preflight(options, store, files);
    const result = status => ({
      status,
      pluginVersion: plan.candidate.version,
      target: plan.target,
    });
    if (!options.apply) {
      return result('planned');
    }
    await store.ensureState();
    lock = await acquireUpdateLock(files.stateDir);
    plan = await preflight(options, store, files);
    if (plan.unchanged && plan.catalog) {
      return result('unchanged');
    }
    let release = plan.current;
    if (!release || release.contentHash !== plan.candidate.contentHash) {
      if (plan.retained) {
        release = plan.retained;
      } else {
        stage = await store.stage(plan.candidate.directory, 'release');
        release = await store.publish(stage);
        stage = undefined;
      }
    }
    // Запускаем только повторно проверенный immutable release, не исходный candidate.
    release = await store.readRelease(release.releaseId);
    const {config} = actorOptions({
      command: 'sh',
      args: [path.join(release.directory, 'bin/run.sh'), ...plan.profile.args],
      env: plan.profile.env,
      ...(plan.profile.timeout === undefined
        ? {}
        : {timeout: plan.profile.timeout}),
    });
    const probe = await probeStdio(
      release.directory,
      config.args.slice(1),
      Math.min(plan.profile.timeout ?? 30000, 30000),
      {env: config.env},
    );
    const upstream = JSON.parse(
      await fs.readFile(
        path.join(release.directory, 'server/package.json'),
        'utf8',
      ),
    ).version;
    verifyRuntime(probe, release.pluginVersion, upstream, release.sourceCommit);
    const tools = publicTools(probe.tools);
    await store.readRelease(release.releaseId);
    await writeCatalog(files, release.releaseId, plan.profile, tools);
    if (release.releaseId !== plan.current?.releaseId) {
      await store.activate(release, plan.current?.releaseId ?? null);
    }
    await store.ensureLauncher();
    if (!isDeepStrictEqual(plan.storedProfile, plan.profile)) {
      await publishProfile(files.profile, plan.profile);
    }
    const currentConfig = await nativeFile(plan.configPath);
    if (!isDeepStrictEqual(currentConfig, plan.configBytes)) {
      refuse();
    }
    if (!plan.genericDisabled) {
      await setServerDisabled(plan.configPath, 'chrome-devtools', true);
    }
    const disabled = await readMCPConfigFile(plan.configPath);
    if (
      !disabled.disabledServers?.includes('chrome-devtools') ||
      !isDeepStrictEqual(
        disabled.mcpServers?.['chrome-devtools'],
        plan.nativeRoute,
      )
    ) {
      refuse();
    }
    await pluginState(plan.target, plan.profile);
    await (dependencies.link ?? nativeLink)(plan.target);
    const linked = await pluginState(plan.target, plan.profile);
    if (
      !linked.linked ||
      linked.registration?.enabled !== true ||
      linked.registration.version !== plan.candidate.version
    ) {
      refuse();
    }
    if (plan.current && release.releaseId !== plan.current.releaseId) {
      try {
        const deferred = await store.prune(
          release.releaseId,
          plan.current.releaseId,
        );
        if (deferred.length) {
          process.stderr.write('OMP_BROWSER_CLEANUP_BUSY\n');
        }
      } catch {
        // Сбой уборки не отменяет подтверждённую установку и не раскрывает argv.
        process.stderr.write('OMP_BROWSER_CLEANUP_DEFERRED\n');
      }
    }
    return result('installed');
  } catch (error) {
    refuse(codes.has(error?.code) ? error.code : 'OMP_BROWSER_INSTALL_FAILED');
  } finally {
    let cleanupFailed = false;
    try {
      if (stage) {
        await store.discardStage(stage);
      }
    } catch {
      cleanupFailed = true;
    }
    try {
      await lock?.release();
    } catch {
      cleanupFailed = true;
    }
    if (cleanupFailed) {
      refuse();
    }
  }
}

export async function runInstallerCli(argv) {
  if (argv.length === 1 && argv[0] === '--help') {
    process.stdout.write(
      'npm run omp:install -- --plugin-dir <absolute-built-plugin> [--profile <absolute-native-OMP-profile>] [--enable-webmcp] [--apply]\nWithout --apply: no-write, no-process preview. Requires native OMP loader, SessionManager and grants APIs. Restart OMP once after installation.\n',
    );
    return;
  }
  const options = {};
  const seen = new Set();
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (seen.has(flag)) {
      refuse('OMP_BROWSER_ARGUMENTS_INVALID');
    }
    seen.add(flag);
    if (flag === '--apply') {
      options.apply = true;
    } else if (flag === '--enable-webmcp') {
      options.enableWebMcp = true;
    } else if (flag === '--plugin-dir' || flag === '--profile') {
      const value = argv[++index];
      if (!value || !path.isAbsolute(value)) {
        refuse('OMP_BROWSER_ARGUMENTS_INVALID');
      }
      options[flag === '--plugin-dir' ? 'pluginDir' : 'profile'] = value;
    } else {
      refuse('OMP_BROWSER_ARGUMENTS_INVALID');
    }
  }
  process.stdout.write(JSON.stringify(await installOmpBrowser(options)) + '\n');
}
