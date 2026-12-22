// Copyright 2026 The Chromium Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

import assert from 'node:assert';
import os from 'node:os';
import process from 'node:process';
import {afterEach, beforeEach, describe, it, mock} from 'node:test';
import sinon from 'sinon';

import {
  devToolsActivePortPermissionError,
  getErrorMessage,
  formatToolDiagnostic,
  formatValidationIssue,
  getToolErrorCode,
  markToolError,
  setupUnhandledRejectionHandler,
} from '../../src/utils/errorHandling.js';

describe('raw tool diagnostics', () => {
  it('preserves original errors and complete causes', () => {
    assert.equal(
      formatToolDiagnostic(
        new TypeError('outer', {cause: new Error('inner')}),
        'execution',
      ).message,
      'TypeError: outer\nCause: Error: inner',
    );
    let chain = new Error('last-cause');
    for (let i = 0; i < 12; i++) {
      chain = new Error('x'.repeat(1100), {cause: chain});
    }
    assert.match(
      formatToolDiagnostic(chain, 'execution').message,
      /last-cause$/,
    );
    class CustomFailure extends Error {}
    assert.equal(
      formatToolDiagnostic(new CustomFailure('custom'), 'execution').message,
      'CustomFailure: custom',
    );
    const primitiveCases: Array<[unknown, string]> = [
      ['thrown', 'string: thrown'],
      [42, 'number: 42'],
      [false, 'boolean: false'],
      [null, 'null: null'],
      [undefined, 'undefined: undefined'],
      [{message: 'object text'}, 'Object: object text'],
    ];
    for (const [value, expected] of primitiveCases) {
      assert.equal(formatToolDiagnostic(value, 'execution').message, expected);
    }
    assert.equal(
      formatToolDiagnostic(
        new Error('\x1b[31mred\x1b[0m\x1b]0;title\x07\x00'),
        'execution',
      ).message,
      'Error: red',
    );
    assert.equal(
      formatToolDiagnostic(
        new Error('outer\x1b]unterminated', {cause: new Error('inner')}),
        'execution',
      ).message,
      'Error: outer\nCause: Error: inner',
    );
    assert.equal(
      formatToolDiagnostic(
        new Error('\x9b31mred\x9b0m\x9d0;title\x9c'),
        'execution',
      ).message,
      'Error: red',
    );
  });

  it('reads native DOMException slots without invoking shadowed accessors', () => {
    let getterCalls = 0;
    const error = new DOMException('operation stopped', 'AbortError');
    Object.defineProperties(error, {
      name: {
        get() {
          getterCalls++;
          throw new Error('name getter');
        },
      },
      message: {
        get() {
          getterCalls++;
          throw new Error('message getter');
        },
      },
    });
    assert.equal(
      formatToolDiagnostic(error, 'execution').message,
      'AbortError: operation stopped',
    );
    assert.equal(getterCalls, 0);
  });

  it('terminates cyclic prototype traversal without losing the original message', () => {
    let lookups = 0;
    let cyclic: object;
    cyclic = new Proxy(
      {message: 'cyclic prototype'},
      {
        getPrototypeOf() {
          if (++lookups > 32) {
            throw new Error('prototype traversal did not terminate');
          }
          return cyclic;
        },
      },
    );
    assert.equal(
      formatToolDiagnostic(cyclic, 'execution').message,
      'Object: cyclic prototype',
    );
    assert.ok(lookups <= 32);
  });

  it('does not authorize forged codes or invoke accessors', () => {
    let getterCalls = 0;
    const hostile = Object.defineProperties(
      {},
      {
        message: {
          get() {
            getterCalls++;
            throw new Error('getter');
          },
        },
        cause: {
          get() {
            getterCalls++;
            throw new Error('cause');
          },
        },
        toJSON: {
          value() {
            getterCalls++;
            throw new Error('json');
          },
        },
      },
    );
    assert.match(
      formatToolDiagnostic(hostile, 'execution').message,
      /unavailable/,
    );
    const messageObject = {
      toString() {
        getterCalls++;
        return 'coerced';
      },
    };
    assert.match(
      formatToolDiagnostic({message: messageObject}, 'execution').message,
      /unavailable/,
    );
    const cycle = new Error('cycle');
    Object.assign(cycle, {cause: cycle});
    assert.match(formatToolDiagnostic(cycle, 'execution').message, /cycle/i);
    const proxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error('descriptor');
        },
      },
    );
    assert.match(
      formatToolDiagnostic(proxy, 'execution').message,
      /unavailable/,
    );
    const invalid = Object.create(null);
    invalid.message = 'null prototype';
    assert.match(
      formatToolDiagnostic(invalid, 'execution').message,
      /null prototype/,
    );
    const forged = Object.assign(new Error('TAB_LIST_REQUIRED'), {
      code: 'TAB_LIST_REQUIRED',
    });
    assert.equal(getToolErrorCode(forged), undefined);
    const marked = markToolError(new Error('confirmed'), 'TAB_LIST_REQUIRED');
    assert.equal(getToolErrorCode(marked), 'TAB_LIST_REQUIRED');
    assert.equal(getterCalls, 0);
  });

  it('keeps validation descriptive without serializing input', () => {
    assert.equal(
      formatValidationIssue({
        code: 'custom',
        path: ['cursor'],
        message: 'must be after start',
        params: {diagnostic: new TypeError('invalid interval')},
      }),
      '/cursor: custom: must be after start\nCause: TypeError: invalid interval',
    );
  });
});

describe('getErrorMessage', () => {
  it('returns the message for Error instances', () => {
    assert.strictEqual(getErrorMessage(new Error('boom')), 'boom');
  });

  it('converts non-Error values to strings', () => {
    assert.strictEqual(getErrorMessage('string error'), 'string error');
  });
});

describe('setupUnhandledRejectionHandler', () => {
  let originalEnvValue: string | undefined;

  beforeEach(() => {
    originalEnvValue = process.env['CHROME_DEVTOOLS_MCP_CRASH_ON_UNCAUGHT'];
    delete process.env['CHROME_DEVTOOLS_MCP_CRASH_ON_UNCAUGHT'];
  });

  afterEach(() => {
    mock.restoreAll();
    if (originalEnvValue === undefined) {
      delete process.env['CHROME_DEVTOOLS_MCP_CRASH_ON_UNCAUGHT'];
    } else {
      process.env['CHROME_DEVTOOLS_MCP_CRASH_ON_UNCAUGHT'] = originalEnvValue;
    }
  });

  it('crashes and logs if CHROME_DEVTOOLS_MCP_CRASH_ON_UNCAUGHT is true', () => {
    process.env['CHROME_DEVTOOLS_MCP_CRASH_ON_UNCAUGHT'] = 'true';
    const onCrash = mock.fn();
    const consoleError = mock.method(console, 'error', () => undefined);

    // Stub process.on to capture the handler
    const processOn = mock.method(process, 'on', () => process);

    setupUnhandledRejectionHandler(onCrash);

    assert.strictEqual(processOn.mock.calls.length, 1);
    assert.strictEqual(
      processOn.mock.calls[0].arguments[0],
      'unhandledRejection',
    );

    const handler = processOn.mock.calls[0].arguments[1] as (
      reason: unknown,
      promise: Promise<unknown>,
    ) => void;

    const reason = new Error('Test error');
    handler(reason, Promise.resolve());

    assert.strictEqual(consoleError.mock.calls.length, 1);
    assert.strictEqual(
      consoleError.mock.calls[0].arguments[0],
      'Unhandled promise rejection',
    );
    assert.deepEqual(consoleError.mock.calls[0].arguments, [
      'Unhandled promise rejection',
    ]);

    assert.strictEqual(onCrash.mock.calls.length, 1);
  });

  it('logs and swallows other errors', () => {
    const onCrash = mock.fn();
    const consoleError = mock.method(console, 'error', () => undefined);
    const processOn = mock.method(process, 'on', () => process);

    setupUnhandledRejectionHandler(onCrash);

    const handler = processOn.mock.calls[0].arguments[1] as (
      reason: unknown,
      promise: Promise<unknown>,
    ) => void;

    const reason = new TypeError('Test type error');
    handler(reason, Promise.resolve());

    assert.strictEqual(consoleError.mock.calls.length, 1);
    assert.strictEqual(
      consoleError.mock.calls[0].arguments[0],
      'Unhandled promise rejection',
    );
    assert.deepEqual(consoleError.mock.calls[0].arguments, [
      'Unhandled promise rejection',
    ]);

    assert.strictEqual(onCrash.mock.calls.length, 0);
  });
});

describe('devToolsActivePortPermissionError', () => {
  it('formats permission errors and ignores missing files or unrelated socket errors', () => {
    sinon.stub(os, 'platform').returns('darwin');
    const epermError = Object.assign(
      new Error('EPERM: operation not permitted'),
      {code: 'EPERM'},
    );
    const puppeteerPermissionError = new Error(
      'Could not read DevToolsActivePort for chrome at /Users/test/DevToolsActivePort: permission denied',
      {cause: epermError},
    );
    const formatted = devToolsActivePortPermissionError(
      puppeteerPermissionError,
    );
    assert.ok(formatted);
    assert.strictEqual(
      formatted.message,
      'Could not connect to Chrome: macOS blocked reading DevToolsActivePort. Grant the host application (such as your terminal or IDE) access to Google Chrome in System Settings > Privacy & Security > Files & Folders, then try again.',
    );
    assert.strictEqual(formatted.cause, puppeteerPermissionError);

    const enoentError = Object.assign(
      new Error('ENOENT: no such file or directory'),
      {code: 'ENOENT'},
    );
    const socketEaccesError = Object.assign(
      new Error('connect EACCES 127.0.0.1:9222'),
      {code: 'EACCES'},
    );
    assert.strictEqual(
      devToolsActivePortPermissionError(enoentError, '/tmp/profile'),
      undefined,
    );
    assert.strictEqual(
      devToolsActivePortPermissionError(
        new Error(
          'Could not find DevToolsActivePort for chrome at /tmp/profile/DevToolsActivePort',
          {cause: enoentError},
        ),
      ),
      undefined,
    );
    assert.strictEqual(
      devToolsActivePortPermissionError(socketEaccesError),
      undefined,
    );
  });

  it('uses generic file-permission hint on darwin with EACCES', () => {
    sinon.stub(os, 'platform').returns('darwin');
    const eaccesError = Object.assign(new Error('EACCES: permission denied'), {
      code: 'EACCES',
    });
    const puppeteerPermissionError = new Error(
      'Could not read DevToolsActivePort for chrome at /Users/test/DevToolsActivePort: permission denied',
      {cause: eaccesError},
    );
    const formatted = devToolsActivePortPermissionError(
      puppeteerPermissionError,
    );
    assert.ok(formatted);
    assert.strictEqual(
      formatted.message,
      'Could not connect to Chrome: reading DevToolsActivePort was denied by file permissions. Check that the current user can read the Chrome profile directory, then try again.',
    );
    assert.strictEqual(formatted.cause, puppeteerPermissionError);
  });

  it('matches Puppeteer active port errors by message prefix and cause errno code', () => {
    sinon.stub(os, 'platform').returns('darwin');
    const epermError = Object.assign(
      new Error('EPERM: operation not permitted'),
      {code: 'EPERM'},
    );
    const withoutSuffix = new Error(
      'Could not read DevToolsActivePort for chrome at /Users/test/DevToolsActivePort',
      {cause: epermError},
    );
    const formatted = devToolsActivePortPermissionError(withoutSuffix);
    assert.ok(formatted);
    assert.strictEqual(
      formatted.message,
      'Could not connect to Chrome: macOS blocked reading DevToolsActivePort. Grant the host application (such as your terminal or IDE) access to Google Chrome in System Settings > Privacy & Security > Files & Folders, then try again.',
    );
    assert.strictEqual(formatted.cause, withoutSuffix);

    const enoentError = Object.assign(
      new Error('ENOENT: no such file or directory'),
      {code: 'ENOENT'},
    );
    assert.strictEqual(
      devToolsActivePortPermissionError(
        new Error(
          'Could not read DevToolsActivePort for chrome at /Users/test/DevToolsActivePort: permission denied',
          {cause: enoentError},
        ),
      ),
      undefined,
    );
  });
});
