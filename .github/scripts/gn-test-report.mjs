import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

export default async function* report(source) {
  for await (const {type, data} of source) {
    if (type === 'test:summary') {
      // Runner запускает группы отдельно: журнал не должен терять предыдущие группы.
      fs.appendFileSync(
        process.env.GN_TEST_REPORT,
        JSON.stringify(data) + '\n',
      );
    }
  }
}

if (import.meta.main) {
  const [selectionPath, reportPath] = process.argv.slice(2);
  const files = JSON.parse(fs.readFileSync(selectionPath, 'utf8'));
  const remaining = new Set(files);
  assert.ok(remaining.size > 0, 'Empty GN selection');
  assert.equal(remaining.size, files.length, 'Duplicate GN selection');
  const text = fs.readFileSync(reportPath, 'utf8');
  assert.ok(text.endsWith('\n'), 'Empty or truncated GN summary report');
  let tests = 0;
  for (const line of text.slice(0, -1).split('\n')) {
    const summary = JSON.parse(line);
    assert.equal(summary.success, true, 'Unsuccessful GN summary');
    if (summary.file === undefined) {
      assert.equal(summary.entryFile, undefined, 'Missing GN summary file');
      continue;
    }
    assert.ok(path.isAbsolute(summary.file), 'Relative GN summary file');
    assert.equal(summary.entryFile, summary.file, 'Wrong GN summary entryFile');
    assert.ok(
      remaining.delete(fs.realpathSync(summary.entryFile)),
      `Duplicate or unknown GN summary: ${summary.entryFile}`,
    );
    assert.equal(summary.counts.failed, 0, 'Failed GN summary');
    assert.equal(summary.counts.cancelled, 0, 'Cancelled GN summary');
    assert.ok(
      Number.isSafeInteger(summary.counts.tests) && summary.counts.tests >= 0,
      'Invalid GN summary test count',
    );
    tests += summary.counts.tests;
  }
  if (remaining.size > 0) {
    // Корень привязан к build текущего checkout, а не к совпадениям в пути файла.
    const genRoot = fs.realpathSync('build/devtools-frontend/out/Default/gen');
    const testsRoot = path.join(
      genRoot,
      path.relative(genRoot, files[0]).startsWith(`for_agents${path.sep}`)
        ? 'for_agents/tests'
        : 'tests',
    );
    const missing = Array.from(remaining, file =>
      path.relative(testsRoot, file),
    ).join(', ');
    assert.fail(
      `Missing GN completion summaries (${remaining.size}): ${missing}`,
    );
  }
  console.log(`GN completion verified: ${files.length} files, ${tests} tests`);
}
