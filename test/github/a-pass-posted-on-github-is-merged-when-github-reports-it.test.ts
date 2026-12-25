/**
 * W1-T18328 — A PASS POSTED ON GITHUB IS MERGED WHEN GITHUB REPORTS IT.
 *
 * OBSERVED 2026-12-23: a hand review passed #23392 at 09:38Z, core noticed at 09:51Z and merged at 10:28Z. Over 14 hand
 * passes that day the median wait was 10 minutes to be noticed and 8 more to merge. GitHub had delivered each status
 * within seconds, but a delivery only ends the daemon's sleep, and core's passes run back to back.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, writeFileSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromDateFn } from "#src/lib/clock.js";
// Off the namespaces, so that at a base without this task the suite still loads and each criterion fails by itself.
import * as daemon from "#src/lib/daemon.js";
import { acceptGithubDelivery, type GithubDeliveryContext } from "#src/lib/github-delivery-accept.js";
import * as wake from "#src/lib/github-event-wake.js";
import { renderReviewEvidenceRecord } from "#src/lib/review-evidence-record.js";
import { reviewInputDigest } from "#src/lib/review.js";
import type { OpenPrView, SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { buildSweepLightHook } from "#test/helpers/run-task-test.js";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const SECRET = "w1-t18328-secret";

// ── the delivery ────────────────────────────────────────────────────────────────────────────

let deliveries = 0;
async function deliver(root: string, event: string, payload: Record<string, unknown>): Promise<number> {
  const body = JSON.stringify({ repository: { full_name: "o/r" }, ...payload });
  const deps: GithubDeliveryContext & { secret: string } = {
    secret: SECRET, repository: "o/r", markerPath: wake.sweepWakeMarkerPath(root), dedup: wake.createDeliveryDedupStore(10),
    semanticCheckMode: "enforce", maxBodyBytes: 1024 * 1024, checks: wake.githubDeliveryChecks(),
    writeMarker: wake.writeSweepWakeMarkerAtomicAsync, clock: clockFromDateFn(undefined), log: () => {},
  };
  const answer = await acceptGithubDelivery(body, { "x-github-event": event, "x-github-delivery": `d-${++deliveries}`,
    "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body, "utf8").digest("hex")}` }, deps);
  return answer.status;
}
const reviewStatus = (state: string, sha = HEAD, context = "remudero-review") => ({ sha, state, context });

function stateRoot(t: TestContext): string {
  const root = ownedFixtureDir(t, "t18328").dir;
  mkdirSync(join(root, "state"), { recursive: true });
  return root;
}

/** A directory watcher moved by hand. */
function handWatch(): { watch: never; emit: (file: string) => void; fail: (error: Error) => void; closed: () => boolean } {
  let listener: (event: string, file: string) => void = () => {};
  let closed = false;
  const watcher = Object.assign(new EventEmitter(), { close: () => { closed = true; } }) as unknown as FSWatcher;
  return { watch: ((_dir: string, on: typeof listener) => { listener = on; return watcher; }) as never,
    emit: (file) => listener("rename", file), fail: (error) => { watcher.emit("error", error); }, closed: () => closed };
}

// ── the light pass ──────────────────────────────────────────────────────────────────────────

const pull = (prNumber: number, headSha: string, over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, headSha, headRefName: `run-W1-T${prNumber}-1`,
  reviewInputDigest: reviewInputDigest(headSha, "The change works."), reviewState: "success", checksState: "green", mergeState: "clean",
  priorReviewAttemptsForInput: 0, unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, changedFiles: ["src/subject.ts"],
  lastActivityAt: new Date(Date.now() - 5 * 60_000).toISOString(), ...over,
});

const recordFor = (pr: OpenPrView) => ({ commentId: 7, row: {
  pr_url: pr.prUrl, head_sha: pr.headSha, review_input_digest: pr.reviewInputDigest!, state: "success" as const, reviewer_code_sha: "c".repeat(40),
  capped: false, plan_only: false, partially_executed: false, unmet_criteria: [], reasons: [], context: "remudero-review", proof_exec: [],
  decision_verdict: { criteria: [{ claim: "it works", proof: "unit test: it works", met: true, reason: "ran", proof_exec: "executed_pass" as const }] },
} });

/** The real light-pass hook. The list it is served was read before the pass was posted, so it shows no verdict. */
async function lightPass(t: TestContext, fresh: OpenPrView[], opts: { record?: SweepDeps["readReviewEvidenceRecord"]; listed?: OpenPrView[]; effects?: Partial<SweepDeps>;
  openPrViews?: () => Promise<OpenPrView[]>; clock?: { now: () => number } } = {}) {
  const root = stateRoot(t);
  const rows: Array<Record<string, unknown>> = [];
  const logged: Array<Record<string, unknown>> = [];
  const seen = { armed: [] as number[], reviewed: [] as number[], updated: [] as number[], slept: [] as number[] };
  const effects: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "T18328", readLedger: () => rows,
    appendLine: (_path, row) => { rows.push({ ts: new Date().toISOString(), ...row }); }, readLedgerUnion: () => ({ complete: true, lines: rows }),
    readActiveWorkerCount: () => 0, readFixPressure: () => ({ availableMib: 8192, floorMib: 1024 }),
    arm: (pr) => { seen.armed.push(pr.prNumber); return "armed"; }, postReview: (pr) => { seen.reviewed.push(pr.prNumber); },
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    readMainTip: async () => "main-1", readLiveState: (pr) => ({ ok: true, state: "OPEN", headSha: pr.headSha }),
    rereadPrAtAct: async (pr) => fresh.find((candidate) => candidate.prNumber === pr.prNumber),
    readReviewEvidenceRecord: opts.record ?? (async (pr) => recordFor(pr as OpenPrView)),
    readActionsStatusSummary: async () => ({ components: [], incidents: [] }), readBranchProtectionStrict: async () => false,
    updateBranch: (pr) => { seen.updated.push(pr.prNumber); return "updated"; },
    ...opts.effects,
  };
  const hook = buildSweepLightHook("o", "r", { root } as never, effects.ledgerPath, "T18328", { tasks: [], byId: new Map() } as never,
    (step, extra) => { logged.push({ step, ...extra }); }, undefined, undefined, undefined, undefined, undefined, {
      ...(opts.clock === undefined ? {} : { clock: opts.clock }),
      openPrViews: opts.openPrViews ?? (async () => opts.listed ?? [pull(1, HEAD, { reviewState: "none" }), pull(2, OTHER, { reviewState: "none" })]),
      effects: () => effects, readCompare: async () => ({ ahead_by: 0, files: [] }), sleep: async (ms: number) => { seen.slept.push(ms); },
    } as Parameters<typeof buildSweepLightHook>[12]);
  const held = () => logged.filter((row) => row.step === "daemon.sweep_light.held").map((row) => row.reason);
  return { hook, rows, logged, seen, held };
}
const posted = (postedHead: string): daemon.LightPassScope => ({ reviewOnly: true, scope: "posted-pass", postedHead } as daemon.LightPassScope);
const inShim = (body: () => Promise<void>) => withGhShim([{ when: "", stdout: "[]" }], body);

const turns = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise<void>((resolve) => setImmediate(resolve)); };

test("W1-T18328 criterion 1: a pass GitHub reports is merged at once, by a pass of its own", async (t) => {
  const root = stateRoot(t);
  const pass = await lightPass(t, [pull(1, HEAD), pull(2, OTHER, { reviewState: "none" })]);
  const hand = handWatch();
  const lane = daemon.startPostedPassLane({
    watchPostedPasses: (onPass) => { const watcher = wake.watchPostedPasses(root, onPass, () => {}, hand.watch); return () => watcher.close(); },
    sweepLight: pass.hook,
  }, () => undefined, () => {});
  await inShim(async () => {
    assert.equal(await deliver(root, "status", reviewStatus("success")), 202);
    hand.emit("SWEEP_WAKE_REQUESTED");
    await turns();
    assert.deepEqual(pass.seen.armed, [], "another file's event takes nothing");
    hand.emit("github-posted-passes.ndjson");
    await lane.settled();
  });
  assert.deepEqual(pass.seen.armed, [1], "the passed pull request was merged, and only that one");
  assert.deepEqual(pass.seen.reviewed, [], "no review was started, though #2 waits for one");
  assert.deepEqual(pass.seen.updated, []);
  assert.equal(pass.rows.filter((row) => row.step === "review.posted").length, 1, "the posted pass is in the ledger once");
  assert.equal(pass.rows.findLast((row) => row.step === "sweep.disposed" && row.pr_number === 1)?.light_pass_scope, "posted-pass");
  lane.stop();
  assert.equal(hand.closed(), true);
});

test("W1-T18328 criterion 2: invariant:only-a-trusted-pass-on-the-current-head-starts-a-merge", async (t) => {
  const root = stateRoot(t);
  // What core posts itself when it starts a review, and everything else that is not a successful review.
  await deliver(root, "status", reviewStatus("pending"));
  await deliver(root, "status", reviewStatus("failure"));
  await deliver(root, "status", reviewStatus("success", HEAD, "ci-gate"));
  await deliver(root, "status", reviewStatus("success", "not-a-sha"));
  await deliver(root, "check_run", { action: "completed", check_run: { name: "remudero-review", conclusion: "success", head_sha: HEAD } });
  assert.deepEqual(wake.takePostedPasses(root), []);
  assert.equal(wake.postedPassShaOf("status", null), undefined);

  const refused: Array<[string, OpenPrView[], SweepDeps["readReviewEvidenceRecord"] | undefined, string]> = [
    ["not trusted", [pull(1, HEAD)], async (_pr, _read, onReject) => { onReject?.("the record is not a success posted by a repository administrator"); return undefined; },
      "untrusted_record: the record is not a success posted by a repository administrator"],
    ["another head", [pull(1, "d".repeat(40))], undefined, "head_moved"],
    ["closed", [], undefined, "head_moved"],
    ["a later failure", [pull(1, HEAD, { reviewState: "failure" })], undefined, "review_not_passed"],
    ["a red check", [pull(1, HEAD, { checksState: "red" })], undefined, "checks_not_green"],
  ];
  for (const [name, fresh, record, reason] of refused) {
    const pass = await lightPass(t, fresh, { record });
    await inShim(async () => { await pass.hook(posted(HEAD)); });
    assert.deepEqual(pass.seen.armed, [], name);
    assert.deepEqual(pass.seen.reviewed, [], name);
    assert.deepEqual(pass.held(), [reason], name);
  }
  const unlisted = await lightPass(t, [pull(1, HEAD)]);
  await inShim(async () => { await unlisted.hook(posted("e".repeat(40))); });
  assert.deepEqual([unlisted.seen.armed, unlisted.held()], [[], ["head_not_listed"]]);

  // A passed gardener head that main now conflicts with: resolving it pushes a new head, which is the sweep's work.
  const written: string[] = [];
  const conflicted = pull(1, HEAD, { headRefName: "hot-file-garden-12", mergeState: "dirty",
    mergeConflict: { files: [{ path: "plan/tasks.yaml", oursDeleted: 0, theirsDeleted: 1 }] } as OpenPrView["mergeConflict"] });
  const dirty = await lightPass(t, [conflicted], { effects: {
    readPlanRepairFacts: async () => ({ authorLogin: "remudero-fleet[bot]" }),
    regenerateConflict: async () => { written.push("regenerated"); return { outcome: "pushed", newHeadSha: OTHER, paths: [] }; },
    dispatchFix: () => { written.push("fix"); }, escalate: async () => { written.push("escalated"); },
  } });
  await inShim(async () => { await dirty.hook(posted(HEAD)); });
  assert.deepEqual([written, dirty.seen.armed, dirty.held()], [[], [], ["merge_conflict"]]);
});

test("W1-T18328 criterion 3: a pass whose record follows its status by a few seconds is still merged", async (t) => {
  let reads = 0;
  const pass = await lightPass(t, [pull(1, HEAD)], { record: async (pr) => ++reads < 3 ? undefined : recordFor(pr as OpenPrView) });
  await inShim(async () => { await pass.hook(posted(HEAD)); });
  assert.deepEqual(pass.seen.slept, [5_000, 15_000]);
  assert.deepEqual(pass.seen.armed, [1]);
});

test("W1-T18718 criterion 3: a posted pass is merged while a container recycle waits", async () => {
  const ran: Array<string | undefined> = [];
  let onPass: (head: string) => void = () => {};
  const lane = daemon.startPostedPassLane({
    watchPostedPasses: (listener) => { onPass = listener; return () => {}; },
    sweepLight: async (scope) => { ran.push(scope?.postedHead); },
    checkStop: () => undefined,
    checkPause: () => "PAUSE requested: container recycle (deploy/recycle-container.sh); actor: operator@fleet",
  }, () => undefined, () => {});
  onPass(HEAD); await lane.settled(); await turns();
  assert.deepEqual(ran, [HEAD]);
  lane.stop();
});

test("W1-T18328 criterion 4: invariant:a-missed-event-leaves-the-pass-to-the-sweep", async (t) => {
  const heads = ["1", "2", "3", "4"].map((digit) => digit.repeat(40));
  const state: { stop?: string; pause?: string; latched?: boolean } = {};
  const ran: Array<string | undefined> = [];
  const logged: Array<Record<string, unknown>> = [];
  let onPass: (head: string) => void = () => {};
  let fail = false;
  const lane = daemon.startPostedPassLane({
    watchPostedPasses: (listener) => { onPass = listener; return () => {}; },
    sweepLight: async (scope) => { if (fail) throw new Error("list read failed"); ran.push(scope?.postedHead); },
    checkStop: () => state.stop as never, checkPause: () => state.pause as never,
  }, () => state.latched ? Object.assign(() => false, {}) as daemon.RestartAdmission : undefined, (step, extra) => { logged.push({ step, ...extra }); });
  const one = async (head: string): Promise<void> => { onPass(head); await lane.settled(); await turns(); };
  state.stop = "STOP"; await one(heads[0]!);
  state.stop = undefined; state.pause = "PAUSE"; await one(heads[1]!);
  state.pause = undefined; state.latched = true; await one(heads[2]!);
  state.latched = false; fail = true; await one(heads[3]!);
  assert.deepEqual(ran, []);
  assert.deepEqual(logged.map((row) => row.reason ?? row.error), ["stop", "pause", "restart_latch", "list read failed"]);
  fail = false; await one(HEAD);
  assert.deepEqual(ran, [HEAD], "a failure ends one head's try, never the lane");
  lane.stop(); await one(OTHER);
  assert.deepEqual(ran, [HEAD], "a stopped lane starts nothing");
  const unwired = daemon.startPostedPassLane({}, () => undefined, () => {});
  unwired.stop(); await unwired.settled();

  // The sweep's own way to the pass is unchanged: the ordinary light pass adopts and merges it with no event at all.
  const sweep = await lightPass(t, [pull(1, HEAD)], { listed: [pull(1, HEAD)] });
  await inShim(async () => { await sweep.hook(); });
  assert.deepEqual(sweep.seen.armed, [1]);
});

test("W1-T18328: a pass file that cannot be written, read or watched never fails the delivery or the daemon", async (t) => {
  const root = stateRoot(t);
  const errors: string[] = [];
  t.mock.method(console, "error", (line: string) => { errors.push(line); });
  const file = wake.githubPostedPassesPath(root);
  mkdirSync(file);
  assert.equal(await deliver(root, "status", reviewStatus("success")), 202);
  assert.deepEqual(wake.takePostedPasses(root), [], "a directory in the file's place is unreadable");
  assert.equal(errors.filter((line) => line.includes("posted pass not recorded")).length, 1);
  assert.equal(errors.filter((line) => line.includes("posted passes unreadable")).length, 1);

  writeFileSync(file, `{"sha":"${HEAD}"}\ntorn\n{"sha":"${HEAD}"}\n{"sha":"${OTHER}"}\n`);
  const logged: Array<Record<string, unknown>> = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => { logged.push({ step, ...extra }); };
  const hand = handWatch();
  const taken: string[] = [];
  const watcher = wake.watchPostedPasses(root, (head) => taken.push(head), log, hand.watch);
  assert.deepEqual(taken, [HEAD, OTHER], "a pass recorded before the start is taken, each head once");
  assert.equal(existsSync(file), false);
  hand.fail(new Error("watch lost"));
  watcher.close();
  wake.watchPostedPasses(root, () => {}, log, (() => { throw new Error("no watches left"); }) as never).close();
  assert.deepEqual(logged.map((row) => [row.step, row.error]),
    [["github.wake.watch_failed", "watch lost"], ["github.wake.watch_failed", "no watches left"]]);
});

/** The hook after one ordinary pass kept a list that shows #1 with its checks still running. A later list read is counted;
 *  one that is not `answered` stays open, as a slow read does. */
async function afterOneList(t: TestContext, fresh: OpenPrView[], opts: { answered?: OpenPrView[] } = {}) {
  let nowMs = Date.now(), reads = 0;
  const pass = await lightPass(t, fresh, { clock: { now: () => nowMs }, openPrViews: () => {
    reads += 1;
    if (reads === 1) return Promise.resolve([pull(1, HEAD, { reviewState: "none", checksState: "pending" })]);
    return opts.answered === undefined ? new Promise<OpenPrView[]>(() => {}) : Promise.resolve(opts.answered);
  } });
  await pass.hook();
  assert.deepEqual([reads, pass.seen.armed], [1, []], "the ordinary pass kept its list and merged nothing");
  const source = () => pass.logged.findLast((row) => row.step === "sweep_light.pre_review_timing")?.views_source;
  return { ...pass, source, laterReads: () => reads - 1, age: (ms: number) => { nowMs += ms; } };
}

test("W1-T18792 criterion 1: a posted pass merges from the last good list and asks for no new one", async (t) => {
  await inShim(async () => {
    const pass = await afterOneList(t, [pull(1, HEAD)]);
    const done = await Promise.race([pass.hook(posted(HEAD)).then(() => "merged"), new Promise((resolve) => setTimeout(resolve, 5_000, "waiting for the list"))]);
    assert.equal(done, "merged");
    assert.deepEqual([pass.seen.armed, pass.laterReads(), pass.source()], [[1], 0, "last_good"]);
    assert.equal(pass.logged.some((row) => row.step === "sweep_light.views_fallback"), false, "nothing failed, so no fallback is recorded");
  });
});

test("W1-T18792 criterion 2: a head that is not on the last good list, or a list that is too old, takes a new read", async (t) => {
  await inShim(async () => {
    const opened = await afterOneList(t, [pull(2, OTHER)], { answered: [pull(2, OTHER, { reviewState: "none" })] });
    await opened.hook(posted(OTHER));
    assert.deepEqual([opened.seen.armed, opened.laterReads()], [[2], 1], "a pull request opened since the list");
    const old = await afterOneList(t, [pull(1, HEAD)], { answered: [pull(1, HEAD, { reviewState: "none" })] });
    old.age(60 * 60_000);
    await old.hook(posted(HEAD));
    assert.deepEqual([old.seen.armed, old.laterReads()], [[1], 1], "a list an hour old");
  });
});

test("W1-T18792 criterion 3: what changed since the last good list stops the merge", async (t) => {
  const answered = [pull(1, HEAD, { reviewState: "none" })];
  const changed: Array<[string, OpenPrView[], string]> = [["it closed", [], "head_moved"], ["it moved", [pull(1, "d".repeat(40))], "head_moved"],
    ["it failed", [pull(1, HEAD, { reviewState: "failure" })], "review_not_passed"], ["it turned red", [pull(1, HEAD, { checksState: "red" })], "checks_not_green"]];
  await inShim(async () => {
    for (const [name, fresh, reason] of changed) {
      const pass = await afterOneList(t, fresh, { answered });
      await pass.hook(posted(HEAD));
      assert.deepEqual([pass.seen.armed, pass.held()], [[], [reason]], name);
    }
  });
});
