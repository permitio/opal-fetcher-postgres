import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';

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
        GITHUB_REPOSITORY: 'example/repo',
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

test('Dependabot reports the oldest open pull request in days', (context) => {
  const run = tools(context, {
    date: 'echo 864000',
    gh: `echo '[{"createdAt":"1970-01-06T00:00:00Z"},{"createdAt":"1970-01-02T00:00:00Z"}]'`,
  });
  const result = run('dependabot-queue.sh');
  assert.equal(result.status, 0, result.log);
  assert.match(result.output, /open<<[^\n]+\n2\n/u);
  assert.match(result.output, /oldest_days<<[^\n]+\n9\n/u);
});

test('an empty Dependabot queue has no oldest date', (context) => {
  const result = tools(context, { gh: "echo '[]'" })('dependabot-queue.sh');
  assert.equal(result.status, 0, result.log);
  assert.match(result.output, /open<<[^\n]+\n0\n/u);
  assert.match(result.output, /oldest_days<<[^\n]+\n\n/u);
});

for (const command of ['exit 1', "echo '{}'", "echo '[{}]'"]) {
  test(`an unavailable queue leaves counts unset when gh runs ${command}`, (context) => {
    const result = tools(context, { gh: command })('dependabot-queue.sh');
    assert.notEqual(result.status, 0);
    assert.equal(result.output, '');
  });
}
