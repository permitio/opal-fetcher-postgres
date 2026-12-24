import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';

interface Step {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  'continue-on-error'?: boolean;
}

interface Job {
  name?: string;
  uses?: string;
  if?: string;
  needs: string | string[];
  outputs?: Record<string, string>;
  permissions?: Record<string, string>;
  'continue-on-error'?: boolean;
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
const posts = [
  {
    file: 'ci.yml',
    job: ci.jobs.alert,
    message: 'checks',
    webhook: '${{ secrets.PERMITIO_RND_SLACK_WEBHOOK_URL }}',
    text: ':rotating_light: permitio/opal-fetcher-postgres CI did not pass on master.',
  },
  {
    file: 'security.yml',
    job: security.jobs.notify,
    message: 'security-scan',
    webhook: '${{ secrets.PERMITIO_SECURITY_ALERTS_SLACK_WEBHOOK_URL }}',
    text:
      ':rotating_light: Security alert: the weekly security scan of ' +
      'permitio/opal-fetcher-postgres could not post its results, ' +
      "so nothing is known about this week's scan.",
  },
];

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

for (const { file, job, message, webhook, text } of posts) {
  const [post, fallback] = job.steps.slice(-2);
  assert.ok(post && fallback);

  test(`${file} posts with the pinned action, and only its last two steps read the webhook`, () => {
    assert.match(post.uses ?? '', /^permitio\/actions\/slack-notify@[a-f0-9]{40}$/u);
    assert.equal(post.id, 'post');
    assert.equal(post.with?.['message'], message);
    assert.equal(post.with?.['needs'], '${{ toJSON(needs) }}');
    assert.equal(post.with?.['webhook-url'], webhook);
    assert.equal(fallback.env?.['WEBHOOK'], webhook);
    assert.doesNotMatch(JSON.stringify(job.steps.slice(0, -2)), /secrets\./u);
    assert.equal(fallback.if, "${{ always() && steps.post.outputs.outcome == '' }}");
    // A message that was not posted fails the run, and a dry run posts nothing.
    for (const part of [job, post, fallback]) assert.equal(part['continue-on-error'], undefined);
    assert.equal(post.with?.['if-no-webhook'], undefined);
    assert.equal(post.with?.['dry-run'], undefined);
  });

  test(`${file} posts a fixed text when the action did not start`, (context) => {
    const directory = mkdtempSync(join(tmpdir(), 'slack-fallback-'));
    context.after(() => rmSync(directory, { recursive: true }));
    writeFileSync(
      join(directory, 'curl'),
      '#!/usr/bin/env bash\nset -euo pipefail\n' +
        '[[ "$*" == *--fail* && "$*" != *hooks.slack.com* ]] || exit 3\ncat >payload.json\n' +
        'while [[ $1 != --config ]]; do shift; done\ncat "$2" >config\nexit "$STATUS"\n',
      { mode: 0o700 },
    );
    // Nothing escapes the text, so these are all the values that it can hold.
    const values: Record<string, string> = {
      'github.server_url': 'https://github.com',
      'github.repository': 'permitio/opal-fetcher-postgres',
      'github.run_id': '42',
    };
    const fill = (value = '') =>
      value.replaceAll(/\$\{\{ (.+?) \}\}/gu, (_match, name: string) => {
        assert.ok(values[name], `${name} is not a value for this text`);
        return values[name];
      });
    const url = 'https://hooks.slack.com/services/T000/B000/planted';
    const script = fallback.run ?? '';
    assert.doesNotMatch(script, /\$\{\{/u);
    const run = (status: string) =>
      spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
        cwd: directory,
        encoding: 'utf8',
        env: {
          PATH: `${directory}:${process.env['PATH']}`,
          WEBHOOK: url,
          TEXT: fill(fallback.env?.['TEXT']),
          RUN: fill(fallback.env?.['RUN']),
          STATUS: status,
        },
      });
    assert.equal(run('0').status, 0);
    const link = '<https://github.com/permitio/opal-fetcher-postgres/actions/runs/42|View the run>';
    const payload = readFileSync(join(directory, 'payload.json'), 'utf8');
    assert.deepEqual(JSON.parse(payload), { text: `${text} ${link}` });
    assert.equal(readFileSync(join(directory, 'config'), 'utf8'), `url = "${url}"\n`);
    const refused = run('22');
    assert.equal(refused.status, 22);
    assert.doesNotMatch(refused.stdout + refused.stderr, /planted/u);
  });
}

function inTemp(path: unknown): string {
  return String(path).replace('${{ runner.temp }}', '');
}

test('the weekly message covers every scan and names what the workflow has', () => {
  const { notify, ...scans } = security.jobs;
  for (const step of notify.steps) assert.match(step.if ?? '', /^\$\{\{ always\(\)/u, step.name);
  const post = notify.steps.at(-2);
  assert.equal(post?.with?.['steps'], '${{ toJSON(steps) }}');
  const { parts } = JSON.parse(String(post.with?.['config'])) as {
    parts: { type: string; job?: string; step?: string; file?: string; count?: string }[];
  };
  assert.deepEqual(parts.flatMap(({ job }) => job ?? []).toSorted(), Object.keys(scans).toSorted());
  const ids = notify.steps.map((step) => step.id);
  for (const { step } of parts) assert.ok(step === undefined || ids.includes(step), step);

  const reports = parts.filter(({ type }) => type === 'report');
  assert.equal(reports.length, 2);
  for (const { job = '', step, file } of reports) {
    const upload = scans[job]?.steps.at(-1)?.with;
    const download = notify.steps.find(({ id }) => id === step);
    assert.equal(download?.['continue-on-error'], true);
    assert.equal(download.with?.['name'], upload?.['name']);
    assert.equal(
      file,
      `{env.RUNNER_TEMP}${inTemp(download.with?.['path'])}${inTemp(upload?.['path'])}`,
    );
  }
  const history = parts.find(({ type }) => type === 'gitleaks');
  assert.equal(history?.count, '{needs.gitleaks.outputs.findings}');
  assert.ok(scans['gitleaks']?.outputs?.['findings']);
});
