import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { CODE_MAP_ARM, prepareCodeMapLine } from "#src/lib/code-map.js";
import { runDigestCadenceReport } from "#src/lib/digest.js";
import { armTrialPath, CODE_MAP_TRIAL, compareTrial, decideTrial, foldTrialRows, measureOrientation, readArmTrial, reportTrial, writeArmTrial,
  type TrialBuild, type TrialState } from "#src/lib/orientation-cost.js";
import { taskArmWithheld } from "#src/lib/task-arm.js";
import { reportTokenWaste, workerCodexHome, workerTranscriptsDir } from "#src/lib/token-waste.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const jsonl = (rows: readonly Row[]): string => `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
const CWD = "/w/run-1";

/** One Claude request with its tool calls, and what each call answered. */
function claude(id: string, tokens: [number, number, number], calls: ReadonlyArray<[name: string, input: Row, answer?: unknown]> = [], extra: Row = {}): Row[] {
  const [input, read, written] = tokens;
  const request: Row = { type: "assistant", timestamp: `2027-01-02T00:00:0${id}.000Z`, cwd: CWD, ...extra, message: { id: `m${id}`, model: "claude-sonnet-5-6",
    usage: { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: written },
    content: calls.map(([name, given], n) => ({ type: "tool_use", id: `${id}-${n}`, name, input: given })) } };
  return [request, ...calls.map(([, , answer], n): Row => ({ type: "user", cwd: CWD, message: { content: [{ type: "tool_result", tool_use_id: `${id}-${n}`, content: answer ?? "text" }] } }))];
}

const claudeRun = (): Row[] => [
  ...claude("1", [10, 0, 90], [["Read", { file_path: "/w/run-1/src/a.ts" }], ["Grep", { pattern: "x" }, "No matches found"], ["Grep", { pattern: "y" }, "src/a.ts"]]),
  ...claude("2", [5, 100, 95], [["Bash", { command: "cd src && sed -n '1,5p' a.ts; cat 'b c.ts' > /tmp/out" }], ["Bash", { command: "rg 'no; such' src | head -5" }, "(Bash completed with no output)"]]),
  // The request that asks for the edit was spent before it.
  ...claude("3", [0, 300, 0], [["Edit", { file_path: "/w/run-1/src/a.ts" }]]),
  ...claude("4", [0, 400, 0], [["Read", { file_path: "src/d.ts" }], ["Glob", { pattern: "*.zz" }, [{ type: "text", text: "No files found" }]]]),
  ...claude("5", [9_999, 0, 0], [["Read", { file_path: "/w/run-1/src/side.ts" }]], { isSidechain: true }),
];

const item = (payload: Row): Row => ({ timestamp: "2027-01-02T00:01:00.000Z", type: "response_item", payload });
const spent = (input: number | undefined): Row => ({ timestamp: "2027-01-02T00:01:00.000Z", type: "event_msg",
  payload: { type: "token_count", info: input === undefined ? null : { total_token_usage: { input_tokens: input, cached_input_tokens: input - 1 } } } });
const exec = (id: string, cmd: string, output: string): Row[] => [
  item({ type: "function_call", name: "exec_command", call_id: id, arguments: JSON.stringify({ cmd }) }),
  item({ type: "function_call_output", call_id: id, output }),
];

const codexRun = (): Row[] => [
  { timestamp: "2027-01-02T00:01:00.000Z", type: "session_meta", payload: { id: "thread-1", cwd: CWD } },
  spent(undefined), // no figure yet, only rate limits
  ...exec("c1", "cat src/a.ts src/b.ts", "Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\ntext"),
  ...exec("c2", "rg nothing src", "Wall time: 0.1 seconds\nProcess exited with code 1\nOutput:\n"),
  spent(1_000), spent(1_000),
  item({ type: "local_shell_call", call_id: "c3", action: { command: ["bash", "-lc", "cat src/a.ts"], working_directory: CWD } }),
  item({ type: "function_call", name: "shell", call_id: "c4", arguments: JSON.stringify({ command: ["bash", "-lc", "git grep -n gone"] }) }),
  item({ type: "function_call_output", call_id: "c4", output: JSON.stringify({ output: "", metadata: { exit_code: 1 } }) }),
  item({ type: "function_call", name: "shell", call_id: "c5", arguments: "{torn" }),
  item({ type: "custom_tool_call", name: "apply_patch", call_id: "c6", input: "*** Begin Patch" }),
  ...exec("c7", "tail -n 20 src/late.ts", "Output:\ntext"),
  spent(2_500),
  ...exec("c8", "find . -name gone", ""),
  spent(4_000),
];

test("W1-T19588 criterion 1: a Claude run and a Codex run report what they spent before the first edit", () => {
  assert.deepEqual(measureOrientation([jsonl(claudeRun())]), { state: "measured", edited: true,
    beforeEdit: { inputTokens: 600, filesOpened: 2, filesReopened: 1, emptySearches: 2 },
    total: { inputTokens: 1_000, filesOpened: 3, filesReopened: 1, emptySearches: 3 } });
  assert.deepEqual(measureOrientation([jsonl(codexRun())]), { state: "measured", edited: true,
    beforeEdit: { inputTokens: 2_500, filesOpened: 2, filesReopened: 1, emptySearches: 2 },
    total: { inputTokens: 4_000, filesOpened: 3, filesReopened: 1, emptySearches: 3 } });

  // The recon ran on Claude and the build on Codex: the sessions add up in the order they began.
  const recon = jsonl(claude("1", [50, 0, 0], [["Read", { file_path: "/w/run-1/src/a.ts" }]]));
  const both = measureOrientation([jsonl(codexRun()), recon]);
  assert.deepEqual(both.state === "measured" && both.beforeEdit, { inputTokens: 2_550, filesOpened: 2, filesReopened: 2, emptySearches: 2 });

  for (const command of ["sed -i 's/a/b/' src/a.ts", "cat > src/new.ts <<'EOF'\ncat src/never-run.ts\nEOF", "git apply fix.patch"]) {
    const run = measureOrientation([jsonl(claude("1", [1, 0, 0], [["Bash", { command }]]))]);
    assert.ok(run.state === "measured" && run.edited && run.total.filesOpened === 0, command);
  }
  const reading = measureOrientation([jsonl(claude("1", [1, 0, 0], [["Bash", { command: "rg 'a => b' src 2>/dev/null; rg \"x > y\" src" }]]))]);
  assert.ok(reading.state === "measured" && !reading.edited, "a search for an arrow is not an edit");
});

const LN = Math.log;
/** Builds alternating between the sides, with a fixed spread around each side's mean. */
function builds(n: number, side: (offered: boolean, i: number) => Partial<TrialBuild>): TrialBuild[] {
  return Array.from({ length: n }, (_, i) => {
    const offered = i % 2 === 0;
    return { task: `T${i}`, run: `T${i}-1`, at: new Date(Date.parse(CODE_MAP_TRIAL.from) + i * 1_000).toISOString(), offered, provider: "claude",
      firstReview: "pass", ...side(offered, i) } as TrialBuild;
  });
}
const around = (tokens: number, i: number): number => tokens * Math.exp((Math.floor(i / 2) % 2 === 0 ? 1 : -1));
const fewer = (offered: boolean, i: number): Partial<TrialBuild> => ({ tokens: around(offered ? 70_000 : 100_000, i) });

test("W1-T19588 criterion 2: the weekly report compares both sides per provider with an interval", (t) => {
  // Codex builds read ten times as much and land more often on one side: the sides are compared inside each provider.
  const mixed = [...builds(400, fewer), ...builds(300, (offered, i) => ({ task: `C${i}`, provider: "codex", offered: i % 3 !== 0, tokens: around(i % 3 !== 0 ? 700_000 : 1_000_000, i) }))];
  const seen = compareTrial(mixed, CODE_MAP_TRIAL);
  assert.deepEqual(seen.providers.map((p) => [p.provider, p.offered, p.withheld]), [["claude", 200, 200], ["codex", 200, 100]]);
  for (const p of seen.providers) assert.ok(Math.abs(p.tokens!.value - LN(0.7)) < 0.02 && p.tokens!.low < p.tokens!.value && p.tokens!.value < p.tokens!.high, p.provider);
  const claudeOnly = seen.providers[0]!.tokens!;
  assert.ok(Math.abs(claudeOnly.high - claudeOnly.value - 1.96 * Math.sqrt(2 * (200 / 199) / 200)) < 1e-9, "the interval is that of two means");
  assert.ok(seen.tokens!.high - seen.tokens!.low < claudeOnly.high - claudeOnly.low, "both providers together say more than one");
  assert.ok(Math.abs(seen.buildsNeeded! - 4 * 7.85 / LN(0.8) ** 2) < 20, "a spread of 1 asks for about 630 builds");

  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-04T06:00:00.000Z") });
  const f = weekly(t);
  const ran = (task: string, arm: string, extra: Row): Row[] => {
    const own = { run_id: `${task}-1`, task_id: task };
    return [
      { ts: "2027-01-02T00:00:00.000Z", step: "run.start", ...own, task_class: "implement" },
      { ts: "2027-01-02T00:00:01.000Z", step: "code_map.staged", ...own, arm, arm_unit: "task", arm_epoch: CODE_MAP_ARM.epoch },
      { ts: "2027-01-02T00:00:02.000Z", step: "implement.done", ...own, ...extra },
    ];
  };
  f.transcript("run-W1-T1-1", "session-1", claudeRun());
  f.rollout("thread-1", codexRun());
  const rows = [
    ...ran("W1-T1", "offered", { session_id: "session-1", provider: "claude", tokens: { input: 1, cacheRead: 2, cacheCreation: 3 } }),
    ...ran("W1-T2", "withheld", { session_id: "thread-1", provider: "codex", tokens: { input: 40, cacheRead: 30, cacheCreation: 0 }, token_usage_state: "observed" }),
    { ts: "2027-01-02T01:00:00.000Z", step: "implement.scope_needed", run_id: "W1-T2-1", task_id: "W1-T2" },
    { ts: "2027-01-02T01:00:01.000Z", step: "review.posted", run_id: "REVIEW-1", task_id: "W1-T1", state: "failure" },
    { ts: "2027-01-02T01:00:02.000Z", step: "review.posted", run_id: "REVIEW-2", task_id: "W1-T1", state: "success" },
    // A fix round's row and a second build of the task say nothing about its first build.
    { ts: "2027-01-02T01:00:03.000Z", step: "code_map.staged", run_id: "SWEEP-1", task_id: "W1-T3", map_lane: "fix", arm: "offered", arm_unit: "task", arm_epoch: CODE_MAP_ARM.epoch },
    { ts: "2027-01-02T01:00:04.000Z", step: "implement.done", run_id: "W1-T1-2", task_id: "W1-T1", provider: "claude", tokens: { input: 9_999 } },
  ];
  const said = f.digest(rows);
  assert.match(said, /the code map trial: 2 of 2500 first builds since 2026-12-28\. These figures are not yet a result:/);
  assert.match(said, /input tokens, claude: too few to compare, 1 build\(s\) with and 0 without/);
  assert.match(said, /stopped for missing scope: 0\.0% of 1 with the code map, 100\.0% of 1 without/);
  assert.match(said, /first review passed: 0\.0% of 1 with the code map, none without/);
  assert.match(said, /before the first edit, claude with the code map: median 600 input tokens, 2 files opened, 1 opened again, 2 searches that found nothing, over 1 build/);
  assert.match(said, /before the first edit, codex without the code map: median 2500 input tokens, 2 files opened, 1 opened again, 2 searches that found nothing, over 1 build/);
  const kept = f.trial();
  assert.deepEqual(kept.builds.map((b) => [b.task, b.tokens]), [["W1-T1", 6], ["W1-T2", 40]], "Codex counts cached input inside its input");

  // The next week adds to what is there and counts no row twice.
  t.mock.timers.setTime(Date.parse("2027-01-12T06:00:00.000Z"));
  const next = f.digest([...rows, ...ran("W1-T4", "offered", { provider: "claude", tokens: { input: 5 } }).map((row) => ({ ...row, ts: "2027-01-04T18:00:00.000Z" }))]);
  assert.match(next, /the code map trial: 3 of 2500 first builds/, "a build between the two weeks is not lost");
  assert.deepEqual(f.trial().builds.map((b) => b.tokens), [6, 40, 5]);
});

test("W1-T19588 criterion 3: the verdict of keep or remove is written once and the next build follows it", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-08T06:00:00.000Z") });
  const f = weekly(t);
  const state = (own: TrialBuild[]): TrialState => ({ version: 1, epoch: CODE_MAP_ARM.epoch, readThrough: "2027-01-07T00:00:00.000Z", builds: own });
  const early = reportTrial(state(builds(2_499, fewer)), CODE_MAP_TRIAL, new Date());
  assert.equal(early.written, undefined, "one build short of the count there is no verdict, whatever the figures say");

  writeArmTrial(f.dir, "code-map", state(builds(2_500, fewer)));
  assert.match(f.digest([]), /the code map: VERDICT keep after 2500 first builds; the next build follows it/);
  const again = f.digest(undefined);
  assert.match(again, /the code map: kept on 2027-01-08; first builds of the last 28 days/);
  const verdicts = f.rows().filter((row) => row.step === "code_map.verdict");
  assert.equal(verdicts.length, 1, "a second report writes no second verdict");
  assert.equal(verdicts[0]!.verdict, "keep");
  assert.match(String(verdicts[0]!.reason), /^input tokens -30% \(95% -3\d% to -2\d%\); scope stops \+?0\.0 points/);

  const drawn = async (id: string): Promise<Row> => {
    const rows: Row[] = [];
    const line = await prepareCodeMapLine({ id }, { stateDir: f.dir, worktreePath: join(f.dir, "none"), repo: "o/r" }, (step, fields) => void rows.push({ step, ...fields }));
    return { ...rows[0], line };
  };
  const ids = Array.from({ length: 200 }, (_, i) => `W1-T${i}`);
  const at = (share: number): string[] => ids.filter((taskId) => taskArmWithheld({ taskId, ...CODE_MAP_ARM, share }));
  const [tenth, half] = [at(0.1), at(0.5)];
  assert.ok(tenth.length > 0 && tenth.length < half.length && tenth.every((id) => half.includes(id)));
  const freed = half.find((id) => !tenth.includes(id))!;
  assert.deepEqual(await drawn(freed).then((r) => [r.arm, r.arm_share, r.trial_verdict]), ["offered", 0.1, "keep"], "a task that worked without the map gets it now");
  assert.equal((await drawn(tenth[0]!)).arm, "withheld", "a tenth goes on without it");

  // Nothing was shown to help, so nobody gets the map.
  writeArmTrial(f.dir, "code-map", state(builds(2_500, (_, i) => ({ tokens: around(100_000, i) }))));
  assert.match(f.digest(undefined), /the code map: VERDICT remove after 2500 first builds/);
  assert.deepEqual(await drawn(ids.find((id) => !half.includes(id))!).then((r) => [r.arm, r.arm_share, r.trial_verdict, r.line]), ["withheld", 1, "remove", ""]);
  assert.match(f.digest(undefined), /the code map: REMOVED on 2027-01-08, no task gets it: input tokens /);

  // Fewer tokens don't buy worse work, and a clear fall in scope stops is enough on its own.
  const decided = (side: (offered: boolean, i: number) => Partial<TrialBuild>): string => decideTrial(compareTrial(builds(2_500, side), CODE_MAP_TRIAL), CODE_MAP_TRIAL).verdict;
  assert.equal(decided((offered, i) => ({ ...fewer(offered, i), firstReview: i % 20 < (offered ? 6 : 2) ? "fail" : "pass" })), "remove");
  assert.equal(decided((offered, i) => ({ tokens: around(100_000, i), ...(i % 100 < (offered ? 4 : 20) ? { scopeStop: true as const } : {}) })), "keep");
  assert.equal(decided((offered, i) => ({ tokens: around(offered ? 95_000 : 100_000, i) / (i % 2 === 0 ? 1 : 1) })), "remove", "a fall under a tenth is not worth keeping");

  // The days run out with too little to go on.
  const short = reportTrial(state(builds(3, fewer)), CODE_MAP_TRIAL, new Date(Date.parse(CODE_MAP_TRIAL.from) + 28 * 86_400_000));
  assert.deepEqual([short.written?.verdict, short.written?.builds], ["remove", 3]);
  assert.match(short.written!.reason, /input tokens not comparable/);
});

test("W1-T19588 criterion 4: a run whose transcript can't be read is unmeasured", async (t) => {
  assert.deepEqual(measureOrientation([]), { state: "unmeasured", reason: "no transcript" });
  assert.deepEqual(measureOrientation([jsonl(claudeRun()), "{torn\n[1]\n"]), { state: "unmeasured", reason: "transcript carries no token usage" });
  assert.equal(measureOrientation([jsonl(codexRun().filter((row) => row.type !== "event_msg"))]).state, "unmeasured");

  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2027-01-04T06:00:00.000Z") });
  const f = weekly(t);
  const run = (task: string, extra: Row | undefined): Row[] => {
    const own = { run_id: `${task}-1`, task_id: task };
    return [{ ts: "2027-01-02T00:00:00.000Z", step: "run.start", ...own }, { ts: "2027-01-02T00:00:01.000Z", step: "code_map.unavailable", ...own, arm: "offered", arm_unit: "task", arm_epoch: CODE_MAP_ARM.epoch },
      ...(extra === undefined ? [] : [{ ts: "2027-01-02T00:00:02.000Z", step: "implement.done", ...own, ...extra }])];
  };
  f.transcript("run-W1-T1-1", "session-of-the-recon", claudeRun());
  const said = f.digest([
    ...run("W1-T1", { session_id: "gone", provider: "codex", tokens: { input: 7 } }), // only its recon is there
    ...run("W1-T2", { session_id: "s2", provider: "claude", tokens: { input: 0 }, token_usage_state: "unavailable" }),
    ...run("W1-T3", undefined),
    ...run("W1-T5", { session_id: "s5", usage_refused: true, provider: "claude", tokens: { input: 0 } }),
  ]);
  assert.match(said, /unmeasured, on neither side: 1 token usage not reported, 2 no build result/);
  assert.match(said, /before the first edit, codex with the code map: unmeasured; 1 unmeasured \(a build session has no transcript\)/);
  assert.match(said, /before the first edit, claude with the code map: unmeasured; 1 unmeasured \(a build session has no transcript\)/);
  assert.ok(f.trial().builds.every((build) => build.found === undefined));

  // A trial file that can't be read stops the report and is left alone; a build goes on with the share it was drawn at.
  writeFileSync(armTrialPath(f.dir, "code-map"), "{torn");
  assert.match(f.digest(undefined), /the code map trial: WITHHELD, the trial's file is corrupt/);
  assert.equal(readFileSync(armTrialPath(f.dir, "code-map"), "utf8"), "{torn");
  const rows: Row[] = [];
  await prepareCodeMapLine({ id: "W1-T1" }, { stateDir: f.dir, worktreePath: join(f.dir, "none"), repo: "o/r" }, (_, fields) => void rows.push(fields));
  assert.equal(rows[0]!.arm_share, 0.5);
  assert.match(String(rows[0]!.trial_unread), /corrupt/);
  rmSync(armTrialPath(f.dir, "code-map"));
  mkdirSync(armTrialPath(f.dir, "code-map"));
  assert.equal(readArmTrial(f.dir, CODE_MAP_ARM).kind, "unreadable");
  rmSync(armTrialPath(f.dir, "code-map"), { recursive: true });
  writeArmTrial(f.dir, "code-map", { version: 1, epoch: "an-older-draw", readThrough: "", builds: [] });
  assert.equal(readArmTrial(f.dir, CODE_MAP_ARM).kind, "absent", "a new epoch starts anew");
  assert.deepEqual(foldTrialRows([], [{ step: "implement.done", task_id: "W1-T9" }], CODE_MAP_TRIAL), []);

  // Past the cap a run is unmeasured too, and the home its rollouts are in can be named by the environment.
  const seen: unknown[] = [];
  reportTokenWaste([{ runId: "W1-T1-1", taskClass: "x" }], { transcriptsDir: f.transcripts, maxBytes: 1, onTranscripts: (id, read) => void seen.push([id, read]) });
  assert.deepEqual(seen, [["W1-T1-1", { reason: "past the transcript byte cap" }]]);
  const config = join(f.dir, "home", ".config", "remudero");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "config.json"), "{torn");
  assert.equal(workerCodexHome(), f.codexHome);
});

/** A state directory, a transcript store and a Codex home of the test's own, and the weekly report over them. */
function weekly(t: TestContext) {
  const dir = ownedFixtureDir(t, "finding-the-way").dir;
  const home = join(dir, "home");
  const codexHome = join(dir, "codex");
  const before = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.HOME = home;
  process.env.CODEX_HOME = codexHome;
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const transcripts = workerTranscriptsDir();
  const ledgerPath = join(dir, "ledger.ndjson");
  mkdirSync(transcripts, { recursive: true });
  mkdirSync(join(codexHome, "sessions", "2027", "01", "02"), { recursive: true });
  writeFileSync(ledgerPath, "");
  return {
    dir, transcripts, codexHome,
    transcript(run: string, session: string, rows: Row[]): void {
      mkdirSync(join(transcripts, `-w-${run}`), { recursive: true });
      writeFileSync(join(transcripts, `-w-${run}`, `${session}.jsonl`), jsonl(rows));
    },
    rollout: (thread: string, rows: Row[]): void => writeFileSync(join(codexHome, "sessions", "2027", "01", "02", `rollout-2027-01-02T00-01-00-${thread}.jsonl`), jsonl(rows)),
    /** The next weekly report, over `rows` or over the ledger as it stands. */
    digest(rows: Row[] | undefined): string {
      if (rows !== undefined) writeFileSync(ledgerPath, rows.length === 0 ? "" : jsonl(rows));
      rmSync(join(dir, "last-token-waste-report.json"), { force: true });
      return runDigestCadenceReport({ ledgerPath, sinceIso: "2027-01-01T00:00:00.000Z",
        deps: { channel: { send: () => {} }, ledgerPath, runId: "DIGEST-1", taskId: "DIGEST" } }).text;
    },
    rows: (): Row[] => readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row),
    trial(): TrialState {
      const read = readArmTrial(dir, CODE_MAP_ARM);
      assert.ok(read.kind === "read");
      return read.state;
    },
  };
}
