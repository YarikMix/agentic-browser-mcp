/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getMCPConfigPath,
  getPluginsLockfile,
  getPluginsNodeModules,
} from '@oh-my-pi/pi-utils';
import {randomUUID} from 'node:crypto';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual} from 'node:util';

import {probeStdio, verifyRuntime} from '../marketplace/lib/probe.mjs';
import {
  ReleaseStore,
  inspectPlugin,
} from '../marketplace/lib/release-store.mjs';
import {inspectTabBridgeModules} from '../marketplace/lib/switch-assets.mjs';
import {
  acquireUpdateLock,
  checkPrivateState,
} from '../marketplace/lib/transaction.mjs';
import {
  readTabBridgePayload,
  validateTabBridgeState,
} from '../src/agentChrome/bridge-state.mjs';

import {readCatalog, publicTools, writeCatalog} from './catalog.mjs';
import {
  parseLaunchOptions,
  readGenericConfig,
  readManagedLauncher,
} from './launch-options.mjs';
import {
  actorOptions,
  managedPaths,
  readManagedProfile,
  validateLaunchOptions,
} from './session-pool.mjs';

const packageName = '@yarikmix/omp-agent-browser';
const hasThirdPartyTools = tools =>
  ['list_3p_developer_tools', 'execute_3p_developer_tool'].every(name =>
    tools.some(tool => tool.name === name),
  );
const codes = new Set([
  'OMP_BROWSER_ARGUMENTS_INVALID',
  'OMP_BROWSER_PROFILE_UNSUPPORTED',
  'OMP_BROWSER_PLUGIN_CONFLICT',
  'OMP_BROWSER_GENERIC_ROUTE_CONFLICT',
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
    refuse(privateProfile ? 'OMP_BROWSER_PROFILE_UNSUPPORTED' : undefined);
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

async function routeProfile(route, candidate, files, storedProfile) {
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
  if (origin === files.launcher && storedProfile) {
    if (
      !(await readManagedLauncher(
        origin,
        await fs.readFile(
          new URL('../marketplace/stable-run.sh', import.meta.url),
        ),
      ))
    ) {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
  } else if (
    origin !== path.normalize(origin) ||
    (await fs.realpath(origin)) !==
      path.join(candidate.directory, 'bin/run.sh') ||
    !(await nativeFile(origin))
  ) {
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
  if (
    !object(config) ||
    (config.plugins !== undefined && !object(config.plugins))
  ) {
    refuse('OMP_BROWSER_PLUGIN_CONFLICT');
  }
  const registration = config.plugins?.[packageName];
  if (
    (info && !storedProfile) ||
    (Object.hasOwn(config.plugins ?? {}, packageName) &&
      (!object(registration) ||
        registration.enabled !== true ||
        !storedProfile))
  ) {
    refuse('OMP_BROWSER_PLUGIN_CONFLICT');
  }
  return {link, linked: Boolean(info), registration};
}

async function genericState() {
  try {
    return await readGenericConfig(
      getMCPConfigPath('user', process.cwd()),
      getMCPConfigPath('project', process.cwd()),
    );
  } catch {
    refuse('OMP_BROWSER_GENERIC_ROUTE_CONFLICT');
  }
}

const nodeIdentity = info =>
  info && {
    dev: info.dev,
    ino: info.ino,
    mode: info.mode,
    uid: info.uid,
    nlink: info.nlink,
    size: info.size,
    ctimeMs: info.ctimeMs,
    mtimeMs: info.mtimeMs,
  };

async function bridgeScope(store, release, plan, action) {
  await store.readRelease(release.releaseId);
  await inspectTabBridgeModules(release.directory);
  // Модуль выбирается только из проверенного опубликованного выпуска, не checkout.
  const integrationUrl = pathToFileURL(
    path.join(
      release.directory,
      'server/out/Default/gen/src/TabBridgeUpdate.js',
    ),
  ).href;
  const integration = await import(integrationUrl);
  let completed = false;
  let entered = false;
  let bridge;
  try {
    await integration.withInstalledTabBridgeUpdate(async activation => {
      entered = true;
      if ((await integration.installedTabBridgeOptIn()) !== plan.optedIn) {
        refuse();
      }
      await action(async () => {
        try {
          await activation.prepare();
        } catch {
          bridge = {status: 'blocked', stage: 'payload', code: 'unverified'};
        }
      });
      if (!bridge) {
        try {
          bridge = await activation.sync();
        } catch {
          bridge = {status: 'uncertain', stage: 'cleanup', code: 'failed'};
        }
      }
      completed = true;
    });
    return bridge;
  } catch (error) {
    if (entered && !completed) {
      throw error;
    }
    return {
      status: completed ? 'uncertain' : 'blocked',
      stage: completed ? 'cleanup' : 'lease',
      code: 'failed',
    };
  }
}

async function preflight(options, store, files) {
  const current = await store.readCurrent();
  const candidate = await inspectPlugin(options.pluginDir);
  if (await stat(files.stateDir)) {
    const root = await fs.realpath(files.stateDir);
    if (
      candidate.directory.startsWith(root + path.sep) &&
      (!current ||
        candidate.directory !== (await fs.realpath(current.directory)))
    ) {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
    await checkPrivateState(files.stateDir);
  }
  const releaseId = `${candidate.version}-${candidate.contentHash}`;
  const {versions, pending} = await store.checkPendingRelease(releaseId);
  const manifest = JSON.parse(
    await fs.readFile(
      path.join(candidate.directory, 'omp/package.json'),
      'utf8',
    ),
  );
  const configSources = await genericState();
  const profileBytes = await nativeFile(files.profile, true);
  let storedProfile;
  if (profileBytes) {
    const stored = await readManagedProfile();
    storedProfile = {
      args: stored.args.slice(1),
      env: stored.env,
      ...(stored.timeout === undefined ? {} : {timeout: stored.timeout}),
    };
  }
  if (
    (storedProfile && !current) ||
    (current && !storedProfile && current.contentHash !== candidate.contentHash)
  ) {
    refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
  }
  let profile = storedProfile;
  let sourceBytes;
  if (options.profile) {
    try {
      sourceBytes = await nativeFile(options.profile, true);
      if (!sourceBytes) {
        refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
      }
      const explicit = JSON.parse(sourceBytes);
      profile = await routeProfile(
        explicit?.mcpServers?.['chrome-devtools'],
        candidate,
        files,
        storedProfile,
      );
      if (storedProfile && !isDeepStrictEqual(storedProfile, profile)) {
        refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
      }
    } catch {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
  }
  if (!profile) {
    refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
  }
  const enabled = '--categoryExperimentalWebmcp=true';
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
    if (
      manifest.webMcpProfile !== true ||
      effective.get('categoryExperimentalWebmcp') === false
    ) {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
    if (!explicitWebMcp) {
      profile = {...profile, args: [enabled, ...profile.args]};
    }
  }
  if (options.enableThirdParty) {
    if (effective.get('categoryExperimentalThirdParty') === false) {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
    if (!effective.has('categoryExperimentalThirdParty')) {
      profile = {
        ...profile,
        args: ['--categoryExperimentalThirdParty=true', ...profile.args],
      };
    }
  }
  const stateRoot = (await stat(files.stateDir))
    ? await fs.realpath(files.stateDir)
    : files.stateDir;
  const bridgeRoot = path.join(stateRoot, 'tab-switch');
  await validateTabBridgeState(bridgeRoot);
  const optedIn = Boolean(await stat(path.join(bridgeRoot, 'intent.json')));
  const manageBridge = options.enableExtensions === true || optedIn;
  if (manageBridge) {
    if (
      !/^http:\/\/127\.0\.0\.1:9333\/?$/.test(
        effective.get('browserUrl') ?? '',
      ) ||
      effective.get('categoryExtensions') === false
    ) {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
    if (!effective.has('categoryExtensions')) {
      profile = {
        ...profile,
        args: ['--categoryExtensions=true', ...profile.args],
      };
    }
    await inspectTabBridgeModules(candidate.directory);
    await readTabBridgePayload(
      path.join(candidate.directory, 'tab-switch-extension'),
    );
  }
  const target = path.join(files.stateDir, 'current/omp');
  const plugin = await pluginState(target, storedProfile);
  if (
    current &&
    storedProfile &&
    current.contentHash !== candidate.contentHash &&
    (!plugin.linked || plugin.registration?.version !== current.pluginVersion)
  ) {
    refuse('OMP_BROWSER_PLUGIN_CONFLICT');
  }
  if (
    plugin.registration &&
    ![current?.pluginVersion, candidate.version].includes(
      plugin.registration.version,
    )
  ) {
    // Повтор после публикации чинит только версию уже собственного native link.
    if (
      !plugin.linked ||
      !storedProfile ||
      current?.contentHash !== candidate.contentHash ||
      !versions.includes(plugin.registration.version)
    ) {
      refuse('OMP_BROWSER_PLUGIN_CONFLICT');
    }
  }
  let catalog;
  try {
    catalog = await readCatalog(files, releaseId, profile);
    if (options.enableThirdParty && !hasThirdPartyTools(catalog)) {
      catalog = undefined;
    }
  } catch (error) {
    if (error.code !== 'BROWSER_CATALOG_INVALID') {
      throw error;
    }
  }
  return {
    catalog,
    manageBridge,
    optedIn,
    candidate,
    current,
    configSources,
    profile,
    storedProfile,
    target,
    plugin,
    pending,
    profileBytes,
    sourceBytes,
    profileSource: options.profile,
    currentNode: nodeIdentity(await stat(path.join(files.stateDir, 'current'))),
    unchanged:
      !pending &&
      current?.contentHash === candidate.contentHash &&
      isDeepStrictEqual(storedProfile, profile) &&
      plugin.linked &&
      plugin.registration?.enabled === true &&
      plugin.registration.version === candidate.version,
  };
}

function samePlan(left, right) {
  for (const key of [
    'candidate',
    'current',
    'currentNode',
    'configSources',
    'profileBytes',
    'sourceBytes',
    'profile',
    'storedProfile',
    'plugin',
    'pending',
    'manageBridge',
    'optedIn',
  ]) {
    if (!isDeepStrictEqual(left[key], right[key])) {
      refuse();
    }
  }
}

async function guardPlan(plan, files) {
  const sources = await genericState();
  if (
    !isDeepStrictEqual(sources, plan.configSources) ||
    !isDeepStrictEqual(
      await nativeFile(files.profile, true),
      plan.profileBytes,
    ) ||
    (plan.profileSource &&
      !isDeepStrictEqual(
        await nativeFile(plan.profileSource, true),
        plan.sourceBytes,
      )) ||
    !isDeepStrictEqual(
      await pluginState(plan.target, plan.storedProfile),
      plan.plugin,
    ) ||
    !isDeepStrictEqual(
      nodeIdentity(await stat(path.join(files.stateDir, 'current'))),
      plan.currentNode,
    )
  ) {
    refuse();
  }
  if (
    !(await readManagedLauncher(
      files.launcher,
      await fs.readFile(
        new URL('../marketplace/stable-run.sh', import.meta.url),
      ),
    ))
  ) {
    refuse();
  }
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
        key =>
          ![
            'pluginDir',
            'profile',
            'apply',
            'enableWebMcp',
            'enableExtensions',
            'enableThirdParty',
          ].includes(key),
      ) ||
      !path.isAbsolute(options.pluginDir ?? '') ||
      options.pluginDir !== path.normalize(options.pluginDir) ||
      (options.profile !== undefined &&
        (!path.isAbsolute(options.profile) ||
          options.profile !== path.normalize(options.profile))) ||
      (options.enableWebMcp !== undefined &&
        typeof options.enableWebMcp !== 'boolean') ||
      (options.enableExtensions !== undefined &&
        typeof options.enableExtensions !== 'boolean') ||
      (options.enableThirdParty !== undefined &&
        typeof options.enableThirdParty !== 'boolean') ||
      (options.apply !== undefined && typeof options.apply !== 'boolean')
    ) {
      refuse('OMP_BROWSER_ARGUMENTS_INVALID');
    }
    const files = managedPaths();
    store = new ReleaseStore(files.stateDir);
    const plan = await preflight(options, store, files);
    const result = status => ({
      status,
      pluginVersion: plan.candidate.version,
      target: plan.target,
      tabBridge: plan.manageBridge
        ? {status: 'planned'}
        : {status: 'deferred', stage: 'state', code: 'not-opted-in'},
    });
    if (!options.apply) {
      return result('planned');
    }
    await store.ensureState();
    lock = await acquireUpdateLock(files.stateDir);
    samePlan(plan, await preflight(options, store, files));
    if (plan.unchanged && plan.catalog) {
      const unchanged = result('unchanged');
      if (plan.manageBridge) {
        unchanged.tabBridge = await bridgeScope(
          store,
          plan.current,
          plan,
          prepare => prepare(),
        );
      }
      return unchanged;
    }
    await store.ensureLauncher();
    let release = plan.current;
    if (!release || release.contentHash !== plan.candidate.contentHash) {
      stage = await store.stage(plan.candidate.directory);
      if (
        stage.contentHash !== plan.candidate.contentHash ||
        stage.pluginVersion !== plan.candidate.version
      ) {
        refuse();
      }
      release = await store.publish(stage);
      stage = undefined;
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
    if (options.enableThirdParty && !hasThirdPartyTools(tools)) {
      refuse();
    }
    await store.readRelease(release.releaseId);
    await guardPlan(plan, files);
    await store.ensureLauncher();
    await writeCatalog(files, release.releaseId, plan.profile, tools);
    await guardPlan(plan, files);
    let appliedRelease = false;
    const activateAndLink = async prepare => {
      if (release.releaseId !== plan.current?.releaseId || plan.pending) {
        await store.activate(release, plan.current?.releaseId ?? null);
      }
      if (!isDeepStrictEqual(plan.storedProfile, plan.profile)) {
        await publishProfile(files.profile, plan.profile);
      }
      const currentConfig = await genericState();
      if (
        !isDeepStrictEqual(currentConfig, plan.configSources) ||
        !isDeepStrictEqual(
          await pluginState(plan.target, plan.storedProfile),
          plan.plugin,
        ) ||
        (await store.readCurrent())?.releaseId !== release.releaseId
      ) {
        refuse();
      }
      await store.ensureLauncher();
      const applied = await readManagedProfile();
      if (
        !isDeepStrictEqual(
          {
            args: applied.args.slice(1),
            env: applied.env,
            ...(applied.timeout === undefined
              ? {}
              : {timeout: applied.timeout}),
          },
          plan.profile,
        )
      ) {
        refuse();
      }
      await prepare?.();
      await (dependencies.link ?? nativeLink)(plan.target);
      const linked = await pluginState(plan.target, plan.profile);
      if (
        !linked.linked ||
        linked.registration?.enabled !== true ||
        linked.registration.version !== plan.candidate.version
      ) {
        refuse();
      }
      appliedRelease = true;
    };
    let tabBridge = result('installed').tabBridge;
    if (plan.manageBridge) {
      tabBridge = await bridgeScope(store, release, plan, activateAndLink);
    } else {
      await activateAndLink();
    }
    if (
      appliedRelease &&
      plan.current &&
      release.releaseId !== plan.current.releaseId
    ) {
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
    return {...result(appliedRelease ? 'installed' : 'planned'), tabBridge};
  } catch (error) {
    if (error?.code === 'BROWSER_PROFILE_UNSUPPORTED') {
      refuse('OMP_BROWSER_PROFILE_UNSUPPORTED');
    }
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
      'npm run omp:install -- --plugin-dir <absolute-built-plugin> [--profile <absolute-native-OMP-profile>] [--enable-webmcp] [--enable-extensions] [--enable-third-party] [--apply]\nInitial install requires --profile with this candidate launcher. Generic route must be absent or disabled by its owner. Without --apply: no-write, no-process preview. Third-party tools are an independent opt-in for trusted pages, preserved on upgrades. Requires native OMP loader, SessionManager and grants APIs. Restart OMP once after installation\n',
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
    } else if (flag === '--enable-extensions') {
      options.enableExtensions = true;
    } else if (flag === '--enable-third-party') {
      options.enableThirdParty = true;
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
  const result = await installOmpBrowser(options);
  process.stdout.write(JSON.stringify(result) + '\n');
  if (['blocked', 'uncertain'].includes(result.tabBridge.status)) {
    process.stderr.write('OMP_BROWSER_TAB_BRIDGE_FAILED\n');
    process.exitCode = 2;
  }
}
