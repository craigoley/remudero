#!/usr/bin/env node
// Delivery of record for UNATTENDED, SCHEDULED workflows.
//
// The problem this exists to solve: a scheduled job that fails produces a red badge on a page
// nobody opens. Every other failing check in this repo is attached to a PR, so a human sees it as
// a side effect of doing their normal work -- a cron job has no such carrier. `mutation-nightly`
// is the falsifier of record for ~15k lines of src/** that the PR-time gate deliberately does not
// mutate (see that workflow's header), and until this script existed its ONLY output on failure
// was that unread badge: the repo's broadest correctness signal was, in delivery terms, off.
//
// The four scheduled SECURITY scanners (codeql, osv-scanner, scorecard, semgrep) do NOT need this:
// each uploads SARIF, so its findings land as code-scanning alerts, which this repo already
// consumes through its alert-intake lane. mutation-nightly uploads no SARIF and raises no alert,
// which is what made it the outlier.
//
// IDEMPOTENT BY CONSTRUCTION, because the caller is a cron job. A nightly workflow that opened a
// fresh issue per failure would produce 365 issues a year and train the reader to ignore the
// label -- which would reproduce the very delivery gap this script closes, just one level up. So a
// run COMMENTS on the existing open issue when one is already tracking this source, and only
// OPENS one when none is. Identity is carried by an HTML-comment marker in the body rather than by
// the title, so that a human retitling the issue while triaging it does not fork a duplicate.
//
// Usage:
//   node scripts/needs-human-issue.mjs \
//     --source mutation-nightly --title "<title>" --body-file <path> [--preamble <text>] [--label needs-human]
//
// Exits 0 when delivered. Exits 1 when delivery FAILED -- a failure to notify must itself be
// loud, never a silent pass, or the job reports success while the human hears nothing.

import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { isMainModule } from "./lib/argv.mjs";
import { parseArgs } from 'node:util';

// GitHub rejects an issue body over 65536 chars. A Stryker log or a sweep report can exceed that,
// so the body is trimmed to fit rather than being rejected at the API boundary -- a delivery that
// 422s is a delivery that did not happen.
export const MAX_BODY = 65536;
export const MAX_WORKFLOW_ALERT_BODY = 60000;
const LABEL_LIMIT = 100;
const ANY_LABEL_LIMIT = 1000;

export function markerFor(source) {
  return `<!-- needs-human:${source} -->`;
}

/** Hosted runs must stage alerts even when their artifact configuration is missing. */
export function isWorkflowAlertDelivery(env) {
  return env.GITHUB_ACTIONS === 'true' || Boolean(env.RMD_WORKFLOW_ALERT_FILE);
}

function requireDeliveryRepo(repo, env) {
  if (!repo && !isWorkflowAlertDelivery(env)) {
    throw new Error('--repo is required outside GitHub Actions');
  }
}

// Pure. Given the open issues already carrying the label, decide whether this run appends to an
// existing thread or starts one. Marker match wins over title match (see the header).
export function decideDelivery(openIssues, marker) {
  const existing = (openIssues ?? []).find((i) => typeof i?.body === 'string' && i.body.includes(marker));
  return existing ? { action: 'comment', number: existing.number } : { action: 'create' };
}

// Pure. THE CLOSING SIDE OF decideDelivery, and deliberately the STRICTER of the two. W1-T3030:
// the raiser had no close path at all, so a job that recovered left its delivery-of-record open
// forever -- #3387 sat open across five consecutive passing nightlies because the general
// escalation reconciler needs a task referent and a cron job has none.
//
// ⚠ MARKER CONTAINMENT IS THE ONLY ADMITTED SIGNAL, and that is the safety property, not a
// detail. This function's caller CLOSES what it returns, so a title match, a label match, or "the
// only open issue" would each let one job close an issue a human opened by hand or that belongs to
// another source. decideDelivery may fall back on looser reasoning because its worst case is a
// duplicate comment; the worst case here is a silenced escalation. Unsure => none.
export function decideRecovery(openIssues, marker) {
  const existing = (openIssues ?? []).find((i) => typeof i?.body === 'string' && i.body.includes(marker));
  return existing ? { action: 'close', number: existing.number } : { action: 'none' };
}

// Pure. What the closing comment says. Names the run that recovered it so the close is auditable
// from the issue alone, and states plainly that the record -- not the underlying job -- is what is
// being resolved.
export function buildRecoveryBody({ source, marker, runUrl, when }) {
  return [
    marker,
    `**\`${source}\` recovered** on its scheduled run${when ? ` (${when})` : ''} and this delivery of record is being closed automatically.`,
    '',
    `Recovering run: ${runUrl || '(unknown)'}`,
    '',
    'This closes the RECORD, not a judgment that the underlying job is now healthy -- it means the job',
    'stopped failing. If it fails again a new delivery reopens the thread under the same marker.',
  ].join('\n');
}

// Pure. Keep the TAIL of the log: for every failure mode in scope the diagnosis is the last thing
// written (the ratchet prints its violations after the score line; a crashing step's stack is at
// the end), so trimming the head preserves the actionable part.
//
// ⚠ WHICH IS WHY A CALLER'S OWN DIAGNOSTIC MUST NOT RIDE INSIDE THE LOG. mutation-nightly wrote a
// `failing step: … stryker_failed_configs=…` line at the TOP of the file it passed as --body-file,
// and that line — the single most actionable thing in the delivery, naming which Stryker config
// errored — is the FIRST thing this function drops. MEASURED on issue #3387: a 65,538-char body
// (the cap) whose visible tail was entirely `ok` lines from a later, passing config, while the
// failure and the failing config's name had both been trimmed away. `buildBody`'s `preamble` sits
// in the ENVELOPE instead, outside the log and above the <details>, so it survives any log size.
export function truncateBody(body, max = MAX_BODY) {
  if (body.length <= max) return body;
  const notice = '\n\n_[log truncated -- earlier lines dropped to fit GitHub\'s issue-body limit; the full log is in the run and the uploaded artifact]_\n';
  return notice + body.slice(body.length - (max - notice.length));
}

// Pure. Body carries the marker (identity), the numbers (so the issue is actionable without
// opening the run), and the run URL (so it is not a dead end).
//
// THE LOG IS TRIMMED, NOT THE BODY, and that distinction is load-bearing. truncateBody() keeps the
// TAIL, and the marker sits at the HEAD -- so trimming the ASSEMBLED body drops the marker first,
// and a delivered issue whose body has no marker is invisible to decideDelivery(). The next run
// would then find no existing thread and OPEN A NEW ISSUE, every run, which is precisely the
// 365-issues-a-year failure this script's header says it exists to prevent. That is not
// hypothetical for this caller: MEASURED at ~276 bytes of Stryker clear-text output per surviving
// mutant, and mutation-nightly reports over 27,000 survivors -- its captured log is orders of
// magnitude past MAX_BODY, so the FIRST truncated delivery would have broken idempotency. Trimming
// the log alone keeps the envelope -- marker, headline, run URL -- intact at any log size.
export function buildBody({ source, marker, runUrl, log, when, preamble, maxBody = MAX_BODY }) {
  const render = (logText) =>
    [
      marker,
      `**\`${source}\` failed** on its scheduled run${when ? ` (${when})` : ''}.`,
      '',
      'This is the delivery of record for a job with no PR to attach to -- it is not a duplicate of a check you have already seen.',
      '',
      `Run: ${runUrl || '(unknown)'}`,
      ...(preamble ? ['', preamble.trimEnd()] : []),
      '',
      '<details><summary>Captured output (stdout + stderr)</summary>',
      '',
      '```',
      logText,
      '```',
      '',
      '</details>',
    ].join('\n');

  const room = maxBody - render('').length;
  const logText = truncateBody((log ?? '').trimEnd() || '(no output captured)', Math.max(0, room));
  // The outer call is a belt, not the mechanism: it only ever bites if the envelope itself were
  // grown past MAX_BODY, which no caller controls.
  return truncateBody(render(logText), maxBody);
}

/** Queue a scheduled workflow's observation in its artifact. The daemon owns issue delivery. */
export function stageWorkflowAlert({ source, action, title, body }, env) {
  const file = env.RMD_WORKFLOW_ALERT_FILE;
  if (!file || !isAbsolute(file) || !/^[1-9]\d*$/.test(env.GITHUB_RUN_ID ?? '') || !/^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT ?? '')) {
    throw new Error('workflow alert requires an absolute artifact path, run id and attempt');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(source) || body.length > MAX_WORKFLOW_ALERT_BODY) {
    throw new Error('workflow alert has an invalid source or oversized body');
  }
  const marker = markerFor(source);
  appendFileSync(file, JSON.stringify({
    version: 1, runId: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT, source, action, title: title.slice(0, 256), body,
  }) + '\n', { mode: 0o600 });
  if (env.GITHUB_STEP_SUMMARY) {
    const status = action === 'raise' ? '**Failure awaiting operator delivery**' : 'Recovery queued';
    appendFileSync(env.GITHUB_STEP_SUMMARY, `- ${status} for \`${source}\`\n`);
  }
  return { action: 'staged', marker };
}

// Issue bodies run to 64 KB each, so a list of them passes Node's 1 MB default for captured output.
const runGh = (file, args) => execFileSync(file, args, { encoding: 'utf8', maxBuffer: Infinity });

/**
 * Every open issue, newest first; throws unless the whole list was read. A full first read may hide
 * more, so the list is read again through REST: `gh` follows every page there and fails if one page
 * fails, while `gh issue list --label` is a search that GitHub stops at 1000 results.
 */
function readOpenIssues({ repo, label }, exec) {
  const limit = label ? LABEL_LIMIT : ANY_LABEL_LIMIT;
  let out;
  let first;
  try {
    out = exec('gh', [
      'issue', 'list', ...(repo ? ['--repo', repo] : []), '--state', 'open', ...(label ? ['--label', label] : []),
      '--limit', String(limit), '--json', 'number,body,title',
    ]);
    first = JSON.parse(out);
    if (!Array.isArray(first)) throw new Error('the answer is not a list');
    if (first.length < limit) return first;
    const paged = exec('gh', [
      'api', '--paginate',
      `repos/${repo || '{owner}/{repo}'}/issues?state=open&per_page=100${label ? `&labels=${encodeURIComponent(label)}` : ''}`,
      '--jq', '.[] | {number, body, title, pull_request} | @json',
    ]);
    if (!paged.trim()) throw new Error('the paged read returned nothing');
    // REST lists pull requests as issues; `gh issue list` does not.
    return paged.trimEnd().split('\n').map((line) => JSON.parse(line)).filter((issue) => !issue.pull_request);
  } catch (err) {
    throw Object.assign(new Error(`cannot read the open issue list -- ${err.message}`, { cause: err }), {
      // The first read named no such label, or printed text with no list in it.
      noList: first === undefined && (/could not find any label/.test(err.message) || (typeof out === 'string' && !out.includes('['))),
    });
  }
}

export function deliver(
  { source, title, body, label = 'needs-human', repo, anyLabel = false, env = process.env },
  exec = runGh,
) {
  requireDeliveryRepo(repo, env);
  const marker = markerFor(source);
  const repoArgs = repo ? ['--repo', repo] : [];

  // A missing label must not sink the delivery: an unnotified human is worse than an unlabelled
  // issue. Any other failed read throws, because a new issue could then be a duplicate.
  // `anyLabel` (W1-T5033) finds a thread a human relabelled away from `label`; creation still applies it.
  let open = [];
  try {
    open = readOpenIssues({ repo, label: anyLabel ? undefined : label }, exec);
  } catch (err) {
    if (!err.noList) throw err;
  }

  const decision = decideDelivery(open, marker);
  if (decision.action === 'comment') {
    exec('gh', ['issue', 'comment', String(decision.number), ...repoArgs, '--body', body]);
    return { ...decision, marker };
  }
  const created = exec('gh', ['issue', 'create', ...repoArgs, '--title', title, '--label', label, '--body', body]);
  return { action: 'create', url: (created ?? '').trim(), marker };
}

export function resolveIssueFamily(
  { source, repo, body, shouldClose = () => true, env = process.env },
  exec = runGh,
) {
  requireDeliveryRepo(repo, env);
  const repoArgs = repo ? ['--repo', repo] : [];
  const open = readOpenIssues({ repo }, exec);
  // Validate the entire list before posting the first comment.
  if (open.some((issue) => !Number.isSafeInteger(issue?.number) || issue.number <= 0 ||
        (issue.body !== null && typeof issue.body !== 'string')) ||
      new Set(open.map((issue) => issue.number)).size !== open.length) {
    throw new Error('open issue list was incomplete or malformed');
  }

  const numbers = [];
  for (const issue of open) {
    const identity = /^<!-- needs-human:([A-Za-z0-9_.:-]+) -->\r?$/m.exec(issue.body ?? '')?.[1];
    const child = identity?.startsWith(`${source}:`) ? identity.slice(source.length + 1) : '';
    if ((identity !== source && !child) || !shouldClose(child)) continue;
    exec('gh', ['issue', 'comment', String(issue.number), ...repoArgs, '--body', body]);
    exec('gh', ['issue', 'close', String(issue.number), ...repoArgs]);
    numbers.push(issue.number);
  }
  return numbers;
}

// The effect half of {@link decideRecovery}, sharing deliver()'s injected-`exec` shape.
//
// A failed read closes nothing. It is returned as `readError`, so main() exits non-zero on it.
export function resolve(
  { source, label = 'needs-human', repo, body, env = process.env },
  exec = runGh,
) {
  requireDeliveryRepo(repo, env);
  const marker = markerFor(source);
  const repoArgs = repo ? ['--repo', repo] : [];

  if (source === 'clock-sweep') {
    const numbers = resolveIssueFamily({ source, repo, body, env }, exec);
    return numbers.length ? { action: 'close', number: numbers[0], numbers, marker } : { action: 'none', marker };
  }

  let open;
  try {
    open = readOpenIssues({ repo, label }, exec);
  } catch (err) {
    return { action: 'none', marker, readError: err.message };
  }

  const decision = decideRecovery(open, marker);
  if (decision.action === 'none') return { action: 'none', marker };
  exec('gh', ['issue', 'comment', String(decision.number), ...repoArgs, '--body', body]);
  exec('gh', ['issue', 'close', String(decision.number), ...repoArgs]);
  return { ...decision, marker };
}

// Every collaborator is injected LAST with a real default, so the CLI call stays `main()` while a
// test can drive the whole entry point without shelling out to `gh` or touching the filesystem.
// Returns the exit code rather than setting it, so the assertion is on a value, not a global.
export function main({
  argv = process.argv.slice(2),
  env = process.env,
  readFile = (p) => readFileSync(p, 'utf8'),
  deliverFn = deliver,
  resolveFn = resolve,
  log = console.log,
  error = console.error,
} = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      source: { type: 'string' },
      title: { type: 'string' },
      'body-file': { type: 'string' },
      // Sits in the ENVELOPE, above the <details>, and is never truncated — see truncateBody's
      // own note for the delivery this exists to stop losing.
      preamble: { type: 'string' },
      label: { type: 'string', default: 'needs-human' },
      repo: { type: 'string' },
      // W1-T3030: the recovery mode. Callers pass this on their SUCCESS path; --title and
      // --body-file are meaningless here and are not read.
      resolved: { type: 'boolean', default: false },
    },
  });
  const workflow = isWorkflowAlertDelivery(env);
  try {
    requireDeliveryRepo(values.repo, env);
  } catch (err) {
    error(`needs-human-issue: ${err.message}`);
    return 1;
  }

  // The resolver needs only identity, so it is gated BEFORE the raise path's own arg check --
  // requiring --title to close an issue would make every green run pass a title it never uses.
  if (values.resolved) {
    if (!values.source) {
      error('needs-human-issue: --source is required');
      return 1;
    }
    try {
      const alert = {
        source: values.source,
        label: values.label,
        repo: values.repo,
        env,
        body: buildRecoveryBody({
          source: values.source,
          marker: markerFor(values.source),
          runUrl: env.RUN_URL,
          when: env.RUN_WHEN,
        }),
      };
      const result = workflow
        ? stageWorkflowAlert({ ...alert, action: 'resolve', title: `${values.source} recovered` }, env)
        : resolveFn(alert);
      if (result.readError) throw new Error(result.readError);
      log(
        result.action === 'staged'
          ? `needs-human-issue: queued recovery (marker ${result.marker})`
          : result.action === 'close'
          ? `needs-human-issue: closed recovered issue #${(result.numbers ?? [result.number]).join(', #')} (marker ${result.marker})`
          : `needs-human-issue: nothing to close (marker ${result.marker})`,
      );
      return 0;
    } catch (err) {
      error(`needs-human-issue: RESOLVE FAILED -- ${err.message}`);
      return 1;
    }
  }

  if (!values.source || !values.title) {
    error('needs-human-issue: --source and --title are required');
    return 1;
  }

  const body = buildBody({
    source: values.source,
    marker: markerFor(values.source),
    runUrl: env.RUN_URL,
    log: values['body-file'] ? readFile(values['body-file']) : '',
    preamble: values.preamble,
    when: env.RUN_WHEN,
    maxBody: workflow ? MAX_WORKFLOW_ALERT_BODY : MAX_BODY,
  });

  try {
    const alert = {
      source: values.source,
      title: values.title,
      body,
      label: values.label,
      repo: values.repo,
      env,
    };
    const result = workflow
      ? stageWorkflowAlert({ ...alert, action: 'raise' }, env)
      : deliverFn(alert);
    log(
      result.action === 'staged'
        ? `needs-human-issue: queued alert (marker ${result.marker})`
        : result.action === 'comment'
        ? `needs-human-issue: commented on existing issue #${result.number} (marker ${result.marker})`
        : `needs-human-issue: opened ${result.url}`,
    );
    return 0;
  } catch (err) {
    // Loud: a delivery that failed must not leave the job looking green-adjacent.
    error(`needs-human-issue: DELIVERY FAILED -- ${err.message}`);
    return 1;
  }
}

// Only run as a CLI, so importing this from a test never shells out to `gh`. Kept to ONE line on
// purpose: the guard's body can only execute in a child process, so splitting it across lines
// leaves an permanently-uncovered added line (the same shape scripts/clock-sweep.mjs uses).
// `process.exitCode` rather than `process.exit()` so a piped stdout is never truncated mid-write.
if (isMainModule(import.meta.url)) process.exitCode = main();
