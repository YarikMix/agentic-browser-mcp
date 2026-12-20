import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';

export const shardCount = 4;
const requiredJobs = ['source', 'light', 'gn-0', 'gn-1', 'gn-2', 'gn-3'];
const jobNames = [
  'Source checks',
  'Doctor and OMP',
  'GN 0 / GN shard',
  'GN 1 / GN shard',
  'GN 2 / GN shard',
  'GN 3 / GN shard',
  'verify',
];

export function verifyPartition(manifest, selections) {
  const remaining = new Set(manifest);
  assert.ok(remaining.size > 0, 'Empty GN manifest');
  assert.equal(remaining.size, manifest.length, 'Duplicate manifest files');
  assert.equal(selections.length, shardCount, 'Incomplete GN partition');
  for (const files of selections) {
    assert.ok(files.length > 0, 'Empty GN shard');
    for (const file of files) {
      assert.ok(
        remaining.delete(file),
        `Duplicate or unknown GN file: ${file}`,
      );
    }
  }
  assert.equal(remaining.size, 0, 'GN partition omits files');
}

export function verifyNeeds(needs) {
  assert.deepEqual(Object.keys(needs).sort(), [...requiredJobs].sort());
  for (const name of requiredJobs) {
    assert.equal(needs[name].result, 'success', `${name} did not succeed`);
  }
  const manifest = needs['gn-0'].outputs.manifest;
  assert.match(manifest, /^[a-f0-9]{64}$/);
  for (let index = 0; index < shardCount; index++) {
    const outputs = needs[`gn-${index}`].outputs;
    assert.equal(outputs.shard, String(index), 'Duplicate or missing GN shard');
    assert.equal(outputs.total, String(shardCount));
    assert.equal(outputs.manifest, manifest, 'GN manifests differ');
  }
}

export function verificationState(jobs, identity) {
  assert.ok(Array.isArray(jobs), 'Missing jobs; use a full rerun');
  let complete = true;
  for (const name of jobNames) {
    const matches = jobs.filter(job => job.name === name);
    if (name === 'verify' && matches.length === 0) {
      return false;
    }
    assert.equal(
      matches.length,
      1,
      `Missing or duplicate ${name}; use a full rerun`,
    );
    const job = matches[0];
    assert.ok(
      job.run_id === identity.runId &&
        job.run_attempt === identity.attempt &&
        job.head_sha === identity.sha,
      `Wrong identity for ${name}; use a full rerun`,
    );
    if (job.status === 'completed') {
      assert.equal(
        job.conclusion,
        'success',
        `${name} did not succeed; use a full rerun`,
      );
    } else {
      assert.ok(
        ['queued', 'in_progress', 'waiting', 'pending', 'requested'].includes(
          job.status,
        ) && job.conclusion === null,
        `Unknown status for ${name}; use a full rerun`,
      );
      complete = false;
    }
  }
  return complete;
}

export async function getAttemptJobs(
  apiUrl,
  repository,
  identity,
  token,
  request = fetch,
) {
  const jobs = [];
  let total;
  for (let page = 1; ; page++) {
    const url = `${apiUrl}/repos/${repository}/actions/runs/${identity.runId}/attempts/${identity.attempt}/jobs?per_page=100&page=${page}`;
    const response = await request(url, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(15_000),
      redirect: 'error',
    });
    assert.ok(response.ok, `Actions jobs API failed (${response.status})`);
    const body = await response.json();
    assert.ok(Number.isSafeInteger(body.total_count) && body.total_count >= 0);
    assert.ok(Array.isArray(body.jobs));
    total ??= body.total_count;
    assert.equal(
      body.total_count,
      total,
      'Actions jobs changed during pagination',
    );
    jobs.push(...body.jobs);
    assert.ok(jobs.length <= total, 'Unexpected Actions jobs count');
    if (jobs.length === total) {
      return jobs;
    }
    assert.equal(body.jobs.length, 100, 'Incomplete Actions jobs response');
  }
}

export async function waitForVerification(identity, options) {
  const now = options.now ?? Date.now;
  const pause = options.sleep ?? sleep;
  const deadline = now() + (options.timeoutMs ?? 15 * 60_000);
  while (now() < deadline) {
    const jobs = await options.getJobs();
    assert.ok(now() < deadline, 'Verification deadline exceeded');
    if (verificationState(jobs, identity)) {
      return;
    }
    await pause(Math.min(options.pollMs ?? 5000, deadline - now()));
  }
  throw new Error('Verification deadline exceeded; use a full rerun');
}
