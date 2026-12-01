// W1-T15438: a review judged on one host and posted from another. `rmd review --record-only <path>` judges as the
// reviewer-health shadow does (no claim, status, comment or arm) and writes a decision record. The App key never leaves
// the posting host, whose `--post-record` (W1-T15439) re-checks the head and reviewer code before it posts.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { pinnedPrDiffSource, reviewCommand, writeRecordOnlyReview } from "#src/cli/commands/review.js";
import { appendLedgerWhole } from "#src/lib/ledger.js";
import { fetchPrDiff } from "#src/lib/pr-diff.js";
import {
  parseReviewDecisionRecord,
  readReviewDecisionRecord,
  REVIEW_RECORDED_STEP,
  reviewDecisionRecord,
  SHADOW_NO_PUBLICATION,
  writeReviewDecisionRecord,
  type ShadowReviewResult,
} from "#src/lib/review-record.js";
import { fixedClock } from "#src/lib/clock.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "c".repeat(40);
const BASE = "f".repeat(40);
const CODE = "d".repeat(40);
const PR = "https://github.com/craigoley/remudero/pull/7";
type Row = Record<string, unknown>;

const CRITERION = { claim: "the change works", proof: "grep: review", met: true, reason: "", proof_exec: "executed_pass" };
const shadowResult = (over: Partial<ShadowReviewResult> = {}): ShadowReviewResult => ({
  state: "success", headSha: HEAD, reviewerOutcome: "success", criteria: [CRITERION],
  testTheater: false, summary: "fixture review complete", floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
  verdictWithheld: SHADOW_NO_PUBLICATION, reviewDecisionDigest: "digest-1",
  evaluatorProvenance: { provider: "claude", requestedModel: "m", servedModel: "m", effort: null, sessionId: "s" },
  ...over,
} as ShadowReviewResult);

function recordRun(over: { result?: ShadowReviewResult; freshness?: () => unknown; write?: () => void; log?: () => void;
  hashedHeadSha?: string; loadedCodeSha?: () => string | null; rereadHeadSha?: () => string; existing?: string } = {}) {
  const dir = makeTempDir("t15438-record");
  const path = join(dir, "records", "pr-7.json");
  if (over.existing !== undefined) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, over.existing); }
  const rows: Row[] = [];
  const causes: string[] = [];
  const run = writeRecordOnlyReview({
    path, result: over.result ?? shadowResult(), prUrl: PR, owner: "craigoley", repo: "remudero", prNumber: 7,
    taskId: "W1-T1", inputDigest: "input-1", hashedHeadSha: over.hashedHeadSha ?? HEAD, loadedCodeSha: over.loadedCodeSha ?? (() => CODE),
    rereadHeadSha: over.rereadHeadSha ?? (() => HEAD),
    freshness: (over.freshness ?? (() => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }))) as never,
    log: over.log ?? ((step, extra = {}) => { rows.push({ step, ...extra }); }), exit: { as: (cause) => { causes.push(cause); } },
    clock: fixedClock(Date.parse("2026-11-30T18:30:00Z")), ...(over.write ? { write: over.write } : {}),
  });
  return { path, rows, causes, run };
}

test("W1-T15438 a record-only review writes the shadow's verdict as a postable record", async () => {
  const r = recordRun();
  assert.equal(await r.run, 0);
  const read = readReviewDecisionRecord(r.path);
  assert.ok(read.ok, JSON.stringify(read));
  const record = read.record;
  assert.equal(record.head_sha, HEAD);
  assert.equal(record.withheld, null, "the shadow's own no-publication label is not a withhold reason");
  assert.deepEqual(record.reviewer_code, { status: "fresh", codeSha: CODE });
  assert.equal(record.verdict.state, "success");
  assert.deepEqual(record.verdict.criteria, [CRITERION]);
  assert.equal(record.review_decision_digest, "digest-1");
  assert.equal(record.review_input_digest, "input-1");
  assert.equal(statSync(r.path).mode & 0o777, 0o600, "only its owner can read the record");
  assert.deepEqual(r.rows.map((row) => [row.step, row.written, row.reviewer_code_status]), [[REVIEW_RECORDED_STEP, true, "fresh"]]);
  // A push between the command's PR read (the hashed head) and the judge's own head read pairs one head's input digest
  // with another head's verdict: the record withholds it, naming both heads, and exits 2.
  const moved = recordRun({ hashedHeadSha: "a".repeat(40) });
  assert.equal(await moved.run, 2);
  const movedRead = readReviewDecisionRecord(moved.path);
  assert.ok(movedRead.ok);
  assert.match(String(movedRead.record.withheld), /judged head cccccccccccc is not the head aaaaaaaaaaaa the review input was hashed over/);
  assert.deepEqual(moved.causes, ["record-withheld"]);
  // A push after both head reads gives the judge's diff read the newer head: the head read after the judge names it,
  // and the record withholds rather than pairing that diff's verdict with the older head.
  const pushed = recordRun({ rereadHeadSha: () => "b".repeat(40) });
  assert.equal(await pushed.run, 2);
  const pushedRead = readReviewDecisionRecord(pushed.path);
  assert.ok(pushedRead.ok);
  assert.match(String(pushedRead.record.withheld), /PR head moved to bbbbbbbbbbbb after the judge read cccccccccccc/);
  const unread = recordRun({ rereadHeadSha: () => { throw new Error("gh api refused"); } });
  assert.equal(await unread.run, 2);
  const unreadRead = readReviewDecisionRecord(unread.path);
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
  const read = readReviewDecisionRecord(r.path);
  assert.ok(read.ok);
  assert.equal(read.record.withheld, "semantic reviewer did not finish");
  assert.deepEqual(r.causes, ["record-withheld"]);
  // An identical decision already in flight elsewhere judged nothing here: withheld, naming why, never a postable failure.
  const held = recordRun({ result: shadowResult({ state: "failure", summary: "identical review decision is already in flight",
    decisionDisposition: "in_flight" } as Partial<ShadowReviewResult>) });
  assert.equal(await held.run, 2);
  const heldRead = readReviewDecisionRecord(held.path);
  assert.ok(heldRead.ok);
  assert.equal(heldRead.record.withheld, "identical review decision is already in flight");
  assert.deepEqual(held.causes, ["record-withheld"]);
});

test("W1-T15438 a record-only review records stale reviewer code so the posting host can refuse it", async () => {
  const r = recordRun({ freshness: () => ({ status: "stale", codeSha: CODE, originMainSha: "e".repeat(40) }) });
  assert.equal(await r.run, 0);
  const read = readReviewDecisionRecord(r.path);
  assert.ok(read.ok);
  assert.equal(read.record.reviewer_code.status, "stale");
  const thrown = recordRun({ freshness: () => { throw new Error("git unreadable"); } });
  assert.equal(await thrown.run, 0);
  const unreadable = readReviewDecisionRecord(thrown.path);
  assert.ok(unreadable.ok);
  assert.deepEqual(unreadable.record.reviewer_code, { status: "unreadable", reason: "git unreadable" });
  // A replayed earlier decision was judged by code this process cannot vouch for, however fresh this process is.
  const replayed = recordRun({ result: shadowResult({ decisionDisposition: "replayed" } as Partial<ShadowReviewResult>) });
  assert.equal(await replayed.run, 0);
  const replayedRead = readReviewDecisionRecord(replayed.path);
  assert.ok(replayedRead.ok);
  assert.deepEqual(replayedRead.record.reviewer_code, { status: "unreadable", reason: "replayed an earlier decision; this process did not judge it" });
  // The checkout fast-forwarded during the review: the live HEAD reads fresh, but this process judged with the code it
  // loaded, which is what the record names, as stale.
  const OLD = "b".repeat(40);
  const forwarded = recordRun({ loadedCodeSha: () => OLD });
  assert.equal(await forwarded.run, 0);
  const forwardedRead = readReviewDecisionRecord(forwarded.path);
  assert.ok(forwardedRead.ok);
  assert.equal(forwardedRead.record.reviewer_code.status, "stale");
  assert.equal(forwardedRead.record.reviewer_code.codeSha, OLD);
  assert.match(String(forwardedRead.record.reviewer_code.reason), /judged with bbbbbbbbbbbb; the checkout moved to dddddddddddd/);
  const unknownLoad = recordRun({ loadedCodeSha: () => null });
  assert.equal(await unknownLoad.run, 0);
  const unknownRead = readReviewDecisionRecord(unknownLoad.path);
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
    assert.equal(run.read.ok && run.read.record.reviewer_code.codeSha, OLD, `moved during ${moveAt}`);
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
});

test("W1-T15438 a decision record with a missing or malformed field is refused, naming it", () => {
  const good = JSON.parse(readFileSync(recordFixture(), "utf8")) as Row;
  assert.ok(parseReviewDecisionRecord(JSON.stringify(good)).ok, "positive control: the written record parses");
  const refused = (change: (r: Row) => void): string => {
    const copy = structuredClone(good);
    change(copy);
    const read = parseReviewDecisionRecord(JSON.stringify(copy));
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
  assert.match(refused((r) => { r.review_input_digest = 7; }), /review_input_digest is neither null nor a digest/);
  assert.match(refused((r) => { delete r.review_input_digest; }), /missing review_input_digest/);
  assert.match(refused((r) => { delete r.evaluator_provenance; }), /missing evaluator_provenance/);
  assert.match(refused((r) => { r.evaluator_provenance = "claude"; }), /evaluator_provenance is neither null nor an object/);
  assert.match(refused((r) => { delete r.withheld; }), /missing withheld/);
  assert.match(refused((r) => { r.reviewer_code = { status: "stale", codeSha: 5 }; }), /codeSha is not a full sha/);
  assert.equal(parseReviewDecisionRecord("{").ok, false);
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
  assert.ok(parseReviewDecisionRecord(JSON.stringify(nulls)).ok, "a record with no provenance at all says so with null");
});

let fixturePath: string | undefined;
function recordFixture(): string {
  if (fixturePath) return fixturePath;
  const dir = makeTempDir("t15438-fixture");
  fixturePath = join(dir, "r.json");
  // A record written by the production writer.
  writeReviewDecisionRecord(fixturePath, reviewDecisionRecord({ result: shadowResult(), prUrl: PR, owner: "craigoley",
    repo: "remudero", prNumber: 7, taskId: "W1-T1", inputDigest: undefined, reviewerCode: { status: "fresh", codeSha: CODE },
    now: new Date("2026-11-30T18:30:00Z") }));
  return fixturePath;
}

async function commandRun(over: { loadedCodeSha?: () => string | null; onJudge?: () => void; onFetchView?: () => void;
  appendLedgerWhole?: typeof appendLedgerWhole; pinnedDiffExec?: unknown } = {}) {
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
  const code = await reviewCommand(host as never, "7", ["--repo", "craigoley/remudero", "--record-only", path], {
    resolveOwnerRepo: () => ({ owner: "craigoley", repo: "remudero" }),
    fetchView: () => { over.onFetchView?.(); return pull; },
    loadConfig: () => ({ root: join(dir, "config-root"), installRoot: REPO_ROOT, claudeBin: "/bin/true" }),
    fetchHead: () => {},
    postReviewPending: async () => { posts.push("pending"); return { posted: true }; },
    postStatus: async () => { posts.push("status"); return { posted: true }; },
    reviewerCodeFreshness: () => ({ status: "fresh", codeSha: CODE, originMainSha: CODE, advance: "none" }),
    materialize: () => ({ worktreePath: undefined, failure: { errorClass: "other", message: "fixture" } }),
    runReview: async (args: Row) => { reviewArgs.push(args); over.onJudge?.(); return shadowResult(); },
    loadedCodeSha: over.loadedCodeSha ?? (() => CODE),
    rereadHeadSha: () => HEAD,
    ...(over.appendLedgerWhole ? { appendLedgerWhole: over.appendLedgerWhole } : {}),
    ...(over.pinnedDiffExec ? { pinnedDiffExec: over.pinnedDiffExec } : {}),
  } as never);
  return { code, posts, reviewArgs, dir, read: readReviewDecisionRecord(path) };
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
});
