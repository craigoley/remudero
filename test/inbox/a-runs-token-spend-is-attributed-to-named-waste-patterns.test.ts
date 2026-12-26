import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { runDigestCadenceReport } from "#src/lib/digest.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { measureRunWaste, renderTokenWasteReport, renderTranscriptBudgetLine, reportTokenWaste, type RunWaste, type WasteTag } from "#src/lib/token-waste.js";
import { runRound } from "#test/helpers/fix-preflight-round.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, type OpenPrView } from "#test/helpers/sweep-test.js";

type Row = Record<string, unknown>;

function tmp(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-token-waste-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const at = (minute: number) => `2026-12-01T00:${String(minute).padStart(2, "0")}:00.000Z`;

function turn(id: string, minute: number, usage: [number, number, number], opts: { model?: string; reads?: string[]; ttl?: "1h" } = {}): Row {
  const [input, read, written] = usage;
  return {
    type: "assistant",
    timestamp: at(minute),
    message: {
      id,
      model: opts.model ?? "claude-sonnet-5-5",
      usage: {
        input_tokens: input,
        cache_read_input_tokens: read,
        cache_creation_input_tokens: written,
        cache_creation: opts.ttl ? { ephemeral_1h_input_tokens: written } : { ephemeral_5m_input_tokens: written },
      },
      content: (opts.reads ?? []).map((callId) => ({ type: "tool_use", id: callId, name: "Read", input: { file_path: "/a.ts" } })),
    },
  };
}

function result(callId: string, content: unknown): Row {
  return { type: "user", message: { content: [{ type: "tool_result", tool_use_id: callId, content }] } };
}

const jsonl = (rows: Row[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

const BIG = "x".repeat(40_000); // 10,000 estimated tokens

function wastefulRows(model?: string): Row[] {
  const first = turn("m1", 0, [100, 0, 20_000], { model, reads: ["r1"] });
  return [
    first,
    first, // one request is written as several rows sharing its id: counted once
    result("r1", BIG),
    turn("m2", 1, [5, 20_100, 10_000], { model, reads: ["r2"] }),
    result("r2", [{ type: "text", text: BIG }]),
    turn("m3", 11, [5, 0, 40_000], { model }),
    turn("m4", 12, [5, 40_005, 0], { model }),
  ];
}

function tags(run: RunWaste): WasteTag[] {
  assert.equal(run.state, "measured");
  return run.state === "measured" ? run.tags : [];
}

const close = (actual: number | null | undefined, expected: number) =>
  assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test("W1-T15817: each named waste pattern is tagged with its tokens and cost", () => {
  const run = measureRunWaste("R", [jsonl(wastefulRows()) + "{torn"]);
  assert.equal(run.state === "measured" && run.turns, 4);
  const of = (pattern: string) => tags(run).filter((t) => t.pattern === pattern);

  // Sonnet 5.5: $2 input, $0.10 cache read, $4 cache write per million.
  const [preload] = of("preload");
  assert.equal(preload.tokens, 20_100);
  close(preload.costUsd, (100 * 2 + 20_000 * 4) / 1e6);

  const [gap, ...moreGaps] = of("cache-rewrite-after-gap");
  assert.equal(moreGaps.length, 0);
  assert.equal(gap.tokens, 30_105, "only what was already in context was written again");
  close(gap.costUsd, (30_105 * 4) / 1e6);

  const large = of("large-tool-result");
  assert.deepEqual(large.map((t) => t.tokens), [20_000, 10_000]);
  close(large[0].costUsd, (20_000 * 0.1) / 1e6);
  close(large[1].costUsd, (10_000 * 0.1) / 1e6);

  const [repeat, ...moreRepeats] = of("repeat-file-read");
  assert.equal(moreRepeats.length, 0, "the first read is not waste");
  assert.equal(repeat.tokens, 10_000);
  close(repeat.costUsd, (10_000 * 4) / 1e6);
});

test("an unpriced model is never costed at zero, and a row with no cache-read rate is marked an upper bound", () => {
  const unpriced = tags(measureRunWaste("R", [jsonl(wastefulRows("claude-unlisted-9"))]));
  assert.ok(unpriced.length > 0 && unpriced.every((t) => t.costUsd === null && t.tokens > 0));

  const opus = tags(measureRunWaste("R", [jsonl(wastefulRows("claude-opus-5-5"))]));
  const large = opus.find((t) => t.pattern === "large-tool-result");
  assert.equal(large?.upperBound, true);
  close(large?.costUsd, (20_000 * 4) / 1e6);
});

test("a one-hour cache outlives a ten minute gap, and a compaction ends what stays in context", () => {
  const rows = [
    turn("m1", 0, [5, 0, 20_000], { ttl: "1h", reads: ["r1"] }),
    result("r1", BIG),
    turn("m2", 11, [5, 20_000, 12_000], { reads: ["r2"] }),
    { type: "system", subtype: "compact_boundary" },
    result("r2", BIG),
    { ...turn("side", 12, [5, 0, 90_000]), isSidechain: true },
    turn("m3", 12, [5, 100, 100]),
  ];
  const found = tags(measureRunWaste("R", [jsonl(rows)]));
  assert.deepEqual(found.map((t) => t.pattern), ["preload"], "no spike, nothing carried past the compaction, no repeat across it");
});

test("W1-T15817: a run with no per-turn usage is unmeasured", (t) => {
  const noUsage = jsonl([
    { type: "assistant", timestamp: at(0), message: { id: "m1", model: "claude-sonnet-5-5", content: [] } },
    turn("synthetic", 1, [0, 0, 0]),
    { type: "result", usage: { input_tokens: 500 } },
  ]);
  assert.deepEqual(measureRunWaste("R", [noUsage]), { runId: "R", state: "unmeasured", reason: "transcript carries no per-turn usage" });
  assert.deepEqual(measureRunWaste("R", []), { runId: "R", state: "unmeasured", reason: "no transcript" });

  const store = tmp(t);
  mkdirSync(join(store, "-w-run-R-1"));
  writeFileSync(join(store, "-w-run-R-1", "s.jsonl"), noUsage);
  mkdirSync(join(store, "-w-run-R-2", "dir.jsonl"), { recursive: true }); // reading it fails
  const report = reportTokenWaste(
    [{ runId: "R-1", taskClass: "src" }, { runId: "R-2", taskClass: "src" }, { runId: "R-3", taskClass: "src" }],
    { transcriptsDir: store },
  );
  assert.deepEqual(report.runs.map((r) => r.state), ["unmeasured", "unmeasured", "unmeasured"]);
  assert.deepEqual(renderTokenWasteReport(report), [
    "  src: unmeasured, 3 run(s) (transcript carries no per-turn usage, transcript unreadable, no transcript)",
  ]);

  const capped = reportTokenWaste([{ runId: "R-1", taskClass: "src" }], { transcriptsDir: store, maxBytes: 1 });
  assert.match(renderTokenWasteReport(capped)[0], /unmeasured, 1 run\(s\) \(past the transcript byte cap\)/);
  const absent = reportTokenWaste([{ runId: "R-1", taskClass: "src" }], { transcriptsDir: join(store, "absent") });
  assert.match(renderTokenWasteReport(absent)[0], /unmeasured, 1 run\(s\) \(transcript store unreadable\)/);
});

test("W1-T15817: the waste digest reports per class and never acts", (t) => {
  const home = tmp(t);
  const priorHome = process.env.HOME;
  process.env.HOME = home; // the production default store, resolved from the real HOME rule
  t.after(() => {
    process.env.HOME = priorHome;
  });
  const transcript = (runId: string, rows: Row[]) => {
    const dir = join(home, ".claude", "projects", `-srv-worktrees-run-${runId}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "session.jsonl"), jsonl(rows));
  };
  transcript("W1-T1-100", wastefulRows());
  transcript("W1-T2-200", wastefulRows("claude-unlisted-9"));

  const state = join(tmp(t), "state");
  mkdirSync(state);
  const ledgerPath = join(state, "ledger.ndjson");
  const ts = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const start = (run_id: string, task_class: string) => ({ ts, step: "run.start", run_id, task_id: run_id, task_class });
  writeFileSync(ledgerPath, jsonl([start("W1-T1-100", "src"), start("W1-T2-200", "docs"), start("W1-T3-300", "plan-lint")]));

  const sent: string[] = [];
  const fire = () =>
    runDigestCadenceReport({
      ledgerPath,
      sinceIso: ts,
      deps: { channel: { send: (m) => sent.push(m) }, ledgerPath, runId: "DIGEST-1", taskId: "DIGEST" },
    });
  const { text } = fire();
  assert.equal(sent[0], text);
  assert.match(text, /token waste by task class, week since .*report only/);
  assert.match(text, / {2}src: 1 run\(s\) measured, 0 unmeasured — large-tool-result 2x ~30000 tok \$0\.0030; /);
  assert.match(text, /repeat-file-read 1x ~10000 tok \$0\.0400/);
  assert.match(text, / {2}docs: 1 run\(s\) measured, 0 unmeasured — large-tool-result 2x ~30000 tok 2 unpriced; /);
  assert.match(text, / {2}plan-lint: unmeasured, 1 run\(s\) \(no transcript\)/);

  // Never acts: past the fixture rows the ledger gains the send receipt only, and state/ the weekly marker.
  const steps = readFileSync(ledgerPath, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as Row).step);
  assert.deepEqual(steps.slice(3), ["notify.sent"]);
  assert.deepEqual(readdirSync(state).sort(), ["last-token-waste-report.json", "ledger.ndjson"]);

  assert.doesNotMatch(fire().text, /token waste/, "weekly: the next digest of the same week omits it");
});

function writeTranscript(store: string, project: string, sessionId: string, input: number): void {
  const dir = join(store, project);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${sessionId}.jsonl`), jsonl([turn("m1", 0, [input, 0, 0], { reads: ["r1"] })]));
}

test("the weekly token waste report enumerates a review run from its verdict row", (t) => {
  const home = tmp(t);
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = priorHome; });
  const store = join(home, ".claude", "projects");
  const first = "11111111-1111-4111-8111-111111111111";
  const second = "22222222-2222-4222-8222-222222222222";
  const project = "-tmp-rmd-review-aBc123-checkout";
  writeTranscript(store, project, first, 10);
  writeTranscript(store, project, second, 20);
  writeTranscript(store, project, "33333333-3333-4333-8333-333333333333", 400);
  const ledgerPath = join(tmp(t), "ledger.ndjson");
  const ts = new Date().toISOString();
  writeFileSync(ledgerPath, jsonl([{
    ts, step: "review.verdict_settled", run_id: "review-PR42-1797498194591", task_id: "W1-T1",
    lane: "review", samples: 3, session_ids: [first, null, second],
  }]));

  const { text } = runDigestCadenceReport({
    ledgerPath,
    sinceIso: ts,
    deps: { channel: { send: () => {} }, ledgerPath, runId: "DIGEST-1", taskId: "DIGEST" },
  });
  assert.match(text, / {2}review: 1 run\(s\) measured, 0 unmeasured .*preload 2x ~30 tok/);
});

test("a review transcript under its review-PR directory is measured", (t) => {
  const store = tmp(t);
  const runId = "review-PR42-1797498194591";
  writeTranscript(store, `-srv-worktrees-${runId}`, "session", 10);

  const report = reportTokenWaste([{ runId, taskClass: "review" }], { transcriptsDir: store });
  assert.equal(report.runs[0].state === "measured" && report.runs[0].turns, 1);
  assert.deepEqual(tags(report.runs[0]).map((tag) => tag.tokens), [10]);
});

test("a review directory matches only its own review run", (t) => {
  const store = tmp(t);
  const runId = "review-PR42-1797498194591";
  const otherRunId = "review-PR42-1797498194592";
  writeTranscript(store, `-srv-worktrees-${runId}`, "session", 10);
  writeTranscript(store, `-srv-worktrees-${otherRunId}`, "session", 20);
  writeTranscript(store, `-srv-worktrees-${runId}-checkout`, "session", 30);
  writeTranscript(store, `-srv-worktrees-run-${runId}`, "session", 40);

  const report = reportTokenWaste([
    { runId, taskClass: "review" },
    { runId: otherRunId, taskClass: "review" },
    { runId: "review-PR43-1797498194591", taskClass: "review" },
  ], { transcriptsDir: store });
  assert.deepEqual(tags(report.runs[0]).map((tag) => tag.tokens), [10]);
  assert.deepEqual(tags(report.runs[1]).map((tag) => tag.tokens), [20]);
  assert.deepEqual(report.runs[2], { runId: "review-PR43-1797498194591", state: "unmeasured", reason: "no transcript" });
});

test("a fix round records the worktree directory it ran in on its fix.done row", async (t) => {
  const round = await runRound(t, [({ writeSource }) => writeSource("stored", 1)]);
  const done = round.rows.filter((row) => row.step === "fix.done");
  assert.equal(done.length, 1);
  assert.equal(done[0]!.worktree_path, round.repo.dir, "the directory the worker spawned in");

  // The sweep's plan-scoped round writes its own fix.done, from the checkout its adapter materialized.
  const root = tmp(t);
  const logged: Array<{ step: string; extra?: Row }> = [];
  const head = "a".repeat(40);
  const headRef = "ci-friction-garden-1791084979333"; // a machine plan lane, so the round is dispatched
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", config: { root } as Config, repoRoot: process.cwd(),
    ledgerPath: join(root, "ledger.ndjson"), runId: "DAEMON-1", plan: { tasks: [] } as never, policy: DEFAULT_SWEEP_POLICY,
    log: (step: string, extra?: Row) => { logged.push({ step, extra }); },
    dispatchFixPreflightStandDownImpl: async () => undefined,
    ghJsonImpl: () => ({ head: { ref: headRef, sha: head }, user: { login: "remudero-fleet[bot]" }, title: "t", body: "" }),
    fetchPrDiffFilesImpl: async () => ["plan/tasks.d/W1-T1-fixture.yaml"],
    fixBranchClaimKeyImpl: () => "token-waste-plan-round",
    materializePlanRoundWorktreeImpl: () => ({ worktreePath: join(root, "plan-round-tree") }),
    restRollupForImpl: async () => [], fetchCiFailuresImpl: () => [],
    runPlanScopedFixRoundImpl: async (input: { deps: { log: (step: string, extra?: Row) => void } }) => {
      input.deps.log("fix.dispatch", { round_id: "p1" });
      input.deps.log("fix.done", { round_id: "p1" });
      return { outcome: "pushed" };
    },
    worktreeRemoveImpl: () => {},
  });
  const pr = { prNumber: 9, prUrl: "https://github.com/acme/remudero/pull/9", headSha: head, headRefName: headRef } as OpenPrView;
  const outcome = await withLiveWritesAllowed(() => effects.dispatchPlanGateRound!(pr));
  assert.equal(outcome.outcome, "pushed", outcome.reason);
  assert.deepEqual(logged.filter((row) => row.step.startsWith("fix.")), [
    { step: "fix.dispatch", extra: { round_id: "p1" } },
    { step: "fix.done", extra: { round_id: "p1", worktree_path: join(root, "plan-round-tree") } },
  ]);
});

/** The weekly section over `rows`, stamped now, reading the store a temporary HOME holds. */
function weeklyText(t: TestContext, projects: Record<string, number>, rows: Row[]): string {
  const home = tmp(t);
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => { process.env.HOME = priorHome; });
  for (const [project, input] of Object.entries(projects)) writeTranscript(join(home, ".claude", "projects"), project, "session", input);
  const ledgerPath = join(tmp(t), "ledger.ndjson");
  const ts = new Date().toISOString();
  writeFileSync(ledgerPath, jsonl(rows.map((row) => ({ ts, ...row }))));
  return runDigestCadenceReport({
    ledgerPath,
    sinceIso: ts,
    deps: { channel: { send: () => {} }, ledgerPath, runId: "DIGEST-1", taskId: "DIGEST" },
  }).text;
}

test("a fix round is measured from the directory it recorded", (t) => {
  const done = (run_id: string, round_id: string, dir: string) =>
    ({ step: "fix.done", run_id, round_id, worktree_path: `/srv/worktrees/${dir}` });
  const text = weeklyText(t, {
    "-srv-worktrees-sweep-W1-T1-100": 10,
    "-srv-worktrees-run-DAEMON-1": 400, // named by the round's run id, not by any directory it recorded
    "-srv-worktrees-run-W1-T2-200": 20,
  }, [
    done("DAEMON-1", "r1", "sweep-W1-T1-100"),
    done("DAEMON-1", "r2", "sweep-W1-T1-100"), // a second strike in one directory is not a second read of it
    { step: "run.start", run_id: "W1-T2-200", task_id: "W1-T2", task_class: "src" },
    done("W1-T2-200", "r3", "run-W1-T2-200"), // a round in its build run's own directory is that run's spend
  ]);
  assert.match(text, / {2}fix: 1 run\(s\) measured, 0 unmeasured .*preload 1x ~10 tok/);
  assert.match(text, / {2}src: 1 run\(s\) measured, 0 unmeasured .*preload 1x ~20 tok/);
});

test("a fix round with no recorded directory is not matched by its run id", (t) => {
  const text = weeklyText(t, { "-srv-worktrees-run-W1-T3-300": 30 }, [
    { step: "fix.done", run_id: "W1-T3-300", round_id: "r1" },
    { step: "fix.done", run_id: "W1-T3-300", worktree_path: "" }, // an empty path records nothing either
  ]);
  assert.match(text, / {2}fix: unmeasured, 2 run\(s\) \(no recorded worktree directory\)/);
  assert.doesNotMatch(text, /preload/);
});

/** The preload tokens measured for each of `runIds`, one transcript per project; `undefined` when unmeasured. */
function preloads(t: TestContext, projects: Record<string, number>, runIds: string[]): Array<number[] | undefined> {
  const store = tmp(t);
  for (const [project, input] of Object.entries(projects)) writeTranscript(store, project, "session", input);
  const report = reportTokenWaste(runIds.map((runId) => ({ runId, taskClass: "src" })), { transcriptsDir: store });
  return report.runs.map((run) => (run.state === "measured" ? run.tags.map((tag) => tag.tokens).sort((a, b) => a - b) : undefined));
}

test("a source-view transcript is attributed to its run id", (t) => {
  const projects = { "-srv-worktrees-run-W1-T1-1797498194591-source": 10 };
  assert.deepEqual(preloads(t, projects, ["W1-T1-1797498194591"]), [[10]]);
});

test("a numbered run worktree is attributed to its run id", (t) => {
  const run = "DRAFT-1797498194591";
  const projects = {
    [`-srv-worktrees-run-${run}-2`]: 10,
    [`-srv-worktrees-run-${run}-9999`]: 20,
    [`-srv-worktrees-run-${run}-1`]: 400, // the numbering starts at 2
    [`-srv-worktrees-run-${run}-10000`]: 500, // and stops below 10000
  };
  assert.deepEqual(preloads(t, projects, [run]), [[10, 20]]);

  const text = weeklyText(t, { [`-srv-worktrees-run-${run}-2`]: 30 }, [
    { step: "run.start", run_id: run, task_id: "W1-T1", task_class: "src" },
    { step: "fix.done", run_id: run, round_id: "r1", worktree_path: `/srv/worktrees/run-${run}-2` },
  ]);
  assert.match(text, / {2}src: 1 run\(s\) measured, 0 unmeasured .*preload 1x ~30 tok/);
  assert.doesNotMatch(text, / {2}fix:/, "a round in its run's numbered directory is not counted twice");
});

test("a run id that prefixes another never claims its directory", (t) => {
  const projects = {
    "-srv-worktrees-run-DRAFT-1-2": 10, // the exact directory of the longer run, and a numbered form of the shorter
    "-srv-worktrees-run-DRAFT-1-source": 20,
    "-srv-worktrees-run-DRAFT-1-3": 30,
    "-srv-worktrees-run-DRAFT-1-1797498194591": 40, // a run id outside the listed set, not a number
  };
  assert.deepEqual(preloads(t, projects, ["DRAFT-1", "DRAFT-1-2", "DRAFT-1-source"]), [[30], [10], [20]]);
});

test("a plain run directory still measures exactly as before", (t) => {
  const projects = { "-srv-worktrees-run-W1-T1-1797498194591": 10, "-srv-worktrees-run-W1-T2-1797498194591": 20 };
  assert.deepEqual(preloads(t, projects, ["W1-T1-1797498194591", "W1-T2-1797498194591", "W1-T3-1797498194591"]),
    [[10], [20], undefined]);
});

const unattributedLine = (unattributed: number, ledgered: number) =>
  `  unattributed: ${unattributed} of ${ledgered} ledgered session(s) matched no transcript directory (spend unknown, not zero)`;

test("an unattributed session is counted in the weekly digest", (t) => {
  const text = weeklyText(t, { "-srv-worktrees-run-W1-T1-100": 10 }, [
    { step: "run.start", run_id: "W1-T1-100", task_id: "W1-T1", task_class: "src" },
    { step: "implement.done", run_id: "W1-T1-100", session_id: "session" }, // its transcript is session.jsonl
    { step: "triage.synthesized", run_id: "TRIAGE-1", session_id: "lost" }, // a lane with no run.start
    { step: "triage.filed", run_id: "TRIAGE-1", session_id: "lost" }, // one session, counted once
    { step: "recon.done", run_id: "W1-T1-100", session_id: "" }, // no session was opened
    { step: "fleet.pause", run_id: "FLEET-1", task_id: "FLEET", session_id: "host-42" }, // a pause owner, not a worker
  ]);
  assert.match(text, / {2}src: 1 run\(s\) measured, 0 unmeasured /);
  assert.ok(text.split("\n").includes(unattributedLine(1, 2)), text);
});

test("an unattributed session is never omitted from the report", (t) => {
  // No run of the week is listed at all: the section still renders, with the count.
  const text = weeklyText(t, {}, [
    { step: "triage.synthesized", session_id: "no-run-id" },
    { step: "review.reviewer", run_id: "review-PR1-1", session_ids: ["listed-only", null] },
  ]);
  assert.match(text, /token waste by task class, week since /);
  assert.ok(text.split("\n").includes(unattributedLine(2, 2)), text);

  const store = tmp(t);
  writeTranscript(store, "-tmp-rmd-review-aBc123-checkout", "twice", 10);
  writeTranscript(store, "-tmp-rmd-review-dEf456-checkout", "twice", 10);
  writeTranscript(store, "-srv-worktrees-run-R-1", "capped", 10);
  const runs = [
    { runId: "review-PR1-2", taskClass: "review", reviewSessionIds: ["twice"] }, // ambiguous snapshot
    { runId: "R-1", taskClass: "src" },
  ];
  const ledgeredSessionIds = new Set(["twice", "capped"]);
  const capped = reportTokenWaste(runs, { transcriptsDir: store, maxBytes: 1, ledgeredSessionIds });
  assert.deepEqual(capped.sessions, { ledgered: 2, unattributed: 1 }, "a matched run past the cap is unmeasured only");
  const absent = reportTokenWaste(runs, { transcriptsDir: join(store, "absent"), ledgeredSessionIds });
  assert.deepEqual(absent.sessions, { ledgered: 2, unattributed: 2 });
});

test("each existing unmeasured reason still renders verbatim", (t) => {
  const store = tmp(t);
  mkdirSync(join(store, "-w-run-R-1"));
  writeFileSync(join(store, "-w-run-R-1", "empty.jsonl"), jsonl([result("r1", "text")]));
  mkdirSync(join(store, "-w-run-R-2", "dir.jsonl"), { recursive: true }); // reading it fails
  writeTranscript(store, "-w-run-R-4", "big", 10);
  const ledgeredSessionIds = new Set(["lost"]);
  const render = (runs: Parameters<typeof reportTokenWaste>[0], opts: { transcriptsDir?: string; maxBytes?: number } = {}) =>
    renderTokenWasteReport(reportTokenWaste(runs, { transcriptsDir: store, ledgeredSessionIds, ...opts }));
  const src = (runId: string) => ({ runId, taskClass: "src" });
  const line = (reason: string) => [`  src: unmeasured, 1 run(s) (${reason})`, unattributedLine(1, 1)];

  assert.deepEqual(render([src("R-1")]), line("transcript carries no per-turn usage"));
  assert.deepEqual(render([src("R-2")]), line("transcript unreadable"));
  assert.deepEqual(render([src("R-3")]), line("no transcript"));
  assert.deepEqual(render([src("R-4")], { maxBytes: 1 }), line("past the transcript byte cap"));
  assert.deepEqual(render([src("R-1")], { transcriptsDir: join(store, "absent") }), line("transcript store unreadable"));
  assert.deepEqual(render([{ ...src("R-5"), worktreeDir: null }]), line("no recorded worktree directory"));
});

// W1-T16518: the transcript byte budget. Each transcript is one jsonl of a known size.
function budgetStore(t: TestContext, sizes: Record<string, number>): { store: string; bytes: Record<string, number> } {
  const store = tmp(t);
  const bytes: Record<string, number> = {};
  for (const [runId, input] of Object.entries(sizes)) {
    writeTranscript(store, `-w-run-${runId}`, "s", input);
    bytes[runId] = readFileSync(join(store, `-w-run-${runId}`, "s.jsonl")).length;
  }
  return { store, bytes };
}

test("W1-T16518 criterion 1: the weekly token-waste text states the transcript bytes read against the cap", (t) => {
  const { store, bytes } = budgetStore(t, { "R-1": 1, "R-2": 2 });
  const runs = [{ runId: "R-1", taskClass: "src" }, { runId: "R-2", taskClass: "src" }];
  const mib = 1024 * 1024;
  const report = reportTokenWaste(runs, { transcriptsDir: store });
  assert.deepEqual(report.budget, { maxBytes: 256 * mib, bytesRead: bytes["R-1"] + bytes["R-2"], bytesPastCap: 0, runsPastCap: 0 });
  assert.equal(renderTranscriptBudgetLine(report), "transcript bytes read 0.0 MiB of the 256 MiB cap; no run past it.");

  const past = reportTokenWaste(runs, { transcriptsDir: store, maxBytes: bytes["R-1"] });
  assert.deepEqual(past.budget, { maxBytes: bytes["R-1"], bytesRead: bytes["R-1"], bytesPastCap: bytes["R-2"], runsPastCap: 1 });
  assert.match(renderTranscriptBudgetLine(past), /^transcript bytes read 0\.0 MiB of the 0\.0 MiB cap; 1 run\(s\) \(0\.0 MiB\) past it, unmeasured\.$/);

  const big = { maxBytes: 256 * mib, bytesRead: Math.round(37.2 * mib), bytesPastCap: Math.round(9.1 * mib), runsPastCap: 2 };
  assert.equal(
    renderTranscriptBudgetLine({ ...past, budget: big }),
    "transcript bytes read 37.2 MiB of the 256 MiB cap; 2 run(s) (9.1 MiB) past it, unmeasured.",
  );

  // The weekly digest carries the line after INCOMPLETE and before the class lines.
  const home = tmp(t);
  const priorHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = priorHome;
  });
  writeTranscript(join(home, ".claude", "projects"), "-srv-worktrees-run-W1-T1-100", "session", 5);
  const state = join(tmp(t), "state");
  mkdirSync(state);
  const ledgerPath = join(state, "ledger.ndjson");
  const ts = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  writeFileSync(ledgerPath, jsonl([{ ts, step: "run.start", run_id: "W1-T1-100", task_id: "W1-T1-100", task_class: "src" }]));
  const { text } = runDigestCadenceReport({
    ledgerPath,
    sinceIso: ts,
    deps: { channel: { send: () => undefined }, ledgerPath, runId: "DIGEST-1", taskId: "DIGEST" },
  });
  const lines = text.split("\n");
  const budgetAt = lines.findIndex((l) => /^transcript bytes read 0\.0 MiB of the 256 MiB cap; no run past it\.$/.test(l));
  assert.ok(budgetAt > 0, text);
  assert.match(lines[budgetAt - 1], /^token waste by task class/);
  assert.match(lines[budgetAt + 1], /^ {2}src: 1 run\(s\) measured/);
});

test("W1-T16518 criterion 2: a run past the remaining transcript budget is unmeasured while a later run that fits is measured", (t) => {
  const { store, bytes } = budgetStore(t, { "R-1": 1, "R-2": 100, "R-3": 2 });
  assert.ok(bytes["R-1"] + bytes["R-2"] > bytes["R-1"] + bytes["R-3"]);
  const maxBytes = bytes["R-1"] + bytes["R-3"];
  const report = reportTokenWaste(
    [{ runId: "R-1", taskClass: "src" }, { runId: "R-2", taskClass: "src" }, { runId: "R-3", taskClass: "src" }],
    { transcriptsDir: store, maxBytes },
  );
  assert.deepEqual(report.runs.map((r) => r.state), ["measured", "unmeasured", "measured"]);
  assert.deepEqual(report.budget, { maxBytes, bytesRead: maxBytes, bytesPastCap: bytes["R-2"], runsPastCap: 1 });
});

test("W1-T16518 criterion 3: the transcript byte cap partitions runs exactly as before", (t) => {
  const { store, bytes } = budgetStore(t, { "R-1": 1, "R-2": 100, "R-3": 2 });
  const runs = [{ runId: "R-1", taskClass: "src" }, { runId: "R-2", taskClass: "docs" }, { runId: "R-3", taskClass: "src" }, { runId: "R-4", taskClass: "docs" }];
  const report = reportTokenWaste(runs, { transcriptsDir: store, maxBytes: bytes["R-1"] + bytes["R-3"] });
  assert.deepEqual(report.runs.map((r) => [r.runId, r.state]), [["R-1", "measured"], ["R-2", "unmeasured"], ["R-3", "measured"], ["R-4", "unmeasured"]]);
  assert.deepEqual(report.classes.map((c) => [c.taskClass, c.measuredRuns, c.unmeasuredRuns, c.unmeasuredReasons]), [
    ["docs", 0, 2, ["past the transcript byte cap", "no transcript"]],
    ["src", 2, 0, []],
  ]);
  assert.equal(report.budget.runsPastCap, 1, "a run with no transcript adds nothing to the budget");
  const absent = reportTokenWaste(runs, { transcriptsDir: join(store, "absent") });
  assert.deepEqual(absent.budget, { maxBytes: 256 * 1024 * 1024, bytesRead: 0, bytesPastCap: 0, runsPastCap: 0 });
});

test("W1-T16518 criterion 4: the per-class waste lines are byte-identical to the pre-budget render", (t) => {
  const { store } = budgetStore(t, { "R-1": 1 });
  const report = reportTokenWaste([{ runId: "R-1", taskClass: "src" }, { runId: "R-2", taskClass: "docs" }], { transcriptsDir: store });
  const { budget: _budget, ...preBudget } = report;
  assert.deepEqual(renderTokenWasteReport(report), renderTokenWasteReport(preBudget as typeof report));
  assert.deepEqual(renderTokenWasteReport(report), [
    "  docs: unmeasured, 1 run(s) (no transcript)",
    "  src: 1 run(s) measured, 0 unmeasured — large-tool-result none found; cache-rewrite-after-gap none found; preload 1x ~1 tok $0.0000; repeat-file-read none found",
  ]);
});
