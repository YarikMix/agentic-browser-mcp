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

  for (const mode of [
    {},
    {slim: true},
    {viaCli: true},
    {slim: true, viaCli: true},
  ]) {
    it(`never registers legacy network mocks for ${JSON.stringify(mode)}`, () => {
      const tools = createTools(
        createMockParsedArguments({
          ...mode,
          categoryNetworkMocks: true,
        }),
      );
      const names = tools.map(tool => tool.name);
      assert.ok(!names.includes('mock_network'));
      assert.ok(!names.includes('remove_network_mock'));
      if (!mode.slim) {
        for (const name of [
          'add_network_override',
          'list_network_overrides',
          'remove_network_override',
          'clear_network_overrides',
        ]) {
          assert.ok(names.includes(name));
        }
      }
    });
  }
});
