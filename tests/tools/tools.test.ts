// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {createTools} from '../../src/tools/tools.js';
import {createMockParsedArguments} from '../mocks.js';

describe('createTools', () => {
  it('has unique tool names', () => {
    const serverArgs = createMockParsedArguments();

    const names = createTools(serverArgs).map(tool => tool.name);

    assert.strictEqual(new Set(names).size, names.length);
  });

  it('registers full tools without former compact tools or legacy network mocks', () => {
    const names = createTools(createMockParsedArguments()).map(
      tool => tool.name,
    );
    for (const name of [
      'navigate',
      'evaluate',
      'screenshot',
      'mock_network',
      'remove_network_mock',
    ]) {
      assert.ok(!names.includes(name));
    }
    for (const name of [
      'navigate_page',
      'evaluate_script',
      'take_screenshot',
      'screencast_start',
      'screencast_stop',
      'add_network_override',
      'list_network_overrides',
      'remove_network_override',
      'clear_network_overrides',
    ]) {
      assert.ok(names.includes(name));
    }
  });
});
