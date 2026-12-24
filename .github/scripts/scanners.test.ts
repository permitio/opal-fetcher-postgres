import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parse } from 'yaml';

function tools(context: TestContext, stubs: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'weekly-scan-'));
  context.after(() => rmSync(dir, { recursive: true }));
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(dir, name), `#!/usr/bin/env bash\nset -euo pipefail\n${body}\n`, {
      mode: 0o700,
    });
  }
  return (script: string) => {
    const output = join(dir, 'output');
    const result = spawnSync('bash', [join(import.meta.dirname, script)], {
      encoding: 'utf8',
      env: {
        SCAN_BASE: 'a'.repeat(40),
        SCAN_HEAD: 'b'.repeat(40),
        PATH: `${dir}:${process.env['PATH']}`,
        RUNNER_TEMP: dir,
        GITHUB_OUTPUT: output,
      },
    });
    return {
      status: result.status,
      output: existsSync(output) ? readFileSync(output, 'utf8') : '',
      log: result.stdout + result.stderr,
    };
  };
}

const log = '2 commits scanned.';
const clean = '{"runs":[{"results":[]}]}';
for (const [name, shallow, message, sarif, code] of [
  ['shallow checkout', true, log, clean, 0],
  ['no commits', false, '0 commits scanned.', clean, 0],
  ['upstream error', false, `${log} stderr is not empty`, clean, 0],
  ['invalid JSON', false, log, '{', 0],
  ['missing result', false, log, '{"runs":[{}]}', 0],
  ['empty report', false, log, '{"runs":[]}', 0],
  ['scanner failure', false, log, clean, 1],
] as const) {
  test(`history scan treats ${name} as an incomplete scan`, (context) => {
    const run = tools(context, {
      git: `echo ${shallow}`,
      gitleaks: `echo '${message}'; echo '${sarif}' > "$RUNNER_TEMP/gitleaks.sarif"; exit ${code}`,
    });
    const result = run('scan-history.sh');
    assert.equal(result.status, 2, result.log);
    assert.equal(result.output, '');
  });
}

for (const count of [0, 2]) {
  test(`history scan reports ${count} findings without printing the report`, (context) => {
    const results = Array.from({ length: count }, () => ({ message: 'private finding' }));
    const sarif = JSON.stringify({ runs: [{ results }] });
    const run = tools(context, {
      git: 'echo false',
      gitleaks: `echo '${log}'; echo '${sarif}' > "$RUNNER_TEMP/gitleaks.sarif"`,
    });
    const result = run('scan-history.sh');
    assert.equal(result.status, 0, result.log);
    assert.equal(result.output, `findings=${count}\n`);
    assert.doesNotMatch(result.log, /private finding/u);
  });
}

for (const [name, commits, code, expected] of [
  ['clean', 1, 0, 0],
  ['finding', 1, 12, 1],
  ['broken scanner', 1, 2, 2],
  ['empty range', 0, 0, 2],
] as const) {
  test(`commit scan handles ${name} without printing the scanner log`, (context) => {
    const run = tools(context, {
      git: `case "$1" in rev-parse) echo false ;; rev-list) echo ${commits} ;; esac`,
      gitleaks: `echo '1 commit scanned. private finding'; exit ${code}`,
    });
    const result = run('scan-commits.sh');
    assert.equal(result.status, expected, result.log);
    assert.doesNotMatch(result.log, /private finding/u);
  });
}

test('Trivy distinguishes findings and incomplete scans from clean runs', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'audit-test-'));
  context.after(() => rmSync(directory, { recursive: true }));
  writeFileSync(join(directory, 'uv'), '#!/usr/bin/env bash\nset -euo pipefail\nexit 0\n', {
    mode: 0o700,
  });
  writeFileSync(
    join(directory, 'trivy'),
    [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      'echo "$RESULT" >"$RUNNER_TEMP/trivy.json"',
      'exit "$STATUS"',
    ].join('\n'),
    { mode: 0o700 },
  );
  const report = join(directory, 'trivy.json');
  const trees = [
    { Type: 'uv', Target: 'uv.lock', Packages: [{ Name: 'pytest' }, { Name: 'asyncpg' }] },
    { Type: 'pnpm', Target: 'pnpm-lock.yaml', Packages: [{ Name: 'typescript' }] },
    ...['highest', 'lowest-direct'].map((name) => ({
      Type: 'pip',
      Target: `${name}/requirements.txt`,
      Packages: [{ Name: 'asyncpg' }],
    })),
  ];
  const run = (results: unknown[], status = '0') =>
    spawnSync('bash', ['.github/scripts/trivy.sh', report], {
      env: {
        PATH: `${directory}:${process.env['PATH']}`,
        RUNNER_TEMP: directory,
        STATUS: status,
        RESULT: JSON.stringify({ SchemaVersion: 2, Results: results }),
      },
    }).status;
  assert.equal(run(trees), 0);
  // The weekly message refuses a report with other lockfiles than these.
  const targets = Object.fromEntries(trees.map(({ Target: target, Type: type }) => [target, type]));
  const { jobs } = parse(readFileSync('.github/workflows/security.yml', 'utf8')) as {
    jobs: { notify: { steps: { id?: string; with?: { config?: string } }[] } };
  };
  const post = jobs.notify.steps.find(({ id }) => id === 'post');
  const { parts } = JSON.parse(post?.with?.config ?? '') as {
    parts: { format?: string; targets?: Record<string, string> }[];
  };
  assert.deepEqual(parts.find(({ format }) => format === 'trivy')?.targets, targets);
  assert.equal(run(trees, '2'), 2);
  assert.equal(run([]), 2);
  assert.equal(run(trees.slice(1)), 2);
  assert.equal(run([...trees.slice(1), trees[1]]), 2);
  const withFinding = (severity: string, fixed: string) => [
    ...trees.slice(1),
    { ...trees[0], Vulnerabilities: [{ Severity: severity, FixedVersion: fixed }] },
  ];
  assert.equal(run(withFinding('CRITICAL', '2')), 1);
  assert.equal(run(withFinding('HIGH', '2')), 1);
  assert.equal(run(withFinding('HIGH', '')), 0);
  assert.equal(run(withFinding('MEDIUM', '2')), 0);
  assert.equal(run(withFinding('MALFORMED', '2')), 2);
});
