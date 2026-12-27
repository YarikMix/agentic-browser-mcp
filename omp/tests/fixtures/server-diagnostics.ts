/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import path from 'node:path';
import * as zod from 'zod';

import * as state from '../../../src/ownership/session-state.mjs';

const root = path.resolve(import.meta.dirname, '../../..');
const require = createRequire(path.join(root, 'package.json'));
const ts = require('@typescript/old/lib/typescript.js');

// GN собирает тяжёлые browser-импорты отдельно. Здесь исполняются исходные тела
// bootstrap/handler/response; подменены только неиспользуемые browser-границы.
function sourceModules() {
  const sources: Record<string, true> = {
    'src/utils/errorHandling.ts': true,
    'src/ownership/TabSession.ts': true,
    'src/ownership/OwnershipStore.ts': true,
    'src/ownership/TabRegistry.ts': true,
    'src/TabOwnershipContext.ts': true,
    'src/ownership/FileLocks.ts': true,
    'src/ownership/types.ts': true,
    'src/ToolHandler.ts': true,
    'src/McpResponse.ts': true,
    'src/TabDiagnostics.ts': true,
    'src/NavigationDiagnostic.ts': true,
    'src/ClickDiagnostic.ts': true,
    'src/ClickNetwork.ts': true,
    'src/utils/clickObservation.ts': true,
    'src/tools/ToolDefinition.ts': true,
    'src/tools/categories.ts': true,
    'src/tools/pages.ts': true,
    'src/tools/snapshot.ts': true,
    'src/utils/TaskRunner.ts': true,
    'src/utils/raceWithSignal.ts': true,
    'src/utils/raceWithTimeout.ts': true,
    'src/utils/zodTransform.ts': true,
    'src/ownership/redactTokens.ts': true,
  };
  const cache = new Map();
  function load(file: string) {
    const relative = path.relative(root, file);
    if (relative === 'src/third_party/index.ts') {
      return {zod, DisposableStack, loadBrowser: async () => ({TimeoutError})};
    }
    // Проверку политик URL покрывает GN; здесь допускается только тестовый маршрут.
    if (relative === 'src/utils/url.ts') {
      return {
        validateUrl: (url: string) => {
          if (url !== 'https://example.test/failed') {
            throw new Error('Unexpected fixture URL');
          }
        },
      };
    }
    if (relative === 'src/third_party/browser.ts') {
      return {
        DevTools: {I18n: {ByteUtilities: {}}},
        CDPSessionEvent: {Disconnected: 'disconnected'},
      };
    }
    if (relative === 'src/ownership/session-state.mjs') {
      return state;
    }
    if (relative === 'src/telemetry/ClearcutLogger.ts') {
      return {ClearcutLogger: {get() {}}};
    }
    if (relative === 'src/config/browser-options.ts') {
      return {BROWSER_CONNECTION_TIMEOUT_MS: 1000};
    }
    if (relative === 'src/config/category-options.ts') {
      return {categoryToFlagName: () => 'categoryNavigation'};
    }
    if (!Object.hasOwn(sources, relative)) {
      return {};
    }
    if (cache.has(file)) {
      return cache.get(file).exports;
    }
    const module: {exports: Record<string, unknown>} = {exports: {}};
    cache.set(file, module);
    const js = ts.transpileModule(readFileSync(file, 'utf8'), {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2023,
        esModuleInterop: true,
      },
    }).outputText;
    new Function('require', 'module', 'exports', js)(
      (name: string) =>
        name.startsWith('.')
          ? load(path.resolve(path.dirname(file), name.replace(/\.js$/, '.ts')))
          : require(name),
      module,
      module.exports,
    );
    return module.exports;
  }
  return load;
}

class TimeoutError extends Error {}

export function sourceResponseRuntime() {
  const load = sourceModules();
  return {
    ...load(path.join(root, 'src/ToolHandler.ts')),
    ...load(path.join(root, 'src/McpResponse.ts')),
    ...load(path.join(root, 'src/NavigationDiagnostic.ts')),
    ...load(path.join(root, 'src/ClickDiagnostic.ts')),
    ...load(path.join(root, 'src/ClickNetwork.ts')),
    ...load(path.join(root, 'src/tools/snapshot.ts')),
    ...load(path.join(root, 'src/tools/pages.ts')),
    ...load(path.join(root, 'src/tools/ToolDefinition.ts')),
    ...load(path.join(root, 'src/utils/TaskRunner.ts')),
    ...load(path.join(root, 'src/utils/errorHandling.ts')),
    TimeoutError,
  };
}

export function sourceOwnershipRuntime() {
  const load = sourceModules();
  return {
    ...load(path.join(root, 'src/ownership/OwnershipStore.ts')),
    ...load(path.join(root, 'src/ownership/TabSession.ts')),
    ...load(path.join(root, 'src/ownership/TabRegistry.ts')),
    ...load(path.join(root, 'src/TabOwnershipContext.ts')),
  };
}

export function sourceBootstrapHandler(stateDirectory: string) {
  const load = sourceModules();
  const {TabSession} = load(path.join(root, 'src/ownership/TabSession.ts'));
  const {ToolHandler} = load(path.join(root, 'src/ToolHandler.ts'));
  const {tabSession} = load(path.join(root, 'src/tools/pages.ts'));
  const {TaskRunner} = load(path.join(root, 'src/utils/TaskRunner.ts'));
  const session = new TabSession({}, stateDirectory);
  const context = {
    captureTabListAdmission() {},
    taskQueue: new TaskRunner().createQueue(),
    bootstrapTabSession: (client: string, id: string) =>
      session.bootstrap(client, id),
  };
  const config = {
    resolved: {categoryNavigation: true, experimentalStructuredContent: true},
  };
  const handler = new ToolHandler(
    tabSession(config.resolved),
    config,
    async () => context,
    () => {},
  );
  return {session, handler};
}
