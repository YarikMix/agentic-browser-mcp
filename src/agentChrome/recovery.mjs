// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import path from 'node:path';

const commandLimits = Object.freeze({timeoutMs: 2000, maxBytes: 65536});
const betaExecutable =
  '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta';

function check(code, status, message, stage = 'recovery') {
  return {stage, code: `${stage}_${code}`, status, message};
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function succeeded(result) {
  return !result.failed && !result.timedOut && result.code === 0;
}

function unsafeVariable(name, value, home) {
  return (
    name.startsWith('CHROME_AGENTS_') ||
    /^(?:BASH_ENV|ENV|SHELLOPTS|BASHOPTS|CDPATH|GLOBIGNORE|DYLD_.*|LD_.*)$/.test(
      name,
    ) ||
    (name === 'HOME' && value !== home) ||
    (name === 'PATH' &&
      !['/usr/bin:/bin', '/usr/bin:/bin:/usr/sbin:/sbin'].includes(value))
  );
}

function safeEnvironment(environment, home) {
  return (
    environment === undefined ||
    (record(environment) &&
      !Object.entries(environment).some(([name, value]) =>
        unsafeVariable(name, value, home),
      ))
  );
}

function parseJob(source, target) {
  const lines = source
    .trim()
    .split(/\r?\n/)
    .map(line => line.trim());
  if (lines.shift() !== `${target} = {`) {
    return null;
  }
  const root = {name: target, lines: [], children: []};
  const stack = [root];
  for (const line of lines) {
    if (!line) {
      continue;
    }
    if (!stack.length) {
      return null;
    }
    if (line === '}') {
      stack.pop();
    } else if (line.endsWith(' = {')) {
      const node = {name: line.slice(0, -4), lines: [], children: []};
      stack.at(-1).children.push(node);
      stack.push(node);
    } else {
      if (/[{}]/.test(line)) {
        return null;
      }
      stack.at(-1).lines.push(line);
    }
  }
  if (stack.length) {
    return null;
  }
  return root;
}

function field(node, name) {
  const prefix = `${name} = `;
  const matches = node.lines.filter(line => line.startsWith(prefix));
  if (
    matches.length !== 1 ||
    node.children.some(child => child.name === name)
  ) {
    return null;
  }
  return matches[0].slice(prefix.length);
}

function jobOverrides(node, home, inEnvironment = false) {
  const environment = inEnvironment || /environment/i.test(node.name);
  if (node.lines.some(line => /^[\w ]*environment\s*=/.test(line))) {
    return true;
  }
  if (
    environment &&
    (node.children.length ||
      node.lines.some(line => {
        const entry = /^([^=]+?)\s*=>\s*(.*)$/.exec(line);
        if (!entry) {
          return true;
        }
        const name = entry[1].trim().replace(/^["']|["']$/g, '');
        return unsafeVariable(name, entry[2], home);
      }))
  ) {
    return true;
  }
  return node.children.some(child => jobOverrides(child, home, environment));
}

function jobState(source, target, plist, launcher, home) {
  const parsed = parseJob(source, target);
  if (
    !parsed ||
    jobOverrides(parsed, home) ||
    field(parsed, 'path') !== plist ||
    field(parsed, 'program') !== launcher ||
    parsed.lines.some(line =>
      /^(?:root directory|working directory|username|groupname) = /.test(line),
    )
  ) {
    return 'unsafe';
  }
  const argumentsNodes = parsed.children.filter(
    child => child.name === 'arguments',
  );
  if (
    argumentsNodes.length !== 1 ||
    parsed.lines.some(line => line.startsWith('arguments = '))
  ) {
    return 'unsafe';
  }
  const args = argumentsNodes[0];
  if (
    args.children.length ||
    args.lines.length !== 1 ||
    args.lines[0] !== launcher
  ) {
    return 'unsafe';
  }
  const state = field(parsed, 'state');
  if (state === 'running') {
    return 'running';
  }
  if (
    !['not running', 'stopped', 'exited'].includes(state) ||
    parsed.lines.some(line => /^pid = [1-9]\d*$/.test(line))
  ) {
    return 'unsafe';
  }
  return 'stopped';
}

const knownFlags = new Set([
  '--enable-features=WebMCP',
  '--no-first-run',
  '--no-default-browser-check',
  '--mute-audio',
  '--disable-backgrounding-occluded-windows',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-features=LocalNetworkAccessChecks',
]);

async function inspectProcess(system, pid, agentProfile) {
  const info = await system.processInfo(pid);
  if (
    !info ||
    info.uid !== system.uid() ||
    info.executable !== betaExecutable ||
    !info.command.startsWith(`${betaExecutable} --`)
  ) {
    return null;
  }
  // ps даёт только кандидата: фактический профиль подтверждаем через SingletonLock.
  const flags = info.command
    .slice(betaExecutable.length + 1)
    .split(' --')
    .map((value, index) => (index ? `--${value}` : value));
  let profile;
  let port;
  const seen = new Set();
  for (const flag of flags) {
    const name = flag.split('=')[0];
    if (seen.has(name)) {
      return null;
    }
    seen.add(name);
    if (flag.startsWith('--user-data-dir=')) {
      profile = flag.slice('--user-data-dir='.length);
      if (
        !path.isAbsolute(profile) ||
        /[\r\n\t"'\\]|\s--/.test(profile) ||
        profile.trim() !== profile
      ) {
        return null;
      }
    } else if (flag.startsWith('--remote-debugging-port=')) {
      port = flag.slice('--remote-debugging-port='.length);
      if (!/^\d+$/.test(port)) {
        return null;
      }
    } else if (
      flag !== '--proxy-server=http://127.0.0.1:9090' &&
      !knownFlags.has(flag)
    ) {
      return null;
    }
  }
  if (!profile) {
    return null;
  }
  profile = await system.canonicalPath(profile);
  if (
    seen.has('--proxy-server') &&
    (profile !== agentProfile || port !== '9333')
  ) {
    return null;
  }
  const lock = await system.profileLock(profile);
  if (!lock?.local || lock.pid !== pid) {
    return null;
  }
  return {profile, port};
}

export async function assertAgentListener(system) {
  const denied = () => ({
    available: false,
    check: check(
      'listener_unverified',
      'failed',
      'Принадлежность слушателя агентскому Chrome не подтверждена.',
      'cdp',
    ),
  });
  try {
    if (system.platform() !== 'darwin' || !Number.isSafeInteger(system.uid())) {
      return denied();
    }
    const result = await system.run(
      '/usr/sbin/lsof',
      ['-nP', '-iTCP:9333', '-sTCP:LISTEN', '-Fpcun'],
      commandLimits,
    );
    if (!succeeded(result)) {
      return denied();
    }
    let pid;
    let uid;
    let listeners = 0;
    for (const line of result.stdout.trim().split(/\r?\n/)) {
      if (line.startsWith('p')) {
        if (pid !== undefined || !/^p[1-9]\d*$/.test(line)) {
          return denied();
        }
        pid = Number(line.slice(1));
      } else if (line.startsWith('u')) {
        if (uid !== undefined || !/^u\d+$/.test(line)) {
          return denied();
        }
        uid = Number(line.slice(1));
      } else if (line.startsWith('n')) {
        if (!['n127.0.0.1:9333', 'n[::1]:9333'].includes(line)) {
          return denied();
        }
        if (line === 'n127.0.0.1:9333') {
          listeners++;
        }
      } else if (!/^[cf]/.test(line)) {
        return denied();
      }
    }
    if (!Number.isSafeInteger(pid) || uid !== system.uid() || !listeners) {
      return denied();
    }
    const profile = await system.canonicalPath(
      path.join(system.home(), 'chrome-agents'),
    );
    const info = await inspectProcess(system, pid, profile);
    const lock = await system.profileLock(profile);
    if (
      !info ||
      info.profile !== profile ||
      info.port !== '9333' ||
      (lock && (!lock.local || lock.pid !== pid))
    ) {
      return denied();
    }
    return {
      available: true,
      check: check(
        'listener_verified',
        'ok',
        'Слушатель принадлежит агентскому Chrome Beta.',
        'cdp',
      ),
    };
  } catch {
    return denied();
  }
}

export async function inspectRecovery(system) {
  const checks = [];
  const denied = (code, message, status = 'failed', inProgress = false) => {
    checks.push(check(code, status, message));
    return {checks, eligible: false, target: null, inProgress};
  };
  try {
    if (system.platform() !== 'darwin') {
      return denied(
        'platform_unsupported',
        'Восстановление LaunchAgent доступно только на macOS.',
      );
    }
    const uid = system.uid();
    if (!Number.isSafeInteger(uid) || uid < 0) {
      return denied(
        'uid_unknown',
        'Не удалось определить UID пользователя.',
        'unknown',
      );
    }
    const home = system.home();
    if (typeof home !== 'string' || !path.isAbsolute(home)) {
      return denied(
        'home_unknown',
        'Не удалось определить штатный домашний каталог.',
        'unknown',
      );
    }
    const launcher = path.join(home, 'bin/chrome-agents');
    const plistPath = path.join(
      home,
      'Library/LaunchAgents/local.chrome-agents.plist',
    );
    const target = `gui/${uid}/local.chrome-agents`;
    if (!(await system.isTrustedFile(launcher, true))) {
      return denied(
        'launcher_unavailable',
        'Штатный launcher недоступен или не исполняемый.',
      );
    }
    if (!(await system.isTrustedFile(plistPath))) {
      return denied(
        'plist_unsafe',
        'Владелец или права штатного plist не подтверждены.',
      );
    }
    const converted = await system.run(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', plistPath],
      commandLimits,
    );
    if (!succeeded(converted)) {
      return denied(
        'plist_unavailable',
        'Не удалось прочитать штатный plist.',
        'unknown',
      );
    }
    let plist;
    try {
      plist = JSON.parse(converted.stdout);
    } catch {
      return denied(
        'plist_invalid',
        'Штатный plist имеет нераспознанный формат.',
      );
    }
    if (!record(plist)) {
      return denied(
        'plist_invalid',
        'Штатный plist имеет нераспознанный формат.',
      );
    }
    const allowedKeys = new Set([
      'Label',
      'ProgramArguments',
      'AbandonProcessGroup',
      'RunAtLoad',
      'StandardOutPath',
      'StandardErrorPath',
      'EnvironmentVariables',
    ]);
    if (
      Object.keys(plist).some(key => !allowedKeys.has(key)) ||
      plist.Label !== 'local.chrome-agents' ||
      !Array.isArray(plist.ProgramArguments) ||
      plist.ProgramArguments.length !== 1 ||
      plist.ProgramArguments[0] !== launcher ||
      plist.AbandonProcessGroup !== true ||
      !safeEnvironment(plist.EnvironmentVariables, home)
    ) {
      return denied(
        'plist_unsafe',
        'Конфигурация plist не подтверждает безопасный штатный запуск.',
      );
    }
    checks.push(
      check(
        'plist_ok',
        'ok',
        'Штатный launcher и конфигурация plist подтверждены.',
      ),
    );
    const printed = await system.run(
      '/bin/launchctl',
      ['print', target],
      commandLimits,
    );
    if (!succeeded(printed)) {
      return denied(
        'job_unknown',
        'Не удалось подтвердить загруженный LaunchAgent.',
        'unknown',
      );
    }
    const state = jobState(printed.stdout, target, plistPath, launcher, home);
    if (state === 'running') {
      return denied(
        'job_running',
        'Launcher ещё работает; повторите проверку позже.',
        'failed',
        true,
      );
    }
    if (state !== 'stopped') {
      return denied(
        'job_unsafe',
        'Загруженная конфигурация или состояние LaunchAgent не подтверждены.',
      );
    }
    checks.push(
      check(
        'job_stopped',
        'ok',
        'Загруженный штатный LaunchAgent не работает; причина этого состояния неизвестна.',
      ),
    );
    const pattern = betaExecutable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const beta = await system.run(
      '/usr/bin/pgrep',
      ['-f', `^${pattern}( |$)`],
      commandLimits,
    );
    if (beta.failed || beta.timedOut || (beta.code !== 0 && beta.code !== 1)) {
      return denied(
        'beta_unknown',
        'Не удалось проверить отсутствие процесса Chrome Beta.',
        'unknown',
      );
    }
    const profile = await system.canonicalPath(
      path.join(home, 'chrome-agents'),
    );
    const lock = await system.profileLock(profile);
    if (beta.code === 0) {
      const pids = beta.stdout.trim().split(/\s+/);
      if (
        !pids.length ||
        pids.some(pid => !/^[1-9]\d*$/.test(pid)) ||
        new Set(pids).size !== pids.length
      ) {
        return denied(
          'beta_unknown',
          'Не удалось подтвердить профили процессов Chrome Beta.',
          'unknown',
        );
      }
      for (const pid of pids) {
        const info = await inspectProcess(system, Number(pid), profile);
        if (!info) {
          return denied(
            'beta_running',
            'Профиль работающего Chrome Beta не подтверждён.',
          );
        }
        if (info.profile === profile) {
          const matchingLock =
            !lock || (lock.local && lock.pid === Number(pid));
          return denied(
            'beta_running',
            'Агентский Chrome Beta уже работает.',
            'failed',
            matchingLock,
          );
        }
      }
      checks.push(
        check(
          'beta_other_profile',
          'ok',
          'Работающий Chrome Beta использует другой подтверждённый профиль.',
        ),
      );
    } else {
      if (beta.stdout.trim()) {
        return denied(
          'beta_unknown',
          'Неоднозначный ответ проверки процессов.',
          'unknown',
        );
      }
      checks.push(
        check('beta_absent', 'ok', 'Процесс Chrome Beta не обнаружен.'),
      );
    }
    if (lock) {
      return denied(
        'profile_locked',
        'Агентский профиль занят или состояние его блокировки неизвестно.',
      );
    }
    return {checks, eligible: true, target, inProgress: false};
  } catch {
    return denied(
      'system_unknown',
      'Системная диагностика не подтвердила безопасность запуска.',
      'unknown',
    );
  }
}

export async function kickstart(system, target) {
  try {
    const result = await system.run(
      '/bin/launchctl',
      ['kickstart', target],
      commandLimits,
    );
    if (succeeded(result)) {
      return check(
        'kickstart_accepted',
        'ok',
        'LaunchAgent принял единственную команду kickstart.',
        'repair',
      );
    }
  } catch {
    // Ошибка не планирует повтор или альтернативный запуск.
  }
  return check(
    'kickstart_failed',
    'failed',
    'LaunchAgent не подтвердил выполнение kickstart; повторный запуск не выполнялся.',
    'repair',
  );
}
