import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const scripts = fileURLToPath(new URL('.', import.meta.url));
const reporter = path.join(scripts, 'gn-test-report.mjs');
const drain = path.join(scripts, 'gn-test-drain.mjs');
const aggregate = {
  success: true,
  counts: {
    tests: 3,
    failed: 0,
    passed: 2,
    cancelled: 0,
    skipped: 1,
    todo: 0,
    topLevel: 2,
    suites: 1,
  },
  duration_ms: 1,
};

function fixture(
  t,
  names = ['first.test.mjs', 'second.test.mjs'],
  testDirectory = 'tests',
) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'gn-completion-')),
  );
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const checkoutRoot = path.join(root, 'gen/tests/checkout');
  const projectRoot = path.join(checkoutRoot, 'build/devtools-frontend');
  const tests = path.join(projectRoot, 'out/Default/gen', testDirectory);
  const files = names.map(name => path.join(tests, name));
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), {recursive: true});
  }
  fs.writeFileSync(
    files[0],
    `import {describe, it} from 'node:test';
    describe('first suite', () => {
      it('passes first', () => {});
      it.skip('skipped case', () => {});
    });`,
  );
  fs.writeFileSync(
    files[1],
    `import {it} from 'node:test'; it('passes second', () => {});`,
  );
  const selection = path.join(root, 'selection.json');
  fs.writeFileSync(selection, JSON.stringify(files));
  return {
    root,
    checkoutRoot,
    projectRoot,
    files,
    selection,
    report: path.join(root, 'summaries.jsonl'),
  };
}

function runNode(args, cwd, env = {}) {
  return spawnSync(process.execPath, args, {
    cwd,
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      NODE_TEST_CONTEXT: undefined,
      ...env,
    },
    encoding: 'utf8',
    timeout: 5000,
  });
}

function nativeRun(f, files = f.files, flags = []) {
  return runNode(
    [
      '--test',
      '--test-force-exit',
      '--test-concurrency=1',
      `--import=${drain}`,
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      `--test-reporter=${reporter}`,
      '--test-reporter-destination=stdout',
      ...flags,
      ...files.map(file => path.relative(f.projectRoot, file)),
    ],
    f.projectRoot,
    {GN_TEST_REPORT: f.report},
  );
}

function check(f) {
  return runNode([reporter, f.selection, f.report], f.checkoutRoot);
}

function summaries(f) {
  return fs
    .readFileSync(f.report, 'utf8')
    .trimEnd()
    .split('\n')
    .map(line => JSON.parse(line));
}

function writeSummaries(f, records) {
  fs.writeFileSync(
    f.report,
    records.map(record => JSON.stringify(record) + '\n').join(''),
  );
}

test('accepts native per-file completion with skips while preserving the spec reporter', t => {
  const f = fixture(t);
  const result = nativeRun(f);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /passes first/);
  assert.match(result.stdout, /passes second/);
  const records = summaries(f);
  assert.deepEqual(
    records.filter(record => record.file).map(record => record.entryFile),
    f.files,
  );
  const verified = check(f);
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /2 files, 3 tests/);
  writeSummaries(f, [...records, aggregate]);
  const withAggregate = check(f);
  assert.equal(withAggregate.status, 0, withAggregate.stderr);
  assert.match(withAggregate.stdout, /2 files, 3 tests/);
});

test('keeps completion evidence when the native runner launches separate groups', t => {
  const f = fixture(t);
  for (const file of f.files) {
    const result = nativeRun(f, [file]);
    assert.equal(result.status, 0, result.stderr);
  }
  const verified = check(f);
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /2 files, 3 tests/);
});

test('names only missing files with the same basename', t => {
  for (const testDirectory of ['tests', 'for_agents/tests']) {
    const f = fixture(
      t,
      ['a/shared.test.js', 'b/shared.test.js'],
      testDirectory,
    );
    const result = nativeRun(f);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(check(f).status, 0);
    const first = summaries(f).find(record => record.file === f.files[0]);
    writeSummaries(f, [first]);
    let verified = check(f);
    assert.notEqual(verified.status, 0);
    assert.match(
      verified.stderr,
      /Missing GN completion summaries \(1\): b\/shared\.test\.js/,
    );
    assert.doesNotMatch(verified.stderr, /a\/shared\.test\.js/);
    let message = verified.stderr.match(
      /AssertionError \[ERR_ASSERTION\]: ([^\n]+)/,
    )?.[1];
    assert.equal(
      message,
      'Missing GN completion summaries (1): b/shared.test.js',
    );
    assert.equal(message.includes(f.root), false);

    writeSummaries(f, [aggregate]);
    verified = check(f);
    assert.notEqual(verified.status, 0);
    message = verified.stderr.match(
      /AssertionError \[ERR_ASSERTION\]: ([^\n]+)/,
    )?.[1];
    assert.equal(
      message,
      'Missing GN completion summaries (2): a/shared.test.js, b/shared.test.js',
    );
    assert.equal(message.includes(f.root), false);
  }
});

test('preserves nested tests directories in missing file names', t => {
  for (const testDirectory of ['tests', 'for_agents/tests']) {
    const f = fixture(
      t,
      ['a/shared.test.js', 'nested/tests/b/shared.test.js'],
      testDirectory,
    );
    const result = nativeRun(f);
    assert.equal(result.status, 0, result.stderr);
    const first = summaries(f).find(record => record.file === f.files[0]);
    writeSummaries(f, [first]);
    const verified = check(f);
    assert.notEqual(verified.status, 0);
    const message = verified.stderr.match(
      /AssertionError \[ERR_ASSERTION\]: ([^\n]+)/,
    )?.[1];
    assert.equal(
      message,
      'Missing GN completion summaries (1): nested/tests/b/shared.test.js',
    );
    assert.equal(message.includes(f.root), false);
  }
});

test('anchors missing names to the checkout with nested gen/tests paths', t => {
  for (const testDirectory of ['tests', 'for_agents/tests']) {
    const f = fixture(
      t,
      [
        'nested/gen/tests/a/shared.test.js',
        'nested/gen/tests/b/shared.test.js',
      ],
      testDirectory,
    );
    const result = nativeRun(f);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(check(f).status, 0);
    const first = summaries(f).find(record => record.file === f.files[0]);
    writeSummaries(f, [first]);
    let verified = check(f);
    assert.notEqual(verified.status, 0);
    let message = verified.stderr.match(
      /AssertionError \[ERR_ASSERTION\]: ([^\n]+)/,
    )?.[1];
    assert.equal(
      message,
      'Missing GN completion summaries (1): nested/gen/tests/b/shared.test.js',
    );
    assert.equal(message.includes(f.root), false);

    writeSummaries(f, [aggregate]);
    verified = check(f);
    assert.notEqual(verified.status, 0);
    message = verified.stderr.match(
      /AssertionError \[ERR_ASSERTION\]: ([^\n]+)/,
    )?.[1];
    assert.equal(
      message,
      'Missing GN completion summaries (2): nested/gen/tests/a/shared.test.js, nested/gen/tests/b/shared.test.js',
    );
    assert.equal(message.includes(f.root), false);
  }
});

test('fails closed for missing, duplicate, wrong, failed or truncated completion reports', t => {
  const f = fixture(t);
  const result = nativeRun(f);
  assert.equal(result.status, 0, result.stderr);
  const original = summaries(f);
  const child = original.find(record => record.file === f.files[0]);
  const other = path.join(f.projectRoot, 'not-selected.mjs');
  fs.writeFileSync(other, '');
  const replaceChild = replacement =>
    original.map(record => (record === child ? replacement : record));
  for (const [name, records] of [
    ['empty', []],
    ['missing', original.filter(record => record !== child)],
    ['aggregate only', [aggregate]],
    ['duplicate', [...original, child]],
    ['unknown file', replaceChild({...child, file: other, entryFile: other})],
    [
      'relative path',
      replaceChild({
        ...child,
        file: path.relative(f.projectRoot, child.file),
        entryFile: path.relative(f.projectRoot, child.entryFile),
      }),
    ],
    ['wrong entry file', replaceChild({...child, entryFile: f.files[1]})],
    ['missing entry file', replaceChild({...child, entryFile: undefined})],
    ['missing file', replaceChild({...child, file: undefined})],
    ['failed', replaceChild({...child, success: false})],
    ['failed aggregate', [...original, {...aggregate, success: false}]],
    ['missing success', replaceChild({...child, success: undefined})],
    [
      'failed count',
      replaceChild({...child, counts: {...child.counts, failed: 1}}),
    ],
    [
      'cancelled count',
      replaceChild({...child, counts: {...child.counts, cancelled: 1}}),
    ],
    [
      'missing count',
      replaceChild({...child, counts: {...child.counts, failed: undefined}}),
    ],
    [
      'invalid test count',
      replaceChild({...child, counts: {...child.counts, tests: -1}}),
    ],
  ]) {
    writeSummaries(f, records);
    const verified = check(f);
    assert.notEqual(verified.status, 0, `${name}: ${verified.stdout}`);
  }
  writeSummaries(f, original);
  const complete = fs.readFileSync(f.report, 'utf8');
  for (const truncated of [
    complete.slice(0, -2),
    complete.slice(0, -1),
    complete.slice(0, -2) + '\n',
  ]) {
    fs.writeFileSync(f.report, truncated);
    assert.notEqual(check(f).status, 0, 'Truncated report must fail');
  }
  fs.rmSync(f.report);
  assert.notEqual(check(f).status, 0, 'Absent report must fail');
});

test('rejects real failing native tests even when every selected file reports completion', t => {
  const f = fixture(t);
  fs.writeFileSync(
    f.files[1],
    `import assert from 'node:assert/strict';
    import {it} from 'node:test';
    it('fails second', () => assert.fail('fixture failure'));`,
  );
  const result = nativeRun(f);
  assert.equal(result.status, 1, result.stderr);
  const records = summaries(f);
  assert.equal(records.filter(record => record.file).length, 2);
  assert.equal(
    records.find(record => record.file === f.files[1]).success,
    false,
  );
  const verified = check(f);
  assert.notEqual(verified.status, 0);
  assert.match(verified.stderr, /Unsuccessful GN summary/);
});

test('does not register a test hook outside child-v8', t => {
  const f = fixture(t);
  for (const context of [undefined, 'unrelated']) {
    const result = runNode(
      [
        `--import=${drain}`,
        '--input-type=module',
        '-e',
        'console.log("outside child")',
      ],
      f.root,
      {NODE_TEST_CONTEXT: context},
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'outside child\n');
  }
});

test('drains native child events before force exit under reporter backpressure', t => {
  const f = fixture(t);
  fs.writeFileSync(f.selection, JSON.stringify([f.files[0]]));
  fs.writeFileSync(
    f.files[0],
    `import {describe, it} from 'node:test';
    describe('burst', () => {
      for (let index = 0; index < 80; index++) {
        it('case ' + index + ' ' + 'x'.repeat(60), () => {});
      }
    });`,
  );
  const slowReporter = path.join(f.root, 'slow-reporter.mjs');
  fs.writeFileSync(
    slowReporter,
    `export default async function* slow(source) {
      let stalled = false;
      for await (const {type} of source) {
        if (type === 'test:pass' && !stalled) {
          stalled = true;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        }
      }
    }`,
  );
  const result = nativeRun(
    f,
    [f.files[0]],
    [`--test-reporter=${slowReporter}`, '--test-reporter-destination=stdout'],
  );
  assert.equal(result.status, 0, result.stderr);
  const child = summaries(f).find(record => record.file === f.files[0]);
  assert.equal(child?.counts.tests, 80);
  assert.equal(child?.counts.passed, 80);
  const verified = check(f);
  assert.equal(verified.status, 0, verified.stderr);
});
