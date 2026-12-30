import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { benchmark, arms, summarize, armEnvironment, type Run } from '#scripts/the-memory-flags-are-benched-on-a-build-daemon-workload.mjs';
import { requiresLinux } from '#test/helpers/host-requirement.js';
import { REPO_ROOT } from '#test/helpers/repo-root.js';
import { RMD_TMP_PREFIX } from '#src/lib/tmp.js';

test('test/memory/the-memory-flags-are-benched-on-a-build-daemon-workload.test.ts: four rotated arms measure the real compiler, ledger union and worker burst', { skip: requiresLinux('samples benchmark children through procfs') }, async () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}memory-flags-bench-`));
  try {
    writeFileSync(join(dir, 'tiny.ts'), 'export const value: number = 42;');
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true, types: [], skipLibCheck: true }, files: ['tiny.ts'] }));
    writeFileSync(join(dir, 'ledger.ndjson'), JSON.stringify({ ts: '2026-01-01T00:00:00Z', step: 'live' }) + '\n');
    writeFileSync(join(dir, 'ledger.2025-12-31.ndjson.gz'), gzipSync(JSON.stringify({ ts: '2025-12-31T00:00:00Z', step: 'archive' }) + '\n'));
    const before = readdirSync(dir);
    const out = join(dir, 'measurements.jsonl');
    const { rows, summary } = await benchmark({ rounds: 2, out, root: REPO_ROOT, stateDir: dir, project: join(dir, 'tsconfig.json'), workers: 2 });
    assert.deepEqual(rows.map(row => row.arm), ['both', 'node', 'glibc', 'neither', 'node', 'glibc', 'neither', 'both']);
    for (const row of rows) {
      assert.equal(row.ledgerRows, 2);
      assert.ok(row.rssPeakKiB >= row.rssP50KiB && row.rssP50KiB > 0);
      assert.ok(row.wallMs > 0 && row.samples > 0 && row.gcPauseMs > 0);
    }
    for (const arm of arms) for (const metric of Object.values(summary.perArm[arm])) {
      assert.ok(metric.max >= metric.median && metric.median >= metric.min);
      assert.equal(metric.iqr, metric.q3 - metric.q1);
    }
    const lines = readFileSync(out, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.length, 9);
    assert.equal(lines.at(-1).type, 'summary');
    assert.deepEqual(readdirSync(dir).sort(), [...before, 'measurements.jsonl'].sort());
    await assert.rejects(benchmark({ rounds: 1, out, root: REPO_ROOT, stateDir: dir }), /EEXIST/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('W1-T11140 criterion 2: spread-aware keep/drop/no measured effect proposals only', () => {
  const makeRows = (value: (arm: string, round: number) => number): Run[] => arms.flatMap(arm => Array.from({ length: 4 }, (_, round) => ({ type: 'run', round, arm, rssPeakKiB: value(arm, round), rssP50KiB: value(arm, round), wallMs: value(arm, round), gcPauseMs: value(arm, round), samples: 1, ledgerRows: 2 })));
  const proposal = summarize(makeRows(arm => arm === 'both' ? 100 : arm === 'node' ? 50 : arm === 'glibc' ? 250 : 200));
  assert.equal(proposal.audience, 'operator');
  assert.equal(proposal.proposal.node.verdict, 'keep');
  assert.equal(proposal.proposal.glibc.verdict, 'drop');
  const noisy = summarize(makeRows((arm, round) => 100 + round * 100 + (arm === 'both' || arm === 'node' ? 1 : 0)));
  assert.equal(noisy.proposal.node.verdict, 'no measured effect');
  assert.equal(noisy.proposal.glibc.verdict, 'no measured effect');
  for (const arm of arms) {
    const env = armEnvironment(arm, { NODE_OPTIONS: '--max-semi-space-size=99 --stack-trace-limit=20', GLIBC_TUNABLES: 'glibc.malloc.arena_max=9:glibc.malloc.trim_threshold=9:other=1' });
    assert.equal(env.NODE_OPTIONS.trim(), '--stack-trace-limit=20');
    assert.equal(env.GLIBC_TUNABLES.includes('arena_max=2'), arm === 'both' || arm === 'glibc');
    assert.equal(env.GLIBC_TUNABLES.includes('trim_threshold=131072'), arm === 'both' || arm === 'glibc');
    assert.ok(env.GLIBC_TUNABLES.includes('other=1'));
    assert.equal(env.NODE_V8_COVERAGE, '');
  }
});
