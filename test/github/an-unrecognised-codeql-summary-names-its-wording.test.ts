import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
// @ts-expect-error — ESM metadata policy outside tsconfig source roots; executable seam is intentionally plain JS.
import {classifyCodeScanningMergePolicy as classify} from '#src/lib/code-scanning-merge-policy.mjs';
// @ts-expect-error — trusted metadata adapter is plain ESM, outside tsconfig source roots.
import {readSecurityMergeDecision, CODEQL_WARNING_SUMMARY_MAX_CHARS} from '#src/lib/code-scanning-merge-adapter.mjs';
// @ts-expect-error — the producer script is plain ESM, outside tsconfig source roots.
import {runSecurityMergeProducer} from '#scripts/security-merge-producer.mjs';

const head = 'c'.repeat(40), base = 'b'.repeat(40), PR = 19651;
const link = `[View all branch alerts](/craigoley/remudero/security/code-scanning?query=pr%3A${PR}+tool%3ACodeQL+is%3Aopen).`;
const TOO_LARGE = '_Alerts not introduced by this pull request might have been detected because the code changes were too large._';
const HEADING = '### New alerts in code changed by this pull request\n\n';
const TAIL = 'See annotations below for details.\n\n' + link;
const QUALITY = HEADING + ' * 2 warnings\n * 1 note\n\n' + TAIL;
const SECTIONS = HEADING + 'Security Alerts:\n * 5 medium\n\nOther Alerts:\n * 1 warning\n * 31 notes\n\n' + TOO_LARGE + '\n\n' + TAIL;
const SECURITY_ONLY = HEADING + 'Security Alerts:\n * 2 medium\n\n\n' + TOO_LARGE + '\n\n' + TAIL;
const SECTIONS_TITLE = '37 new alerts including 5 medium severity security vulnerabilities';
const SECURITY_ONLY_TITLE = '2 new alerts including 2 medium severity security vulnerabilities';
/** A layout GitHub has not been seen to write: a new sentence before the tail. */
const UNREAD = HEADING + 'Security Alerts:\n * 2 medium\n\nSome alerts were grouped by GitHub.\n\n' + TAIL;

const check = (title: string | undefined, summary: string, conclusion: string | null = 'success') => ({
  id: 7, name: 'CodeQL', head_sha: head, status: 'completed', conclusion, completed_at: null,
  app: {id: 57789, slug: 'github-advanced-security', owner: {login: 'github'}}, output: {title, summary},
});
const run = (title: string | undefined, summary: string, conclusion: string | null = 'success') => classify({
  prNumber: PR, headSha: head, observedHeadSha: head, filesComplete: true, filesHeadSha: head, changedFileCount: 1,
  files: [{filename: 'src/feature.ts'}], checksComplete: true, checksHeadSha: head, checks: [check(title, summary, conclusion)],
});
const UNRECOGNIZED_WORDING = {state: 'unknown', mergeAllowed: false, reason: 'codeql-summary-wording-unrecognized'};
const FAILED = {state: 'unknown', mergeAllowed: false, reason: 'security-analysis-failed-or-unrecognized'};

const pr = {number: PR, state: 'open', head: {sha: head}, base: {sha: base, ref: 'main', repo: {full_name: 'craigoley/remudero'}}, changed_files: 1};
const reader = (latest: ReturnType<typeof check>) => async (path: string) => path.includes('/files?') ? [{filename: 'src/feature.ts'}]
  : path.includes('/check-runs?') ? {total_count: 1, check_runs: [latest]} : pr;
const observe = (latest: ReturnType<typeof check>) =>
  readSecurityMergeDecision({owner: 'craigoley', repo: 'remudero', prNumber: PR, expectedHead: head}, reader(latest));
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

test('W1-T14224 criterion 1: a completed CodeQL check with a parsed title and an unknown summary layout names its wording and carries it verbatim', async () => {
  for (const conclusion of ['success', 'failure']) {
    for (const title of ['1 new alert', '2 new alerts', SECURITY_ONLY_TITLE, '1 new alert including 1 low severity security vulnerability']) {
      assert.deepEqual(run(title, UNREAD, conclusion), UNRECOGNIZED_WORDING, `${conclusion} / ${title}`);
    }
    const observed = await observe(check(SECURITY_ONLY_TITLE, UNREAD, conclusion));
    assert.deepEqual(observed.decision, UNRECOGNIZED_WORDING);
    assert.deepEqual(observed.observation.unrecognizedSummary, {checkId: 7, headSha: head, completedAt: null, conclusion,
      title: SECURITY_ONLY_TITLE, summary: UNREAD, summarySha256: sha256(UNREAD), truncated: false,
      alertsLink: link.slice('[View all branch alerts]('.length, -2)});
    assert.equal(observed.observation.configurationWarning, undefined);
  }
  const long = UNREAD + 'x'.repeat(CODEQL_WARNING_SUMMARY_MAX_CHARS);
  const bounded = (await observe(check('2 new alerts', long))).observation.unrecognizedSummary;
  assert.equal(bounded.summary, long.slice(0, CODEQL_WARNING_SUMMARY_MAX_CHARS));
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.summarySha256, sha256(long), 'the hash names the whole summary');

  // The production producer prints its results to the job log and posts the reason on the status.
  const statuses: {state: string; description: string}[] = [];
  const results = await runSecurityMergeProducer('workflow_dispatch',
    {repository: {full_name: 'craigoley/remudero'}, inputs: {pr_number: String(PR)}},
    {read: reader(check('2 new alerts', UNREAD)), status: async (row: {state: string; description: string}) => statuses.push(row)}, 'https://example.invalid');
  assert.deepEqual(statuses.map(row => [row.state, row.description]), [['error', 'unknown: codeql-summary-wording-unrecognized']]);
  assert.equal(JSON.parse(JSON.stringify(results))[0].observation.unrecognizedSummary.summary, UNREAD);
});

test('W1-T14224 criterion 2: unrecognised wording grants nothing, and every other unread result keeps its old reason', async () => {
  // The W1-T9926 and W1-T14165 fixtures whose layout matches nothing: the reason moves, the refusal does not.
  const note = TOO_LARGE + '\n\n';
  const unmatched: [string, string, string][] = [
    ['an unknown italic paragraph', SECTIONS_TITLE, SECTIONS.replace(TOO_LARGE, '_Alerts were suppressed by policy._')],
    ['the note twice', SECTIONS_TITLE, SECTIONS.replace(note, note + note)],
    ['prose in a plural summary', '3 new alerts', QUALITY.replace('\nSee annotations', '\nThese alerts are safe to merge.\n\nSee annotations')],
    ['an unknown section heading', SECTIONS_TITLE, SECTIONS.replace('Other Alerts:', 'Ignored Alerts:')],
    ['an unknown level word', SECTIONS_TITLE, SECTIONS.replace(' * 31 notes', ' * 31 notices')],
    ['security only, the note twice', SECURITY_ONLY_TITLE, SECURITY_ONLY.replace(note, note + note)],
    ['security only, an extra blank line', SECURITY_ONLY_TITLE, SECURITY_ONLY.replace('\n\n\n' + TOO_LARGE, '\n\n\n\n' + TOO_LARGE)],
  ];
  for (const [why, title, summary] of unmatched) assert.deepEqual(run(title, summary), UNRECOGNIZED_WORDING, why);

  // A layout that matches but disagrees with its title or names another PR was read: it keeps the old reason.
  const matched: [string, string, string][] = [
    ['row sum misses the title total', '4 new alerts', QUALITY],
    ['a level listed twice', '3 new alerts', QUALITY.replace(' * 1 note\n', ' * 1 warning\n')],
    ['a foreign PR link', '3 new alerts', QUALITY.replace(`pr%3A${PR}`, 'pr%3A12411')],
    ['a foreign PR link on sections', SECTIONS_TITLE, SECTIONS.replace(`pr%3A${PR}`, 'pr%3A12390')],
    ['security only, title count disagrees', '3 new alerts including 2 medium severity security vulnerabilities', SECURITY_ONLY],
  ];
  for (const [why, title, summary] of matched) {
    assert.deepEqual(run(title, summary), FAILED, why);
    assert.equal((await observe(check(title, summary))).observation.unrecognizedSummary, undefined, why);
  }

  for (const row of [' * 5 high\n', ' * 5 critical\n', ' * 5 medium\n * 1 high\n']) {
    for (const conclusion of ['success', 'failure']) {
      assert.deepEqual(run(SECTIONS_TITLE, SECTIONS.replace(' * 5 medium\n', row), conclusion),
        {state: 'blocked', mergeAllowed: false, reason: 'new-high-or-critical-security-alert'}, row);
      assert.equal(run(SECTIONS_TITLE, UNREAD.replace(' * 2 medium\n', row), conclusion).state, 'blocked', 'unread wording never hides a high row');
    }
  }

  // A failed or cancelled analysis is not a wording problem.
  for (const conclusion of ['cancelled', 'timed_out', 'neutral', 'action_required', 'skipped', 'stale', null]) {
    assert.deepEqual(run('2 new alerts', UNREAD, conclusion), FAILED, String(conclusion));
    assert.equal((await observe(check('2 new alerts', UNREAD, conclusion))).observation.unrecognizedSummary, undefined);
  }
  for (const title of [undefined, '', 'Analysis failed', '0 new alerts', '2 new alerts.',
    '1 new alert including 1 high severity security vulnerability', 'No new alerts in code changed by this pull request']) {
    assert.deepEqual(run(title, UNREAD, 'failure'), FAILED, String(title));
  }
});
