// W1-T15438: a review judged on one host and posted from another. `rmd review --record-only <path>` judges as the
// reviewer-health shadow does (no claim, status, comment or arm) and writes a decision record. The App key never leaves
// the posting host, whose `--post-record` (W1-T15439) re-checks the head and reviewer code before it posts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, writeSync as fsWriteSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { hostedProofDecisionDigest, pinnedPrDiffSource, REVIEW_CODE_SHA_AT_LOAD, reviewCommand, runReview, writeRecordOnlyReview } from "#src/cli/commands/review.js";
import { appendLedgerWhole } from "#src/lib/ledger.js";
import { fetchPrDiff, type PrDiffSource } from "#src/lib/pr-diff.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { checkoutHeadSha, loadedReviewerCodeSha, resetLoadedReviewerCodeSha } from "#src/lib/reviewer-health.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  parseReviewDecisionRecord,
  readReviewDecisionRecord,
  REVIEW_RECORDED_STEP,
  reviewDecisionRecord,
  SHADOW_NO_PUBLICATION,
  writeReviewDecisionRecord,
  type ReviewDecisionRequest,
  type ShadowReviewResult,
} from "#src/lib/review-record.js";
import { fixedClock } from "#src/lib/clock.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "c".repeat(40);
const BASE = "f".repeat(40);
const CODE = "d".repeat(40);
const PR = "https://github.com/craigoley/remudero/pull/7";
const INPUT = `v2:${"1".repeat(64)}`;
const DECISION = `v2:${"2".repeat(64)}`;
/** The request a record answers (C5): the PR, the head its review input was hashed over, and that input's digest. */
const requestFor = (headSha = HEAD, inputDigest = INPUT): ReviewDecisionRequest =>
  ({ owner: "craigoley", repo: "remudero", prNumber: 7, headSha, inputDigest });
const REQUEST = requestFor();
type Row = Record<string, unknown>;

const CRITERION = { claim: "the change works", proof: "grep: review", met: true, reason: "", proof_exec: "executed_pass" };
const shadowResult = (over: Partial<ShadowReviewResult> = {}): ShadowReviewResult => ({
  state: "success", headSha: HEAD, reviewerOutcome: "success", criteria: [CRITERION],
  testTheater: false, summary: "fixture review complete", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
  verdictWithheld: SHADOW_NO_PUBLICATION, reviewDecisionDigest: DECISION,
  evaluatorProvenance: { provider: "claude", requestedModel: "m", servedModel: "m", effort: null, sessionId: "s" },
  ...over,
} as ShadowReviewResult);

function recordRun(over: { result?: ShadowReviewResult; freshness?: () => unknown; write?: () => void; log?: () => void;
  hashedHeadSha?: string; loadedCodeSha?: () => string | null; rereadHeadSha?: () => string; existing?: string;
  inputDigest?: string; remove?: (path: string) => void; } = {}) {
  const dir = makeTempDir("t15438-record");
  const path = join(dir, "records", "pr-7.json");
  if (over.existing !== undefined) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, over.existing); }
  const rows: Row[] = [];
  const causes: string[] = [];
  const run = writeRecordOnlyReview({
    path, result: over.result ?? shadowResult(), prUrl: PR, owner: "craigoley", repo: "remudero", prNumber: 7,
    taskId: "W1-T1", inputDigest: over.inputDigest ?? INPUT, hashedHeadSha: over.hashedHeadSha ?? HEAD, loadedCodeSha: over.loadedCodeSha ?? (() => CODE),
    rereadHeadSha: over.rereadHeadSha ?? (() => HEAD),
    freshness: (over.freshness ?? (() => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }))) as never,
    log: over.log ?? ((step, extra = {}) => { rows.push({ step, ...extra }); }), exit: { as: (cause) => { causes.push(cause); } },
    clock: fixedClock(Date.parse("2026-11-30T18:30:00Z")), ...(over.write ? { write: over.write } : {}),
    ...(over.remove ? { remove: over.remove } : {}),
  });
  return { path, rows, causes, run };
}

test("W1-T15438 a record-only review writes the shadow's verdict as a postable record", async () => {
  const r = recordRun();
  assert.equal(await r.run, 0);
  const read = readReviewDecisionRecord(r.path, REQUEST);
  assert.ok(read.ok, JSON.stringify(read));
  const record = read.record;
  assert.equal(record.head_sha, HEAD);
  assert.equal(record.withheld, null, "the shadow's own no-publication label is not a withhold reason");
  assert.deepEqual(record.reviewer_code, { status: "fresh", codeSha: CODE });
  assert.equal(record.verdict.state, "success");
  assert.deepEqual(record.verdict.criteria, [CRITERION]);
  assert.equal(record.review_decision_digest, DECISION);
  assert.equal(record.review_input_digest, INPUT);
  assert.equal(record.request_head_sha, HEAD);
  assert.equal(statSync(r.path).mode & 0o777, 0o600, "only its owner can read the record");
  assert.deepEqual(r.rows.map((row) => [row.step, row.written, row.reviewer_code_status]), [[REVIEW_RECORDED_STEP, true, "fresh"]]);
  // A push between the command's PR read (the hashed head) and the judge's own head read pairs one head's input digest
  // with another head's verdict: the record withholds it, naming both heads, and exits 2.
  const moved = recordRun({ hashedHeadSha: "a".repeat(40) });
  assert.equal(await moved.run, 2);
  const movedRead = readReviewDecisionRecord(moved.path, requestFor("a".repeat(40)));
  assert.ok(movedRead.ok);
  assert.match(String(movedRead.record.withheld), /judged head cccccccccccc is not the head aaaaaaaaaaaa the review input was hashed over/);
  assert.deepEqual(moved.causes, ["record-withheld"]);
  // A push after both head reads gives the judge's diff read the newer head: the head read after the judge names it,
  // and the record withholds rather than pairing that diff's verdict with the older head.
  const pushed = recordRun({ rereadHeadSha: () => "b".repeat(40) });
  assert.equal(await pushed.run, 2);
  const pushedRead = readReviewDecisionRecord(pushed.path, REQUEST);
  assert.ok(pushedRead.ok);
  assert.match(String(pushedRead.record.withheld), /PR head moved to bbbbbbbbbbbb after the judge read cccccccccccc/);
  const unread = recordRun({ rereadHeadSha: () => { throw new Error("gh api refused"); } });
  assert.equal(await unread.run, 2);
  const unreadRead = readReviewDecisionRecord(unread.path, REQUEST);
  assert.ok(unreadRead.ok);
  assert.match(String(unreadRead.record.withheld), /could not be re-read after the judge \(gh api refused\)/);
  // C2: the judge's diff is pinned at both ends, the PR's base sha and the hashed head, so no push or force-push between
  // the head reads can hand it another head's diff. `gh pr diff` (which reads the live head) is never asked.
  const calls: string[][] = [];
  const exec = (async (_file: string, args: readonly string[]) => { calls.push([...args]); return { stdout: "diff --git a/x b/x\n", stderr: "" }; }) as never;
  const pinned = await fetchPrDiff(PR, HEAD, pinnedPrDiffSource({ owner: "craigoley", repo: "remudero", baseSha: BASE, headSha: HEAD, repoRoot: REPO_ROOT, exec }));
  assert.deepEqual(pinned, { kind: "ok", diff: "diff --git a/x b/x\n", source: "api" });
  assert.ok(calls.length === 1 && calls[0]!.includes(`repos/craigoley/remudero/compare/${BASE}...${HEAD}`) &&
    calls[0]!.includes("Accept: application/vnd.github.diff") && !calls[0]!.includes("pr"), JSON.stringify(calls));
  const unpinned = await fetchPrDiff(PR, HEAD, pinnedPrDiffSource({ owner: "craigoley", repo: "remudero", baseSha: undefined, headSha: HEAD, repoRoot: REPO_ROOT, exec }));
  assert.equal(unpinned.kind, "refused", "no base sha: refused, never an unpinned read");
  assert.equal(calls.length, 1);
  // The command hands the judge that pinned source, pinned to the hashed head and the base sha of its PR read.
  const command = await commandRun({ pinnedDiffExec: exec });
  const source = command.reviewArgs[0]!.diffSource as { api: (url: string) => Promise<string> } | undefined;
  assert.ok(source !== undefined, "the record-only judge reads a pinned diff");
  await source.api(PR);
  assert.ok(calls.at(-1)!.includes(`repos/craigoley/remudero/compare/${BASE}...${HEAD}`), JSON.stringify(calls.at(-1)));
});

test("W1-T15438 a record-only review whose judge withheld the verdict exits 2 and records why", async () => {
  const r = recordRun({ result: shadowResult({ verdictWithheld: "semantic reviewer did not finish" }) });
  assert.equal(await r.run, 2);
  const read = readReviewDecisionRecord(r.path, REQUEST);
  assert.ok(read.ok);
  assert.equal(read.record.withheld, "semantic reviewer did not finish");
  assert.deepEqual(r.causes, ["record-withheld"]);
  // An identical decision already in flight elsewhere judged nothing here: withheld, naming why, never a postable failure.
  const held = recordRun({ result: shadowResult({ state: "failure", summary: "identical review decision is already in flight",
    decisionDisposition: "in_flight" } as Partial<ShadowReviewResult>) });
  assert.equal(await held.run, 2);
  const heldRead = readReviewDecisionRecord(held.path, REQUEST);
  assert.ok(heldRead.ok);
  assert.equal(heldRead.record.withheld, "identical review decision is already in flight");
  assert.deepEqual(held.causes, ["record-withheld"]);
});

// Finding A (hand review of 016d60c0a): judgeReview withholds a verdict whose only defect is an unreadable task-id
// reservation (taskIdOwnershipWithheld). The shadow stops before the hold that honours it, so the record-only path must
// carry it: a real git read that fails, a real judge, the real shadow return, then the record. Never a postable failure.
test("W1-T15438 a record-only review whose judge withheld the verdict exits 2 and records why: an unreadable reservation", async (t) => {
  const origin = gitRepo({ bare: true, kind: "t15438-origin" });
  const work = gitRepo({ kind: "t15438-work" });
  t.after(() => { origin.cleanup(); work.cleanup(); });
  writeFileSync(join(work.dir, "README"), "fixture\n");
  work.git("add", ".");
  work.git("commit", "-qm", "c0");
  work.git("remote", "add", "origin", origin.dir);
  work.git("push", "-q", "origin", "HEAD:main");
  work.git("fetch", "-q", "origin");
  const branch = "run-W1-T99001-1";
  work.git("checkout", "-qb", branch);
  const shard = "plan/tasks.d/W1-T99001-a-fixture.yaml";
  mkdirSync(join(work.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(work.dir, shard), '- id: W1-T99001\n  title: "t"\n');
  writeFileSync(join(work.dir, "changed.ts"), "export const changed = true;\n");
  work.git("add", ".");
  work.git("commit", "-qm", "c1");
  // The reservation's remote is gone: its ls-remote fails, so the id's ownership reads unknown.
  work.git("remote", "set-url", "origin", join(work.dir, "gone"));
  const headSha = work.git("rev-parse", "HEAD");
  const prUrl = "https://github.com/acme/remudero/pull/1";
  const diff = [`diff --git a/${shard} b/${shard}`, "new file mode 100644", "--- /dev/null", `+++ b/${shard}`, "@@ -0,0 +1,2 @@",
    "+- id: W1-T99001", '+  title: "t"', "diff --git a/changed.ts b/changed.ts", "new file mode 100644", "--- /dev/null",
    "+++ b/changed.ts", "@@ -0,0 +1 @@", "+export const changed = true;", ""].join("\n");
  const shim = ghShim([
    { when: "pulls/", stdout: JSON.stringify({ number: 1, html_url: prUrl, updated_at: "t", body: "changed", state: "open", head: { ref: branch, sha: headSha } }) },
    { when: "pr diff", stdout: diff },
    { when: "pr view", stdout: '{"state":"OPEN"}' },
    { when: "api ", stdout: "{}" },
  ], { kind: "t15438-gh" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath}`;
  t.after(() => { process.env.PATH = oldPath; rmSync(shim.dir, { recursive: true, force: true }); });
  const steps: string[] = [];
  // The review command's own judge, handed only the host seams this shadow reaches: the head is the fixture's, and the
  // plan lint ran clean. Any other seam the judge reaches throws.
  const unexpected = (name: string) => () => { throw new Error(`unexpected host seam ${name}`); };
  const host = {
    readHeadShaRest: () => headSha, reviewPostedDescription: (verdict: { summary: string }) => verdict.summary,
    lintPlanForReview: async () => ({ ran: true as const, label: "fixture", checked: 1, violations: [] }),
    attributeWorkerStreamEvent: unexpected("attributeWorkerStreamEvent"), ledgeredNonDispatchSpawn: unexpected("ledgeredNonDispatchSpawn"),
    reviewerClockBoundMs: unexpected("reviewerClockBoundMs"),
  };
  const result = await runReview(host as never, {
    owner: "acme", repo: "remudero", prUrl, shadow: true, headRefName: branch,
    task: { id: "W1-T99001", files: [shard, "changed.ts"], acceptance: [{ claim: "the shard exists", proof: `grep: W1-T99001 in ${shard}` }] },
    report: "changed", settingsFile: join(work.dir, "settings.json"), config: { root: work.dir, claudeBin: "/unused" } as never,
    log: (step: string) => { steps.push(step); }, say: () => {}, account: (worker: unknown) => worker,
    spawnReviewer: false, headCheckoutDir: work.dir, ledgerPath: join(work.dir, "ledger.ndjson"), runId: "t15438-shadow",
    disarm: () => "not-armed" as const, arm: () => ({ armed: false, reason: "test" }),
  } as never) as ShadowReviewResult;
  // Positive control: the judge withheld for the unreadable reservation alone, and the shadow judged and stopped.
  assert.match(String(result.taskIdOwnershipWithheld), /reservation unreadable \(UNKNOWN\): ls-remote failed — verdict withheld/,
    JSON.stringify({ summary: result.summary, ownership: result.taskIdOwnership }));
  assert.ok(steps.includes("review.shadow_verdict") && !steps.includes("review.post_refused"), JSON.stringify(steps));
  assert.equal(result.verdictWithheld, result.taskIdOwnershipWithheld, "the shadow's return keeps the judge's withhold");
  const r = recordRun({ result, hashedHeadSha: headSha, rereadHeadSha: () => headSha });
  assert.equal(await r.run, 2);
  assert.deepEqual(r.causes, ["record-withheld"]);
  const read = readReviewDecisionRecord(r.path, requestFor(headSha));
  assert.ok(read.ok, JSON.stringify(read));
  assert.equal(read.record.withheld, result.taskIdOwnershipWithheld);
  assert.deepEqual(r.rows.map((row) => [row.step, row.written, row.withheld]), [[REVIEW_RECORDED_STEP, true, result.taskIdOwnershipWithheld]]);
  // The no-publication label never masks the judge's withhold, whoever hands the record a result.
  const labelled = recordRun({ result: shadowResult({ state: "failure", taskIdOwnershipWithheld: "id W1-T1 reservation unreadable",
    verdictWithheld: SHADOW_NO_PUBLICATION }) });
  assert.equal(await labelled.run, 2);
  const labelledRead = readReviewDecisionRecord(labelled.path, REQUEST);
  assert.ok(labelledRead.ok && labelledRead.record.withheld === "id W1-T1 reservation unreadable", JSON.stringify(labelledRead));
});

test("W1-T15438 a record-only review records stale reviewer code so the posting host can refuse it", async () => {
  const r = recordRun({ freshness: () => ({ status: "stale", codeSha: CODE, originMainSha: "e".repeat(40) }) });
  assert.equal(await r.run, 0);
  const read = readReviewDecisionRecord(r.path, REQUEST);
  assert.ok(read.ok);
  assert.equal(read.record.reviewer_code.status, "stale");
  const thrown = recordRun({ freshness: () => { throw new Error("git unreadable"); } });
  assert.equal(await thrown.run, 0);
  const unreadable = readReviewDecisionRecord(thrown.path, REQUEST);
  assert.ok(unreadable.ok);
  assert.deepEqual(unreadable.record.reviewer_code, { status: "unreadable", reason: "git unreadable" });
  // A replayed earlier decision was judged by code this process cannot vouch for, however fresh this process is.
  const replayed = recordRun({ result: shadowResult({ decisionDisposition: "replayed" } as Partial<ShadowReviewResult>) });
  assert.equal(await replayed.run, 0);
  const replayedRead = readReviewDecisionRecord(replayed.path, REQUEST);
  assert.ok(replayedRead.ok);
  assert.deepEqual(replayedRead.record.reviewer_code, { status: "unreadable", reason: "replayed an earlier decision; this process did not judge it" });
  // The checkout fast-forwarded during the review: the live HEAD reads fresh, but this process judged with the code it
  // loaded, which is what the record names, as stale.
  const OLD = "b".repeat(40);
  const forwarded = recordRun({ loadedCodeSha: () => OLD });
  assert.equal(await forwarded.run, 0);
  const forwardedRead = readReviewDecisionRecord(forwarded.path, REQUEST);
  assert.ok(forwardedRead.ok);
  assert.equal(forwardedRead.record.reviewer_code.status, "stale");
  assert.deepEqual(forwardedRead.record.reviewer_code, { status: "stale", codeSha: OLD,
    reason: "this process judged with bbbbbbbbbbbb; the checkout moved to dddddddddddd and origin/main is dddddddddddd" });
  const unknownLoad = recordRun({ loadedCodeSha: () => null });
  assert.equal(await unknownLoad.run, 0);
  const unknownRead = readReviewDecisionRecord(unknownLoad.path, REQUEST);
  assert.ok(unknownRead.ok);
  assert.equal(unknownRead.record.reviewer_code.status, "unreadable");
  // In a fresh CLI process the code sha is read first, before any await: a checkout fast-forwarded DURING the command's
  // first GitHub read (or later, during the judge) is recorded as stale under the code that judged.
  for (const moveAt of ["fetchView", "judge"] as const) {
    let checkout = OLD;
    const move = () => { checkout = CODE; };
    const run = await commandRun({ loadedCodeSha: () => checkout, ...(moveAt === "fetchView" ? { onFetchView: move } : { onJudge: move }) });
    assert.equal(run.code, 0);
    assert.equal(run.read.ok && run.read.record.reviewer_code.status, "stale", `moved during ${moveAt}`);
    assert.equal(run.read.ok && run.read.record.reviewer_code.status === "stale" && run.read.record.reviewer_code.codeSha, OLD, `moved during ${moveAt}`);
  }
  // C4: with no seam, the command's code sha is the one read as review.ts was evaluated (REVIEW_CODE_SHA_AT_LOAD). The
  // checkout moves during startup, BEFORE the command's first read: every later read of the loaded-code sha (a first,
  // lazy read included) now sees the moved checkout, which also reads fresh against origin/main. The record still
  // names the code that was loaded, as stale.
  assert.ok(REVIEW_CODE_SHA_AT_LOAD !== null && /^[0-9a-f]{40}$/.test(REVIEW_CODE_SHA_AT_LOAD),
    `positive control: the load-time read named this checkout's sha (${String(REVIEW_CODE_SHA_AT_LOAD)})`);
  assert.equal(REVIEW_CODE_SHA_AT_LOAD, checkoutHeadSha(REPO_ROOT), "it is the sha of the tree this module was loaded from");
  const MOVED = REVIEW_CODE_SHA_AT_LOAD === CODE ? "e".repeat(40) : CODE;
  resetLoadedReviewerCodeSha();
  try {
    assert.equal(loadedReviewerCodeSha(() => MOVED), MOVED, "positive control: a read after the move sees the moved checkout");
    const started = await commandRun({ loadedCodeSha: null, freshAt: MOVED });
    assert.equal(started.code, 0);
    assert.ok(started.read.ok, JSON.stringify(started.read));
    assert.equal(started.read.record.reviewer_code.status, "stale", "a checkout moved during startup is not the code that judged");
    assert.equal(started.read.record.reviewer_code.status === "stale" && started.read.record.reviewer_code.codeSha, REVIEW_CODE_SHA_AT_LOAD);
  } finally {
    resetLoadedReviewerCodeSha();
  }
});

test("W1-T15438 a record-only review that cannot write its record exits 1 and names why", async () => {
  const r = recordRun({ write: () => { throw new Error("disk full"); } });
  assert.equal(await r.run, 1);
  assert.equal(existsSync(r.path), false);
  assert.deepEqual(r.causes, ["record-unwritten"]);
  assert.equal(r.rows[0]?.written, false);
  assert.equal(r.rows[0]?.error, "disk full");
  // ENOSPC refuses the ledger append too (one filesystem): the command still exits 1, leaves no file, and never throws.
  const both = recordRun({ write: () => { throw new Error("ENOSPC: no space left on device"); },
    log: () => { throw new Error("ENOSPC: no space left on device, append"); } });
  assert.equal(await both.run, 1);
  assert.equal(existsSync(both.path), false);
  assert.deepEqual(both.causes, ["record-unwritten"]);
  // The ledger filesystem fills after the record is written: the row append is refused, so the record is removed (no
  // record the posting host cannot vouch for) and the command exits 1.
  const rowRefused = recordRun({ log: () => { throw new Error("ledger: short write (10/200 bytes written); the row is torn"); } });
  assert.equal(await rowRefused.run, 1);
  assert.equal(existsSync(rowRefused.path), false);
  assert.deepEqual(rowRefused.causes, ["record-unwritten"]);
  // C5: a retry at the same path whose write fails (ENOSPC while staging the replacement) leaves no file either: the
  // earlier run's record never stands in for this run's unwritten one.
  const retry = recordRun({ existing: "{\"earlier\":\"record\"}", write: () => { throw new Error("ENOSPC: no space left on device"); } });
  assert.equal(existsSync(retry.path), true, "positive control: an earlier record sits at the path");
  assert.equal(await retry.run, 1);
  assert.equal(existsSync(retry.path), false);
  assert.deepEqual(retry.causes, ["record-unwritten"]);
  // C5: a retry for a NEW request (the PR moved to a later head, so a new input digest) at a path holding the earlier
  // request's decision, in a read-only directory: the new record cannot be staged and the earlier one cannot be
  // removed. The command exits 1 and its row names the leftover; the leftover answers only its own request, so the
  // reader the posting host serves this request with refuses it. The directory's two refusals (EACCES on the stage
  // and on the unlink) are injected, since mode bits deny nothing to root.
  const NEW_HEAD = "a".repeat(40);
  const NEW_INPUT = `v2:${"3".repeat(64)}`;
  const earlier = recordRun();
  assert.equal(await earlier.run, 0, "positive control: the earlier request's decision was written");
  const earlierText = readFileSync(earlier.path, "utf8");
  const eacces = (what: string) => () => { throw Object.assign(new Error(`EACCES: permission denied, ${what}`), { code: "EACCES" }); };
  const locked = recordRun({ existing: earlierText, hashedHeadSha: NEW_HEAD, inputDigest: NEW_INPUT, rereadHeadSha: () => NEW_HEAD,
    result: shadowResult({ headSha: NEW_HEAD }), write: eacces("open"), remove: eacces("unlink") });
  assert.equal(await locked.run, 1, "a record that cannot be written exits 1");
  assert.deepEqual(locked.causes, ["record-unwritten"]);
  assert.equal(readFileSync(locked.path, "utf8"), earlierText, "positive control: the earlier decision is still at the path");
  assert.equal(locked.rows[0]?.written, false);
  assert.equal(locked.rows[0]?.leftover_record, locked.path, "the row names the leftover");
  assert.match(String(locked.rows[0]?.leftover_error), /EACCES/);
  const forNew = readReviewDecisionRecord(locked.path, requestFor(NEW_HEAD, NEW_INPUT));
  assert.equal(forNew.ok, false, "the reader refuses the leftover for the new request");
  assert.match(forNew.ok ? "" : forNew.reason, /answers another request: its request_head_sha is "c{40}", this request's is "a{40}"/);
  assert.ok(readReviewDecisionRecord(locked.path, REQUEST).ok, "positive control: it still answers its own request");
  // The binding covers every part of the request: the input digest (an edited body) and the PR, alike.
  const editedBody = readReviewDecisionRecord(locked.path, requestFor(HEAD, NEW_INPUT));
  assert.match(editedBody.ok ? "" : editedBody.reason, /its review_input_digest is/);
  const otherPr = readReviewDecisionRecord(locked.path, { ...REQUEST, prNumber: 8 });
  assert.match(otherPr.ok ? "" : otherPr.reason, /its pr_number is 7, this request's is 8/);
});

test("W1-T15438 a decision record with a missing or malformed field is refused, naming it", () => {
  const good = JSON.parse(readFileSync(recordFixture(), "utf8")) as Row;
  assert.ok(parseReviewDecisionRecord(JSON.stringify(good), REQUEST).ok, "positive control: the written record parses");
  const refused = (change: (r: Row) => void): string => {
    const copy = structuredClone(good);
    change(copy);
    const read = parseReviewDecisionRecord(JSON.stringify(copy), REQUEST);
    assert.equal(read.ok, false);
    return read.ok ? "" : read.reason;
  };
  assert.match(refused((r) => { r.version = 2; }), /unknown version/);
  assert.match(refused((r) => { r.head_sha = "abc"; }), /head_sha/);
  assert.match(refused((r) => { delete r.pr_url; }), /pr_url/);
  assert.match(refused((r) => { r.reviewer_code = { status: "fresh" }; }), /fresh reviewer_code/);
  assert.match(refused((r) => { delete r.reviewer_code; }), /missing reviewer_code/);
  assert.match(refused((r) => { r.reviewer_code = { status: "warm" }; }), /reviewer_code\.status "warm" is not one of fresh, stale, unreadable/);
  assert.match(refused((r) => { delete r.verdict; }), /verdict/);
  assert.match(refused((r) => { r.pr_number = 0; }), /pr_number/);
  assert.match(refused((r) => { delete r.review_decision_digest; }), /missing review_decision_digest/);
  assert.match(refused((r) => { r.review_input_digest = 7; }), /review_input_digest is not a sha-256 hex digest/);
  assert.match(refused((r) => { delete r.review_input_digest; }), /missing review_input_digest/);
  assert.match(refused((r) => { delete r.evaluator_provenance; }), /missing evaluator_provenance/);
  assert.match(refused((r) => { r.evaluator_provenance = "claude"; }), /evaluator_provenance is neither null nor an object/);
  assert.match(refused((r) => { delete r.withheld; }), /missing withheld/);
  assert.match(refused((r) => { r.reviewer_code = { status: "stale", codeSha: 5 }; }), /codeSha is not a full sha/);
  assert.equal(parseReviewDecisionRecord("{", REQUEST).ok, false);
  // C6: no JSON type is coerced and no enum takes another value: the host's two examples first.
  assert.match(refused((r) => { r.reviewer_code = { status: ["fresh"], codeSha: CODE }; }), /reviewer_code\.status \["fresh"\] is not one of fresh, stale, unreadable/);
  assert.match(refused((r) => { ((r.verdict as Row).criteria as Row[])[0]!.proof_exec = "banana"; }), /verdict\.criteria\[0\]\.proof_exec "banana" is not a proof outcome/);
  // One per enum field: reviewer_code.status, verdict.state, verdict.floorState, criteria[].proof_exec.
  assert.match(refused((r) => { r.reviewer_code = { status: "toString", codeSha: CODE }; }), /reviewer_code\.status "toString" is not one of/);
  assert.match(refused((r) => { (r.verdict as Row).state = ["success"]; }), /verdict\.state \["success"\] is not a review state/);
  assert.match(refused((r) => { (r.verdict as Row).floorState = "green"; }), /verdict\.floorState "green" is not a review state/);
  assert.match(refused((r) => { ((r.verdict as Row).criteria as Row[])[0]!.proof_exec = ""; }), /proof_exec "" is not a proof outcome/);
  // Exact types and formats for the rest: digests are versioned sha-256 hex, a timestamp is ISO, counts are integers,
  // and the record and its reviewer_code take no field the schema does not name.
  assert.match(refused((r) => { r.review_input_digest = "input-1"; }), /review_input_digest is not a sha-256 hex digest/);
  assert.match(refused((r) => { r.review_decision_digest = `v2:${"G".repeat(64)}`; }), /review_decision_digest is neither null nor a digest/);
  assert.match(refused((r) => { r.request_head_sha = HEAD.toUpperCase(); }), /request_head_sha is not a full sha/);
  assert.match(refused((r) => { r.recorded_at = "yesterday"; }), /recorded_at is not an ISO timestamp/);
  assert.match(refused((r) => { (r.verdict as Row).proofUniqueRuns = 1.5; }), /verdict\.proofUniqueRuns is not a count/);
  assert.match(refused((r) => { ((r.verdict as Row).criteria as Row[])[0]!.floorMet = "true"; }), /criteria\[0\]\.floorMet is not a boolean/);
  assert.match(refused((r) => { r.posted = true; }), /unknown field posted/);
  assert.match(refused((r) => { r.reviewer_code = { status: "fresh", codeSha: CODE, reason: "x" }; }), /unknown field reviewer_code\.reason/);
  assert.match(refused((r) => { r.reviewer_code = { status: "stale", codeSha: CODE }; }), /a stale reviewer_code: missing reviewer_code\.reason/);
  assert.match(refused((r) => { (r.evaluator_provenance as Row).extra = "x"; }), /unknown field evaluator_provenance\.extra/);
  assert.match(refused((r) => { r.pr_url = "https://github.com/craigoley/remudero/pull/8"; }), /pr_url .* is not PR craigoley\/remudero#7/);
  // Every required nested field of the verdict and its criteria is checked, not only the verdict's presence.
  assert.match(refused((r) => { delete (r.verdict as Row).summary; }), /missing verdict\.summary/);
  assert.match(refused((r) => { (r.verdict as Row).capped = "no"; }), /verdict\.capped is not a boolean/);
  assert.match(refused((r) => { (r.verdict as Row).state = "green"; }), /verdict\.state "green" is not a review state/);
  assert.match(refused((r) => { delete (r.verdict as Row).criteria; }), /missing verdict\.criteria/);
  assert.match(refused((r) => { delete ((r.verdict as Row).criteria as Row[])[0]!.claim; }), /missing verdict\.criteria\[0\]\.claim/);
  assert.match(refused((r) => { ((r.verdict as Row).criteria as Row[])[0]!.met = "yes"; }), /verdict\.criteria\[0\]\.met is not a boolean/);
  assert.match(refused((r) => { ((r.verdict as Row).criteria as unknown[])[0] = null; }), /verdict\.criteria\[0\] is not an object/);
  // The provenance's own required fields too, not only its presence.
  for (const key of ["provider", "requestedModel", "servedModel", "effort", "sessionId"]) {
    assert.match(refused((r) => { delete (r.evaluator_provenance as Row)[key]; }), new RegExp(`missing evaluator_provenance\\.${key}$`));
  }
  assert.match(refused((r) => { (r.evaluator_provenance as Row).provider = 5; }), /evaluator_provenance\.provider is neither null nor a string/);
  const nulls = structuredClone(good);
  nulls.evaluator_provenance = null;
  assert.ok(parseReviewDecisionRecord(JSON.stringify(nulls), REQUEST).ok, "a record with no provenance at all says so with null");
});

// Finding B (hand review of 016d60c0a): a hosted-proof receipt binds the decision digest as bare sha-256 hex. The record
// a record-only run writes with it is valid and parses; any other unversioned or malformed digest is still refused.
test("W1-T15438 a decision record with a missing or malformed field is refused, naming it: a hosted-proof digest is bare hex", async () => {
  const hosted = hostedProofDecisionDigest(DECISION, { generation: 1, files: ["test/x.test.ts"] });
  assert.match(hosted, /^[0-9a-f]{64}$/, "positive control: the hosted-proof digest is bare hex");
  const r = recordRun({ result: shadowResult({ reviewDecisionDigest: hosted }) });
  assert.equal(await r.run, 0);
  const read = readReviewDecisionRecord(r.path, REQUEST);
  assert.ok(read.ok, JSON.stringify(read));
  assert.equal(read.record.review_decision_digest, hosted);
  const good = JSON.parse(readFileSync(r.path, "utf8")) as Row;
  for (const bad of [hosted.slice(1), hosted.toUpperCase(), `${hosted}0`, `:${hosted}`, `v2:${hosted.slice(1)}`, ` ${hosted}`]) {
    const read = parseReviewDecisionRecord(JSON.stringify({ ...good, review_decision_digest: bad }), REQUEST);
    assert.equal(read.ok, false, bad);
    assert.match(read.ok ? "" : read.reason, /review_decision_digest is neither null nor a digest/, bad);
  }
  // The input digest stays versioned: a bare one is refused.
  const input = parseReviewDecisionRecord(JSON.stringify({ ...good, review_input_digest: hosted }), REQUEST);
  assert.match(input.ok ? "" : input.reason, /review_input_digest is not a sha-256 hex digest/);
});

let fixturePath: string | undefined;
function recordFixture(): string {
  if (fixturePath) return fixturePath;
  const dir = makeTempDir("t15438-fixture");
  fixturePath = join(dir, "r.json");
  // A record written by the production writer.
  writeReviewDecisionRecord(fixturePath, reviewDecisionRecord({ result: shadowResult(), prUrl: PR, request: REQUEST,
    taskId: "W1-T1", reviewerCode: { status: "fresh", codeSha: CODE }, now: new Date("2026-11-30T18:30:00Z") }));
  return fixturePath;
}

async function commandRun(over: { loadedCodeSha?: (() => string | null) | null; onJudge?: () => void; onFetchView?: () => void;
  appendLedgerWhole?: typeof appendLedgerWhole; pinnedDiffExec?: unknown; prArg?: string; freshAt?: string;
  readDiff?: boolean } = {}) {
  const dir = makeTempDir("t15438-command");
  const path = join(dir, "pr-7.json");
  const posts: string[] = [];
  const reviewArgs: Row[] = [];
  const unexpected = () => { throw new Error("unexpected review fixture dependency"); };
  const host = {
    GIT_UNTRACKED_FILES_ALL: "--untracked-files=all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
    acceptedReviewAttemptId: (value: unknown) => typeof value === "string" ? value : undefined,
    attributeWorkerStreamEvent: unexpected, ledgeredNonDispatchSpawn: unexpected, lintPlanForReview: unexpected,
    liveWorkerRunIds: new Set(), materializeReviewWorktree: unexpected, readHeadShaRest: unexpected,
    readMainPlanTreeSha: unexpected, realDeps: () => ({ reviewWorktree: { fetch: unexpected } }),
    reviewPostedDescription: (verdict: { summary: string }) => verdict.summary, reviewWorkerLockId: (runId: string) => runId,
    reviewerClockBoundMs: unexpected, reviewSubjectGit: unexpected,
  };
  const pull = { number: 7, state: "open", html_url: PR, head: { sha: HEAD, ref: "feature-branch" }, base: { sha: BASE, ref: "main" },
    body: "## Acceptance\n- the change works | grep: review in src/lib/review.ts\n" };
  // The `gh pr view --json` shape a branch name is read with: it answers only the fields its argv names (C1).
  const ghView: Row = { headRefOid: HEAD, headRefName: "feature-branch", body: pull.body, url: PR, number: 7, baseRefOid: BASE };
  const views: string[][] = [];
  const answer = (args: string[]): unknown => {
    views.push(args);
    if (args[0] === "api") return pull;
    const fields = args[args.indexOf("--json") + 1]!.split(",");
    return Object.fromEntries(fields.filter((field) => field in ghView).map((field) => [field, ghView[field]]));
  };
  const code = await reviewCommand(host as never, over.prArg ?? "7", ["--repo", "craigoley/remudero", "--record-only", path], {
    resolveOwnerRepo: () => ({ owner: "craigoley", repo: "remudero" }),
    fetchView: (args: string[]) => { over.onFetchView?.(); return answer(args); },
    loadConfig: () => ({ root: join(dir, "config-root"), installRoot: REPO_ROOT, claudeBin: "/bin/true" }),
    fetchHead: () => {},
    postReviewPending: async () => { posts.push("pending"); return { posted: true }; },
    postStatus: async () => { posts.push("status"); return { posted: true }; },
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: over.freshAt ?? CODE, originMainSha: over.freshAt ?? CODE, advance: "none" }),
    materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
    // As runReview does, the judge reads the diff source it is handed and withholds when that read is refused.
    runReview: async (args: Row) => {
      reviewArgs.push(args);
      over.onJudge?.();
      if (over.readDiff === true) {
        const diff = await fetchPrDiff(PR, HEAD, args.diffSource as PrDiffSource);
        if (diff.kind === "refused") return shadowResult({ verdictWithheld: `diff unreadable: ${diff.reason}` });
      }
      return shadowResult();
    },
    ...(over.loadedCodeSha === null ? {} : { loadedCodeSha: over.loadedCodeSha ?? (() => CODE) }),
    rereadHeadSha: () => HEAD,
    ...(over.appendLedgerWhole ? { appendLedgerWhole: over.appendLedgerWhole } : {}),
    ...(over.pinnedDiffExec ? { pinnedDiffExec: over.pinnedDiffExec } : {}),
  } as never);
  return { code, posts, reviewArgs, views, dir, read: readReviewDecisionRecord(path, requestFor(HEAD, reviewInputDigest(HEAD, pull.body))) };
}

test("W1-T15438 rmd review --record-only judges as the shadow and posts nothing", async () => {
  const { code, posts, reviewArgs, dir, read } = await commandRun();
  assert.equal(code, 0);
  assert.deepEqual(posts, [], "a record-only review posts no claim and no status");
  assert.equal(reviewArgs.length, 1);
  assert.equal(reviewArgs[0]!.shadow, true, "it judges as the shadow");
  assert.ok(read.ok, JSON.stringify(read));
  assert.equal(read.record.head_sha, HEAD);
  assert.equal(read.record.pr_number, 7);
  // The command's own logger renames shadow rows; the record row keeps its name for the posting host.
  const ledger = readFileSync(join(dir, "config-root", "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as Row);
  const recorded = ledger.filter((row) => String(row.step).endsWith(REVIEW_RECORDED_STEP));
  assert.deepEqual(recorded.map((row) => [row.step, row.written]), [[REVIEW_RECORDED_STEP, true]]);
  // C1: the record row's own append answers whether it landed whole. A short write is a failure the command sees:
  // exit 1 and no record. Its success never needs a re-read, which this append's own rotation would defeat.
  const short = await commandRun({ appendLedgerWhole: (path, line, opts) => appendLedgerWhole(path, line, { ...opts, writeSync: (_fd, buf) => buf.length - 1 }) });
  assert.equal(short.code, 1, "the command exits 1 when its record row was written short");
  assert.equal(short.read.ok, false, "and leaves no record");
  const ledgerDir = makeTempDir("t15438-rotate");
  const live = join(ledgerDir, "ledger.ndjson");
  writeFileSync(live, `${JSON.stringify({ ts: "2026-11-30T00:00:00.000Z", step: "filler", pad: "x".repeat(4096) })}\n`);
  assert.equal(appendLedgerWhole(live, { run_id: "r", task_id: "t", step: REVIEW_RECORDED_STEP }, { ceilingBytes: 1024 }), true,
    "a whole append that rotates the live ledger still answers whole");
  assert.ok(readdirSync(ledgerDir).some((name) => name !== "ledger.ndjson" && name.startsWith("ledger.")),
    `positive control: the append rotated the ledger (${readdirSync(ledgerDir).join(", ")})`);
  assert.equal(appendLedgerWhole(live, { run_id: "r", task_id: "t", step: "x" }, { writeSync: (_fd, buf) => buf.length - 3 }), false);
  // C2: a kernel short write lands only part of a row, leaving the live tail unterminated. The next append (the record
  // row, or any row) must not join it: it opens with the missing newline, so the readers still see the new row whole.
  assert.equal(appendLedgerWhole(live, { run_id: "r", task_id: "t", step: "torn" },
    { writeSync: (fd, buf, offset, length) => fsWriteSync(fd, buf, offset, length - 3) }), false);
  const tornTail = readFileSync(live, "utf8");
  assert.ok(tornTail.length > 0 && !tornTail.endsWith("\n"), "positive control: the short write left an unterminated tail");
  assert.equal(appendLedgerWhole(live, { run_id: "r", task_id: "t", step: REVIEW_RECORDED_STEP, after: "torn" }), true);
  const afterTorn = readLedgerLines(live); // ledger-read-intent: live
  assert.deepEqual(afterTorn.filter((row) => row.after === "torn").map((row) => row.step), [REVIEW_RECORDED_STEP],
    "a row appended after a torn one is read whole");
  assert.equal(readFileSync(live, "utf8").at(-1), "\n");
  // C1: a PR selected by BRANCH NAME is read with `gh pr view --json`, which answers only the fields it names. The
  // record-only read names the base sha, so the judge's pinned diff is readable and the verdict is postable.
  const execs: string[][] = [];
  const diffExec = (async (_file: string, args: readonly string[]) => { execs.push([...args]); return { stdout: "diff --git a/x b/x\n", stderr: "" }; }) as never;
  const byBranch = await commandRun({ prArg: "feature-branch", readDiff: true, pinnedDiffExec: diffExec });
  assert.equal(byBranch.views[0]?.[0], "pr", "positive control: a branch name takes the gh pr view arm");
  assert.ok(byBranch.views[0]!.at(-1)!.split(",").includes("baseRefOid"), JSON.stringify(byBranch.views[0]));
  assert.equal(byBranch.code, 0, byBranch.read.ok ? String(byBranch.read.record.withheld) : byBranch.read.reason);
  assert.ok(byBranch.read.ok && byBranch.read.record.withheld === null, JSON.stringify(byBranch.read));
  assert.ok(execs.some((args) => args.includes(`repos/craigoley/remudero/compare/${BASE}...${HEAD}`)), JSON.stringify(execs));
  // A numeric PR is read over REST, whose row carries base.sha: the same pinned diff.
  const byNumber = await commandRun({ readDiff: true, pinnedDiffExec: diffExec });
  assert.equal(byNumber.code, 0);
  assert.equal(byNumber.views[0]?.[0], "api");
});
