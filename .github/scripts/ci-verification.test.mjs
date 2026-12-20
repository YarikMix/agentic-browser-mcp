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
    for (const index of [0, 6]) {
      const input = jobs();
      input[index].conclusion = conclusion;
      assert.throws(() => ci.verificationState(input, identity));
    }
  });
}

for (const change of [
  input => input.splice(2, 1),
  input => input.push({...input.at(-1), id: 100}),
  input => input.push({...input[2], id: 100}),
  input => (input[0].run_id = 43),
  input => (input[0].run_attempt = 1),
  input => (input[0].head_sha = 'c'.repeat(40)),
  input => (input.at(-1).run_id = 43),
  input => (input.at(-1).run_attempt = 1),
  input => (input.at(-1).head_sha = 'c'.repeat(40)),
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

// Порядок, имена и состояния из jobs API запуска PR #7, run #34 до появления verify.
function earlyJobs() {
  return [
    'Source checks',
    'GN 3 / GN shard',
    'GN 2 / GN shard',
    'GN 0 / GN shard',
    'Doctor and OMP',
    'GN 1 / GN shard',
    'package',
  ].map((name, id) => ({
    id,
    name,
    run_id: identity.runId,
    run_attempt: identity.attempt,
    head_sha: identity.sha,
    status: name === 'package' ? 'completed' : 'in_progress',
    conclusion: name === 'package' ? 'success' : null,
  }));
}

test('polls authentic jobs API sequence through absent verify and scheduling gap until verify succeeds', async () => {
  const early = earlyJobs();
  const gap = early.map(job => ({
    ...job,
    status: 'completed',
    conclusion: 'success',
  }));
  const queued = [
    ...gap,
    {...jobs().at(-1), status: 'queued', conclusion: null},
  ];
  const snapshots = [early, gap, queued, jobs()];
  let time = 0;
  let calls = 0;
  await ci.waitForVerification(identity, {
    getJobs: () =>
      ci.getAttemptJobs(
        'https://api.github.com',
        'owner/repo',
        identity,
        'token',
        async () => {
          const snapshot = snapshots[calls++];
          return {
            ok: true,
            json: async () => ({total_count: snapshot.length, jobs: snapshot}),
          };
        },
      ),
    now: () => time,
    sleep: async ms => (time += ms),
    timeoutMs: 20,
    pollMs: 5,
  });
  assert.equal(calls, 4);
  assert.equal(time, 15);
});

for (const completed of [false, true]) {
  test(`absent verify cannot permit upload and times out with prerequisites completed=${completed}`, async () => {
    const input = earlyJobs();
    if (completed) {
      for (const job of input) {
        job.status = 'completed';
        job.conclusion = 'success';
      }
    }
    let time = 0;
    let calls = 0;
    await assert.rejects(
      ci.waitForVerification(identity, {
        getJobs: async () => {
          calls++;
          return input;
        },
        now: () => time,
        sleep: async ms => (time += ms),
        timeoutMs: 7,
        pollMs: 5,
      }),
      /deadline/i,
    );
    assert.equal(calls, 2);
    assert.equal(time, 7);
  });
}

test('absent verify does not hide missing, duplicate, mismatched or unsuccessful prerequisites', async () => {
  for (let index = 0; index < 6; index++) {
    for (const change of [
      input => input.splice(index, 1),
      input => input.push({...input[index], id: 100}),
      input => (input[index].run_id = 43),
      input => (input[index].run_attempt = 1),
      input => (input[index].head_sha = 'c'.repeat(40)),
      input => delete input[index].run_attempt,
      input => (input[index].status = 'unknown'),
      input => (input[index].conclusion = 'success'),
      ...['failure', 'skipped', 'cancelled', 'timed_out', null].map(
        conclusion => input => {
          input[index].status = 'completed';
          input[index].conclusion = conclusion;
        },
      ),
    ]) {
      const input = earlyJobs();
      change(input);
      let calls = 0;
      await assert.rejects(
        ci.waitForVerification(identity, {
          getJobs: async () => {
            calls++;
            return input;
          },
          sleep: async () =>
            assert.fail('Invalid evidence must not be retried'),
        }),
        /full rerun/i,
      );
      assert.equal(calls, 1);
    }
  }
});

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
