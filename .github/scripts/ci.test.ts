import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

interface Step {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
}

interface Job {
  name?: string;
  uses?: string;
  if?: string;
  needs: string | string[];
  permissions?: Record<string, string>;
  'runs-on': string;
  'timeout-minutes': number;
  steps: Step[];
}

interface Workflow {
  on: { pull_request: null; push: { branches: string[] } };
  jobs: Record<string, Job> & {
    gate: Job & { needs: string[] };
    alert: Job;
    notify: Job;
  };
}

function workflow(name: string): Workflow {
  return parse(readFileSync(`.github/workflows/${name}.yml`, 'utf8')) as Workflow;
}

const ci = workflow('ci');
const security = workflow('security');

test('Dependabot can update workflow tooling without changing the Node runtime major', () => {
  const { updates } = parse(readFileSync('.github/dependabot.yml', 'utf8')) as {
    updates: { 'package-ecosystem': string; directory: string; ignore?: unknown[] }[];
  };
  const npm = updates.find((entry) => entry['package-ecosystem'] === 'npm');
  assert.equal(npm?.directory, '/');
  assert.deepEqual(npm.ignore, [
    { 'dependency-name': '@types/node', 'update-types': ['version-update:semver-major'] },
  ]);
  const manifest = JSON.parse(readFileSync('package.json', 'utf8')) as {
    private: boolean;
    engines: { node: string };
    devDependencies: { '@types/node': string };
  };
  assert.equal(manifest.private, true);
  const types = manifest.devDependencies['@types/node'];
  assert.equal(types.split('.')[0], manifest.engines.node.split('.')[0]);
});

test('CI runs on all PRs and checks every job that can run on them', () => {
  assert.equal(ci.on.pull_request, null);
  assert.deepEqual(ci.on.push.branches, ['master']);
  const { gate, alert, ...jobs } = ci.jobs;
  assert.equal(gate.name, 'CI');
  assert.equal(gate.if, 'always()');
  assert.equal(alert.needs, 'gate');
  assert.deepEqual(gate.needs.toSorted(), Object.keys(jobs).toSorted());
});

test('CI rejects failures, cancellations and unexpected skips', () => {
  const { gate } = ci.jobs;
  const script = gate.steps[0]?.run;
  assert.ok(script);
  for (const event of ['push', 'pull_request']) {
    const results = Object.fromEntries(
      gate.needs.map((key) => [
        key,
        { result: key === 'dependency-review' && event === 'push' ? 'skipped' : 'success' },
      ]),
    );
    const check = (overrides: Record<string, { result: string }>): number | null =>
      spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
        env: {
          PATH: process.env['PATH'],
          JOBS: JSON.stringify({ ...results, ...overrides }),
          GITHUB_EVENT_NAME: event,
        },
      }).status;
    assert.equal(check({}), 0);
    for (const key of gate.needs) {
      for (const result of ['skipped', 'cancelled', 'failure']) {
        if (result !== results[key]?.result) {
          assert.equal(check({ [key]: { result } }), 1, `${key} ${result} on ${event}`);
        }
      }
    }
  }
});

test('no job can publish and untrusted code never receives a write token or webhook', () => {
  for (const current of [ci, security]) {
    for (const job of Object.values(current.jobs)) {
      assert.equal(job['runs-on'], 'ubuntu-24.04');
      assert.ok(job['timeout-minutes'] > 0);
      if (job === ci.jobs['dependency-review']) {
        assert.equal(job.permissions?.['pull-requests'], 'write');
        assert.equal(job.steps.length, 1);
        assert.match(job.steps[0]?.uses ?? '', /^actions\/dependency-review-action@/u);
      } else if (job === security.jobs['gitleaks']) {
        assert.deepEqual(job.permissions, { contents: 'read', 'security-events': 'write' });
      } else {
        assert.ok(!Object.values(job.permissions ?? {}).includes('write'));
      }
      if (job !== ci.jobs.alert && job !== security.jobs.notify) {
        assert.doesNotMatch(JSON.stringify(job), /secrets\./u);
      }
      for (const step of job.steps) {
        if (!step.uses) continue;
        assert.match(step.uses, /@[a-f0-9]{40}$/u);
        if (step.uses.startsWith('actions/checkout@')) {
          assert.equal(step.with?.['persist-credentials'], false);
        }
      }
    }
  }
});

test('notifications are restricted to the upstream default branch', () => {
  const { alert } = ci.jobs;
  assert.deepEqual(Object.keys(ci.on).toSorted(), ['pull_request', 'push']);
  assert.match(alert.if ?? '', /always\(\) && needs.gate.result != 'success'/u);
  assert.match(alert.if ?? '', /github.event_name == 'push'/u);
  assert.match(alert.if ?? '', /github.repository == 'permitio\/opal-fetcher-postgres'/u);
  assert.deepEqual(Object.keys(security.on).toSorted(), ['schedule', 'workflow_dispatch']);
  const { notify, ...scans } = security.jobs;
  assert.ok(Array.isArray(notify.needs));
  assert.deepEqual(notify.needs.toSorted(), Object.keys(scans).toSorted());
  for (const job of Object.values(security.jobs)) {
    assert.match(job.if ?? '', /github.ref == 'refs\/heads\/master'/u);
    assert.match(job.if ?? '', /github.repository == 'permitio\/opal-fetcher-postgres'/u);
  }
});

test('gate alerts reject unsafe webhooks and report a refused post', (context) => {
  const script = ci.jobs.alert.steps[0]?.run;
  assert.ok(script);
  const directory = mkdtempSync(join(tmpdir(), 'gate-alert-'));
  context.after(() => rmSync(directory, { recursive: true }));
  writeFileSync(
    join(directory, 'curl'),
    '#!/usr/bin/env bash\nset -euo pipefail\n' +
      '[[ "$*" == *--fail* && "$*" != *hooks.slack.com* ]]\ncat >payload.json\nexit "$STATUS"\n',
    { mode: 0o700 },
  );
  const env = {
    PATH: `${directory}:${process.env['PATH']}`,
    WEBHOOK: 'https://hooks.slack.com/services/T000/B000/planted',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_REPOSITORY: 'permitio/opal-fetcher-postgres',
    GITHUB_RUN_ID: '42',
    RESULT: 'cancelled',
    STATUS: '0',
  };
  const run = (override: Record<string, string>) =>
    spawnSync('bash', ['-c', script], { env: { ...env, ...override }, cwd: directory }).status;
  assert.equal(run({}), 0);
  const message = readFileSync(join(directory, 'payload.json'), 'utf8');
  assert.match(message, /CI was cancelled on master.*actions\/runs\/42/u);
  assert.doesNotMatch(message, /planted/u);
  assert.notEqual(run({ WEBHOOK: 'https://example.invalid' }), 0);
  assert.notEqual(run({ WEBHOOK: '' }), 0);
  assert.notEqual(run({ STATUS: '22' }), 0);
});
