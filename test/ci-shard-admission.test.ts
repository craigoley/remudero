import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { parse } from 'yaml';

const root = process.cwd();
const script = join(root, 'scripts/ci-shard-admission.mjs');
type Run = (command: string, args: string[]) => { status: number | null; stdout: string };
const { requiresSetup, runsLeftOutTests, readShortRunsOff, main } = (existsSync(script) ? await import(pathToFileURL(script).href) : {}) as {
  requiresSetup: (files: unknown, opts: { event: string; shard: string; leftOut?: boolean }) => boolean;
  runsLeftOutTests: (files: unknown, opts: { event: string; shortRunsOff?: boolean }) => boolean;
  readShortRunsOff: (run?: Run) => boolean;
  main: (argv: string[], env: Record<string, string>, run?: Run) => number;
};
type Step = { name?: string; id?: string; uses?: string; if?: string; run?: string };
const ci = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')).jobs.ci as { if?: string; needs?: string | string[]; steps: Step[] };

function assertProducerAwareCiScheduling(job: { if?: string | boolean; needs?: string | string[] }): void {
  if (job.needs === undefined) {
    assert.equal(job.if, undefined, "an independent required matrix remains unconditional");
    return;
  }
  assert.deepEqual(job.needs, ["squash-trailer-gate"], "only the same-run producer may precede the required matrix");
  assert.equal(job.if, "${{ always() && !cancelled() }}", "producer failure or skip cannot suppress the required matrix");
}

test('CI admission skips setup only on the seven idle source PR shards and fails closed elsewhere', () => {
  const opts = { event: 'pull_request', shard: '2' };
  for (let shard = 2; shard <= 8; shard++) assert.equal(requiresSetup(['src/lib/leaf.ts'], { ...opts, shard: String(shard) }), false);
  for (const files of [undefined, [], [null], [''], ['test/a.test.ts'], ['test/setup/helper.ts'], ['docs/x.md'], ['plan/tasks.yaml']]) {
    assert.equal(requiresSetup(files, opts), true);
  }
  for (const event of ['push', 'merge_group', 'workflow_dispatch', '']) assert.equal(requiresSetup(['src/a.ts'], { ...opts, event }), true);
  for (const shard of ['1', '', '0', '9', 'unknown']) assert.equal(requiresSetup(['src/a.ts'], { ...opts, shard }), true);
});

test('W1-T19753: every ci shard runs the fast tests exactly while the coverage lane leaves some out', () => {
  const pr = { event: 'pull_request' };
  assert.equal(runsLeftOutTests(['src/lib/leaf.ts'], pr), true);
  assert.equal(runsLeftOutTests(['src/lib/leaf.ts', 'test/leaf.test.ts', 'docs/x.md'], pr), true);
  for (const files of [undefined, [], ['']]) assert.equal(runsLeftOutTests(files, pr), true, 'an unreadable diff is a doubt, and a doubt runs them');
  // The coverage lane runs every test itself for these, so a second run would only repeat it.
  for (const path of ['.github/workflows/ci.yml', 'package.json', 'test/helpers/x.ts', 'scripts/test-tier-manifest.mjs']) {
    assert.equal(runsLeftOutTests(['src/lib/leaf.ts', path], pr), false, path);
  }
  assert.equal(runsLeftOutTests(['src/lib/leaf.ts'], { ...pr, shortRunsOff: true }), false);
  // These diffs have their own lanes in the Test step.
  for (const files of [['test/a.test.ts'], ['plan/tasks.yaml'], ['docs/x.md']]) assert.equal(runsLeftOutTests(files, pr), false);
  for (const event of ['push', 'merge_group', '']) assert.equal(runsLeftOutTests(['src/lib/leaf.ts'], { event }), false);
  for (let shard = 1; shard <= 8; shard++) assert.equal(requiresSetup(['src/lib/leaf.ts'], { ...pr, shard: String(shard), leftOut: true }), true);
});

test('W1-T19753: only a switch that was read and is on stops the fast tests', () => {
  const ref = 'refs/rmd-switch/affected-tests-off';
  const answer = (status: number | null, stdout: string): Run => () => ({ status, stdout });
  assert.equal(readShortRunsOff(answer(0, `${'a'.repeat(40)}\t${ref}\n`)), true);
  assert.equal(readShortRunsOff(answer(0, '')), false);
  assert.equal(readShortRunsOff(answer(0, `${'a'.repeat(40)}\t${ref}-old\n`)), false);
  assert.equal(readShortRunsOff(answer(128, `${'a'.repeat(40)}\t${ref}\n`)), false);

  const dir = mkdtempSync(join(tmpdir(), 'rmd-ci-left-out-'));
  writeFileSync(join(dir, 'changed'), 'src/leaf.ts\n');
  const decide = (stdout: string, event = 'pull_request') => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => void lines.push(line);
    try {
      assert.equal(main(['--decide-left-out', '--changed-files', join(dir, 'changed')], { GITHUB_EVENT_NAME: event }, answer(0, stdout)), 0);
    } finally { console.log = log; }
    return lines.join('\n');
  };
  assert.equal(decide(''), 'true');
  assert.equal(decide(`${'a'.repeat(40)}\t${ref}\n`), 'false');
  assert.equal(decide('', 'push'), 'false');
});

function runStep(step: Step, setup: string) {
  const fixture = mkdtempSync(join(tmpdir(), 'rmd-ci-admission-'));
  mkdirSync(join(fixture, 'bin'));
  for (const binary of ['node', 'npm', 'npx']) writeFileSync(join(fixture, 'bin', binary), '#!/bin/sh\necho called >> calls\necho SOURCE\n', { mode: 0o755 });
  writeFileSync(join(fixture, 'admission-files.txt'), 'src/leaf.ts\n');
  const body = step.run!.replaceAll('${{ steps.admission.outputs.setup }}', setup).replaceAll('${{ matrix.shard }}', '2');
  const result = spawnSync('bash', ['-eo', 'pipefail', '-c', body], { cwd: fixture, encoding: 'utf8', env: {
    ...process.env, PATH: `${join(fixture, 'bin')}:${process.env.PATH}`, GITHUB_BASE_REF: '',
    GITHUB_OUTPUT: join(fixture, 'out'), GITHUB_STEP_SUMMARY: join(fixture, 'summary'),
  } });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  const calls = (() => { try { return readFileSync(join(fixture, 'calls'), 'utf8'); } catch { return ''; } })();
  return { fixture, calls };
}

test('CI idle shards run the actual install and classifier guards without dependencies or Chromium', () => {
  const install = ci.steps.find((step) => step.name === 'Install (clean, from lockfile)')!;
  const chromium = ci.steps.find((step) => step.run?.includes('npx playwright install chromium'))!;
  const classify = ci.steps.find((step) => step.id === 'classify')!;
  for (const step of [install, chromium, classify]) {
    assert.equal(runStep(step, 'false').calls, '', `${step.name}: idle source shard must spawn no dependency tool`);
    for (const admitted of ['true', '', 'unknown']) {
      assert.match(runStep(step, admitted).calls, /called/, `${step.name}: admitted or unreadable setup must actually run`);
    }
  }
  const skipped = runStep(classify, 'false');
  assert.equal(readFileSync(join(skipped.fixture, 'changed-files.txt'), 'utf8'), 'src/leaf.ts\n');
  assert.match(readFileSync(join(skipped.fixture, 'out'), 'utf8'), /class=SOURCE/);
  assertProducerAwareCiScheduling(ci);
  assert.equal(ci.steps.find((step) => step.name === 'Restore npm cache only for admitted work')?.if, "${{ steps.admission.outputs.setup != 'false' }}");
  // W1-T5697: the browser cache follows the browser admission, which equals setup on shards 2-8.
  assert.equal(ci.steps.find((step) => step.name === "Cache Playwright's Chromium download")?.if, "${{ steps.admission.outputs.browser != 'false' }}");
  const admission = ci.steps.findIndex((step) => step.id === 'admission');
  assert.ok(admission > 0 && admission < ci.steps.indexOf(install), 'admission must precede installation');
});

test('CI admission runs on pinned native Node before npm and treats unreadable diffs as work', () => {
  const fixture = mkdtempSync(join(tmpdir(), 'rmd-ci-admission-cli-'));
  const run = (path: string) => spawnSync(process.execPath, [script, '--changed-files', path, '--shard', '2'], {
    encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', RMD_AFFECTED_SUITE_LIVE: '0' },
  });
  writeFileSync(join(fixture, 'changed'), 'src/leaf.ts\n');
  assert.equal(run(join(fixture, 'changed')).stdout.trim(), 'false');
  const unreadable = run(join(fixture, 'missing'));
  assert.equal(unreadable.status, 0);
  assert.equal(unreadable.stdout.trim(), 'true');
  assert.match(unreadable.stderr, /unreadable diff/);
});

test("CI admission fixture rejects parent-skippable matrix scheduling", () => {
  for (const job of [
    { needs: ["squash-trailer-gate"] },
    { needs: ["squash-trailer-gate"], if: "github.event_name == 'pull_request'" },
    { needs: ["squash-trailer-gate"], if: "${{ success() }}" },
    { needs: ["other"], if: "${{ always() && !cancelled() }}" },
    { if: "${{ always() && !cancelled() }}" },
  ]) assert.throws(() => assertProducerAwareCiScheduling(job));
  assert.doesNotThrow(() => assertProducerAwareCiScheduling({}));
  assert.doesNotThrow(() => assertProducerAwareCiScheduling({ needs: ["squash-trailer-gate"], if: "${{ always() && !cancelled() }}" }));
});
