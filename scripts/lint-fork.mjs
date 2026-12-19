// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import fs from 'node:fs';
import path from 'node:path';

/** @param {import('./lint-fork.mjs').ForkLintOptions} options */
export function runForkLint(options) {
  const originals = new Map();
  for (const file of options.files) {
    const source = path.join(options.sourceDir, file);
    const destination = path.join(options.fixtureDir, file);
    fs.mkdirSync(path.dirname(destination), {recursive: true});
    if (options.fix && /\.(?:[cm]?js|ts|css)$/.test(file)) {
      originals.set(file, fs.readFileSync(source));
    }
    fs.copyFileSync(source, destination);
  }

  try {
    options.runLint();
  } finally {
    // Исправления линтера возвращаются в форк, не затирая новые правки автора.
    for (const [file, original] of originals) {
      const source = path.join(options.sourceDir, file);
      const destination = path.join(options.fixtureDir, file);
      if (fs.readFileSync(destination).equals(original)) {
        continue;
      }
      if (
        !fs.lstatSync(source, {throwIfNoEntry: false})?.isFile() ||
        !fs.readFileSync(source).equals(original)
      ) {
        throw new Error(`Source changed while linting: ${file}`);
      }
      fs.copyFileSync(destination, source);
    }
  }
}
