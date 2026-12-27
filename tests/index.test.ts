// Copyright 2025 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import {Client, type ClientCapabilities} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';

import {getOffByDefaultCategories} from '../src/config/category-options.js';
import type {TextContent} from '../src/third_party/index.js';
import type {ToolCategory} from '../src/tools/categories.js';
import {createTools} from '../src/tools/tools.js';

import {createMockParsedArguments} from './mocks.js';
import {
  createTempDir,
  getExecutablePath,
  stabilizeStructuredContent,
} from './utils.js';

// Each test starts its own server process, so the tests run in parallel. Most
// of the test time is server start and waits, not CPU work.
describe('e2e', {concurrency: true}, () => {
  async function withClient(
    cb: (client: Client) => Promise<void>,
    extraArgs: string[] = [],
    options: {
      capabilities?: ClientCapabilities;
      versionNegotiation?: {mode: 'auto' | 'legacy' | {pin: string}};
    } = {},
  ) {
    using ownershipDir = createTempDir('mcp-subprocess-ownership-');
    let attempt = 1;
    while (attempt <= 3) {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          path.resolve(
            import.meta.dirname,
            '../src/bin/chrome-devtools-mcp.js',
          ),
          '--tabOwnershipDir',
          ownershipDir.path,
          '--headless',
          '--isolated',
          '--executable-path',
          await getExecutablePath(),
          ...extraArgs,
        ],
        env: {...process.env, CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true'},
      });
      const client = new Client(
        {
          name: 'e2e-test',
          version: '1.0.0',
        },
        {
          capabilities: options.capabilities ?? {},
          ...(options.versionNegotiation
            ? {versionNegotiation: options.versionNegotiation}
            : {}),
        },
      );

      try {
        await client.connect(transport);
        await cb(client);
        return;
      } catch (error) {
        if (
          attempt === 3 ||
          !(error instanceof Error) ||
          (!error.message.includes('timed out') &&
            !error.message.includes('timeout'))
        ) {
          throw error;
        }
        attempt++;
        await new Promise(r => setTimeout(r, 1000));
      } finally {
        try {
          await client.close();
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  async function createPage(client: Client): Promise<number> {
    const result = await client.callTool({
      name: 'new_page',
      arguments: {url: 'about:blank'},
    });
    assert.strictEqual(
      result.isError,
      undefined,
      JSON.stringify(result.content),
    );
    const structuredContent = result.structuredContent;
    assert.ok(structuredContent && typeof structuredContent === 'object');
    assert.ok('createdPage' in structuredContent);
    const page = structuredContent.createdPage;
    assert.ok(page && typeof page === 'object' && 'id' in page);
    assert.ok(typeof page.id === 'number');
    return page.id;
  }

  it('connects and negotiates 2026-07-28 era', async () => {
    await withClient(
      async client => {
        const result = await client.callTool({
          name: 'list_pages',
          arguments: {},
        });
        assert.ok(result.content);
      },
      [],
      {versionNegotiation: {mode: 'auto'}},
    );
  });

  it('calls a tool', async t => {
    await withClient(async client => {
      const result = await client.callTool({
        name: 'list_pages',
        arguments: {},
      });
      t.assert.snapshot(stabilizeStructuredContent(result.content));
    });
  });

  it('calls a tool multiple times', async t => {
    await withClient(async client => {
      let result = await client.callTool({
        name: 'list_pages',
        arguments: {},
      });
      result = await client.callTool({
        name: 'list_pages',
        arguments: {},
      });
      t.assert.snapshot(stabilizeStructuredContent(result.content));
    });
  });

  it('has all tools with off by default categories', async () => {
    await withClient(
      async client => {
        const {tools} = await client.listTools();
        const exposedNames = tools.map(t => t.name).sort();
        const definedNames = await getToolsWithFilteredCategories();
        definedNames.push('get_server_version');
        assert.ok(exposedNames.includes('get_server_version'));
        assert.ok(exposedNames.includes('manage_page_ownership'));
        definedNames.sort();
        assert.deepStrictEqual(exposedNames, definedNames);
      },
      getOffByDefaultCategories().map(category => `--category-${category}`),
    );
  });

  it('has all tools', async () => {
    await withClient(async client => {
      const {tools} = await client.listTools();
      const exposedNames = tools.map(t => t.name).sort();
      const definedNames = await getToolsWithFilteredCategories(
        getOffByDefaultCategories(),
      );
      definedNames.push('get_server_version');
      assert.ok(exposedNames.includes('get_server_version'));
      assert.ok(exposedNames.includes('manage_page_ownership'));
      definedNames.sort();
      assert.deepStrictEqual(exposedNames, definedNames);
    });
  });

  it('has experimental third-party developer tools', async () => {
    await withClient(
      async client => {
        const {tools} = await client.listTools();
        const listThirdPartyDeveloperTools = tools.find(
          t => t.name === 'list_3p_developer_tools',
        );
        assert.ok(listThirdPartyDeveloperTools);
      },
      ['--category-experimental-third-party'],
    );
  });

  it('has experimental extensions tools', async () => {
    await withClient(
      async client => {
        const {tools} = await client.listTools();
        const installExtension = tools.find(
          t => t.name === 'install_extension',
        );
        assert.ok(installExtension);
      },
      ['--category-extensions'],
    );
  });

  it('has experimental vision tools', async () => {
    await withClient(
      async client => {
        const {tools} = await client.listTools();
        const clickAt = tools.find(t => t.name === 'click_at');
        assert.ok(clickAt);
      },
      ['--experimental-vision'],
    );
  });

  it('has experimental interop tools', async () => {
    await withClient(
      async client => {
        const {tools} = await client.listTools();
        const getTabId = tools.find(t => t.name === 'get_tab_id');
        assert.ok(getTabId);
      },
      ['--experimental-interop-tools'],
    );
  });

  it('has experimental webmcp', async () => {
    await withClient(
      async client => {
        const {tools} = await client.listTools();
        const listWebMcpTools = tools.find(t => t.name === 'list_webmcp_tools');
        const executeWebMcpTool = tools.find(
          t => t.name === 'execute_webmcp_tool',
        );
        assert.ok(listWebMcpTools);
        assert.ok(executeWebMcpTool);
      },
      ['--categoryExperimentalWebmcp'],
    );
  });

  it('has memory debugging tools', async () => {
    await withClient(
      async client => {
        const {tools} = await client.listTools();
        const getHeapSnapshotSummary = tools.find(
          t => t.name === 'get_heapsnapshot_summary',
        );
        assert.ok(getHeapSnapshotSummary);
      },
      ['--memoryDebugging'],
    );
  });

  it('evaluates inline and local JavaScript through server MCP with explicit roots', async () => {
    using directory = createTempDir('evaluate-script-server-');
    const sourcePath = path.join(directory.path, 'script.js');
    await fs.writeFile(
      sourcePath,
      'document.title = "Local script"; document.title',
      'utf8',
    );

    await withClient(
      async client => {
        const pageId = await createPage(client);
        const inline = await client.callTool({
          name: 'evaluate_script',
          arguments: {pageId, function: '() => 6 * 7'},
        });
        assert.strictEqual(
          inline.isError,
          undefined,
          JSON.stringify(inline.content),
        );
        const inlineText = inline.content[0];
        assert.ok(inlineText?.type === 'text');
        const jsonResult = inlineText.text.match(/```json\n([\s\S]*?)\n```/);
        assert.ok(jsonResult, inlineText.text);
        assert.strictEqual(JSON.parse(jsonResult[1]), 42);

        for (const {source, fileName} of [
          {source: sourcePath, fileName: 'path-result.json'},
          {source: pathToFileURL(sourcePath).href, fileName: 'url-result.json'},
        ]) {
          const outputPath = path.join(directory.path, fileName);
          const result = await client.callTool({
            name: 'evaluate_script',
            arguments: {
              pageId,
              sourcePath: source,
              format: 'script',
              filePath: outputPath,
            },
          });
          assert.strictEqual(
            result.isError,
            undefined,
            JSON.stringify(result.content),
          );
          assert.strictEqual(
            JSON.parse(await fs.readFile(outputPath, 'utf8')),
            'Local script',
          );
        }
      },
      [`--filesystemRoot=${directory.path}`, '--experimentalStructuredContent'],
    );
  });

  it('records and reads a custom performance track through server MCP', async () => {
    await withClient(
      async client => {
        const pageId = await createPage(client);

        for (const request of [
          {name: 'emulate', arguments: {pageId, cpuThrottlingRate: 2}},
          {
            name: 'performance_start_trace',
            arguments: {pageId, reload: false, autoStop: false},
          },
          {
            name: 'evaluate_script',
            arguments: {
              pageId,
              function: `() => {
                performance.mark('server-start');
                performance.measure('Server render', {
                  start: 'server-start',
                  detail: {
                    devtools: {
                      dataType: 'track-entry',
                      track: 'Server Runtime',
                      trackGroup: 'Server',
                    },
                  },
                });
              }`,
            },
          },
        ]) {
          const result = await client.callTool(request);
          assert.strictEqual(
            result.isError,
            undefined,
            JSON.stringify(result.content),
          );
        }
        const stopped = await client.callTool({
          name: 'performance_stop_trace',
          arguments: {pageId},
        });
        assert.strictEqual(
          stopped.isError,
          undefined,
          JSON.stringify(stopped.content),
        );
        assert.match(
          JSON.stringify(stopped.content),
          /The performance trace has been stopped\./,
        );
        assert.match(JSON.stringify(stopped.content), /CPU throttling: 2x/);

        const customTrack = await client.callTool({
          name: 'performance_analyze_custom_track',
          arguments: {
            pageId,
            trackName: 'Server Runtime',
            trackGroup: 'Server',
          },
        });
        assert.strictEqual(
          customTrack.isError,
          undefined,
          JSON.stringify(customTrack.content),
        );
        assert.match(JSON.stringify(customTrack.content), /Server render/);
        assert.match(
          JSON.stringify(customTrack.content),
          /Track: Server Runtime/,
        );
      },
      ['--performanceCrux=false', '--experimentalStructuredContent'],
    );
  });

  it('can disable javascript evaluation tools', async () => {
    await withClient(
      async client => {
        const {tools} = await client.listTools();
        const evaluateScript = tools.find(t => t.name === 'evaluate_script');
        assert.strictEqual(evaluateScript, undefined);
      },
      ['--no-javascript-evaluation'],
    );
  });

  it('updates roots when client notifies', async () => {
    const roots = [{uri: 'file:///test-root', name: 'test-root'}];
    let resolvePromise: () => void;
    const promise = new Promise<void>(resolve => {
      resolvePromise = resolve;
    });

    await withClient(
      async client => {
        client.setRequestHandler('roots/list', () => {
          resolvePromise();
          return {roots};
        });

        await client.notification({
          method: 'notifications/roots/list_changed',
        });

        // Wait for the server to process the notification and request roots
        await promise;
      },
      [],
      {
        capabilities: {
          roots: {listChanged: true},
        },
      },
    );
  });

  it('combines configured filesystem roots with client roots', async () => {
    using configuredRoot = createTempDir('.configured-root-', os.homedir());
    using clientRoot = createTempDir('.client-root-', os.homedir());

    await withClient(
      async client => {
        client.setRequestHandler('roots/list', () => {
          return {
            roots: [
              {uri: pathToFileURL(clientRoot.path).href, name: 'client-root'},
            ],
          };
        });

        for (const outputPath of [
          path.join(configuredRoot.path, 'configured.png'),
          path.join(clientRoot.path, 'client.png'),
        ]) {
          const result = await client.callTool({
            name: 'take_screenshot',
            arguments: {pageId: 1, filePath: outputPath},
          });
          assert.strictEqual(result.isError, undefined);
          const content = result.content as TextContent[];
          assert.match(content[0].text, /Saved screenshot to/);
        }
      },
      [`--filesystem-root=${configuredRoot.path}`],
      {
        capabilities: {
          roots: {listChanged: true},
        },
      },
    );
  });

  it('denies file access if roots list is empty', async () => {
    await withClient(
      async client => {
        client.setRequestHandler('roots/list', () => {
          return {roots: []};
        });

        const result = await client.callTool({
          name: 'take_screenshot',
          arguments: {
            pageId: 1,
            filePath: path.resolve(os.homedir(), 'test.png'),
          },
        });

        assert.strictEqual(result.isError, true);
        const content = result.content as TextContent[];
        assert.match(content[0].text, /Access denied/);
      },
      [],
      {
        capabilities: {
          roots: {listChanged: true},
        },
      },
    );
  });

  it('allows file access if roots capability is missing', async () => {
    using tempDir = createTempDir();
    await withClient(
      async client => {
        // Use os.tmpdir() rather than a hardcoded /tmp path.
        // On macOS, os.tmpdir() returns /var/folders/... (not /tmp), so a
        // hardcoded /tmp path is outside the allowed root after the
        // validatePath fix and would be rejected with Access denied.
        const result = await client.callTool({
          name: 'take_screenshot',
          arguments: {
            pageId: 1,
            filePath: path.join(tempDir.path, 'test.png'),
          },
        });

        assert.strictEqual(result.isError, undefined);
        const content = result.content as TextContent[];
        assert.match(content[0].text, /Saved screenshot to/);
      },
      [],
      {
        capabilities: {},
      },
    );
  });

  it('makes concurrent first calls wait for the same roots/list', async () => {
    const fixturesRoot = path.resolve('tests/fixtures');
    await withClient(
      async client => {
        // Answers late enough that both calls start before the roots arrive.
        // Browserless tools hold no lock, so without a shared initial roots
        // request the second call validates its path against no roots.
        client.setRequestHandler('roots/list', async () => {
          await new Promise(resolve => setTimeout(resolve, 1_000));
          return {
            roots: [{uri: pathToFileURL(fixturesRoot).href, name: 'fixtures'}],
          };
        });

        const results = await Promise.all([
          client.callTool({
            name: 'get_heapsnapshot_summary',
            arguments: {
              filePath: path.join(fixturesRoot, 'example.heapsnapshot'),
            },
          }),
          client.callTool({
            name: 'get_heapsnapshot_summary',
            arguments: {
              filePath: path.join(fixturesRoot, 'example.heapsnapshot'),
            },
          }),
        ]);

        for (const result of results) {
          const content = result.content as TextContent[];
          assert.strictEqual(result.isError, undefined, content[0]?.text);
        }
      },
      ['--memoryDebugging'],
      {
        capabilities: {
          roots: {listChanged: true},
        },
      },
    );
  });

  it('does not block tools if the client never answers roots/list', async () => {
    await withClient(
      async client => {
        // A client that negotiates roots but never responds. getContext()
        // awaits updateRoots() while holding the context lock, so an unbounded
        // request would stall this call for the SDK default of 60s.
        client.setRequestHandler('roots/list', () => {
          return new Promise<never>(() => {
            // Intentionally never settles
          });
        });

        const start = Date.now();
        // Raise the client-side timeout above the SDK default so an unbounded
        // roots request surfaces as the assertion below rather than a timeout
        const result = await client.callTool(
          {
            name: 'list_pages',
            arguments: {},
          },
          {timeout: 90_000},
        );
        const elapsed = Date.now() - start;

        assert.strictEqual(result.isError, undefined);
        // Bounded roots request plus browser launch settles well under this,
        // leaving room for a slow CI runner while still catching the 60s stall
        assert.ok(
          elapsed < 45_000,
          `list_pages took ${elapsed}ms, expected the bounded roots request to settle well before the 60s SDK default`,
        );
      },
      [],
      {
        capabilities: {
          roots: {listChanged: true},
        },
      },
    );
  });

  it('still applies roots from a client slower than the bound', async () => {
    using workspace = createTempDir('.roots-slow-client-', os.homedir());
    await withClient(
      async client => {
        // Answers after the bound the blocking call uses, so the roots only
        // arrive via the background listing
        client.setRequestHandler('roots/list', async () => {
          await new Promise(resolve => setTimeout(resolve, 6_000));
          return {
            roots: [
              {uri: pathToFileURL(workspace.path).href, name: 'workspace'},
            ],
          };
        });

        await client.callTool({name: 'list_pages', arguments: {}});

        // Retries until the background listing delivers the roots, instead of
        // a fixed wait.
        const deadline = Date.now() + 10_000;
        let result: Awaited<ReturnType<Client['callTool']>>;
        do {
          result = await client.callTool({
            name: 'take_screenshot',
            arguments: {
              pageId: 1,
              filePath: path.join(workspace.path, 'shot.png'),
            },
          });
          if (!result.isError) {
            break;
          }
          await new Promise(resolve => setTimeout(resolve, 250));
        } while (Date.now() < deadline);

        // Asserted before isError so a denial reports the path it rejected
        const content = result.content as TextContent[];
        assert.match(content[0].text, /Saved screenshot to/);
        assert.strictEqual(result.isError, undefined);
      },
      [],
      {
        capabilities: {
          roots: {listChanged: true},
        },
      },
    );
  });

  describe('Dialogs', {concurrency: true}, () => {
    function getFirstText(
      result: Awaited<ReturnType<Client['callTool']>>,
    ): string {
      const first = Array.isArray(result.content)
        ? result.content[0]
        : undefined;
      return first && 'text' in first && typeof first.text === 'string'
        ? first.text
        : '';
    }

    async function createNewPageAndTriggerDialog(client: Client) {
      // Navigate to a page with a button that triggers a dialog on click
      const newPageResult = await client.callTool({
        name: 'new_page',
        arguments: {
          url: `data:text/html,<button id="test" onclick="alert('test dialog')">Click me</button>`,
        },
      });
      if (newPageResult.isError) {
        throw new Error(getFirstText(newPageResult));
      }

      const snapshotResult = await client.callTool({
        name: 'take_snapshot',
        arguments: {
          pageId: 2,
        },
      });
      if (snapshotResult.isError) {
        throw new Error(getFirstText(snapshotResult));
      }

      const snapshotText = getFirstText(snapshotResult);
      const match = snapshotText.match(/uid=(\d+_\d+)\s+button "Click me"/);
      const uid = match ? match[1] : '1_1';

      // Trigger the dialog
      const result = await client.callTool({
        name: 'click',
        arguments: {
          pageId: 2,
          uid,
        },
      });
      if (result.isError) {
        throw new Error(getFirstText(result));
      }

      return result;
    }

    it('returns blocked message when dialog is opened during tool execution', async () => {
      await withClient(async client => {
        const result = await createNewPageAndTriggerDialog(client);
        assert.ok(
          result.structuredContent &&
            typeof result.structuredContent === 'object',
        );
        const diagnostic = Reflect.get(
          result.structuredContent,
          'clickDiagnostic',
        );
        assert.ok(diagnostic && typeof diagnostic === 'object');
        assert.ok(
          ['attempted', 'returned'].includes(
            Reflect.get(diagnostic, 'dispatch'),
          ),
        );
        assert.equal(Reflect.get(diagnostic, 'button'), 'left');
        assert.equal(Reflect.get(diagnostic, 'count'), 1);
        const lines = getFirstText(result).split('\n');
        assert.ok(
          [
            'Native click input returned',
            'Native click input was attempted; a dialog interrupted the action',
          ].includes(lines[0]),
        );
        assert.deepEqual(lines.slice(1, 4), [
          '# Open dialog',
          'alert: test dialog.',
          'Call handle_dialog to handle it before continuing.',
        ]);
        assert.deepEqual(lines.slice(4), [
          JSON.stringify({clickDiagnostic: diagnostic}),
        ]);
      });
    });

    it('when dialog is open and tool is blocked, returns an error', async () => {
      await withClient(async client => {
        await createNewPageAndTriggerDialog(client);
        const result = await client.callTool({
          name: 'take_screenshot',
          arguments: {
            pageId: 2,
            // Use os.tmpdir() so validatePath passes on macOS/Windows before
            // reaching the dialog-blocked check.
            filePath: path.join(os.tmpdir(), 'test.png'),
          },
        });

        assert.strictEqual(result.isError, true);
        assert.match(getFirstText(result), /Call handle_dialog/);
        assert.match(getFirstText(result), /Error: A dialog is open/);
        assert.match(
          JSON.stringify(result.structuredContent),
          /A dialog is open \(alert: test dialog\)/,
        );
      });
    });

    it('when dialog is open and tool is not blocked, executes tool', async t => {
      await withClient(async client => {
        await createNewPageAndTriggerDialog(client);
        const result = await client.callTool({
          name: 'new_page',
          arguments: {
            url: `data:text/html,<h1>New</h1>`,
          },
        });

        t.assert.snapshot(stabilizeStructuredContent(result));
      });
    });

    it('when dialog is open, evaluate_script returns an error', async () => {
      await withClient(async client => {
        await createNewPageAndTriggerDialog(client);
        const result = await client.callTool(
          {
            name: 'evaluate_script',
            arguments: {
              pageId: 2,
              function: '() => 1',
            },
          },
          {timeout: 10_000},
        );

        assert.strictEqual(result.isError, true);
        assert.match(getFirstText(result), /A dialog is open \(alert:/);
      });
    });
  });
});

async function getToolsWithFilteredCategories(
  categories: ToolCategory[] = [],
): Promise<string[]> {
  const args = createMockParsedArguments();
  return createTools(args)
    .filter(
      tool =>
        !tool.annotations.conditions?.some(condition => !args[condition]) &&
        !categories.includes(tool.annotations.category),
    )
    .map(tool => tool.name);
}
