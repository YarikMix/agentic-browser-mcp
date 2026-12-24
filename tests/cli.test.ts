/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 * Изменено в независимом форке agentic-browser-mcp.
 */

import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {DEFAULT_MAX_NAVIGATION_SAVED} from '../src/collectors/constants.js';
import {ConfigLocator} from '../src/config/ConfigLocator.js';
import {ConfigParser} from '../src/config/ConfigParser.js';
import {
  mcpOptions,
  DEFAULT_FILESYSTEM_ROOT,
  MAX_NAVIGATION_SAVED_LIMIT,
} from '../src/config/mcp-options.js';
import {puppeteerOptions} from '../src/config/puppeteer-options.js';
import {computeFlagUsage} from '../src/telemetry/flagUtils.js';

import {createTempFile} from './utils.js';

function parseConfig(argv: string[], env: NodeJS.ProcessEnv = {}) {
  const locator = new ConfigLocator();
  sinon.stub(locator, 'locate').returns(undefined);
  return new ConfigParser(
    '0.0.0',
    ['node', 'main.js', ...argv],
    env,
    false,
    locator,
  ).parse();
}

describe('cli args parsing', () => {
  const defaultArgs = {
    tabOwnershipDir: path.join(
      os.homedir(),
      '.cache',
      'chrome-devtools-mcp',
      'tab-ownership',
      'v1',
    ),
    categoryInput: true,
    categoryNavigation: true,
    categoryEmulation: true,
    categoryPerformance: true,
    categoryNetwork: true,
    categoryDebugging: true,
    categoryMemory: true,
    autoConnect: false,
    headless: false,
    isolated: false,
    acceptInsecureCerts: false,
    performanceCrux: true,
    usageStatistics: true,
    javascriptEvaluation: true,
    bringPagesToFront: true,
    fileNavigations: true,
    backgroundNewPages: false,
    redactNetworkHeaders: false,
    allowUnrestrictedPaths: false,
    filesystemRoot: DEFAULT_FILESYSTEM_ROOT,
    experimentalDevtools: false,
    experimentalVision: false,
    experimentalToonFormat: false,
    experimentalIncludeAllPages: false,
    experimentalInteropTools: false,
    memoryDebugging: false,
    experimentalStructuredContent: false,
    pageIdRouting: true,
    sourceMaps: true,
    maxNavigationSaved: 3,
    clearcutIncludePidHeader: false,
    screenshotFormat: 'png',
    devtoolsComments: true,
    watchConfig: false,
  };

  it('parses with default args', async () => {
    const args = parseConfig([]);
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      channel: 'stable',
    });
  });

  for (const flag of ['--viaCli', '--via-cli', '--no-via-cli', '--daemon']) {
    it(`rejects the removed client startup flag: ${flag}`, () => {
      assert.throws(() => parseConfig([flag]), /Unknown arguments?: /);
    });
  }

  for (const flag of [
    '--slim',
    '--no-slim',
    '--slim=false',
    '--experimentalScreencast',
    '--experimental-screencast=false',
    '--experimentalFfmpegPath=private-value',
    '--experimental-ffmpeg-path=private-value',
    '--experimentalScreencastFps=10',
    '--experimental-screencast-fps=10',
  ]) {
    it(`rejects the removed recording or tool mode before config access: ${flag}`, () => {
      const locator = new ConfigLocator();
      const locate = sinon.stub(locator, 'locate');
      const parser = new ConfigParser(
        '0.0.0',
        ['node', 'main.js', flag],
        {},
        false,
        locator,
      );
      assert.throws(() => parser.parse(), /Unknown arguments?: /);
      sinon.assert.notCalled(locate);
    });
  }

  for (const option of [
    'slim',
    'experimentalScreencast',
    'experimentalFfmpegPath',
    'experimentalScreencastFps',
  ]) {
    it(`rejects the removed config option ${option}`, () => {
      assert.throws(
        () =>
          ConfigParser.parseConfigFile(
            'config.json',
            JSON.stringify({[option]: true}),
          ),
        /Unknown arguments?: /,
      );
    });
  }

  it('rejects the removed client mode in a config file', () => {
    assert.throws(
      () => ConfigParser.parseConfigFile('config.json', '{"viaCli":true}'),
      /Unknown arguments?: .*viaCli/,
    );
  });

  it('parses with browser url', async () => {
    const args = parseConfig(['--browserUrl', 'http://localhost:3000']);
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      browserUrl: 'http://localhost:3000',
    });
  });

  for (const argv of [
    ['--unrecognized'],
    ['--browserURL', 'private-option-value'],
    ['--unrecognized=private-option-value'],
    ['--no-unrecognized', 'private-option-value'],
    ['--unrecognized.nested=private-option-value'],
    ['--headless.nested=private-option-value'],
    ['--browserUrl.nested=private-option-value'],
    ['--category-experimentalWebmcp.nested=private-option-value'],
    ['positional-private-value', '--unrecognized', 'private-option-value'],
  ]) {
    it(`rejects unknown server options without exposing values: ${argv[0]}`, () => {
      assert.throws(
        () => parseConfig(argv),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /Unknown arguments?: /);
          assert.doesNotMatch(error.message, /private.*value/);
          return true;
        },
      );
    });
  }

  it('rejects unknown options before locating or creating configuration', () => {
    const locator = new ConfigLocator();
    const locate = sinon
      .stub(locator, 'locate')
      .throws(new Error('Config read'));
    const parser = new ConfigParser(
      '0.0.0',
      ['node', 'main.js', '--unrecognized=private-option-value'],
      {},
      false,
      locator,
    );
    const resolve = sinon.stub(parser, 'parseConfigFile');
    assert.throws(
      () => parser.parseConfig(),
      /Unknown arguments?: .*unrecognized/,
    );
    sinon.assert.notCalled(locate);
    sinon.assert.notCalled(resolve);
  });

  it('rejects unknown options on reload before the first parse', () => {
    const parser = new ConfigParser(
      '0.0.0',
      ['node', 'main.js', '--unrecognized=private-option-value'],
      {},
      false,
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(
        () => parser.reloadConfig(),
        /Unknown arguments?: .*unrecognized/,
      );
    }
  });

  it('ignores positional values rather than treating them as option names', () => {
    const args = parseConfig([
      'positional-private-value',
      '--headless',
      '--',
      '--literal-private-value',
    ]);
    assert.strictEqual(args.headless, true);
  });

  it('preserves supported camel, dashed, mixed and negated options together', () => {
    const args = parseConfig([
      '--headless',
      '--user-data-dir',
      '/tmp/synthetic-profile',
      '--category-experimentalWebmcp',
      '--category-experimentalThirdParty',
      '--no-bring-pages-to-front',
    ]);
    assert.strictEqual(args.headless, true);
    assert.strictEqual(args.userDataDir, '/tmp/synthetic-profile');
    assert.strictEqual(args.categoryExperimentalWebmcp, true);
    assert.strictEqual(args.categoryExperimentalThirdParty, true);
    assert.strictEqual(args.bringPagesToFront, false);
  });

  for (const flag of ['--help', '--version']) {
    it(`preserves server ${flag} output`, () => {
      const parser = new ConfigParser(
        '0.0.0',
        ['node', 'main.js', flag],
        {},
        false,
      );
      const cli = parser.buildCliParser().exitProcess(false);
      sinon.stub(parser, 'buildCliParser').returns(cli);
      const output = sinon.stub(console, 'log');
      parser.parseCliArgs();
      sinon.assert.calledWithMatch(
        output,
        flag === '--help' ? /Options:/ : /0\.0\.0/,
      );
    });
  }

  for (const flag of [
    '--categoryNetworkMocks',
    '--category-network-mocks',
    '--no-category-network-mocks',
  ]) {
    it(`rejects the removed network mocks flag: ${flag}`, () => {
      assert.throws(
        () => parseConfig([flag]),
        /Unknown arguments?: .*categoryNetworkMocks/,
      );
    });
  }

  it('rejects the removed network mocks category in a config file', () => {
    assert.throws(
      () =>
        ConfigParser.parseConfigFile(
          '/tmp/browser-config.json',
          '{"categoryNetworkMocks":true}',
        ),
      /Unknown argument.*categoryNetworkMocks/,
    );
  });

  it('parses mixed-form option names', async () => {
    const args = parseConfig(['--category-experimentalWebmcp']);

    assert.strictEqual(args.categoryExperimentalWebmcp, true);
  });

  it('parses with user data dir', async () => {
    const args = parseConfig(['--user-data-dir', '/tmp/chrome-profile']);
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      channel: 'stable',
      userDataDir: '/tmp/chrome-profile',
    });
  });

  it('parses an empty browser url', async () => {
    const args = parseConfig(['--browserUrl', ''], {});
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      channel: 'stable',
      browserUrl: undefined,
    });
  });

  it('rejects browser urls without an http or https scheme', async () => {
    for (const value of [
      'localhost:9222',
      'ws://127.0.0.1:9222',
      'file:///tmp/chrome',
      'chrome://inspect',
    ]) {
      assert.throws(
        () => parseConfig(['--browserUrl', value]),
        /must use http:\/\/ or https:\/\/ protocol/,
      );
    }
  });

  it('parses with executable path', async () => {
    const args = parseConfig(['--executablePath', '/tmp/test 123/chrome']);
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      executablePath: '/tmp/test 123/chrome',
    });
  });

  it('parses viewport', async () => {
    const args = parseConfig(['--viewport', '888x777']);
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      channel: 'stable',
      viewport: {
        width: 888,
        height: 777,
      },
    });
  });

  it('rejects non-positive viewport dimensions', async () => {
    const coerce = puppeteerOptions.viewport.coerce;
    assert.ok(coerce);

    assert.strictEqual(coerce(undefined), undefined);

    for (const value of [
      '800x-1',
      '-100x800',
      '800x0',
      '0x800',
      'Infinityx600',
      '800xInfinity',
      '1280.5x720',
      '1280x720.5',
    ]) {
      assert.throws(
        () => coerce(value),
        /Invalid viewport\. Expected format is `1280x720` with positive integer width and height\./,
      );
    }
  });

  it('rejects viewports with more than two parts', async () => {
    for (const value of ['1280x720x2', '1280x720xfoo', '1280x720x']) {
      assert.throws(
        () => parseConfig(['--viewport', value]),
        /Invalid viewport\. Expected format is `1280x720` with positive integer width and height\./,
      );
    }
  });

  it('parses chrome args', async () => {
    const args = parseConfig([
      `--chrome-arg='--no-sandbox'`,
      `--chrome-arg='--disable-setuid-sandbox'`,
    ]);
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      channel: 'stable',
      chromeArg: ['--no-sandbox', '--disable-setuid-sandbox'],
    });
  });

  describe('filesystem roots', () => {
    it('parses filesystem roots', async () => {
      const args = parseConfig([
        '--filesystem-root=/tmp/one',
        '--filesystem-root=/tmp/two',
      ]);
      assert.deepStrictEqual(args.filesystemRoot, ['/tmp/one', '/tmp/two']);
    });

    it('parses workspace as an alias for filesystem roots', async () => {
      const args = parseConfig([
        '--workspace=/tmp/one',
        '--workspace=/tmp/two',
      ]);
      assert.deepStrictEqual(args.filesystemRoot, ['/tmp/one', '/tmp/two']);
    });

    it('still accepts unrestricted paths without an explicit root', async () => {
      const args = parseConfig(['--allow-unrestricted-paths']);
      assert.strictEqual(args.allowUnrestrictedPaths, true);
    });

    it('rejects unrestricted paths with a direct filesystem root', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--allow-unrestricted-paths',
            '--filesystem-root=/tmp/one',
          ]),
        /Arguments allowUnrestrictedPaths and filesystemRoot are mutually exclusive/,
      );
    });

    it('rejects a config unrestricted flag with an explicit workspace', async () => {
      using testConfig = createTempFile(
        JSON.stringify({allowUnrestrictedPaths: true}),
        'cd4a.test.config.unrestricted-workspace.json',
      );
      assert.throws(
        () =>
          parseConfig(['--config', testConfig.path, '--workspace=/tmp/one']),
        /Arguments allowUnrestrictedPaths and filesystemRoot are mutually exclusive/,
      );
    });

    it('rejects a config filesystem root with a CLI unrestricted flag', async () => {
      using testConfig = createTempFile(
        JSON.stringify({filesystemRoot: ['/tmp/one']}),
        'cd4a.test.config.root-unrestricted.json',
      );
      assert.throws(
        () =>
          parseConfig([
            '--config',
            testConfig.path,
            '--allow-unrestricted-paths',
          ]),
        /Arguments allowUnrestrictedPaths and filesystemRoot are mutually exclusive/,
      );
    });

    it('lets an explicit false override config unrestricted with a workspace', async () => {
      using testConfig = createTempFile(
        JSON.stringify({allowUnrestrictedPaths: true}),
        'cd4a.test.config.unrestricted-false.json',
      );
      const args = parseConfig([
        '--config',
        testConfig.path,
        '--no-allow-unrestricted-paths',
        '--workspace=/tmp/one',
      ]);
      assert.strictEqual(args.allowUnrestrictedPaths, false);
      assert.deepStrictEqual(args.filesystemRoot, ['/tmp/one']);
    });

    it('retains the default filesystem root when no explicit root is set', async () => {
      const args = parseConfig([]);
      assert.strictEqual(args.filesystemRoot, DEFAULT_FILESYSTEM_ROOT);
    });
  });

  it('parses ignore chrome args', async () => {
    const args = parseConfig([
      `--ignore-default-chrome-arg='--disable-extensions'`,
      `--ignore-default-chrome-arg='--disable-cancel-all-touches'`,
    ]);
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      channel: 'stable',
      ignoreDefaultChromeArg: [
        '--disable-extensions',
        '--disable-cancel-all-touches',
      ],
    });
  });

  it('parses wsEndpoint with ws:// protocol', async () => {
    const args = parseConfig([
      '--wsEndpoint',
      'ws://127.0.0.1:9222/devtools/browser/abc123',
    ]);
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/abc123',
    });
  });

  it('parses wsEndpoint with wss:// protocol', async () => {
    const args = parseConfig([
      '--wsEndpoint',
      'wss://example.com:9222/devtools/browser/abc123',
    ]);
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      wsEndpoint: 'wss://example.com:9222/devtools/browser/abc123',
    });
  });

  it('parses wsHeaders with valid JSON', async () => {
    const args = parseConfig([
      '--wsEndpoint',
      'ws://127.0.0.1:9222/devtools/browser/abc123',
      '--wsHeaders',
      '{"Authorization":"Bearer token","X-Custom":"value"}',
    ]);
    assert.deepStrictEqual(args.wsHeaders, {
      Authorization: 'Bearer token',
      'X-Custom': 'value',
    });
  });

  it('parses disabled category', async () => {
    const args = parseConfig(['--no-category-emulation']);
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      channel: 'stable',
      categoryEmulation: false,
    });
  });
  it('parses auto-connect', async () => {
    const args = parseConfig(['--auto-connect'], {});
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      channel: 'stable',
      autoConnect: true,
    });
  });

  it('rejects invalid screencast fps values', async () => {
    const coerce = mcpOptions.screencastFps.coerce;
    assert.ok(coerce);

    assert.strictEqual(coerce(undefined), undefined);
    assert.strictEqual(coerce(10), 10);

    for (const value of [0, -1, 10.5, Number.NaN]) {
      assert.throws(
        () => coerce(value),
        /Invalid screencastFps .* Expected a positive integer\./,
      );
    }
  });

  it('parses screencast fps without requiring experimental screencast', async () => {
    const args = parseConfig(['--screencast-fps=5']);
    assert.deepStrictEqual(args, {
      ...defaultArgs,
      channel: 'stable',
      screencastFps: 5,
    });
  });

  it('parses usage statistics flag', async () => {
    // Test default (should be true).
    const defaultArgs = parseConfig(['main.js'], {});
    assert.strictEqual(defaultArgs.usageStatistics, true);

    // Test enabling it
    const enabledArgs = parseConfig(['--usage-statistics']);
    assert.strictEqual(enabledArgs.usageStatistics, true);

    // Test disabling it
    const disabledArgs = parseConfig(['--no-usage-statistics']);
    assert.strictEqual(disabledArgs.usageStatistics, false);
  });

  it('parses javascript evaluation flag', async () => {
    // Test default (should be true).
    const defaultArgs = parseConfig(['main.js'], {});
    assert.strictEqual(defaultArgs.javascriptEvaluation, true);

    // Test enabling it
    const enabledArgs = parseConfig(['--javascript-evaluation']);
    assert.strictEqual(enabledArgs.javascriptEvaluation, true);

    // Test disabling it
    const disabledArgs = parseConfig(['--no-javascript-evaluation']);
    assert.strictEqual(disabledArgs.javascriptEvaluation, false);
  });

  it('parses bring pages to front flag', async () => {
    // Test default (should be true).
    const defaultArgs = parseConfig(['main.js'], {});
    assert.strictEqual(defaultArgs.bringPagesToFront, true);

    // Test enabling it
    const enabledArgs = parseConfig(['--bring-pages-to-front']);
    assert.strictEqual(enabledArgs.bringPagesToFront, true);

    // Test disabling it
    const disabledArgs = parseConfig(['--no-bring-pages-to-front']);
    assert.strictEqual(disabledArgs.bringPagesToFront, false);
  });

  it('parses file navigations flag', async () => {
    // Test default (should be true).
    const defaultArgs = parseConfig(['main.js'], {});
    assert.strictEqual(defaultArgs.fileNavigations, true);

    // Test enabling it
    const enabledArgs = parseConfig(['--file-navigations']);
    assert.strictEqual(enabledArgs.fileNavigations, true);

    // Test disabling it
    const disabledArgs = parseConfig(['--no-file-navigations']);
    assert.strictEqual(disabledArgs.fileNavigations, false);

    // The camelCase form is equivalent.
    const camelCaseArgs = parseConfig(['--fileNavigations=false']);
    assert.strictEqual(camelCaseArgs.fileNavigations, false);
  });

  it('respects env variable', async () => {
    // Test default (should be true).
    const defaultArgs = parseConfig(['main.js'], {
      CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true',
    });
    assert.strictEqual(defaultArgs.usageStatistics, false);

    // Test enabling it
    const enabledArgs = parseConfig(['--usage-statistics'], {
      CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true',
    });
    assert.strictEqual(enabledArgs.usageStatistics, false);

    // Test disabling it
    const disabledArgs = parseConfig(['--no-usage-statistics'], {
      CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: 'true',
    });
    assert.strictEqual(disabledArgs.usageStatistics, false);
  });

  it('respects CHROME_DEVTOOLS_MCP_CATEGORY_EXPERIMENTAL_THIRD_PARTY env variable', async () => {
    const enabledByEnv = parseConfig([], {
      CHROME_DEVTOOLS_MCP_CATEGORY_EXPERIMENTAL_THIRD_PARTY: 'true',
    });
    assert.strictEqual(enabledByEnv.categoryExperimentalThirdParty, true);

    const disabledByCli = parseConfig(
      ['--no-category-experimental-third-party'],
      {
        CHROME_DEVTOOLS_MCP_CATEGORY_EXPERIMENTAL_THIRD_PARTY: 'true',
      },
    );
    assert.strictEqual(disabledByCli.categoryExperimentalThirdParty, false);

    using testConfig = createTempFile(
      JSON.stringify({categoryExperimentalThirdParty: false}),
      'cd4a.test.config.third-party.json',
    );
    const disabledByConfig = parseConfig(['--config', testConfig.path], {
      CHROME_DEVTOOLS_MCP_CATEGORY_EXPERIMENTAL_THIRD_PARTY: 'true',
    });
    assert.strictEqual(disabledByConfig.categoryExperimentalThirdParty, false);
  });

  it('parses performance crux flag', async () => {
    const defaultArgs = parseConfig(['main.js']);
    assert.strictEqual(defaultArgs.performanceCrux, true);

    // force enable
    const enabledArgs = parseConfig(['--performance-crux']);
    assert.strictEqual(enabledArgs.performanceCrux, true);

    const disabledArgs = parseConfig(['--no-performance-crux']);
    assert.strictEqual(disabledArgs.performanceCrux, false);
  });

  it('parses blocked-url-pattern flags as array', async () => {
    const defaultArgs = parseConfig(['main.js']);
    assert.strictEqual(defaultArgs.blockedUrlPattern, undefined);

    const singleArgs = parseConfig([
      '--blocked-url-pattern=https://example.com/*',
    ]);
    assert.deepStrictEqual(singleArgs.blockedUrlPattern, [
      'https://example.com/*',
    ]);

    const repeatedArgs = parseConfig([
      '--blocked-url-pattern=https://a.com/*',
      '--blocked-url-pattern=https://b.com/*',
    ]);
    assert.deepStrictEqual(repeatedArgs.blockedUrlPattern, [
      'https://a.com/*',
      'https://b.com/*',
    ]);

    const spaceSeparatedArgs = parseConfig([
      '--blocked-url-pattern',
      'https://a.com/*',
      'https://b.com/*',
    ]);
    assert.deepStrictEqual(spaceSeparatedArgs.blockedUrlPattern, [
      'https://a.com/*',
      'https://b.com/*',
    ]);
  });

  it('parses allowed-url-pattern flags as array', async () => {
    const defaultArgs = parseConfig(['main.js']);
    assert.strictEqual(defaultArgs.allowedUrlPattern, undefined);

    const singleArgs = parseConfig([
      '--allowed-url-pattern=https://example.com/*',
    ]);
    assert.deepStrictEqual(singleArgs.allowedUrlPattern, [
      'https://example.com/*',
    ]);

    const repeatedArgs = parseConfig([
      '--allowed-url-pattern=https://a.com/*',
      '--allowed-url-pattern=https://b.com/*',
    ]);
    assert.deepStrictEqual(repeatedArgs.allowedUrlPattern, [
      'https://a.com/*',
      'https://b.com/*',
    ]);

    const spaceSeparatedArgs = parseConfig([
      '--allowed-url-pattern',
      'https://a.com/*',
      'https://b.com/*',
    ]);
    assert.deepStrictEqual(spaceSeparatedArgs.allowedUrlPattern, [
      'https://a.com/*',
      'https://b.com/*',
    ]);
  });

  it('rejects url-pattern with a regexp group, named group, or partial IPv4 wildcard', async () => {
    assert.throws(
      () =>
        parseConfig([
          String.raw`--blockedUrlPattern=*://(127\.\d+\.\d+\.\d+):*/*`,
        ]),
      /Invalid --blockedUrlPattern .*a regexp group is not enforced/,
    );

    assert.throws(
      () =>
        parseConfig([
          String.raw`--allowedUrlPattern=*://(127\.\d+\.\d+\.\d+):*/*`,
        ]),
      /Invalid --allowedUrlPattern .*a regexp group is not enforced/,
    );

    assert.throws(
      () => parseConfig(['--blockedUrlPattern=*://127.0.0.1::port/secret']),
      /Invalid --blockedUrlPattern .*a ":name" named group is not enforced/,
    );

    assert.throws(
      () => parseConfig(['--allowedUrlPattern=*://127.0.0.1::port/secret']),
      /Invalid --allowedUrlPattern .*a ":name" named group is not enforced/,
    );

    assert.throws(
      () => parseConfig(['--blockedUrlPattern=*://127.0.0.*/*']),
      /Invalid --blockedUrlPattern .*a partial IPv4 wildcard is not enforced/,
    );

    assert.throws(
      () => parseConfig(['--allowedUrlPattern=*://127.0.0.*/*']),
      /Invalid --allowedUrlPattern .*a partial IPv4 wildcard is not enforced/,
    );
  });

  it('rejects when any pattern in multiple url patterns is unenforceable', async () => {
    assert.throws(
      () =>
        parseConfig([
          '--blocked-url-pattern=https://a.com/*',
          String.raw`--blocked-url-pattern=*://example.com/(foo|bar)`,
        ]),
      /Invalid --blockedUrlPattern .*a regexp group is not enforced/,
    );
    assert.throws(
      () =>
        parseConfig([
          '--allowed-url-pattern=https://a.com/*',
          String.raw`--allowed-url-pattern=*://example.com/(foo|bar)`,
        ]),
      /Invalid --allowedUrlPattern .*a regexp group is not enforced/,
    );
  });

  it('rejects url-pattern with invalid syntax', async () => {
    assert.throws(
      () =>
        parseConfig(['--blocked-url-pattern=*://example.com/(unterminated']),
      /Invalid --blockedUrlPattern "\*:\/\/example\.com\/\(unterminated":/,
    );
    assert.throws(
      () =>
        parseConfig(['--allowed-url-pattern=*://example.com/(unterminated']),
      /Invalid --allowedUrlPattern "\*:\/\/example\.com\/\(unterminated":/,
    );
  });

  it('strips an empty blocked-url-pattern', async () => {
    const args = parseConfig(['--blocked-url-pattern']);
    assert.strictEqual(args.blockedUrlPattern, undefined);
  });

  it('allows an empty config blockedUrlPattern with allowed-url-pattern', async () => {
    using testConfig = createTempFile(
      JSON.stringify({blockedUrlPattern: []}),
      'cd4a.test.config.empty-blocked.json',
    );
    const args = parseConfig([
      '--config',
      testConfig.path,
      '--allowed-url-pattern',
      'https://a.com/*',
    ]);
    assert.strictEqual(args.blockedUrlPattern, undefined);
    assert.deepStrictEqual(args.allowedUrlPattern, ['https://a.com/*']);
  });

  it('rejects an empty allowed-url-pattern', async () => {
    assert.throws(
      () => parseConfig(['--allowed-url-pattern']),
      /Invalid --allowedUrlPattern: at least one pattern is required/,
    );
  });

  it('rejects an empty config allowedUrlPattern', async () => {
    using testConfig = createTempFile(
      JSON.stringify({allowedUrlPattern: []}),
      'cd4a.test.config.empty-allowed.json',
    );
    assert.throws(
      () => parseConfig(['--config', testConfig.path]),
      /Invalid JSON config file: Invalid --allowedUrlPattern: at least one pattern is required/,
    );
  });

  it('parses source-maps flag', async () => {
    const defaultParsed = parseConfig(['main.js']);
    assert.strictEqual(defaultParsed.sourceMaps, true);

    const disabledArgs = parseConfig(['--no-source-maps']);
    assert.strictEqual(disabledArgs.sourceMaps, false);

    const explicitFalseArgs = parseConfig(['--source-maps=false']);
    assert.strictEqual(explicitFalseArgs.sourceMaps, false);

    const explicitTrueArgs = parseConfig(['--source-maps=true']);
    assert.strictEqual(explicitTrueArgs.sourceMaps, true);
  });

  it('parses maxNavigationSaved flag', async () => {
    const defaultParsed = parseConfig(['main.js']);
    assert.strictEqual(defaultParsed.maxNavigationSaved, 3);
    assert.strictEqual(
      defaultParsed.maxNavigationSaved,
      DEFAULT_MAX_NAVIGATION_SAVED,
    );

    const camelCaseArgs = parseConfig(['--maxNavigationSaved', '5']);
    assert.strictEqual(camelCaseArgs.maxNavigationSaved, 5);

    const kebabCaseArgs = parseConfig(['--max-navigation-saved=1']);
    assert.strictEqual(kebabCaseArgs.maxNavigationSaved, 1);

    assert.throws(
      () => parseConfig(['--maxNavigationSaved', '26']),
      /Invalid maxNavigationSaved 26/,
    );
  });

  it('rejects invalid maxNavigationSaved values', async () => {
    const coerce = mcpOptions.maxNavigationSaved.coerce;
    assert.ok(coerce);

    assert.strictEqual(coerce(undefined), undefined);
    assert.strictEqual(coerce(1), 1);
    assert.strictEqual(
      coerce(MAX_NAVIGATION_SAVED_LIMIT),
      MAX_NAVIGATION_SAVED_LIMIT,
    );

    for (const value of [
      0,
      -1,
      2.5,
      Number.NaN,
      MAX_NAVIGATION_SAVED_LIMIT + 1,
      Number.MAX_SAFE_INTEGER,
      Number.POSITIVE_INFINITY,
    ]) {
      assert.throws(
        () => coerce(value),
        /Invalid maxNavigationSaved .* Expected an integer between 1 and 25\./,
      );
    }
  });

  it('parses config option', async () => {
    using testConfig = createTempFile(
      JSON.stringify({
        headless: true,
        categoryInput: false,
        blockedUrlPattern: ['https://example.com/*'],
      }),
      'cd4a.test.config.json',
    );
    const args = parseConfig(['--config', testConfig.path]);
    assert.strictEqual(args.config, testConfig.path);
    assert.strictEqual(args.headless, true);
    assert.strictEqual(args.categoryInput, false);
    assert.deepStrictEqual(args.blockedUrlPattern, ['https://example.com/*']);
  });

  it('parses config option mixed with cli arguments', async () => {
    using testConfig = createTempFile(
      JSON.stringify({
        headless: true,
        categoryInput: false,
      }),
      'cd4a.test.config.mixed.json',
    );
    const args = parseConfig([
      '--config',
      testConfig.path,
      '--headless=false',
      '--category-network=false',
    ]);
    assert.strictEqual(args.config, testConfig.path);
    assert.strictEqual(args.headless, false);
    assert.strictEqual(args.categoryInput, false);
    assert.strictEqual(args.categoryNetwork, false);
    assert.strictEqual(args.categoryMemory, true);
  });

  it('applies config coercion for viewport and wsHeaders', async () => {
    using testConfig = createTempFile(
      JSON.stringify({
        wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/abc123',
        wsHeaders: '{"Authorization":"Bearer token"}',
        viewport: '1280x720',
      }),
      'cd4a.test.config.coercion.json',
    );
    const args = parseConfig(['--config', testConfig.path]);
    assert.deepStrictEqual(args.viewport, {width: 1280, height: 720});
    assert.deepStrictEqual(args.wsHeaders, {Authorization: 'Bearer token'});
  });

  it('lets cli options override coerced config values', async () => {
    using testConfig = createTempFile(
      JSON.stringify({viewport: '1280x720'}),
      'cd4a.test.config.coercion-override.json',
    );
    const args = parseConfig([
      '--config',
      testConfig.path,
      '--viewport',
      '800x600',
    ]);
    assert.deepStrictEqual(args.viewport, {width: 800, height: 600});
  });

  it('resolves relative server config paths and respects explicit values', async () => {
    using testConfig = createTempFile(
      JSON.stringify({
        userDataDir: '/tmp/custom-profile',
        headless: false,
      }),
      'cd4a.test.config.relative.json',
    );
    const relativePath = path.relative(process.cwd(), testConfig.path);
    const args = parseConfig(['--config', relativePath]);
    assert.strictEqual(args.config, testConfig.path);
    assert.strictEqual(args.userDataDir, '/tmp/custom-profile');
    assert.strictEqual(args.isolated, false);
    assert.strictEqual(args.headless, false);
  });

  it('parses config should not allow no prefix', async () => {
    using testConfig = createTempFile(
      JSON.stringify({
        headless: true,
        'no-category-memory': true,
      }),
      'cd4a.test.config.mixed.json',
    );
    assert.throws(
      () => parseConfig(['--config', testConfig.path]),
      /Invalid JSON config file: Unknown argument: no-category-memory/,
    );
  });

  it('parses config should not allow dashed property', async () => {
    using testConfig = createTempFile(
      JSON.stringify({
        headless: true,
        'category-memory': false,
      }),
      'cd4a.test.config.mixed.json',
    );
    assert.throws(
      () => parseConfig(['--config', testConfig.path]),
      /Invalid JSON config file: Unknown argument: category-memory/,
    );
  });

  it('rejects a config file with malformed JSON', async () => {
    using testConfig = createTempFile(
      '{"headless": true,',
      'cd4a.test.config.malformed.json',
    );
    assert.throws(
      () => parseConfig(['--config', testConfig.path]),
      /Invalid JSON config file:/,
    );
  });

  it('rejects a config file that is not a JSON object', async () => {
    using testConfig = createTempFile(
      JSON.stringify(['--headless']),
      'cd4a.test.config.array.json',
    );
    assert.throws(
      () => parseConfig(['--config', testConfig.path]),
      /Invalid JSON config file: Config must be a JSON object/,
    );
  });

  it('rejects a missing config file', async () => {
    assert.throws(
      () => parseConfig(['--config', 'cd4a.test.config.missing.json']),
      /Invalid JSON config file: ENOENT/,
    );
  });

  it('replaces config arrays with cli arrays instead of merging', async () => {
    using testConfig = createTempFile(
      JSON.stringify({chromeArg: ['--a']}),
      'cd4a.test.config.array-replace.json',
    );
    const args = parseConfig(['--config', testConfig.path, '--chrome-arg=--b']);
    assert.deepStrictEqual(args.chromeArg, ['--b']);
  });

  it('lets the CI env disable usage statistics enabled in config', async () => {
    using testConfig = createTempFile(
      JSON.stringify({usageStatistics: true}),
      'cd4a.test.config.usage-statistics.json',
    );
    const args = parseConfig(['--config', testConfig.path], {CI: 'true'});
    assert.strictEqual(args.usageStatistics, false);
  });

  it('parses devtools-comments flag', async () => {
    const defaultParsed = parseConfig([]);
    assert.strictEqual(defaultParsed.devtoolsComments, true);

    const disabledArgs = parseConfig(['--no-devtools-comments']);
    assert.strictEqual(disabledArgs.devtoolsComments, false);

    const explicitFalseArgs = parseConfig(['--devtools-comments=false']);
    assert.strictEqual(explicitFalseArgs.devtoolsComments, false);

    const explicitTrueArgs = parseConfig(['--devtools-comments=true']);
    assert.strictEqual(explicitTrueArgs.devtoolsComments, true);
  });

  it('includes usage examples in help output', async () => {
    const parser = new ConfigParser('0.0.0', ['node', 'main.js']);
    const help = await parser.buildCliParser(mcpOptions).getHelp();
    assert.match(help, /Examples:/);
    assert.match(help, /--browserUrl http:\/\/127\.0\.0\.1:9222/);
  });

  describe('help script name', () => {
    const scriptNames = [
      'chrome-devtools-mcp',
      'npx chrome-devtools-mcp',
      'npx chrome-devtools-mcp@latest',
    ];

    async function getHelp(
      argv: string[],
      options?: {
        env?: NodeJS.ProcessEnv;
        cwd?: string;
        cwdError?: Error;
        platform?: NodeJS.Platform;
      },
    ): Promise<string> {
      const locator = new ConfigLocator();
      sinon.stub(locator, 'locate').returns(undefined);
      sinon.stub(process, 'platform').value(options?.platform ?? 'linux');
      const cwdStub = sinon.stub(process, 'cwd');
      if (options?.cwdError) {
        cwdStub.throws(options.cwdError);
      } else {
        cwdStub.returns(options?.cwd ?? '/workspace');
      }
      const parser = new ConfigParser(
        '0.0.0',
        argv,
        options?.env ?? {},
        false,
        locator,
      );
      return await parser.buildCliParser().getHelp();
    }

    function assertScriptName(help: string, expected: string): void {
      for (const name of scriptNames) {
        const pattern = new RegExp(`^\\s+${name} --help\\s`, 'm');
        if (name === expected) {
          assert.match(help, pattern);
        } else {
          assert.doesNotMatch(help, pattern);
        }
      }
    }

    const defaultCases: Array<{
      label: string;
      argv: string[];
      cwd?: string;
      cwdError?: Error;
      platform?: NodeJS.Platform;
    }> = [
      {
        label: 'direct binary invocation',
        argv: ['node', '/usr/local/bin/chrome-devtools-mcp'],
      },
      {
        label: 'custom Node runtime and .js entrypoint',
        argv: ['/opt/runtime/custom_node', '/opt/pkg/chrome-devtools-mcp.js'],
      },
      {
        label: 'short argv without script path',
        argv: ['node'],
      },
      {
        label: 'node_modules in another directory',
        argv: ['node', '/other/node_modules/.bin/chrome-devtools-mcp'],
        cwd: '/project',
      },
      {
        label: 'sibling node_modules_other directory',
        argv: ['node', '/project/node_modules_other/.bin/chrome-devtools-mcp'],
        cwd: '/project',
      },
      {
        label: 'nested private node_modules dependency',
        argv: [
          'node',
          path.posix.join(
            '/project',
            'node_modules',
            'other-pkg',
            'node_modules',
            '.bin',
            'chrome-devtools-mcp',
          ),
        ],
        cwd: '/project',
      },
      {
        label: 'Windows global npm install',
        argv: [
          'C:\\Program Files\\nodejs\\node.exe',
          path.win32.join(
            'C:\\Users\\user\\AppData\\Roaming\\npm',
            'node_modules',
            'chrome-devtools-mcp',
            'out',
            'Default',
            'gen',
            'src',
            'bin',
            'chrome-devtools-mcp.js',
          ),
        ],
        cwd: 'C:\\Users\\user\\project',
        platform: 'win32',
      },
      {
        label: 'different Windows drive',
        argv: [
          'C:\\Program Files\\nodejs\\node.exe',
          path.win32.join(
            'C:\\project',
            'node_modules',
            'chrome-devtools-mcp',
            'out',
            'Default',
            'gen',
            'src',
            'bin',
            'chrome-devtools-mcp.js',
          ),
        ],
        cwd: 'D:\\project',
        platform: 'win32',
      },
      {
        label: 'process.cwd throwing ENOENT',
        argv: ['node', '/project/node_modules/.bin/chrome-devtools-mcp'],
        cwdError: new Error('ENOENT'),
      },
    ];

    for (const {label, argv, cwd, cwdError, platform} of defaultCases) {
      it(`uses chrome-devtools-mcp for ${label}`, async () => {
        const help = await getHelp(argv, {cwd, cwdError, platform});
        assertScriptName(help, 'chrome-devtools-mcp');
      });
    }

    const localCases: Array<{
      label: string;
      argv: string[];
      cwd: string;
      platform?: NodeJS.Platform;
    }> = [
      {
        label: 'POSIX local .bin at cwd',
        argv: ['node', '/project/node_modules/.bin/chrome-devtools-mcp'],
        cwd: '/project',
      },
      {
        label: 'POSIX local .bin in ancestor dir',
        argv: ['node', '/project/node_modules/.bin/chrome-devtools-mcp'],
        cwd: '/project/packages/app',
      },
      {
        label: 'POSIX local package path',
        argv: [
          'node',
          path.posix.join(
            '/project',
            'node_modules',
            'chrome-devtools-mcp',
            'out',
            'Default',
            'gen',
            'src',
            'bin',
            'chrome-devtools-mcp.js',
          ),
        ],
        cwd: '/project/sub',
      },
      {
        label: 'POSIX relative node_modules path',
        argv: ['node', './node_modules/.bin/chrome-devtools-mcp'],
        cwd: '/project',
      },
      {
        label: 'Windows local install with mixed drive casing',
        argv: [
          'C:\\Program Files\\nodejs\\node.exe',
          path.win32.join(
            'C:\\Users\\user\\Project',
            'node_modules',
            'chrome-devtools-mcp',
            'out',
            'Default',
            'gen',
            'src',
            'bin',
            'chrome-devtools-mcp.js',
          ),
        ],
        cwd: 'c:\\Users\\user\\Project\\sub',
        platform: 'win32',
      },
    ];

    for (const {label, argv, cwd, platform} of localCases) {
      it(`uses npx chrome-devtools-mcp for ${label}`, async () => {
        const help = await getHelp(argv, {cwd, platform});
        assertScriptName(help, 'npx chrome-devtools-mcp');
      });
    }

    const npxCases: Array<{
      label: string;
      argv: string[];
      cwd?: string;
      platform?: NodeJS.Platform;
    }> = [
      {
        label: 'POSIX _npx cache path even when cwd is inside _npx',
        argv: [
          '/usr/bin/node',
          '/home/user/.npm/_npx/1234/node_modules/.bin/chrome-devtools-mcp',
        ],
        cwd: '/home/user/.npm/_npx/1234',
      },
      {
        label: 'Windows _npx cache path',
        argv: [
          'C:\\Program Files\\nodejs\\node.exe',
          path.win32.join(
            'C:\\Users\\user\\AppData\\Local\\npm-cache',
            '_npx',
            '1234',
            'node_modules',
            'chrome-devtools-mcp',
            'out',
            'Default',
            'gen',
            'src',
            'bin',
            'chrome-devtools-mcp.js',
          ),
        ],
        platform: 'win32',
      },
    ];

    for (const {label, argv, cwd, platform} of npxCases) {
      it(`uses npx chrome-devtools-mcp@latest for ${label}`, async () => {
        const help = await getHelp(argv, {cwd, platform});
        assertScriptName(help, 'npx chrome-devtools-mcp@latest');
      });
    }
  });

  describe('mutual exclusivity', () => {
    it('rejects isolated with userDataDir', async () => {
      assert.throws(
        () =>
          parseConfig(['--isolated', '--user-data-dir', '/tmp/chrome-profile']),
        /Arguments userDataDir and isolated are mutually exclusive/,
      );
    });

    it('rejects isolated with autoConnect', async () => {
      assert.throws(
        () => parseConfig(['--isolated', '--auto-connect']),
        /Arguments autoConnect and isolated are mutually exclusive/,
      );
    });

    it('rejects autoConnect with executablePath', async () => {
      assert.throws(
        () =>
          parseConfig(['--auto-connect', '--executablePath', '/bin/chrome']),
        /Arguments autoConnect and executablePath are mutually exclusive/,
      );
    });

    it('rejects categoryPwa with autoConnect', async () => {
      assert.throws(
        () => parseConfig(['--category-pwa', '--auto-connect']),
        /Arguments categoryPwa and autoConnect are mutually exclusive/,
      );
    });

    it('rejects categoryPwa with browserUrl', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--category-pwa',
            '--browserUrl',
            'http://localhost:9222',
          ]),
        /Arguments categoryPwa and browserUrl are mutually exclusive/,
      );
    });

    it('rejects categoryPwa with wsEndpoint', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--category-pwa',
            '--wsEndpoint',
            'ws://localhost:9222',
          ]),
        /Arguments categoryPwa and wsEndpoint are mutually exclusive/,
      );
    });

    it('rejects explicit channel with browserUrl', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--channel=canary',
            '--browserUrl',
            'http://localhost:9222',
          ]),
        /Arguments channel and browserUrl are mutually exclusive/,
      );
    });

    it('rejects explicit channel with wsEndpoint', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--channel',
            'canary',
            '--wsEndpoint',
            'ws://localhost:9222',
          ]),
        /Arguments channel and wsEndpoint are mutually exclusive/,
      );
    });

    it('rejects explicit channel with executablePath', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--channel',
            'canary',
            '--executablePath',
            '/bin/chrome',
          ]),
        /Arguments channel and executablePath are mutually exclusive/,
      );
    });

    it('rejects browserUrl with wsEndpoint', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--browserUrl',
            'http://localhost:9222',
            '--wsEndpoint',
            'ws://localhost:9222',
          ]),
        /Arguments browserUrl and wsEndpoint are mutually exclusive/,
      );
    });

    it('rejects executablePath with browserUrl', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--executablePath',
            '/bin/chrome',
            '--browserUrl',
            'http://localhost:9222',
          ]),
        /Arguments executablePath and browserUrl are mutually exclusive/,
      );
    });

    it('rejects executablePath with wsEndpoint', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--executablePath',
            '/bin/chrome',
            '--wsEndpoint',
            'ws://localhost:9222',
          ]),
        /Arguments executablePath and wsEndpoint are mutually exclusive/,
      );
    });

    it('rejects userDataDir with browserUrl', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--user-data-dir',
            '/tmp/dir',
            '--browserUrl',
            'http://localhost:9222',
          ]),
        /Arguments userDataDir and browserUrl are mutually exclusive/,
      );
    });

    it('rejects userDataDir with wsEndpoint', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--user-data-dir',
            '/tmp/dir',
            '--wsEndpoint',
            'ws://localhost:9222',
          ]),
        /Arguments userDataDir and wsEndpoint are mutually exclusive/,
      );
    });

    it('rejects blockedUrlPattern with allowedUrlPattern', async () => {
      assert.throws(
        () =>
          parseConfig([
            '--blocked-url-pattern',
            'https://a.com/*',
            '--allowed-url-pattern',
            'https://a.com/*',
          ]),
        /Arguments blockedUrlPattern and allowedUrlPattern are mutually exclusive/,
      );
    });

    it('rejects config-based channel with browserUrl', async () => {
      using testConfig = createTempFile(
        JSON.stringify({channel: 'canary'}),
        'cd4a.test.config.channel.json',
      );
      assert.throws(
        () =>
          parseConfig([
            '--config',
            testConfig.path,
            '--browserUrl',
            'http://localhost:9222',
          ]),
        /Arguments channel and browserUrl are mutually exclusive/,
      );
    });

    it('rejects cli channel with config-based browserUrl', async () => {
      using testConfig = createTempFile(
        JSON.stringify({browserUrl: 'http://localhost:9222'}),
        'cd4a.test.config.browser-url.json',
      );
      assert.throws(
        () => parseConfig(['--config', testConfig.path, '--channel', 'canary']),
        /Arguments channel and browserUrl are mutually exclusive/,
      );
    });

    it('rejects conflicting arguments within a config file', async () => {
      using testConfig = createTempFile(
        JSON.stringify({
          browserUrl: 'http://localhost:9222',
          wsEndpoint: 'ws://localhost:9222',
        }),
        'cd4a.test.config.conflict.json',
      );
      assert.throws(
        () => parseConfig(['--config', testConfig.path]),
        /Arguments browserUrl and wsEndpoint are mutually exclusive/,
      );
    });

    it('allows explicitly disabled isolated with userDataDir', async () => {
      const args = parseConfig([
        '--isolated=false',
        '--user-data-dir',
        '/tmp/chrome-profile',
      ]);
      assert.strictEqual(args.isolated, false);
      assert.strictEqual(args.userDataDir, '/tmp/chrome-profile');
    });

    it('allows a config value set to false alongside a conflicting arg', async () => {
      using testConfig = createTempFile(
        JSON.stringify({autoConnect: false}),
        'cd4a.test.config.false-no-conflict.json',
      );
      const args = parseConfig([
        '--config',
        testConfig.path,
        '--executablePath',
        '/bin/chrome',
      ]);
      assert.strictEqual(args.autoConnect, false);
      assert.strictEqual(args.executablePath, '/bin/chrome');
    });

    it('lets a cli false override a conflicting config value', async () => {
      using testConfig = createTempFile(
        JSON.stringify({autoConnect: true}),
        'cd4a.test.config.false-override.json',
      );
      const args = parseConfig([
        '--config',
        testConfig.path,
        '--autoConnect=false',
        '--executablePath',
        '/bin/chrome',
      ]);
      assert.strictEqual(args.autoConnect, false);
      assert.strictEqual(args.executablePath, '/bin/chrome');
    });

    for (const connectArgs of [
      ['--auto-connect'],
      ['--browserUrl', 'http://localhost:9222'],
      ['--wsEndpoint', 'ws://localhost:9222'],
    ]) {
      it(`allows categoryExtensions with ${connectArgs[0]}`, async () => {
        const args = parseConfig(['--category-extensions', ...connectArgs]);
        assert.strictEqual(args.categoryExtensions, true);
      });
    }

    for (const connectArgs of [
      ['--browserUrl', 'http://localhost:9222'],
      ['--wsEndpoint', 'ws://localhost:9222'],
      ['--executablePath', '/tmp/chrome'],
    ]) {
      it(`does not default channel with ${connectArgs[0]}`, async () => {
        const args = parseConfig(connectArgs);
        assert.strictEqual(args.channel, undefined);
      });
    }
  });

  describe('dataFormat', () => {
    it('keeps experimentalToonFormat and experimentalDataFormat separate', () => {
      const args = parseConfig(['--experimentalToonFormat']);
      assert.strictEqual(args.experimentalToonFormat, true);
      assert.strictEqual(args.experimentalDataFormat, undefined);
    });
  });
});

describe('flag usage telemetry', () => {
  it('reports the stable channel for a default launch', async () => {
    const usage = computeFlagUsage(parseConfig([]), mcpOptions);
    assert.strictEqual(usage.isolated_present, undefined);
    assert.strictEqual(usage.channel_present, undefined);
    assert.strictEqual(usage.channel, 'CHANNEL_STABLE');
  });

  for (const connectArgs of [
    ['--browserUrl', 'http://localhost:9222'],
    ['--wsEndpoint', 'ws://localhost:9222'],
    ['--executablePath', '/tmp/chrome'],
  ]) {
    it(`does not report channel with ${connectArgs[0]}`, async () => {
      const usage = computeFlagUsage(parseConfig(connectArgs), mcpOptions);
      assert.strictEqual(usage.isolated_present, undefined);
      assert.strictEqual(usage.channel_present, false);
      assert.strictEqual(usage.channel, undefined);
    });
  }

  it('does not report experimentalDataFormat for legacy experimentalToonFormat', async () => {
    const usage = computeFlagUsage(
      parseConfig(['--experimentalToonFormat']),
      mcpOptions,
    );
    assert.strictEqual(usage.experimental_toon_format, true);
    assert.strictEqual(usage.experimental_data_format_present, false);
    assert.strictEqual(usage.experimental_data_format, undefined);
  });
});
