import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { REPO_ROOT } from '#test/helpers/repo-root.js';

function recordedCommand(record: string): string {
  const section = record.match(/^## Reproduce the count\r?\n([\s\S]*?)(?=^## |$(?![\s\S]))/m);
  assert.ok(section, 'missing recorded heading: ## Reproduce the count');
  const fences = [...section[1].matchAll(/^```bash\r?\n([\s\S]*?)^```\s*$/gm)];
  assert.ok(fences[1]?.[1].trim(), 'missing recorded command: second bash fence');
  return fences[1][1];
}

function assertDivergentZero(json: { divergent: unknown }): void {
  assert.equal(json.divergent, 0, `divergent count: ${json.divergent}`);
}

test('W1-T19035 criterion 1: the recorded count reports zero divergent files on the real tree', () => {
  const command = recordedCommand(readFileSync(join(REPO_ROOT, 'docs/forensics/tracked-source-write-scope.md'), 'utf8'));
  const scratch = mkdtempSync(join(tmpdir(), 'rmd-w1-t19035-'));
  try {
    const result = spawnSync('bash', ['-c', command], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, TMPDIR: scratch },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trim().split('\n').filter(line => line.startsWith('{'));
    assert.equal(lines.length, 1, `expected one JSON count line: ${result.stdout}`);
    const count = JSON.parse(lines[0]);
    assert.ok(count.listed > 0, 'the count must scan a nonempty tracked corpus');
    assertDivergentZero(count);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('W1-T19035 criterion 2: a nonzero divergent count fails the alert', () => {
  assert.throws(() => assertDivergentZero({ divergent: 1 }), /divergent count: 1/);
});

test('W1-T19035 criterion 3: a missing recorded command fails the alert rather than skipping', () => {
  assert.throws(() => recordedCommand(''), /missing recorded heading/);
  assert.throws(() => recordedCommand('## Reproduce the count\n'), /missing recorded command/);
  assert.throws(() => recordedCommand('## Reproduce the count\n```bash\necho population\n```\n'), /missing recorded command/);
});
