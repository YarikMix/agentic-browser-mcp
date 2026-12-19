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
  catch {
    console.error('OMP_BROWSER_INSTALL_FAILED: Native OMP profile or managed installation could not be verified safely.');
    process.exitCode = 2;
  }
}
