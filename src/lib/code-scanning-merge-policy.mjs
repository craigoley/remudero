/** Shared runtime exact-head metadata policy. No API writes, dispatch, source execution or notification.
 * UNKNOWN is never a reusable merge permission. Production adapter must re-read HEAD
 * immediately before its write and attest complete file/check pagination from trusted APIs. */
export const CODE_SCANNING_MERGE_POLICY = 'exact-head-new-high-critical-v1';
export const CODE_SCANNING_MAX_CHANGED_FILES = 3000; // BACKSTOP: larger diffs need explicit complete evidence, not a truncated green.
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const path = value => typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
  !value.startsWith('/') && !/[\x00-\x1f\x7f]/.test(value) && !value.split('/').some(part => part === '' || part === '.' || part === '..');
// Matches the existing CodeQL workflow's ignored surface; rename predecessors are checked too.
const ignored = value => value.endsWith('.md') || ['plan/', 'docs/', 'learnings/'].some(prefix => value.startsWith(prefix));
const unknown = reason => ({state:'unknown',mergeAllowed:false,reason});
/** W1-T13470: GitHub's neutral "N configuration(s) not found" CodeQL state. It stays UNKNOWN and grants nothing; only its
 *  reason is its own, so the sweep waits for GitHub's refresh instead of a fix round. The title is the only matcher: the
 *  summary's wording has never been captured, and the adapter's receipt exists to capture it. */
export const CODEQL_CONFIGURATION_NOT_FOUND = 'codeql-configuration-not-found';
export const isCodeqlConfigurationWarning = check => check?.status === 'completed' && check.conclusion === 'neutral' &&
  typeof check.output?.title === 'string' && /^[1-9][0-9]* configurations? not found$/.test(check.output.title);
/** W1-T14224: a finished analysis whose title parses but whose summary matches no layout below. It stays UNKNOWN and
 *  grants nothing; the reason says the wording is unread, not that the analysis failed. */
export const CODEQL_SUMMARY_WORDING_UNRECOGNIZED = 'codeql-summary-wording-unrecognized';
const NEW_ALERTS_TITLE = /^([1-9][0-9]*) new alerts?(?: including ([1-9][0-9]*) (low|medium) severity security vulnerabilit(?:y|ies))?$/;
// GitHub's real wording: a plural level above 1, 'Other Alerts:', and one exact optional 'too large' paragraph.
// Only a Security Alerts section with no other section after it is followed by one extra blank line, then that paragraph
// (SECURITY_ONLY_TOO_LARGE); every other section layout keeps SECTIONED's exact tail.
const HEAD = String.raw`^### New alerts in code changed by this pull request\n\n`, QUALITY_ROW = String.raw` \* [1-9][0-9]* (?:error|warning|note)s?\n`;
const TOO_LARGE = String.raw`_Alerts not introduced by this pull request might have been detected because the code changes were too large\._\n\n`;
const TAIL = String.raw`See annotations below for details\.\n\n(\[View all branch alerts\].*)$`;
const QUALITY_ONLY = new RegExp(String.raw`${HEAD}((?:${QUALITY_ROW})+)\n(?:${TOO_LARGE})?${TAIL}`);
const SECTIONED = new RegExp(String.raw`${HEAD}(?:(Security Alerts:\n(?: \* [1-9][0-9]* (?:low|medium)\n)+)\n)?(?:((?:Other|Non-security) Alerts:\n(?:${QUALITY_ROW})+)\n)?(?:\n|${TOO_LARGE})?${TAIL}`);
const SECURITY_ONLY_TOO_LARGE = new RegExp(String.raw`${HEAD}(Security Alerts:\n(?: \* [1-9][0-9]* (?:low|medium)\n)+)\n\n${TOO_LARGE}${TAIL}`);

function completeBelowThresholdSections(sections, title) {
  const declared = NEW_ALERTS_TITLE.exec(title ?? '');
  if (!declared || !Number.isSafeInteger(Number(declared[1]))) return false;
  const levels = new Map(); let total = 0;
  for (const row of [sections[1] ?? '', sections[2] ?? ''].join('\n').matchAll(/^ \* ([1-9][0-9]*) (low|medium|error|warning|note)(s?)$/gm)) {
    const count = Number(row[1]);
    if (!Number.isSafeInteger(count) || levels.has(row[2]) || (row[3] === 's' && count === 1)) return false;
    levels.set(row[2], count); total += count;
  }
  if (!Number.isSafeInteger(total) || total !== Number(declared[1])) return false;
  return declared[2] === undefined || (Number.isSafeInteger(Number(declared[2])) && levels.get(declared[3]) === Number(declared[2]));
}

export function classifyCodeScanningMergePolicy(input) {
  if (!input || !sha(input.headSha) || input.observedHeadSha !== input.headSha) return unknown('head-unavailable-or-changed');
  if (!Number.isSafeInteger(input.prNumber) || input.prNumber < 1) return unknown('pr-identity-unavailable');
  if (input.filesComplete !== true || input.filesHeadSha !== input.headSha || !Number.isSafeInteger(input.changedFileCount) ||
      !Array.isArray(input.files) || input.files.length !== input.changedFileCount || input.files.length > CODE_SCANNING_MAX_CHANGED_FILES) {
    return unknown('changed-file-corpus-incomplete');
  }
  if (input.files.some(file => !file || !path(file.filename) ||
      (file.previous_filename !== undefined && !path(file.previous_filename)))) return unknown('changed-file-path-ambiguous');
  const relevant = input.files.some(file => !ignored(file.filename) ||
    (file.previous_filename !== undefined && !ignored(file.previous_filename)));
  if (!relevant) return {state:'not-applicable',mergeAllowed:true,reason:'complete-verified-out-of-codeql-scope'};
  if (input.checksComplete !== true || input.checksHeadSha !== input.headSha || !Array.isArray(input.checks)) return unknown('check-corpus-incomplete');
  const checks = input.checks.filter(check => check?.name === 'CodeQL' && check.head_sha === input.headSha &&
    check.app?.slug === 'github-advanced-security' && check.app?.id === 57789 && check.app?.owner?.login === 'github');
  if (checks.length === 0) return unknown('trusted-exact-head-codeql-result-missing');
  if (checks.some(check => !Number.isSafeInteger(check.id) || check.id <= 0)) return unknown('check-generation-unavailable');
  if (new Set(checks.map(check => check.id)).size !== checks.length) return unknown('check-generation-ambiguous');
  const latest = checks.reduce((a,b) => a.id > b.id ? a : b);
  if (latest.status !== 'completed') return unknown('security-analysis-pending');
  const summary = latest.output?.summary;
  if (typeof summary !== 'string') return unknown('security-result-shape-unavailable');
  const counts = [...summary.matchAll(/^\s*\* (\d+) (high|critical)\s*$/gm)];
  if (counts.some(match => Number(match[1]) > 0)) return {state:'blocked',mergeAllowed:false,reason:'new-high-or-critical-security-alert'};
  // Actual GitHub producer stores the no-new-alert statement in TITLE, not SUMMARY.
  // The summary must bind that canonical statement to this PR, not another PR at the same SHA.
  const link = `[View all branch alerts](/craigoley/remudero/security/code-scanning?query=pr%3A${input.prNumber}+tool%3ACodeQL+is%3Aopen).`;
  if (latest.conclusion === 'success' && latest.output.title === 'No new alerts in code changed by this pull request' && summary === link) {
    return {state:'safe',mergeAllowed:true,reason:'trusted-complete-exact-head-no-new-alerts'};
  }
  // GitHub omits the section heading for quality-only findings. Bind the exact layout,
  // PR link and total to the trusted check rather than treating any successful prose as safe.
  const qualityOnly = summary.match(QUALITY_ONLY);
  const total = /^([1-9][0-9]*) new alerts?$/.exec(latest.output.title ?? '')?.[1];
  if (['success','failure'].includes(latest.conclusion) && qualityOnly?.[2] === link && total !== undefined) {
    const rows = [...qualityOnly[1].matchAll(/ \* ([1-9][0-9]*) (error|warning|note)(s?)\n/g)];
    if (Number.isSafeInteger(Number(total)) && rows.every(row => Number.isSafeInteger(Number(row[1])) && (row[3] !== 's' || Number(row[1]) > 1)) &&
        new Set(rows.map(row => row[2])).size === rows.length &&
        rows.reduce((sum,row) => sum + Number(row[1]),0) === Number(total)) {
      return {state:'safe',mergeAllowed:true,reason:'trusted-complete-exact-head-below-security-threshold'};
    }
  }
  // Security policy is not a quality ratchet: positively enumerated low/medium or
  // quality-only findings do not become an unbounded hold. Unknown formats stay UNKNOWN.
  const securityOnly = summary.match(SECURITY_ONLY_TOO_LARGE);
  const sections = summary.match(SECTIONED) ?? (securityOnly && [securityOnly[0], securityOnly[1], undefined, securityOnly[2]]);
  if (['success','failure'].includes(latest.conclusion) && sections && (sections[1] || sections[2]) && sections[3] === link &&
      completeBelowThresholdSections(sections, latest.output.title)) {
    return {state:'safe',mergeAllowed:true,reason:'trusted-complete-exact-head-below-security-threshold'};
  }
  if (isCodeqlConfigurationWarning(latest)) return unknown(CODEQL_CONFIGURATION_NOT_FOUND);
  if (['success','failure'].includes(latest.conclusion) && NEW_ALERTS_TITLE.test(latest.output.title ?? '') && !qualityOnly && !sections) {
    return unknown(CODEQL_SUMMARY_WORDING_UNRECOGNIZED);
  }
  return unknown('security-analysis-failed-or-unrecognized');
}
