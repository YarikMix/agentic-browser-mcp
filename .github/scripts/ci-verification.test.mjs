import assert from 'node:assert/strict';
import {test} from 'node:test';

import * as ci from './ci-verification.mjs';
const identity = {runId: 42, attempt: 2, sha: 'a'.repeat(40)};
const names = [
  'Source checks',
  'Doctor and OMP',
  'GN 0 / GN shard',
  'GN 1 / GN shard',
  'GN 2 / GN shard',
  'GN 3 / GN shard',
  'verify',
];
function jobs() {
  return names.map((name, id) => ({
    id,
    name,
    run_id: 42,
    run_attempt: 2,
    head_sha: 'a'.repeat(40),
    status: 'completed',
    conclusion: 'success',
  }));
}
function needs() {
  return Object.fromEntries(
    ['source', 'light', 'gn-0', 'gn-1', 'gn-2', 'gn-3'].map((name, index) => [
      name,
      {
        result: 'success',
        outputs:
          index < 2
            ? {}
            : {shard: String(index - 2), total: '4', manifest: 'b'.repeat(64)},
      },
    ]),
  );
}

test('permits upload only after every current-attempt verification job succeeds', () => {
  assert.equal(ci.verificationState(jobs(), identity), true);
  const pending = jobs();
  pending.at(-1).status = 'in_progress';
  pending.at(-1).conclusion = null;
  assert.equal(ci.verificationState(pending, identity), false);
});

for (const conclusion of [
  'failure',
  'cancelled',
  'skipped',
  'timed_out',
  null,
]) {
  test(`refuses completed ${conclusion} verification`, () => {
    const input = jobs();
    input[0].conclusion = conclusion;
    assert.throws(() => ci.verificationState(input, identity));
  });
}

for (const change of [
  input => input.pop(),
  input => input.splice(2, 1),
  input => input.push({...input[2], id: 100}),
  input => (input[0].run_id = 43),
  input => (input[0].run_attempt = 1),
  input => (input[0].head_sha = 'c'.repeat(40)),
  input => (input[0].status = 'unknown'),
  input => delete input[0].run_attempt,
]) {
  test(`fails closed for incomplete or mismatched evidence: ${change}`, () => {
    const input = jobs();
    change(input);
    assert.throws(
      () => ci.verificationState(input, identity),
      /rerun|identity|status/i,
    );
  });
}

test('requires a full rerun immediately when only package was rerun', async () => {
  let calls = 0;
  await assert.rejects(
    ci.waitForVerification(identity, {
      getJobs: async () => {
        calls++;
        return [];
      },
    }),
    /full rerun/i,
  );
  assert.equal(calls, 1);
});

test('polls jobs, not workflow completion, and stops at the deadline', async () => {
  let time = 0;
  let calls = 0;
  await assert.rejects(
    ci.waitForVerification(identity, {
      getJobs: async () => {
        calls++;
        const input = jobs();
        input.at(-1).status = 'queued';
        input.at(-1).conclusion = null;
        return input;
      },
      now: () => time,
      sleep: async ms => (time += ms),
      timeoutMs: 10,
      pollMs: 5,
    }),
    /deadline/i,
  );
  assert.equal(calls, 2);
});

test('returns when verify succeeds and propagates API failures without retry', async () => {
  await ci.waitForVerification(identity, {getJobs: async () => jobs()});
  await assert.rejects(
    ci.waitForVerification(identity, {
      getJobs: async () => {
        throw new Error('API unavailable');
      },
    }),
    /API unavailable/,
  );
});

test('loads all current-attempt job pages and refuses incomplete API results', async () => {
  const urls = [];
  const fetchPage = async url => {
    urls.push(String(url));
    const page = new URL(url).searchParams.get('page');
    return {
      ok: true,
      json: async () => ({
        total_count: 101,
        jobs: page === '1' ? Array(100).fill({id: 1}) : [{id: 2}],
      }),
    };
  };
  assert.equal(
    (
      await ci.getAttemptJobs(
        'https://api.github.com',
        'owner/repo',
        identity,
        'token',
        fetchPage,
      )
    ).length,
    101,
  );
  assert.match(urls[1], /\/runs\/42\/attempts\/2\/jobs\?per_page=100&page=2$/);
  for (const response of [
    {ok: false, status: 403},
    {ok: true, json: async () => ({total_count: 1, jobs: []})},
    {ok: true, json: async () => ({jobs: jobs()})},
  ]) {
    await assert.rejects(
      ci.getAttemptJobs(
        'https://api.github.com',
        'owner/repo',
        identity,
        'token',
        async () => response,
      ),
    );
  }
});

test('aggregate rejects failed, absent, duplicate-index and inconsistent-manifest shards', () => {
  assert.doesNotThrow(() => ci.verifyNeeds(needs()));
  for (const change of [
    input => delete input['gn-3'],
    input => (input.source.result = 'skipped'),
    input => (input.light.result = 'failure'),
    input => (input['gn-0'].result = 'cancelled'),
    input => (input['gn-3'].outputs.shard = '2'),
    input => (input['gn-3'].outputs.total = '3'),
    input => (input['gn-3'].outputs.manifest = 'c'.repeat(64)),
    input => (input['gn-3'].outputs = {}),
  ]) {
    const input = needs();
    change(input);
    assert.throws(() => ci.verifyNeeds(input));
  }
});

test('partition proves each manifest file appears exactly once and all four parts are nonempty', () => {
  const manifest = ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'];
  const selections = [['a.js', 'e.js'], ['b.js'], ['c.js'], ['d.js']];
  assert.doesNotThrow(() => ci.verifyPartition(manifest, selections));
  for (const parts of [
    [],
    [['a.js'], ['b.js'], ['c.js'], []],
    [['a.js'], ['b.js'], ['c.js'], ['d.js']],
    [['a.js', 'e.js'], ['b.js'], ['c.js'], ['d.js', 'a.js']],
    [['a.js', 'e.js'], ['b.js'], ['c.js'], ['d.js', 'foreign.js']],
  ]) {
    assert.throws(() => ci.verifyPartition(manifest, parts));
  }
  assert.throws(() => ci.verifyPartition([], selections));
  assert.throws(() => ci.verifyPartition([...manifest, 'a.js'], selections));
});
