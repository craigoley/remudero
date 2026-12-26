// W1-T15465: each posted review's verbatim reasons are mirrored to the private ops repository, one file per pull
// request head on its review-reasons branch. These tests drive the mirror over an in-memory GitHub that keeps
// repository metadata, refs, commits and trees the way the git-data API does, and the daemon's own tick.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runDaemon } from "#src/lib/daemon.js";
import { requestStop, stopDetail } from "#src/lib/fleet-control.js";
import { loadPlan } from "#src/lib/plan.js";
import {
  ghMirrorApi, liveReviewReasonsMirrorPorts, mirroredReviewsOf, mirrorReviewReasons, readReviewReasonsRows, renderHeadRecord, REVIEW_REASONS_BRANCH, REVIEW_REASONS_MIRROR_FAILED_STEP,
  REVIEW_REASONS_MIRRORED_STEP, reviewReasonsPath, type MirrorApi, type ReviewReasonsMirrorPorts,
} from "#src/lib/review-reasons-mirror.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { fakeGitDataGitHub } from "#test/helpers/fake-github.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;

const PR = "https://github.com/acme/remudero/pull/41";
const HEAD = "a".repeat(40);
const HEAD2 = "b".repeat(40);
const REASON = "GitHub can advance the PR after the live review posts; `src/x.ts:12` passes no SHA.\n```\nnot a fence end\n```";

function posted(o: { ts: string; head?: string; attempt: string; state?: string; reason?: string; pr?: string }): Row {
  return {
    step: "review.posted", ts: o.ts, run_id: `review-PR41-${o.ts}`, task_id: "PR-41", pr_url: o.pr ?? PR, head_sha: o.head ?? HEAD,
    state: o.state ?? "failure", review_attempt_id: o.attempt, reviewer_code_sha: "c".repeat(40),
    evaluator_provenance: { provider: "codex", requestedModel: "gpt-6.2-sol", effort: "high" },
    decision_verdict: { state: o.state ?? "failure", summary: "SECRET-SUMMARY", criteria: [
      { index: 1, claim: "the shadow pins the head", met: false, proof_exec: "executed_pass", proof: "unit test: SECRET-PROOF", reason: o.reason ?? REASON, floorMet: true },
      { index: 2, claim: "no credits lane", met: true, proof_exec: "executed_pass", proof: "grep: x", reason: "" },
    ] },
    // Fields the record must never hold: other ledger fields, diffs, logs and environment values.
    total_cost_usd: 1.25, proof_stdout: "SECRET-LOG", diff: "SECRET-DIFF", env: { GH_TOKEN: "ghs_SECRETTOKEN" }, review_input_digest: "v2:SECRET-DIGEST",
  };
}

/** The ops repository the mirror writes, served by the shared in-memory git-data GitHub. */
function opsRemote(o: { private?: boolean; visibility?: string; failOn?: RegExp } = {}) {
  return fakeGitDataGitHub({ owner: "acme", repo: "remudero-ops", fileBranch: REVIEW_REASONS_BRANCH, ...o });
}

function ports(rows: Row[], api: MirrorApi, destination: ReturnType<ReviewReasonsMirrorPorts["destination"]> = { owner: "acme", repo: "remudero-ops" }) {
  const logged: Row[] = [];
  const p: ReviewReasonsMirrorPorts = {
    readRows: () => [...rows, ...logged], readWholeReviews: async () => rows, destination: () => destination, api,
    log: (row) => logged.push({ ...row, ts: String(row.at) }), clock: fixedClock(Date.parse("2026-12-01T10:00:00Z")),
  };
  return { ports: p, logged };
}

test("W1-T15465 criterion 1: a new review.posted row lands as review-reasons/pr-<n>/<head>.md with only the listed fields and the verbatim reason", async (t) => {
  await t.test("the file holds the PR, head, round, reviewer code, provider and model, verdict and each criterion's four fields", async () => {
    const gh = opsRemote();
    const rows = [posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "review-PR41-1" }), posted({ ts: "2026-12-01T09:30:00.000Z", attempt: "review-PR41-2", head: HEAD2 })];
    const { ports: p } = ports(rows, gh.api);
    const result = await mirrorReviewReasons(p);
    assert.deepEqual([result.state, "files" in result && result.files, "reviews" in result && result.reviews], ["mirrored", 2, 2]);
    const text = gh.file(reviewReasonsPath(41, HEAD2))!;
    assert.equal(reviewReasonsPath(41, HEAD2), `review-reasons/pr-41/${HEAD2}.md`);
    for (const want of [`# PR #41 at ${HEAD2}`, `PR: ${PR}`, `Head: ${HEAD2}`, "## Round 2", `- Reviewer code: ${"c".repeat(40)}`,
      "- Reviewer: codex gpt-6.2-sol", "- Verdict: failure", "- Claim: the shadow pins the head", "- Met: false", "- Proof exec: executed_pass", "- Met: true"]) {
      assert.ok(text.includes(want), `the record holds ${JSON.stringify(want)}`);
    }
    assert.ok(text.includes(REASON), "the reviewer's reason is verbatim");
    assert.ok(gh.file(reviewReasonsPath(41, HEAD))!.includes("## Round 1"), "rounds count the pull request's reviews in posting order");
  });

  await t.test("no other ledger field, diff, log or environment value reaches the file", async () => {
    const text = renderHeadRecord(mirroredReviewsOf([posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "review-PR41-1" })]));
    for (const leak of ["SECRET", "ghs_", "1.25", "review-PR41-1", "effort", "high", "floorMet", "unit test:", "grep:", "PR-41", "v2:"]) {
      assert.equal(text.includes(leak), false, `the record holds ${leak}`);
    }
    const fieldLines = text.split("\n").filter((l) => /^- [A-Z][a-z ]+:/.test(l)).map((l) => l.slice(2, l.indexOf(":")));
    assert.deepEqual([...new Set(fieldLines)].sort(), ["Claim", "Met", "Proof exec", "Reason", "Reviewer", "Reviewer code", "Verdict"]);
  });

  await t.test("a reason holding backtick fences stays inside its own block", () => {
    const text = renderHeadRecord(mirroredReviewsOf([posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1", reason: "x ```` y" })]));
    assert.ok(text.includes("`````text\nx ```` y\n`````"), text);
  });

  await t.test("every pending head of one pass goes in ONE commit", async () => {
    const gh = opsRemote();
    const { ports: p } = ports([posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" }), posted({ ts: "2026-12-01T09:01:00.000Z", attempt: "a2", head: HEAD2 })], gh.api);
    await mirrorReviewReasons(p);
    assert.equal(gh.calls.filter((c) => c.args.includes("POST") && c.args.some((a) => a.endsWith("/git/commits"))).length, 1);
  });

  await t.test("the live api port hands a body to gh through a private temp file it removes", async () => {
    const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15465-api-`));
    try {
      const seen: string[][] = [];
      let content = "";
      const api = ghMirrorApi(async (args) => {
        seen.push(args);
        const input = args.includes("--input") ? args[args.indexOf("--input") + 1] : undefined;
        if (input !== undefined && input !== "-") content = readFileSync(input, "utf8");
        return { sha: "x" };
      }, dir);
      await api(["api", "--method", "POST", "repos/acme/remudero-ops/git/trees", "--input", "-"], { tree: [] });
      await api(["api", "repos/acme/remudero-ops"]);
      assert.deepEqual(JSON.parse(content), { tree: [] });
      assert.equal(seen[0]!.includes("-"), false);
      assert.deepEqual(seen[1], ["api", "repos/acme/remudero-ops"]);
      assert.deepEqual(readdirSync(dir), [], "the temp body is removed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("W1-T15465 criterion 2: a mirrored review is never written again, and a failed push leaves it pending with one failure row", async (t) => {
  await t.test("a second pass over the same reviews writes nothing", async () => {
    const gh = opsRemote();
    const { ports: p, logged } = ports([posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" })], gh.api);
    await mirrorReviewReasons(p);
    assert.deepEqual(logged.map((r) => [r.step, r.review_key, r.pr_number, r.head_sha, r.round]), [[REVIEW_REASONS_MIRRORED_STEP, "a1", 41, HEAD, 1]]);
    const before = gh.calls.length;
    assert.deepEqual(await mirrorReviewReasons(p), { state: "idle" });
    assert.equal(gh.calls.length, before, "an idle pass makes no GitHub call");
  });

  await t.test("a new attempt at a mirrored head re-renders that head with both rounds, once", async () => {
    const gh = opsRemote();
    const rows = [posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" })];
    const { ports: p, logged } = ports(rows, gh.api);
    await mirrorReviewReasons(p);
    rows.push(posted({ ts: "2026-12-01T09:40:00.000Z", attempt: "a2", state: "success" }));
    await mirrorReviewReasons(p);
    const text = gh.file(reviewReasonsPath(41, HEAD))!;
    assert.ok(text.includes("## Round 1") && text.includes("## Round 2") && text.includes("- Verdict: success"));
    assert.deepEqual(logged.filter((r) => r.step === REVIEW_REASONS_MIRRORED_STEP).map((r) => r.review_key), ["a1", "a2"]);
  });

  await t.test("a failed push writes one mirror_failed row naming the error, and the next pass mirrors what it left", async () => {
    const gh = opsRemote({ failOn: /^PATCH|^POST .*\/git\/refs$/ });
    const { ports: p, logged } = ports([posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" }), posted({ ts: "2026-12-01T09:01:00.000Z", attempt: "a2", head: HEAD2 })], gh.api);
    const failed = await mirrorReviewReasons(p);
    assert.equal(failed.state, "failed");
    assert.deepEqual(logged.map((r) => r.step), [REVIEW_REASONS_MIRROR_FAILED_STEP], "one row for the failed pass, and no review marked mirrored");
    assert.match(String(logged[0]!.error), /HTTP 422: POST repos\/acme\/remudero-ops\/git\/refs refused/);
    assert.deepEqual([logged[0]!.pending, logged[0]!.review_keys, logged[0]!.prior_failures], [2, ["a1", "a2"], 0]);
    gh.failOn.pattern = undefined;
    const retried = await mirrorReviewReasons(p);
    assert.equal(retried.state, "mirrored");
    assert.deepEqual(logged.filter((r) => r.step === REVIEW_REASONS_MIRRORED_STEP).map((r) => r.review_key), ["a1", "a2"]);
  });

  await t.test("a ledger that cannot be read in full writes one failure row and pushes nothing", async () => {
    const gh = opsRemote();
    const { ports: p, logged } = ports([], gh.api);
    p.readRows = () => { throw new Error("the ledger union is incomplete"); };
    assert.equal((await mirrorReviewReasons(p)).state, "failed");
    assert.match(String(logged[0]!.error), /could not be read in full: the ledger union is incomplete/);
    assert.equal(gh.calls.length, 0);
  });

  await t.test("a branch another writer moved is a failed fast-forward, not an overwrite", async () => {
    const gh = opsRemote();
    const rows = [posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" })];
    const { ports: p, logged } = ports(rows, gh.api);
    await mirrorReviewReasons(p);
    rows.push(posted({ ts: "2026-12-01T09:40:00.000Z", attempt: "a2" }));
    const realApi = p.api;
    p.api = async (args, body) => {
      const out = await realApi(args, body);
      if (args.includes("POST") && args.some((a) => a.endsWith("/git/commits"))) gh.refs.set(REVIEW_REASONS_BRANCH, "commit-elsewhere");
      return out;
    };
    assert.equal((await mirrorReviewReasons(p)).state, "failed");
    assert.match(String(logged.at(-1)!.error), /not a fast forward|Cannot read/);
  });
});

test("W1-T15465 criterion 3: invariant:mirror-changes-nothing — no status, comment or PR, only the review-reasons ref, a private destination, and a daemon that runs exactly as without it", async (t) => {
  await t.test("every call is a read, a tree, a commit or the review-reasons ref; nothing posts a status, comment or pull request", async () => {
    const gh = opsRemote();
    const rows = [posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" })];
    const { ports: p } = ports(rows, gh.api);
    await mirrorReviewReasons(p);
    rows.push(posted({ ts: "2026-12-01T09:40:00.000Z", attempt: "a2" }));
    await mirrorReviewReasons(p);
    for (const c of gh.calls) {
      const method = c.args.includes("--method") ? c.args[c.args.indexOf("--method") + 1] : "GET";
      const path = c.args.find((a) => a.startsWith("repos/"))!;
      assert.doesNotMatch(path, /pulls|issues|statuses|comments|check-runs|merges/);
      if (method === "GET") continue;
      assert.match(`${method} ${path}`, /^(POST repos\/acme\/remudero-ops\/git\/(trees|commits|refs)|PATCH repos\/acme\/remudero-ops\/git\/refs\/heads\/review-reasons)$/);
      if (path.endsWith("/git/refs")) assert.ok(c.args.includes(`ref=refs/heads/${REVIEW_REASONS_BRANCH}`));
    }
    assert.deepEqual([...gh.refs.keys()], [REVIEW_REASONS_BRANCH], "no ref but review-reasons is ever written");
  });

  await t.test("a destination GitHub does not report private receives nothing, re-checked before every push", async () => {
    for (const meta of [{ private: false }, { private: true, visibility: "internal" }, { private: false, visibility: "public" }]) {
      const gh = opsRemote(meta);
      const { ports: p, logged } = ports([posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" })], gh.api);
      assert.equal((await mirrorReviewReasons(p)).state, "failed");
      assert.equal(gh.calls.length, 1, "only the metadata read");
      assert.match(String(logged[0]!.error), /refused: GitHub does not report acme\/remudero-ops private/);
    }
    const gh = opsRemote();
    const rows = [posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" })];
    const { ports: p } = ports(rows, gh.api);
    await mirrorReviewReasons(p);
    rows.push(posted({ ts: "2026-12-01T09:40:00.000Z", attempt: "a2" }));
    await mirrorReviewReasons(p);
    assert.equal(gh.calls.filter((c) => c.args.length === 2 && c.args[1] === "repos/acme/remudero-ops").length, 2, "one privacy read per push");
  });

  await t.test("no named destination writes nothing at all", async () => {
    const gh = opsRemote();
    const { ports: p, logged } = ports([posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" })], gh.api, { off: "no private plan destination is named" });
    assert.deepEqual(await mirrorReviewReasons(p), { state: "off", reason: "no private plan destination is named" });
    assert.deepEqual([gh.calls.length, logged.length], [0, 0]);
  });

  await t.test("the live ports send only to the state dir's named destination and write through the daemon's own log", async () => {
    const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}review-reasons-live-`));
    try {
      const calls: string[][] = [];
      const daemonLog: Array<[string, Row]> = [];
      const live = liveReviewReasonsMirrorPorts(dir, {
        gh: async (args) => { calls.push(args); return { private: true }; },
        clock: fixedClock(Date.parse("2026-12-01T10:00:00Z")), log: (step, extra) => daemonLog.push([step, extra]),
      });
      assert.deepEqual(live.destination(), { off: "no private plan destination is named" });
      writeFileSync(join(dir, "plan-destination.json"), "{not json");
      assert.deepEqual(live.destination(), { off: `${join(dir, "plan-destination.json")}: not valid JSON` });
      writeFileSync(join(dir, "plan-destination.json"), JSON.stringify({ repository: "acme/remudero-ops", kinds: ["task"] }));
      assert.deepEqual(live.destination(), { owner: "acme", repo: "remudero-ops" });
      assert.deepEqual(daemonLog.splice(0).map(([step, extra]) => [step, extra.reader]), [["private_records.off", "review-reasons"], ["private_records.off", "review-reasons"]],
        "each reason it was off for is one row (W1-T18390)");
      assert.deepEqual(await live.api(["api", "repos/acme/remudero-ops"]), { private: true });
      assert.deepEqual(calls, [["api", "repos/acme/remudero-ops"]]);
      live.log({ step: REVIEW_REASONS_MIRRORED_STEP, pr_number: 41, at: "2026-12-01T10:00:00.000Z" });
      assert.deepEqual(daemonLog, [[REVIEW_REASONS_MIRRORED_STEP, { pr_number: 41, at: "2026-12-01T10:00:00.000Z" }]]);
      assert.equal(live.clock.now(), Date.parse("2026-12-01T10:00:00Z"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  await t.test("the daemon runs the mirror beside its tick, and a mirror that throws, or none, leaves the loop as it was", async () => {
    const run = async (mirrorReviewReasons: (() => Promise<unknown>) | null) => {
      const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15465-daemon-`));
      try {
        const planFile = join(root, "tasks.yaml");
        writeFileSync(planFile, "[]\n");
        let ticks = 0;
        const lines: Array<{ step: string; extra?: Record<string, unknown> }> = [];
        const summary = await runDaemon(loadPlan(planFile), {
          ...hostIndependentDaemonDeps(),
          refreshMerged: () => () => false,
          runOne: async (id: string) => ({ taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" as const }),
          sweepOrphans: async () => { ticks++; return { killed: [], leftAlone: [] }; },
          mirrorReviewReasons,
          checkStop: () => (ticks >= 2 ? (requestStop(root, "two ticks seen"), stopDetail(root)) : undefined),
          sleep: async () => { await new Promise((resolve) => setImmediate(resolve)); },
          log: (step, extra) => lines.push({ step, ...(extra === undefined ? {} : { extra }) }),
        });
        return { summary, steps: lines.map((l) => l.step), lines, existed: existsSync(root) };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    let passes = 0;
    const off = await run(null);
    const ok = await run(async () => { passes++; });
    const thrown = await run(async () => { throw new Error("mirror offline"); });
    assert.ok(passes >= 1, "the daemon started a mirror pass");
    assert.deepEqual([ok.summary.stopReason, thrown.summary.stopReason], [off.summary.stopReason, off.summary.stopReason]);
    const failedRow = thrown.lines.find((l) => l.step === REVIEW_REASONS_MIRROR_FAILED_STEP);
    assert.match(String(failedRow?.extra?.error), /mirror offline/);
    const without = (steps: string[]) => steps.filter((s) => s !== REVIEW_REASONS_MIRROR_FAILED_STEP);
    assert.deepEqual(without(thrown.steps).filter((s) => !s.startsWith("daemon.cycle")), without(off.steps).filter((s) => !s.startsWith("daemon.cycle")));
  });
});

/** The record the live reader renders for these rows, read back from a real ledger file. */
const liveRecord = (t: TestContext, rows: Row[]): string =>
  renderHeadRecord(mirroredReviewsOf(readReviewReasonsRows(writeLedger(rows, { scope: t }).dir)));

test("W1-T18044: a review that failed outside its criteria records what failed it, and a pass records no failure", (t) => {
  const met = { criteria: [{ claim: "the flake is fixed", met: true, proof_exec: "executed_pass", reason: "" }] };
  const reason = "remudero-review: FAIL — weakened-test-bound test/a.test.ts:38 timeout 120000 -> 300000 with no measured reason";
  const failed = { ...posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" }), decision_verdict: met,
    failure_class: "weakened_test_bound", failure_reason: reason };
  const record = liveRecord(t, [failed]);
  assert.ok(record.includes(`- Verdict: failure\n- Failed on: weakened_test_bound\n\n\`\`\`text\n${reason}\n\`\`\`\n`), record);
  assert.equal(record.includes("- Met: false"), false, "no criterion is unmet, so only the new lines say why");

  const unnamed = liveRecord(t, [{ ...failed, failure_class: undefined }]);
  assert.ok(unnamed.includes("- Failed on: unrecorded"), "a reason with no class is still shown");
  const passed = liveRecord(t, [posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a2", state: "success" })]);
  assert.equal(passed.includes("Failed on"), false);
});

test("W1-T18044: a failed review's record says how many findings the full review holds and where", (t) => {
  const review = { ...posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" }), review_record_path: "/state/review-records/SECRET-PATH.json",
    finding_verified_count: 1, finding_unverified_count: 1 };
  const record = liveRecord(t, [review]);
  assert.ok(record.includes(`\n2 findings: see plan/review-findings/pr-41/${HEAD}.md\n`), record);
  assert.equal(record.includes("SECRET"), false, "the host path stays on the host");
  assert.ok(liveRecord(t, [{ ...review, finding_unverified_count: 0 }]).includes("\n1 finding: see "));

  for (const [why, row] of [
    ["a pass has no page", { ...review, state: "success" }],
    ["a review of a task filed elsewhere has no page", { ...review, review_record_path: undefined }],
    ["a row that counted no findings claims no count", { ...review, finding_verified_count: undefined }],
  ] as const) assert.equal(liveRecord(t, [row]).includes("review-findings"), false, why);
});

test("W1-T18044: a failed review that an older digest holds without its reason is mirrored with it", async () => {
  const reason = "remudero-review: FAIL — weakened-test-bound test/a.test.ts:38";
  const whole = { ...posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" }), failure_class: "weakened_test_bound", failure_reason: reason,
    review_record_path: "/state/review-records/a.json", finding_verified_count: 2, finding_unverified_count: 0 };
  const { failure_class: _c, failure_reason: _r, review_record_path: _p, finding_verified_count: _v, finding_unverified_count: _u, ...digested } = whole;
  const remote = opsRemote();
  const { ports: p, logged } = ports([digested], remote.api);
  const asked: number[][] = [];
  const old = { ...p, readWholeReviews: async (prs: readonly number[]) => { asked.push([...prs]); return [whole]; } };

  const broken = await mirrorReviewReasons({ ...old, readWholeReviews: async () => { throw new Error("archive unreadable"); } });
  assert.equal(broken.state, "failed");
  assert.match(String(logged.at(-1)?.error), /could not be read in full: archive unreadable/);
  assert.equal(remote.refs.size, 0, "no record is pushed without its reason");

  assert.equal((await mirrorReviewReasons(old)).state, "mirrored");
  assert.deepEqual(asked, [[41]]);
  const record = remote.file(reviewReasonsPath(41, HEAD))!;
  assert.ok(record.includes(reason) && record.includes("\n2 findings: see "), record);

  const complete = ports([whole, posted({ ts: "2026-12-01T09:05:00.000Z", attempt: "a2", state: "success", head: HEAD2 })], opsRemote().api);
  const spared = await mirrorReviewReasons({ ...complete.ports, readWholeReviews: async () => assert.fail("a complete row or a pass needs no second read") });
  assert.equal(spared.state, "mirrored");
});

test("W1-T18044: the live port reads a whole review back from an archive", async (t) => {
  const { dir } = writeLedger([], { scope: t });
  const row = { ...posted({ ts: "2026-12-01T09:00:00.000Z", attempt: "a1" }), failure_reason: "archived reason" };
  writeFileSync(join(dir, "ledger.2026-12-02T00-00-00-000Z.ndjson"), `${JSON.stringify(row)}\n`);
  const live = liveReviewReasonsMirrorPorts(dir, { gh: async () => ({}), clock: fixedClock(0), log: () => {} });
  assert.deepEqual((await live.readWholeReviews([41])).map((r) => r.failure_reason), ["archived reason"]);
  assert.deepEqual(await live.readWholeReviews([42]), []);
});
