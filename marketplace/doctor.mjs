// Copyright 2026 Google LLC
// SPDX-License-Identifier: Apache-2.0

import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {DoctorSystem} from '../src/agentChrome/system.mjs';

import {runDoctor} from './doctor/doctor.mjs';
import {renderJson, renderText} from './doctor/report.mjs';

const defaultRoot = fileURLToPath(new URL('../plugins/chrome-devtools', import.meta.url));
const help = `Browser doctor — проверка CDP и нового диагностического MCP.
Node 24.18.0; штатный CDP http://127.0.0.1:9333.

npm run doctor -- [--json] [--repair] [--plugin-root <путь>]
npm --silent run doctor -- --json

  --help              Показать справку без диагностики.
  --json              Один JSON-документ schemaVersion=1.
  --repair            Одна безопасная попытка kickstart; может открыть окно Chrome Beta.
  --plugin-root <путь> Проверить указанную копию плагина (допустимы пробелы).

По умолчанию проверяется plugins/chrome-devtools относительно этой команды.
Коды завершения: 0 — новая цепочка готова; 1 — неисправность/неполнота; 2 — аргументы.
Подключение текущей сессии не проверяется. Подробнее: docs/browser-doctor.md.
`;

export function parseArgs(argv) {
  const options = {help: false, json: false, repair: false, pluginRoot: defaultRoot};
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--help') {options.help = true;}
    else if (arg === '--json') {options.json = true;}
    else if (arg === '--repair') {options.repair = true;}
    else if (arg === '--plugin-root') {
      const value = argv[++index];
      if (!value?.trim() || value.startsWith('-')) {throw new Error('У --plugin-root должен быть непустой аргумент пути.');}
      options.pluginRoot = path.resolve(value);
    } else {throw new Error('Неизвестный аргумент или лишний позиционный параметр.');}
  }
  return options;
}

function failure(pluginRoot, repair, code, message, exitCode) {
  return {
    schemaVersion: 1,
    target: {pluginRoot, version: null},
    attempts: [{phase: 'initial', checks: [{stage: exitCode === 2 ? 'cli' : 'doctor', code, status: 'failed', message}]}],
    repair: {requested: repair, attempted: false, outcome: repair ? 'blocked' : 'not-requested'},
    recommendations: ['Используйте --help и docs/browser-doctor.md.'],
    exitCode,
  };
}

export async function main(argv, {
  diagnose = runDoctor,
  doctorOptions = {},
  writeOut = text => process.stdout.write(text),
  writeErr = text => process.stderr.write(text),
} = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch {
    const message = 'Ошибка аргументов: используйте --help; --plugin-root требует непустого пути, позиционные параметры не поддерживаются.';
    if (argv.includes('--json')) {
      writeOut(`${renderJson(failure(defaultRoot, false, 'cli_arguments_invalid', message, 2))}\n`);
    } else {writeErr(`${message}\n`);}
    return 2;
  }
  if (args.help) {
    writeOut(help);
    return 0;
  }
  let report;
  try {
    report = await diagnose({pluginRoot: args.pluginRoot, repair: args.repair}, {
      system: new DoctorSystem(),
      ...doctorOptions,
      onNotice: message => {if (!args.json) {writeErr(`${message}\n`);}},
    });
  } catch {
    report = failure(args.pluginRoot, args.repair, 'doctor_internal_error', 'Не удалось завершить диагностику; подробности внутренних ошибок скрыты.', 1);
  }
  writeOut(`${args.json ? renderJson(report) : renderText(report)}\n`);
  return report.exitCode;
}

if (import.meta.main) {process.exitCode = await main(process.argv.slice(2));}
