import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
// @ts-expect-error -- executable .mjs module has no declaration file.
import { lcovSourceCount } from '#scripts/coverage-floor.mjs';
// @ts-expect-error -- executable .mjs module has no declaration file.
import { renderCoverageSummary } from '#scripts/coverage-merge-ratchet.mjs';
import { REPO_ROOT } from '#test/helpers/repo-root.js';

const source = 'scripts/coverage-merge-ratchet.mjs';

function summary(branches: { line: number | undefined; count: number }[], coveredBranchCount: number) {
  return { workingDirectory: REPO_ROOT, files: [{
    path: join(REPO_ROOT, source),
    functions: [{ line: 1, name: '', count: 1 }],
    totalFunctionCount: 1,
    coveredFunctionCount: 1,
    branches,
    totalBranchCount: branches.length,
    coveredBranchCount,
    lines: [{ line: 2, count: 0 }, { line: 1, count: 1 }],
    totalLineCount: 2,
    coveredLineCount: 1,
  }] };
}

test('W1-T20365 criterion 1: the merged report omits a branch without a line and passes the floor check', (t) => {
  t.mock.method(console, 'error', () => {});
  // Node counts the zero-width range as covered even when its hit count is zero.
  const report: string = renderCoverageSummary(summary([
    { line: 1, count: 1 }, { line: undefined, count: 0 }, { line: 2, count: 0 },
  ], 2));

  assert.deepEqual(report.split('\n').filter(row => row.startsWith('BRDA:')), ['BRDA:1,0,0,1', 'BRDA:2,2,0,0']);
  assert.equal(lcovSourceCount(report), 1);
  assert.equal(lcovSourceCount(report.replace('BRDA:1,0,0,1', 'BRDA:1,0,0,invalid')), 0);
});

test('W1-T20365 criterion 2: both branch totals exclude omitted branches', (t) => {
  const error = t.mock.method(console, 'error', () => {});
  const report = renderCoverageSummary(summary([
    { line: undefined, count: 0 }, { line: 1, count: 1 }, { line: 0, count: 1 },
    { line: -1, count: 1 }, { line: 1.5, count: 1 }, { line: 2, count: 0 },
  ], 5));

  assert.match(report, /^BRF:2$/m);
  assert.match(report, /^BRH:1$/m);
  assert.equal(error.mock.callCount(), 1);
  assert.deepEqual(error.mock.calls[0].arguments, [
    `coverage-merge-ratchet: ${source}: branches omitted for invalid source lines: 4`,
  ]);
});

test('W1-T20365 criterion 3: a report with mapped branches is byte-for-byte unchanged', (t) => {
  const error = t.mock.method(console, 'error', () => {});
  const report = renderCoverageSummary(summary([{ line: 1, count: 1 }, { line: 2, count: 0 }], 1));

  assert.equal(report, [
    'TN:', `SF:${source}`, 'FN:1,anonymous_0', 'FNDA:1,anonymous_0', 'FNF:1', 'FNH:1',
    'BRDA:1,0,0,1', 'BRDA:2,1,0,0', 'BRF:2', 'BRH:1', 'DA:1,1', 'DA:2,0', 'LH:1', 'LF:2',
    'end_of_record', '',
  ].join('\n'));
  assert.equal(error.mock.callCount(), 0);
});
