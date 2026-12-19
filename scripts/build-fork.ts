/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {parseArgs} from 'node:util';

import {runForkLint} from './lint-fork.mjs';
import {buildForAgents} from './setup-devtools-frontend.ts';
import {stageNpmPackage} from './stage-npm-package.ts';

const root = path.resolve(import.meta.dirname, '..');
const buildDir = path.join(root, 'build');
const devtoolsDir = path.join(buildDir, 'devtools-frontend');
const depotToolsDir = path.join(buildDir, 'depot_tools');
const fixture = path.join(devtoolsDir, 'for_agents');
const revision = 'f14b7ed8316b705bad7ebb14df8ef3a85f00ac85';
const {values} = parseArgs({
  options: {
    sync: {type: 'boolean', default: false},
    release: {type: 'boolean', default: false},
    lint: {type: 'boolean', default: false},
    fix: {type: 'boolean', default: false},
  },
});

// Не допускаем checkout или удаление исходников через пользовательскую ссылку.
for (const directory of [
  buildDir,
  devtoolsDir,
  depotToolsDir,
  fixture,
  path.join(root, 'out'),
  path.join(root, 'out/Default'),
  path.join(root, 'out/Default/gen'),
]) {
  if (fs.lstatSync(directory, {throwIfNoEntry: false})?.isSymbolicLink()) {
    throw new Error(`Build directory must not be a symlink: ${directory}`);
  }
}
fs.mkdirSync(buildDir, {recursive: true, mode: 0o700});

// Не переиспользуем чужой checkout для принудительного переключения ревизии.
const marker = path.join(buildDir, '.fork-build');
if (
  !fs.existsSync(marker) &&
  values.sync &&
  !fs.existsSync(devtoolsDir) &&
  !fs.existsSync(depotToolsDir)
) {
  fs.writeFileSync(marker, root, {flag: 'wx', mode: 0o600});
}
if (
  !fs.lstatSync(marker, {throwIfNoEntry: false})?.isFile() ||
  fs.readFileSync(marker, 'utf8') !== root
) {
  throw new Error(
    `Expected a private build directory at ${buildDir}; run npm run sync in a clean checkout`,
  );
}

if (values.sync) {
  execFileSync(
    process.execPath,
    [
      path.join(root, 'scripts/setup-devtools-frontend.ts'),
      '--dest',
      devtoolsDir,
      '--depot-tools',
      depotToolsDir,
      '--rev',
      revision,
      '--skip-build',
    ],
    {cwd: root, stdio: 'inherit'},
  );
}
const actualRevision = execFileSync(
  'git',
  ['-C', devtoolsDir, 'rev-parse', 'HEAD'],
  {encoding: 'utf8'},
).trim();
if (actualRevision !== revision) {
  throw new Error(
    `Expected DevTools ${revision}, got ${actualRevision}; run npm run sync`,
  );
}

// Удалённые файлы форка не должны оставаться в upstream-наборе for_agents.
for (const entry of fs.readdirSync(fixture)) {
  if (entry !== 'node_modules') {
    fs.rmSync(path.join(fixture, entry), {recursive: true, force: true});
  }
}
const trackedFiles = execFileSync('git', ['ls-files', '-z', '--cached'], {
  cwd: root,
  encoding: 'utf8',
}).split('\0');
const newSources = execFileSync(
  'git',
  [
    'ls-files',
    '-z',
    '--others',
    '--exclude-standard',
    '--',
    'src',
    'tests',
    'scripts',
    'marketplace/lib',
  ],
  {cwd: root, encoding: 'utf8'},
)
  .split('\0')
  .filter(
    file =>
      !/(^|\/)(\.env(?:\..*)?|credentials(?:\..*)?|secrets(?:\..*)?)$/.test(
        file,
      ) && !/\.(pem|key|p12|pfx)$/.test(file),
  );
const lintFiles: string[] | undefined = values.lint ? [] : undefined;
for (const file of new Set([...trackedFiles, ...newSources])) {
  if (
    !/^(src|tests|scripts|marketplace|skills|omp|docs)\//.test(file) &&
    ![
      'BUILD.gn',
      'for_agents.gni',
      'package.json',
      'package-lock.json',
      'prettier.config.js',
      'puppeteer.config.js',
      'LICENSE',
      'LICENSE-APACHE',
      'README.md',
      'plugins/chrome-devtools/bin/run.sh',
    ].includes(file)
  ) {
    continue;
  }
  const source = path.join(root, file);
  if (!fs.existsSync(source) || !fs.lstatSync(source).isFile()) {
    continue;
  }
  if (lintFiles) {
    lintFiles.push(file);
    continue;
  }
  const destination = path.join(fixture, file);
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  fs.copyFileSync(source, destination);
}

if (lintFiles) {
  runForkLint({
    sourceDir: root,
    fixtureDir: fixture,
    files: lintFiles,
    fix: values.fix,
    runLint: () => {
      const project = path.join(
        devtoolsDir,
        'config/typescript/tsconfig.eslint.json',
      );
      const original = fs.readFileSync(project, 'utf8');
      const config = JSON.parse(original);
      // Без paths TypeScript 6.0.2 теряет базовый каталог при выводе типов для ESLint.
      config.compilerOptions.paths ??= {};
      try {
        fs.writeFileSync(project, JSON.stringify(config));
        execFileSync(
          process.execPath,
          [
            path.join(devtoolsDir, 'scripts/lint/run_lint_check.mjs'),
            ...(values.fix ? [] : ['--no-fix']),
            '.',
          ],
          {cwd: fixture, stdio: 'inherit'},
        );
      } finally {
        fs.writeFileSync(project, original);
      }
    },
  });
} else if (!values.sync) {
  const outDir = path.join('out', values.release ? 'Release' : 'Default');
  buildForAgents(
    devtoolsDir,
    outDir,
    values.release ? 'is_debug=false' : undefined,
  );
  stageNpmPackage({devtoolsDir, outDir, destDir: root});
}
