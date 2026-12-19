// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import path from 'node:path';

const commandLimits = Object.freeze({timeoutMs: 2000, maxBytes: 65536});
const betaExecutable = '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta';

function check(code, status, message, stage = 'recovery') {
  return {stage, code: `${stage}_${code}`, status, message};
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function succeeded(result) {
  return !result.failed && !result.timedOut && result.code === 0;
}

function safeEnvironment(environment) {
  return environment === undefined || (record(environment) &&
    !Object.keys(environment).some(key => key.startsWith('CHROME_AGENTS_')));
}

function parseJob(source, target) {
  const lines = source.trim().split(/\r?\n/).map(line => line.trim());
  if (lines.shift() !== `${target} = {`) {return null;}
  const root = {name: target, lines: [], children: []};
  const stack = [root];
  for (const line of lines) {
    if (!line) {continue;}
    if (!stack.length) {return null;}
    if (line === '}') {
      stack.pop();
    } else if (line.endsWith(' = {')) {
      const node = {name: line.slice(0, -4), lines: [], children: []};
      stack.at(-1).children.push(node);
      stack.push(node);
    } else {
      if (/[{}]/.test(line)) {return null;}
      stack.at(-1).lines.push(line);
    }
  }
  if (stack.length) {return null;}
  return root;
}

function field(node, name) {
  const prefix = `${name} = `;
  const matches = node.lines.filter(line => line.startsWith(prefix));
  if (matches.length !== 1 || node.children.some(child => child.name === name)) {return null;}
  return matches[0].slice(prefix.length);
}

function jobOverrides(node, inEnvironment = false) {
  const environment = inEnvironment || /environment/i.test(node.name);
  if (node.lines.some(line => /^[\w ]*environment\s*=/.test(line))) {return true;}
  if (environment && (node.children.length || node.lines.some(line => {
    const entry = /^([^=]+?)\s*=>\s*(.*)$/.exec(line);
    if (!entry) {return true;}
    const name = entry[1].trim().replace(/^["']|["']$/g, '');
    return name.startsWith('CHROME_AGENTS_');
  }))) {return true;}
  return node.children.some(child => jobOverrides(child, environment));
}

function jobState(source, target, plist, launcher) {
  const parsed = parseJob(source, target);
  if (!parsed || jobOverrides(parsed) || field(parsed, 'path') !== plist || field(parsed, 'program') !== launcher) {return 'unsafe';}
  const argumentsNodes = parsed.children.filter(child => child.name === 'arguments');
  if (argumentsNodes.length !== 1 || parsed.lines.some(line => line.startsWith('arguments = '))) {return 'unsafe';}
  const args = argumentsNodes[0];
  if (args.children.length || args.lines.length !== 1 || args.lines[0] !== launcher) {return 'unsafe';}
  const state = field(parsed, 'state');
  if (state === 'running') {return 'running';}
  if (!['not running', 'stopped', 'exited'].includes(state) || parsed.lines.some(line => /^pid = [1-9]\d*$/.test(line))) {return 'unsafe';}
  return 'stopped';
}

export async function inspectRecovery(system) {
  const checks = [];
  const denied = (code, message, status = 'failed') => {
    checks.push(check(code, status, message));
    return {checks, eligible: false, target: null};
  };
  try {
    if (system.platform() !== 'darwin') {return denied('platform_unsupported', 'Восстановление LaunchAgent доступно только на macOS.');}
    const uid = system.uid();
    if (!Number.isSafeInteger(uid) || uid < 0) {return denied('uid_unknown', 'Не удалось определить UID пользователя.', 'unknown');}
    const home = system.home();
    if (typeof home !== 'string' || !path.isAbsolute(home)) {return denied('home_unknown', 'Не удалось определить штатный домашний каталог.', 'unknown');}
    const launcher = path.join(home, 'bin/chrome-agents');
    const plistPath = path.join(home, 'Library/LaunchAgents/local.chrome-agents.plist');
    const target = `gui/${uid}/local.chrome-agents`;
    if (!(await system.isExecutable(launcher))) {return denied('launcher_unavailable', 'Штатный launcher недоступен или не исполняемый.');}
    const converted = await system.run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], commandLimits);
    if (!succeeded(converted)) {return denied('plist_unavailable', 'Не удалось прочитать штатный plist.', 'unknown');}
    let plist;
    try {
      plist = JSON.parse(converted.stdout);
    } catch {
      return denied('plist_invalid', 'Штатный plist имеет нераспознанный формат.');
    }
    if (!record(plist)) {return denied('plist_invalid', 'Штатный plist имеет нераспознанный формат.');}
    if (plist.Label !== 'local.chrome-agents' || Object.hasOwn(plist, 'Program') ||
        !Array.isArray(plist.ProgramArguments) || plist.ProgramArguments.length !== 1 ||
        plist.ProgramArguments[0] !== launcher || plist.AbandonProcessGroup !== true ||
        !safeEnvironment(plist.EnvironmentVariables)) {
      return denied('plist_unsafe', 'Конфигурация plist не подтверждает безопасный штатный запуск.');
    }
    checks.push(check('plist_ok', 'ok', 'Штатный launcher и конфигурация plist подтверждены.'));
    const printed = await system.run('/bin/launchctl', ['print', target], commandLimits);
    if (!succeeded(printed)) {return denied('job_unknown', 'Не удалось подтвердить загруженный LaunchAgent.', 'unknown');}
    const state = jobState(printed.stdout, target, plistPath, launcher);
    if (state === 'running') {return denied('job_running', 'Launcher ещё работает; повторите проверку позже.');}
    if (state !== 'stopped') {return denied('job_unsafe', 'Загруженная конфигурация или состояние LaunchAgent не подтверждены.');}
    checks.push(check('job_stopped', 'ok', 'Загруженный штатный LaunchAgent не работает; причина этого состояния неизвестна.'));
    const pattern = betaExecutable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const beta = await system.run('/usr/bin/pgrep', ['-f', pattern], commandLimits);
    if (beta.failed || beta.timedOut || (beta.code !== 0 && beta.code !== 1)) {return denied('beta_unknown', 'Не удалось проверить отсутствие процесса Chrome Beta.', 'unknown');}
    if (beta.code === 0) {return denied('beta_running', 'Обнаружен работающий Chrome Beta; автоматический запуск запрещён.');}
    checks.push(check('beta_absent', 'ok', 'Процесс Chrome Beta не обнаружен.'));
    return {checks, eligible: true, target};
  } catch {
    return denied('system_unknown', 'Системная диагностика не подтвердила безопасность запуска.', 'unknown');
  }
}

export async function kickstart(system, target) {
  try {
    const result = await system.run('/bin/launchctl', ['kickstart', target], commandLimits);
    if (succeeded(result)) {return check('kickstart_accepted', 'ok', 'LaunchAgent принял единственную команду kickstart.', 'repair');}
  } catch {
    // A failed action never schedules a retry or an alternative launch.
  }
  return check('kickstart_failed', 'failed', 'LaunchAgent не подтвердил выполнение kickstart; повторный запуск не выполнялся.', 'repair');
}
