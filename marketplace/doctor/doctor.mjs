// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import {PROBE_DEFAULTS, probeCdp, probePort} from '../../src/agentChrome/cdp.mjs';
import {assertAgentListener, inspectRecovery, kickstart} from '../../src/agentChrome/recovery.mjs';

import {MCP_DEFAULTS, inspectPlugin, probeMcp} from './mcp.mjs';

function repairCheck(code, status, message) {
  return {stage: 'repair', code: `repair_${code}`, status, message};
}

function needsAgentOwner(system, options) {
  return system.platform() === 'darwin' && /^http:\/\/127\.0\.0\.1:9333\/?$/.test(options.browserUrl);
}

async function discovery(system, options) {
  const cdp = await probeCdp(options);
  const checks = [cdp.check];
  if (cdp.available && needsAgentOwner(system, options)) {
    const owner = await assertAgentListener(system);
    checks.push(owner.check);
    if (!owner.available) {cdp.available = false;}
  }
  let port;
  let recovery;
  if (!cdp.available) {
    port = await probePort(options);
    checks.push(port.check);
    recovery = await inspectRecovery(system);
    checks.push(...recovery.checks);
  }
  return {cdp, port, recovery, checks};
}

function allowed(observation) {
  return observation.cdp.refused && observation.port?.free && observation.recovery?.eligible;
}

export async function runDoctor({pluginRoot, repair = false}, {
  system, probeOptions = {}, mcpOptions = {}, recoveryWaitMs = 10000, onNotice = () => {},
}) {
  const probes = {...PROBE_DEFAULTS, ...probeOptions};
  const mcpSettings = {...MCP_DEFAULTS, ...mcpOptions, browserUrl: probes.browserUrl};
  const plugin = await inspectPlugin(pluginRoot);
  const report = {
    schemaVersion: 1,
    target: plugin.target,
    attempts: [],
    repair: {requested: repair, attempted: false, outcome: repair ? 'not-needed' : 'not-requested'},
    recommendations: [
      'Проверен новый диагностический MCP; подключение текущей сессии не проверено.',
      'Если ошибка текущей сессии сохраняется, повторите list_pages или перезапустите интерактивную сессию OMP.',
    ],
    exitCode: 1,
  };
  const initial = await discovery(system, probes);
  const initialMcp = await probeMcp(pluginRoot, initial.cdp.available, mcpSettings);
  initial.checks.push(...initialMcp.checks);
  report.attempts.push({phase: 'initial', checks: initial.checks});
  if (initial.cdp.available) {
    report.exitCode = initialMcp.ready ? 0 : 1;
    return report;
  }
  if (!repair) {return report;}
  if (!allowed(initial)) {
    report.repair.outcome = 'blocked';
    initial.checks.push(repairCheck('blocked', 'skipped', 'Безопасность автоматического восстановления не подтверждена.'));
    return report;
  }

  const recheck = await discovery(system, probes);
  report.attempts.push({phase: 'recheck', checks: recheck.checks});
  if (recheck.cdp.available) {
    const mcp = await probeMcp(pluginRoot, true, mcpSettings);
    recheck.checks.push(...mcp.checks);
    report.repair.outcome = 'cancelled';
    recheck.checks.push(repairCheck('cancelled', 'skipped', 'CDP появился при повторной проверке; запуск не требуется.'));
    report.exitCode = mcp.ready ? 0 : 1;
    return report;
  }
  if (!allowed(recheck) || recheck.recovery.target !== initial.recovery.target) {
    report.repair.outcome = 'cancelled';
    recheck.checks.push(repairCheck('cancelled', 'skipped', 'Повторная проверка не подтвердила безопасность запуска; действие отменено.'));
    return report;
  }

  const notice = 'Запуск Chrome Beta может открыть окно Chrome Beta.';
  recheck.checks.push(repairCheck('notice', 'ok', notice));
  try {
    await onNotice(notice);
  } catch {
    report.repair.outcome = 'cancelled';
    recheck.checks.push(repairCheck('notice_failed', 'failed', 'Не удалось передать предупреждение перед запуском; действие отменено.'));
    return report;
  }
  report.repair.attempted = true;
  const action = await kickstart(system, recheck.recovery.target);
  recheck.checks.push(action);
  if (action.status !== 'ok') {
    report.repair.outcome = 'kickstart-failed';
    return report;
  }

  const after = {phase: 'after-repair', checks: []};
  report.attempts.push(after);
  const deadline = performance.now() + recoveryWaitMs;
  while (performance.now() < deadline) {
    const cdp = await probeCdp({...probes, httpTimeoutMs: Math.max(1, Math.min(probes.httpTimeoutMs, deadline - performance.now()))});
    after.checks.push(cdp.check);
    if (cdp.available) {
      if (needsAgentOwner(system, probes)) {
        const owner = await assertAgentListener(system);
        after.checks.push(owner.check);
        if (!owner.available) {
          report.repair.outcome = 'mcp-failed';
          return report;
        }
      }
      const mcp = await probeMcp(pluginRoot, true, mcpSettings);
      after.checks.push(...mcp.checks);
      report.repair.outcome = mcp.ready ? 'recovered' : 'mcp-failed';
      report.exitCode = mcp.ready ? 0 : 1;
      return report;
    }
    const remaining = deadline - performance.now();
    if (remaining > 0) {await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));}
  }
  report.repair.outcome = 'cdp-timeout';
  after.checks.push(repairCheck('cdp_timeout', 'failed', 'После kickstart CDP не появился в отведённое время; причину установить нельзя.'));
  return report;
}
