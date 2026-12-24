// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import fs from 'node:fs';

export function prepareEvalPrompt(prompt, skillPath) {
  if (skillPath === undefined) {
    return prompt;
  }
  const skill = fs.readFileSync(skillPath, 'utf8');
  return `${skill}\n\n---\n\n${prompt}`;
}
