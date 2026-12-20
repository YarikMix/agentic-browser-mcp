import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const scripts = fileURLToPath(new URL('.', import.meta.url));
function fixture(t) {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'ci-fixture-')),
  );
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  return root;
}
function put(root, name, content) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, content);
}
function run(script, cwd, args = [], env = {}) {
  return spawnSync('bash', [path.join(scripts, script), ...args], {
    cwd,
    env: {...process.env, ...env},
    encoding: 'utf8',
  });
}

test('dependency snapshot excludes build output, source and root marker but restores dependencies at a new root', t => {
  const root = fixture(t);
  put(root, 'build/.fork-build', root);
  put(root, 'build/devtools-frontend/DEPS', 'pinned dependencies');
  put(root, 'build/devtools-frontend/.git/HEAD', 'upstream revision');
  put(root, 'build/depot_tools/tool', 'tool');
  put(root, 'build/devtools-frontend/for_agents/src/stale.js', 'stale source');
  put(
    root,
    'build/devtools-frontend/for_agents/node_modules/dependency/index.js',
    'dependency',
  );
  put(root, 'build/devtools-frontend/out/Default/server.js', 'compiled server');
  const archive = path.join(root, 'dependencies.tar');
  const saved = run('devtools-cache.sh', root, ['save', archive]);
  assert.equal(saved.status, 0, saved.stderr);
  const destination = fixture(t);
  const restored = run('devtools-cache.sh', destination, ['restore', archive]);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(
    fs.readFileSync(path.join(destination, 'build/.fork-build'), 'utf8'),
    destination,
  );
  for (const name of [
    'DEPS',
    '.git/HEAD',
    'for_agents/node_modules/dependency/index.js',
  ]) {
    assert.ok(
      fs.existsSync(path.join(destination, 'build/devtools-frontend', name)),
    );
  }
  for (const name of ['for_agents/src/stale.js', 'out/Default/server.js']) {
    assert.equal(
      fs.existsSync(path.join(destination, 'build/devtools-frontend', name)),
      false,
    );
  }
  assert.notEqual(
    run('devtools-cache.sh', destination, ['restore', archive]).status,
    0,
  );
  put(root, 'build/.fork-build', '/another/root');
  assert.notEqual(run('devtools-cache.sh', root, ['save', archive]).status, 0);
});

test('cache restore preserves a preexisting build symlink without extracting', t => {
  const source = fixture(t);
  put(source, 'build/.fork-build', source);
  put(source, 'build/devtools-frontend/DEPS', 'pinned dependencies');
  const archive = path.join(source, 'dependencies.tar');
  const saved = run('devtools-cache.sh', source, ['save', archive]);
  assert.equal(saved.status, 0, saved.stderr);
  const root = fixture(t);
  const other = fixture(t);
  fs.symlinkSync(other, path.join(root, 'build'));
  assert.notEqual(
    run('devtools-cache.sh', root, ['restore', archive]).status,
    0,
  );
  assert.ok(fs.lstatSync(path.join(root, 'build')).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(other), []);
});

test('generation failure exports only the allowed tracked review patch', t => {
  const root = fixture(t);
  const temp = fixture(t);
  for (const [name, content] of [
    ['docs/tool-reference.md', 'old\n'],
    ['src/secret.txt', 'private\n'],
    [
      'bin/npm',
      '#!/bin/bash\nprintf "new\\n" > docs/tool-reference.md\nprintf "changed\\n" > src/secret.txt\nprintf "new untracked\\n" > docs/new.md\nexit 2\n',
    ],
  ]) {
    put(root, name, content);
  }
  fs.chmodSync(path.join(root, 'bin/npm'), 0o755);
  for (const args of [
    ['init', '-q'],
    ['add', '.'],
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'fixture',
    ],
  ]) {
    const result = spawnSync('git', args, {cwd: root, encoding: 'utf8'});
    assert.equal(result.status, 0, result.stderr);
  }
  const result = run('check-generated.sh', root, [], {
    RUNNER_TEMP: temp,
    PATH: `${root}/bin:${process.env.PATH}`,
  });
  assert.notEqual(result.status, 0);
  const patch = fs.readFileSync(path.join(temp, 'generated.patch'), 'utf8');
  assert.match(patch, /docs\/tool-reference.md/);
  assert.match(patch, /\+new/);
  assert.doesNotMatch(patch, /secret|private|new untracked|docs\/new.md/);
});

test('GN proof uses generated runner selection and refuses omissions or empty parts', t => {
  const root = fixture(t);
  const devtools = 'build/devtools-frontend';
  const gen = `${devtools}/out/Default/gen`;
  put(root, 'package.json', '{"type":"module"}');
  put(root, `${devtools}/test/TestExpectations`, 'fixture expectations');
  put(
    root,
    `${gen}/test/conductor/platform.js`,
    'export const platform = "linux";',
  );
  put(
    root,
    `${gen}/test/conductor/test_expectations_matcher.js`,
    `
    import fs from 'node:fs';
    export const loadExpectationsFile = file => fs.readFileSync(file, 'utf8');
    export const getSkippedTestNames = (text, platform) => {
      if (text !== 'fixture expectations' || platform !== 'linux') {
        throw Error('wrong expectations');
      }
      return ['case-level skip'];
    };
  `,
  );
  const entry = `${gen}/for_agents/tests/run-tests.js`;
  put(
    root,
    entry,
    `
    import fs from 'node:fs';
    import path from 'node:path';
    export const resolveProjectPaths = () => ({projectRoot: path.resolve('build/devtools-frontend/for_agents')});
    export const loadTestManifest = file => fs.readFileSync(file, 'utf8').trim().split('\\n');
    export const resolveTestSelection = options => {
      if (options.sourcePathPrefix !== 'for_agents/' || options.skippedTestNames[0] !== 'case-level skip' || options.userArgs.length || options.filterTokens.length) {
        throw Error('wrong selection');
      }
      return {files: options.allTests.filter((file, index) => index % options.shardConfig.totalShards === options.shardConfig.shardIndex).map(file => options.relGenDir + '/tests/' + file)};
    };
  `,
  );
  const files = ['a', 'b', 'c', 'd'];
  for (const name of files) {
    put(root, `tests/${name}.test.ts`, 'source');
    put(root, `${gen}/for_agents/tests/${name}.test.js`, 'compiled');
  }
  const manifest = `${gen}/for_agents/tests/tests.txt`;
  put(root, manifest, files.map(name => `${name}.test.js`).join('\n'));
  const output = path.join(root, 'outputs');
  const selection = path.join(root, 'selection.json');
  const execute = () =>
    spawnSync(
      process.execPath,
      [path.join(scripts, 'check-shards.mjs'), selection],
      {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_OUTPUT: output,
          GTEST_TOTAL_SHARDS: '4',
          GTEST_SHARD_INDEX: '2',
        },
        encoding: 'utf8',
      },
    );
  const result = execute();
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    fs.readFileSync(output, 'utf8'),
    /shard=2\ntotal=4\nmanifest=[a-f0-9]{64}\n/,
  );
  assert.ok(fs.existsSync(selection), 'Missing selected GN entry files');
  assert.deepEqual(JSON.parse(fs.readFileSync(selection, 'utf8')), [
    path.join(root, gen, 'for_agents/tests/c.test.js'),
  ]);
  put(root, manifest, 'a.test.js\nb.test.js\nc.test.js');
  assert.notEqual(execute().status, 0);
  fs.rmSync(path.join(root, 'tests/d.test.ts'));
  assert.notEqual(execute().status, 0);
});
