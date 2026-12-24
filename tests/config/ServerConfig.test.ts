// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert';
import fs from 'node:fs';
import {describe, it} from 'node:test';
import sinon from 'sinon';

import {ConfigLocator} from '../../src/config/ConfigLocator.js';
import {ConfigParser} from '../../src/config/ConfigParser.js';
import {DEFAULT_FILESYSTEM_ROOT} from '../../src/config/mcp-options.js';
import {
  type ReadonlyServerConfig,
  ServerConfig,
} from '../../src/config/ServerConfig.js';
import {createTempFile} from '../utils.js';

describe('ServerConfig', () => {
  function parseConfig(argv: string[] = [], env: NodeJS.ProcessEnv = {}) {
    const locator = new ConfigLocator();
    sinon.stub(locator, 'locate').returns(undefined);
    return new ConfigParser(
      '0.0.0',
      ['node', 'main.js', ...argv],
      env,
      false,
      locator,
    ).parseConfig();
  }

  describe('validateConflicts', () => {
    it('accepts a single argument from a conflict group', () => {
      ServerConfig.validateConflicts({browserUrl: 'http://localhost:9222'});
    });

    it('ignores false and undefined values', () => {
      ServerConfig.validateConflicts({
        browserUrl: 'http://localhost:9222',
        wsEndpoint: undefined,
        categoryExtensions: false,
      });
    });

    it('rejects two arguments from the same group', () => {
      assert.throws(
        () =>
          ServerConfig.validateConflicts({
            browserUrl: 'http://localhost:9222',
            channel: 'canary',
          }),
        /Arguments channel and browserUrl are mutually exclusive/,
      );
    });
  });

  describe('validateImplications', () => {
    it('accepts when implying key is not set', () => {
      ServerConfig.validateImplications({wsEndpoint: 'ws://localhost:9222'});
    });

    it('accepts when both implying and implied keys are set', () => {
      ServerConfig.validateImplications({
        wsHeaders: {Auth: 'token'},
        wsEndpoint: 'ws://localhost:9222',
      });
    });

    it('rejects when implying key is set but implied key is missing', () => {
      assert.throws(
        () => ServerConfig.validateImplications({wsHeaders: {Auth: 'token'}}),
        /Implications failed:\n {2}wsHeaders -> wsEndpoint/,
      );
    });
  });

  describe('idleTimeout', () => {
    it('accepts idleTimeout for the MCP server', () => {
      assert.strictEqual(
        parseConfig(['--idleTimeout=30m']).resolved.idleTimeout,
        '30m',
      );
    });

    it('leaves idleTimeout unset by default', () => {
      assert.strictEqual(parseConfig().resolved.idleTimeout, undefined);
    });

    it('accepts idleTimeout in a config file', () => {
      assert.strictEqual(
        ConfigParser.parseConfigFile(
          'config.json',
          JSON.stringify({idleTimeout: '2h'}),
        ).idleTimeout,
        '2h',
      );
    });

    for (const value of [30, ['30s']]) {
      it(`rejects non-string idleTimeout ${JSON.stringify(value)} in a config file`, () => {
        assert.throws(
          () =>
            ConfigParser.parseConfigFile(
              'config.json',
              JSON.stringify({idleTimeout: value}),
            ),
          /Invalid idleTimeout .*\. Expected a positive integer followed by s, m or h/,
        );
      });
    }

    for (const [value, message] of [
      ['30', 'Expected a positive integer followed by s, m or h'],
      ['0s', 'Expected a positive integer followed by s, m or h'],
      ['597h', 'Expected at most 2147483647 ms'],
    ]) {
      it(`rejects idleTimeout ${value}`, () => {
        assert.throws(
          () => parseConfig([`--idleTimeout=${value}`]),
          new RegExp(`Invalid idleTimeout "${value}"\\. ${message}`),
        );
      });
    }

    it('treats idleTimeout as restart-required', () => {
      const previous = parseConfig();
      const next = parseConfig(['--idleTimeout=30m']);
      assert.deepStrictEqual(previous.getRestartRequiredChanges(next), [
        'idleTimeout',
      ]);
      assert.strictEqual(
        previous.mergeReloadable(next).resolved.idleTimeout,
        undefined,
      );
    });
  });

  describe('applyDefaults', () => {
    it('keeps explicit values and fills in defaults', () => {
      const args = ServerConfig.applyDefaults({headless: true}, {env: {}});
      assert.strictEqual(args.headless, true);
      assert.strictEqual(args.isolated, false);
      assert.strictEqual(args.channel, 'stable');
      assert.strictEqual(args.categoryExtensions, undefined);
    });

    it('rejects unknown CLI keys before creating configuration', () => {
      assert.throws(
        () => parseConfig(['--unknownFlag=value']),
        /Unknown arguments?: .*unknownFlag/,
      );
    });

    for (const explicitArgs of [
      {browserUrl: 'http://localhost:9222'},
      {wsEndpoint: 'ws://localhost:9222'},
      {executablePath: '/tmp/chrome'},
    ]) {
      it(`does not default channel with ${Object.keys(explicitArgs)[0]}`, () => {
        assert.strictEqual(
          ServerConfig.applyDefaults(explicitArgs, {env: {}}).channel,
          undefined,
        );
      });
    }

    it('restricts filesystem access without widening opt-in categories', () => {
      const args = ServerConfig.applyDefaults({}, {env: {}});
      assert.strictEqual(args.allowUnrestrictedPaths, false);
      assert.deepStrictEqual(args.filesystemRoot, DEFAULT_FILESYSTEM_ROOT);
      assert.strictEqual(args.categoryWebauthn, undefined);
      assert.strictEqual(args.categoryExperimentalWebmcp, undefined);
      assert.strictEqual(args.categoryExperimentalThirdParty, undefined);
      assert.strictEqual(args.memoryDebugging, false);
    });

    it('turns off usage statistics in CI', () => {
      sinon.stub(console, 'error');
      const args = ServerConfig.applyDefaults(
        {usageStatistics: true},
        {env: {CI: 'true'}},
      );
      assert.strictEqual(args.usageStatistics, false);
    });

    it('prints the usage statistics notice once across reloads', () => {
      const consoleError = sinon.stub(console, 'error');
      const locator = new ConfigLocator();
      sinon.stub(locator, 'locate').returns(undefined);
      const ciParser = new ConfigParser(
        '0.0.0',
        ['node', 'main.js'],
        {CI: 'true'},
        false,
        locator,
      );

      ciParser.parseConfig();
      const reloaded = ciParser.reloadConfig();

      assert.strictEqual(reloaded.resolved.usageStatistics, false);
      sinon.assert.calledOnce(consoleError);
    });

    it('prints the usage statistics notice after a failed first parse', () => {
      using configFile = createTempFile(
        JSON.stringify({
          browserUrl: 'http://localhost:9222',
          channel: 'canary',
        }),
        'cd4a.conflict.config.json',
      );
      const consoleError = sinon.stub(console, 'error');
      const locator = new ConfigLocator();
      sinon.stub(locator, 'locate').returns(configFile.path);
      const ciParser = new ConfigParser(
        '0.0.0',
        ['node', 'main.js'],
        {CI: 'true'},
        false,
        locator,
      );

      assert.throws(
        () => ciParser.parseConfig(),
        /Arguments channel and browserUrl are mutually exclusive/,
      );
      sinon.assert.notCalled(consoleError);

      fs.writeFileSync(configFile.path, JSON.stringify({headless: true}));
      const reloaded = ciParser.reloadConfig();

      assert.strictEqual(reloaded.resolved.usageStatistics, false);
      sinon.assert.calledOnceWithExactly(
        consoleError,
        "turning off usage statistics. process.env['CI'] || process.env['CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS'] is set.",
      );
    });
  });

  describe('mergeReloadable', () => {
    it('applies reloadable options', () => {
      const merged = parseConfig().mergeReloadable(
        parseConfig([
          '--memoryDebugging',
          '--no-category-network',
          '--no-file-navigations',
          '--blockedUrlPattern=https://example.com/*',
          '--screencastFps=10',
        ]),
      ).resolved;

      assert.strictEqual(merged.memoryDebugging, true);
      assert.strictEqual(merged.categoryNetwork, false);
      assert.strictEqual(merged.fileNavigations, false);
      assert.deepStrictEqual(merged.blockedUrlPattern, [
        'https://example.com/*',
      ]);
      assert.strictEqual(merged.screencastFps, 10);
    });

    it('switches between blockedUrlPattern and allowedUrlPattern across reloads', () => {
      const withBlocked = parseConfig().mergeReloadable(
        parseConfig(['--blockedUrlPattern=https://blocked.example.com/*']),
      );
      assert.deepStrictEqual(withBlocked.resolved.blockedUrlPattern, [
        'https://blocked.example.com/*',
      ]);
      assert.strictEqual(withBlocked.resolved.allowedUrlPattern, undefined);

      const withAllowed = withBlocked.mergeReloadable(
        parseConfig(['--allowedUrlPattern=https://allowed.example.com/*']),
      );
      assert.strictEqual(withAllowed.resolved.blockedUrlPattern, undefined);
      assert.deepStrictEqual(withAllowed.resolved.allowedUrlPattern, [
        'https://allowed.example.com/*',
      ]);
    });

    it('keeps restart-required options', () => {
      const merged = parseConfig().mergeReloadable(
        parseConfig([
          '--categoryExtensions',
          '--headless',
          '--experimentalDevtools',
        ]),
      ).resolved;

      assert.strictEqual(merged.categoryExtensions, undefined);
      assert.strictEqual(merged.headless, false);
      assert.strictEqual(merged.experimentalDevtools, false);
    });

    it('preserves CLI precedence over reloaded config file values', () => {
      using configFile = createTempFile(
        JSON.stringify({memoryDebugging: false, performanceCrux: true}),
        'cd4a.config.json',
      );
      const locator = new ConfigLocator();
      sinon.stub(locator, 'locate').returns(configFile.path);
      const parser = new ConfigParser(
        '0.0.0',
        ['node', 'main.js', '--memoryDebugging'],
        {},
        false,
        locator,
      );
      const initial = parser.parseConfig();

      fs.writeFileSync(
        configFile.path,
        JSON.stringify({memoryDebugging: false, performanceCrux: false}),
      );
      const reloaded = parser.reloadConfig();
      const merged = initial.mergeReloadable(reloaded).resolved;

      assert.strictEqual(merged.memoryDebugging, true);
      assert.strictEqual(merged.performanceCrux, false);
    });

    it('rejects reloadable options that conflict with startup restart-required options', () => {
      const previous = parseConfig(['--browserUrl=http://127.0.0.1:9222']);
      const next = parseConfig(['--categoryPwa']);

      assert.throws(
        () => previous.mergeReloadable(next),
        /Arguments categoryPwa and browserUrl are mutually exclusive/,
      );
    });

    it('does not conflict with default options', () => {
      const merged = parseConfig().mergeReloadable(
        parseConfig(['--allow-unrestricted-paths']),
      ).resolved;

      assert.strictEqual(merged.allowUnrestrictedPaths, true);
      assert.strictEqual(merged.filesystemRoot, DEFAULT_FILESYSTEM_ROOT);
    });

    it('applies env overrides when merging reloadable options', () => {
      const initial = parseConfig();
      const next = parseConfig();

      const mergedWithCi = initial.mergeReloadable(next, {
        env: {CI: 'true'},
      }).resolved;
      const mergedWithoutCi = initial.mergeReloadable(next).resolved;

      assert.strictEqual(mergedWithCi.usageStatistics, false);
      assert.strictEqual(mergedWithoutCi.usageStatistics, true);
    });
  });

  describe('ServerConfig.commit()', () => {
    it('updates cliArgs, fileArgs, and resolved in place', () => {
      const initial = ServerConfig.create({
        cliArgs: {headless: true},
        fileArgs: {memoryDebugging: false},
        env: {},
        suppressUsageStatisticsNotice: true,
      });
      const readonlyView: ReadonlyServerConfig = initial;
      const next = initial.mergeReloadable(
        ServerConfig.create({
          cliArgs: {headless: true, screencastFps: 10},
          fileArgs: {memoryDebugging: true},
          env: {},
          suppressUsageStatisticsNotice: true,
        }),
      );

      initial.commit(next);

      assert.deepStrictEqual(initial.cliArgs, {
        headless: true,
        screencastFps: 10,
      });
      assert.deepStrictEqual(initial.fileArgs, {memoryDebugging: true});
      assert.strictEqual(readonlyView.resolved.screencastFps, 10);
      assert.strictEqual(readonlyView.resolved.memoryDebugging, true);
      assert.strictEqual(readonlyView.resolved.headless, true);
    });
  });

  describe('ServerConfig.withFileArgs()', () => {
    it('creates a new ServerConfig with updated fileArgs and preserved cliArgs', () => {
      const initial = ServerConfig.create({
        cliArgs: {headless: true},
        fileArgs: {memoryDebugging: false},
        configPath: '/tmp/cd4a.config.json',
        env: {CI: 'true'},
        suppressUsageStatisticsNotice: true,
      });

      const updated = initial.withFileArgs({memoryDebugging: true});

      assert.strictEqual(updated.resolved.headless, true);
      assert.strictEqual(updated.resolved.memoryDebugging, true);
      assert.strictEqual(updated.resolved.usageStatistics, false);
      assert.strictEqual(updated.configPath, '/tmp/cd4a.config.json');
    });
  });

  describe('getRestartRequiredChanges', () => {
    it('ignores reloadable option changes', () => {
      const previous = parseConfig();
      const next = parseConfig([
        '--memoryDebugging',
        '--no-category-network',
        '--screencastFps=10',
      ]);

      assert.deepStrictEqual(previous.getRestartRequiredChanges(next), []);
    });

    it('returns restart-required options that changed', () => {
      const previous = parseConfig();
      const next = parseConfig([
        '--headless',
        '--categoryExtensions',
        '--memoryDebugging',
      ]);

      assert.deepStrictEqual(previous.getRestartRequiredChanges(next), [
        'categoryExtensions',
        'headless',
      ]);
    });

    it('compares restart-required array and object options by value', () => {
      const previous = parseConfig(['--chromeArg=--foo']);
      const same = parseConfig(['--chromeArg=--foo']);
      const changed = parseConfig(['--chromeArg=--bar']);

      assert.deepStrictEqual(previous.getRestartRequiredChanges(same), []);
      assert.deepStrictEqual(previous.getRestartRequiredChanges(changed), [
        'chromeArg',
      ]);
    });

    it('ignores restart-required options whose defaults are derived from other options', () => {
      const previous = parseConfig();
      const next = parseConfig(['--browserUrl=http://127.0.0.1:9222']);
      assert.strictEqual(previous.resolved.channel, 'stable');
      assert.strictEqual(next.resolved.channel, undefined);
      assert.deepStrictEqual(previous.getRestartRequiredChanges(next), [
        'browserUrl',
      ]);
    });
  });
});
