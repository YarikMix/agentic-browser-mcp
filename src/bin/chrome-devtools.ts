#!/usr/bin/env node

// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import process from 'node:process';

import {runCli} from '../daemon/chrome-devtools-cli.js';
import {hideBin} from '../third_party/cli.js';

process.title = 'chrome-devtools';

const exitCode = await runCli(hideBin(process.argv));
if (exitCode !== 0) {
  process.exit(exitCode);
}
