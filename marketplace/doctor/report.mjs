// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

const sessionGuidance = [
  'Проверен новый диагностический MCP; подключение текущей сессии не проверено.',
  'Если ошибка текущей сессии сохраняется, повторите list_pages или перезапустите интерактивную сессию OMP.',
];

const outcomes = {
  'not-requested': 'Восстановление не запрошено.',
  'not-needed': 'Действие восстановления не потребовалось.',
  blocked: 'Безопасность запуска не подтверждена; действие запрещено.',
  cancelled: 'Повторная проверка или предупреждение отменили действие.',
  'kickstart-failed': 'Выполнение kickstart не подтверждено.',
  'cdp-timeout': 'Команда принята, но CDP не появился вовремя; причина неизвестна.',
  'mcp-failed': 'После запуска CDP появился, но новый MCP не прошёл проверку.',
  recovered: 'После запуска CDP и list_pages нового MCP успешно проверены.',
};

function publicReport(report) {
  const checks = report.attempts.flatMap(attempt => attempt.checks);
  let diagnosticGuidance = sessionGuidance[0];
  if (!checks.some(check => check.stage === 'mcp')) {
    diagnosticGuidance = checks.some(check => check.code === 'cli_arguments_invalid')
      ? 'Диагностика нового MCP не выполнялась; подключение текущей сессии не проверено.'
      : 'Проверка нового MCP не подтверждена; подключение текущей сессии не проверено.';
  }
  const recommendations = [...new Set([
    ...report.recommendations.filter(message => message !== sessionGuidance[0]),
    diagnosticGuidance,
    sessionGuidance[1],
  ])];
  if (checks.some(check => check.stage === 'plugin' && check.status !== 'ok')) {
    recommendations.push('Проверьте --plugin-root установленной копии OMP. При отсутствующих файлах используйте штатный updater по документации плагина; doctor ничего не обновляет.');
  }
  if (checks.some(check => check.code === 'recovery_job_running')) {
    recommendations.push('Launcher ещё работает; повторите диагностику позже.');
  }
  if (checks.some(check => check.code === 'recovery_beta_running')) {
    recommendations.push('Обнаружена работающая Chrome Beta любого профиля; автоматический запуск запрещён. Сохраните работу и разберите недоступность CDP вручную.');
  }
  return {
    schemaVersion: report.schemaVersion,
    target: {pluginRoot: report.target.pluginRoot, version: report.target.version},
    attempts: report.attempts.map(attempt => ({
      phase: attempt.phase,
      checks: attempt.checks.map(check => ({stage: check.stage, code: check.code, status: check.status, message: check.message})),
    })),
    repair: {requested: report.repair.requested, attempted: report.repair.attempted, outcome: report.repair.outcome},
    recommendations,
    exitCode: report.exitCode,
  };
}

export function renderJson(report) {
  return JSON.stringify(publicReport(report), null, 2);
}

export function renderText(report) {
  const result = publicReport(report);
  const phases = {initial: 'Исходная проверка', recheck: 'Повторная проверка', 'after-repair': 'После попытки запуска'};
  const statuses = {ok: 'готово', failed: 'ошибка', skipped: 'пропущено', unknown: 'неизвестно'};
  const lines = [
    `Browser doctor: ${result.exitCode === 0 ? 'новая диагностическая цепочка готова' : 'проверка не завершена успешно'}`,
    `Проверенный путь плагина: ${JSON.stringify(result.target.pluginRoot)}`,
    `Версия manifest: ${result.target.version === null ? 'не прочитана' : JSON.stringify(result.target.version)}`,
  ];
  for (const attempt of result.attempts) {
    lines.push('', `${phases[attempt.phase]} (${attempt.phase}):`);
    for (const check of attempt.checks) {
      lines.push(`  [${statuses[check.status]}] ${check.code}: ${check.message}`);
    }
  }
  lines.push('', `Восстановление (${result.repair.outcome}): ${outcomes[result.repair.outcome]}`);
  lines.push(...result.recommendations.map(message => `• ${message}`));
  lines.push(`Код завершения: ${result.exitCode}`);
  return lines.join('\n');
}
