import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

import {shardCount, verifyPartition} from './ci-verification.mjs';

const genDir = path.resolve(
  'build/devtools-frontend/out/Default/gen/for_agents',
);
const genTestsDir = path.join(genDir, 'tests');
const {loadTestManifest, resolveProjectPaths, resolveTestSelection} =
  await import(pathToFileURL(path.join(genTestsDir, 'run-tests.js')).href);
const {platform} = await import(
  pathToFileURL(path.resolve(genTestsDir, '../../test/conductor/platform.js'))
    .href
);
const {loadExpectationsFile, getSkippedTestNames} = await import(
  pathToFileURL(
    path.resolve(
      genTestsDir,
      '../../test/conductor/test_expectations_matcher.js',
    ),
  ).href
);
const {projectRoot} = resolveProjectPaths(genDir);
const relGenDir = path.relative(projectRoot, genDir).replaceAll('\\', '/');
const allTests = loadTestManifest(path.join(genTestsDir, 'tests.txt'));
const manifest = new Set(allTests);
const sources = fs
  .readdirSync('tests', {recursive: true})
  .filter(file => file.endsWith('.test.ts'));
assert.ok(sources.length > 0, 'No source tests found');
for (const source of sources) {
  const compiled = source.replace(/\.ts$/, '.js').replaceAll('\\', '/');
  assert.ok(manifest.has(compiled), `GN manifest omits ${source}`);
  assert.ok(
    fs.statSync(path.join(genTestsDir, compiled)).isFile(),
    `Missing compiled ${source}`,
  );
}
const expectations = loadExpectationsFile(
  path.resolve(projectRoot, '../test/TestExpectations'),
);
const skippedTestNames = getSkippedTestNames(expectations, platform);
const selections = Array.from(
  {length: shardCount},
  (_, shardIndex) =>
    resolveTestSelection({
      allTests,
      userArgs: [],
      filterTokens: [],
      skippedTestNames,
      shardConfig: {shardIndex, totalShards: shardCount},
      sourcePathPrefix: 'for_agents/',
      projectRoot,
      genDir,
      relGenDir,
    }).files,
);
verifyPartition(
  allTests.map(file => `${relGenDir}/tests/${file}`),
  selections,
);
assert.equal(process.env.GTEST_TOTAL_SHARDS, String(shardCount));
const shard = Number(process.env.GTEST_SHARD_INDEX);
assert.ok(Number.isInteger(shard) && shard >= 0 && shard < shardCount);
fs.writeFileSync(
  process.argv[2],
  JSON.stringify(
    selections[shard].map(file =>
      fs.realpathSync(path.resolve(projectRoot, file)),
    ),
  ),
);
const digest = createHash('sha256')
  .update(JSON.stringify(allTests))
  .digest('hex');
fs.appendFileSync(
  process.env.GITHUB_OUTPUT,
  `shard=${shard}\ntotal=${shardCount}\nmanifest=${digest}\n`,
);
console.log(
  `GN manifest covers ${sources.length} source files; shard files: ${selections.map(files => files.length).join(', ')}`,
);
