/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {runInstallerCli} from '../omp/install.mjs';

export {installOmpBrowser} from '../omp/install.mjs';

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await runInstallerCli(process.argv.slice(2)); }
  catch (error) {
    const messages = {
      OMP_BROWSER_ARGUMENTS_INVALID: 'Use explicit absolute --plugin-dir and, for a clean install, --profile paths without traversal.',
      OMP_BROWSER_PROFILE_UNSUPPORTED: 'Provide a private current-format --profile with this candidate launcher for the initial install; preserve the managed profile afterward.',
      OMP_BROWSER_PLUGIN_CONFLICT: 'The native OMP registration is foreign, disabled or inconsistent. Its owner must resolve the conflict before retrying.',
      OMP_BROWSER_GENERIC_ROUTE_CONFLICT: 'The native generic config must be valid and chrome-devtools must be absent or explicitly disabled by its owner. No route was changed.',
      OMP_BROWSER_INSTALL_FAILED: 'The API 2 package or managed installation could not be verified safely. Preserve the store and inspect the refusal before retrying.',
    };
    const code = Object.hasOwn(messages, error?.code) ? error.code : 'OMP_BROWSER_INSTALL_FAILED';
    console.error(`${code}: ${messages[code]}`);
    process.exitCode = 2;
  }
}
