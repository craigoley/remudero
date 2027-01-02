import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseDocument } from "yaml";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import { outdatedTestNote, PIN_REQUEST_TRIAL_END_MS, pinRequestJudgeInput, pinsThatAdmit, rulePinRequest } from "#src/lib/fix-pin-request.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { mergePlanBlobs, parseTasksFromYaml, type ReplacedPin } from "#src/lib/plan.js";
import { requestScopeAmendment, type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { RiskJudgeInput, RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import type { spawnWorker, WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildPinRequestJudge, runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T900777";
const source = `tasks.d/${taskId}-fixture.yaml`;
const recordPath = `plan/${source}`;
const declared = "src/declared.ts";
const older = "test/older.test.ts";
const fresh = "test/fresh.test.ts";
const OLD = "assert.equal(value, 1);";
const INVARIANT = "// INVARIANT value-positive: the value stays positive.\n";
const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };
const low: RiskJudgeVerdict = { verdict: "low", confidence: 0.95, reasons: ["the task changes this value"] };

type Row = { step: string } & Record<string, unknown>;
type Rung = Parameters<typeof runFixRung>[0];
type Probe = NonNullable<Rung["deps"]["reproduceFailingTestsOnMain"]>;

const record = `- id: ${taskId}
  title: the value becomes two
  repo: remudero
  depends_on: []
  type: implement
  risk: high
  verify: auto
  files: # what the build may change
    - ${declared}
  design: "The exported value is 2."
  acceptance:
    - claim: the value is two
      proof: "grep: value in src/declared.ts"
`;
const olderText = (value: number, extra = "") => `import assert from "node:assert/strict";
import { test } from "node:test";
import { value } from "#src/declared.js";
test("the value", () => {
  assert.equal(value, ${value});
  assert.ok(value > 0);${extra}
});
`;
const snapshot = (text: string): OpsCatalogSnapshot =>
  ({ outcome: "ok", counts: {} as OpsCatalogSnapshot["counts"], plan: mergePlanBlobs([{ label: source, text }]) });

function put(root: string, path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

/** A pull request whose change broke `older`, and a repair that rewrites the old expected value. */
function fixture(t: TestContext, over: { verdict?: RiskJudgeVerdict | Error; probe?: "passes" | "fails" | "unrunnable"; red?: string[]; now?: number; taskId?: string; main?: string } = {}) {
  const { dir: root } = ownedFixtureDir(t, "pin-request");
  const repoDir = join(root, "repos", "remudero");
  const { clone: repo } = originWithClone(repoDir, { scope: t, seed: {
    "plan/tasks.yaml": "[]\n", [declared]: `${INVARIANT}export const value = 1;\n`, [older]: over.main ?? olderText(1),
  } });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  put(repoDir, declared, `${INVARIANT}export const value = 2;\n`);
  put(repoDir, fresh, olderText(3));
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "the value is two");
  const head = repo.git("rev-parse", "HEAD");
  const { origin: opsOrigin } = originWithClone(join(root, "repos", "ops"), { scope: t });
  const publisher = gitRepo({ scope: t, cloneFrom: opsOrigin.dir });
  put(publisher.dir, recordPath, record);
  publisher.git("add", "-A");
  publisher.git("commit", "--quiet", "-m", "add the ops record");
  publisher.git("push", "--quiet", "origin", "main");
  put(root, "state/plan-destination.json", JSON.stringify({ repository: "acme/ops", kinds: [] }));

  const rows: Row[] = [];
  const inputs: TaskFileInput[] = [];
  const asked: RiskJudgeInput[] = [];
  const prompts: string[] = [];
  const pushed: string[] = [];
  const state = { catalog: snapshot(record), merged: false, commit: false, edits: { [older]: olderText(2), [declared]: `${INVARIANT}export const value = 2; // two\n` } as Record<string, string> };
  const probe: Probe = async (_pr, files) => files.map((file) => ({ file, outcome: over.probe ?? "passes", duration_ms: 1, cached: false }));
  const round = async () => {
    const id = over.taskId ?? taskId;
    const review: ReviewVerdict & { headSha: string; reviewerOutcome: string } = {
      state: "failure", criteria: [], summary: "red", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false,
      planOnly: false, headSha: head, reviewerOutcome: "failure",
    };
    const options: Rung = {
      taskId: id, runId: "pin-round", task: { id, title: "the value becomes two", files: [declared] },
      prUrl: "https://github.com/acme/remudero/pull/42", branch: over.taskId ? "run-unfiled-1" : `run-${taskId}-1`, worktreePath: repoDir,
      initialSessionId: "initial", mount, settingsFile: join(root, "settings.json"), budgetUsd: 10, strikeCap: 1,
      config: { root, workerProviders: { harnessCommitsFix: true } } as Config, initialReview: review,
      ciFailures: [{ name: "ci-shard (1)", logTail: (over.red ?? [older]).map((file, i) =>
        `not ok ${i + 1} - the value\n  ---\n  location: '/w/${file}:4:1'\n  ...`).join("\n") }],
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repoDir, reviewerMount: mount },
      escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
      deps: {
        spawn: async ({ prompt }) => {
          prompts.push(prompt);
          if (prompts.length === 1 || state.merged) for (const [path, text] of Object.entries(state.edits)) put(repoDir, path, text);
          if (state.commit) repo.git("commit", "--quiet", "-am", "the worker's own commit");
          return {
            sessionId: "fix-session", costUsd: 0, numTurns: 1, text: "FIX_OUTCOME: FIXED", blocks: [], stderr: "", subtype: "success",
            isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
            tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
          } satisfies WorkerResult;
        },
        scopeAmendmentPortsIo: { probeExistingPlanPrFn: () => undefined, isPrMergedNowFn: () => state.merged, assertLiveWriteAllowedFn: () => {},
          gitPushFn: () => assert.fail("no public amendment"), createPlanPrRestFn: () => assert.fail("no public amendment") },
        opsScopeAmendment: {
          catalogLookup: { opsSnapshot: state.catalog, readLastGood: async () => ({ outcome: "none", reason: "no_record" }) },
          landTaskFiles: async (_dir, files) => {
            inputs.push(...files);
            return { landed: [recordPath], prUrl: "https://github.com/acme/ops/pull/17", waiting: [], refused: [], setAside: [], pushed: true };
          },
        },
        pinRequest: { clock: fixedClock(over.now ?? PIN_REQUEST_TRIAL_END_MS - 1), confidenceThreshold: () => 0.8, judge: async (input) => {
          asked.push(input);
          const verdict = over.verdict ?? low;
          if (verdict instanceof Error) throw verdict;
          return verdict;
        } },
        readMainTip: async () => repo.git("rev-parse", "origin/main"), reproduceFailingTestsOnMain: probe,
        fetchPrDiffFiles: async () => [declared, fresh], fetchPrBody: async () => `Remudero-Task: ${taskId}`,
        fetchCiFailures: async () => [], readLiveState: async () => ({ ok: true, state: "OPEN" }),
        waitForCiGreen: async () => "green", runReview: async () => ({ ...review, state: "success" }),
        readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"), readRemoteBranchHead: async () => repo.git("rev-parse", "HEAD"),
        push: () => { pushed.push(repo.git("show", `HEAD:${older}`), repo.git("show", `HEAD:${declared}`)); },
        issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
        ledgerPath: join(root, "state", "ledger.ndjson"), ledgerLines: () => rows,
        log: (step, extra) => { rows.push({ step, task_id: id, pr_number: 42, ...extra }); },
        say: () => {}, account: (result) => result,
      },
    };
    return runFixRung(options);
  };
  return { repo, repoDir, head, rows, inputs, asked, prompts, pushed, state, round,
    rulings: () => rows.filter((row) => row.step === "fix.pin_request"), refusals: () => rows.filter((row) => row.step === "fix.commit_refused") };
}

test("pin request criterion 1: an approved request amends the record and saves the repair without a second worker turn", async (t) => {
  const f = fixture(t);
  const asked = await f.round();
  assert.deepEqual([asked.reason, asked.strikes], ["awaiting scope amendment merge", 0], JSON.stringify(f.rows, null, 1));
  assert.equal(f.asked.length, 1);
  assert.equal(f.prompts.length, 1, "the worker is not told to restore the assertion");
  const pin = { path: older, value: "assert.equal(value, 1)" };
  assert.deepEqual(f.rulings().map((row) => [row.outcome, row.head_sha, row.replaces_pinned]), [["approved", f.head, [pin]]]);
  const [amended] = parseTasksFromYaml(f.inputs[0]!.content, recordPath);
  assert.deepEqual([amended!.files, amended!.replaces_pinned], [[declared, older], [pin]]);
  assert.match(f.inputs[0]!.content, /files: # what the build may change/, "the rest of the record keeps its bytes");
  assert.deepEqual(f.refusals(), []);

  // The amendment merges and the catalog holds it: the same head takes up the saved edit and it lands.
  f.repo.git("reset", "--hard", f.head);
  f.state.merged = true;
  f.state.catalog = snapshot(record.replace(`- ${declared}\n`, `- ${declared}\n    - ${older}\n`));
  assert.equal((await f.round()).reason, "ops_catalog_pending", "a catalog that has the file and not yet the entry is waited for");
  f.state.catalog = snapshot(f.inputs[0]!.content);
  f.state.edits = {};
  const landed = await f.round();
  assert.notEqual(landed.outcome, "stood_down", JSON.stringify(f.rows.slice(-6), null, 1));
  assert.deepEqual(f.pushed.map((text) => text.trim()), [olderText(2).trim(), `${INVARIANT}export const value = 2; // two`]);
  assert.match(f.prompts.at(-1)!, /The task record now names the replaced expected values/);
  assert.equal(f.asked.length, 1, "the judge is asked once");
});

test("pin request criterion 2: without the judge's yes the refusal stands as before, and the same request is not judged twice", async (t) => {
  const cases: [RiskJudgeVerdict | Error, string][] = [
    [{ verdict: "high", confidence: 0.9, reasons: ["the old value may catch a defect"] }, "refused"],
    [{ ...low, confidence: 0.5 }, "refused"],
    [{ verdict: "high", availability: "unavailable", confidence: 0, reasons: ["no model"] }, "unavailable"],
    [new Error("no judge"), "unavailable"],
  ];
  for (const [verdict, outcome] of cases) {
    const f = fixture(t, { verdict });
    await f.round();
    assert.deepEqual(f.rulings().map((row) => row.outcome), [outcome]);
    assert.deepEqual([f.inputs, f.pushed], [[], []]);
    assert.match(f.prompts[1]!, /never remove or change an assertion origin\/main's copy of a test holds/);
    assert.equal(f.refusals().length, 1);
    f.repo.git("reset", "--hard", f.head);
    f.prompts.length = 0;
    await f.round();
    assert.equal(f.asked.length, outcome === "refused" ? 1 : 2, "only a judge that could not answer is asked again");
  }
});

test("pin request criterion 3: only a test that main holds, that passes there and that failed on this head may be asked for", async (t) => {
  const cases: [string, Parameters<typeof fixture>[1], string | undefined][] = [
    ["main fails it too", { probe: "fails" }, "a test does not pass on main"],
    ["CI did not fail it", { red: ["test/other.test.ts"] }, "a test did not fail in CI on this head"],
    ["the trial is over", { now: PIN_REQUEST_TRIAL_END_MS }, undefined],
    ["the pull request has no task record", { taskId: "PR-42" }, undefined],
  ];
  for (const [name, over, reason] of cases) {
    const f = fixture(t, over);
    await f.round();
    assert.deepEqual([f.asked.length, f.inputs.length, f.rulings().map((row) => row.reason)], [0, 0, reason === undefined ? [] : [reason]], name);
    assert.equal(f.pushed.length, 0, name);
  }
  const own = fixture(t, { red: [fresh] });
  own.state.edits = { [fresh]: olderText(4) };
  await own.round();
  assert.deepEqual([own.asked.length, own.rulings().map((row) => row.reason)], [0, ["main does not hold every test"]]);
  const committed = fixture(t);
  committed.state.commit = true;
  await committed.round();
  assert.deepEqual([committed.asked.length, committed.rulings()], [0, []], "a commit of the worker's own could not be put back, so nothing is asked");
  const unrecorded = fixture(t);
  unrecorded.state.catalog = snapshot("[]");
  await unrecorded.round();
  assert.deepEqual([unrecorded.asked.length, unrecorded.rulings().map((row) => row.outcome)], [0, ["ineligible"]]);
});

test("pin request criterion 4: a change that anything else refuses too asks for nothing", async (t) => {
  const f = fixture(t);
  f.state.edits[declared] = "export const value = 2;\n";
  await f.round();
  assert.deepEqual([f.asked.length, f.rulings(), f.inputs], [0, [], []], "the change also drops an invariant main holds");
  assert.equal(await pinsThatAdmit(async (replaced, refused) => {
    if (replaced.length > 0) return "fix-round-test-deletion: test/kept.test.ts";
    refused.push({ path: older, value: OLD });
    return `fix-round-assertion-drop: ${older}`;
  }), undefined);
  // Two guards read the same assertion with different ends: one entry stands for both.
  const seen: ReplacedPin[][] = [];
  const pins = await pinsThatAdmit(async (replaced, refused) => {
    seen.push([...replaced]);
    if (replaced.length === 0) refused.push({ path: older, value: OLD });
    else if (!replaced.some((pin) => pin.value === OLD.slice(0, -1))) refused.push({ path: older, value: OLD.slice(0, -1) });
    else return undefined;
    return "refused";
  });
  assert.deepEqual(pins, [{ path: older, value: OLD.slice(0, -1) }]);
  assert.equal(seen.length, 3);
  assert.equal(await pinsThatAdmit(async () => undefined), undefined, "a change nothing refuses needs no pin");
  let asks = 0;
  assert.equal(await pinsThatAdmit(async (_replaced, refused) => {
    assert.ok(++asks < 9, "it ends when a shorter entry does not exempt the longer assertion");
    refused.push({ path: older, value: OLD }, { path: older, value: OLD.slice(0, -1) });
    return "refused";
  }), undefined);
});

test("pin request criterion 5: the judge reads the operator's rule, the task, the exact assertions and the repair's own diff", async (t) => {
  const f = fixture(t);
  await f.round();
  const { change, gatesState, headSha, prNumber } = f.asked[0]!;
  for (const part of [/^OPERATOR RULE FOR THIS REQUEST: Classify LOW only when this task's own title, criteria or design require/, /or when you cannot tell/,
    /the value is two/, /The exported value is 2\./, /- assert\.equal\(value, 1\)/, /-  assert\.equal\(value, 1\);\n\+  assert\.equal\(value, 2\);/]) {
    assert.match(change.description, part);
  }
  assert.deepEqual([change.files, headSha, prNumber], [[older], f.head, 42]);
  assert.match(String(gatesState.escalate_only_if), /Classify HIGH/);
  const long = pinRequestJudgeInput({ task: { id: taskId, title: "t" }, prNumber: 1, headSha: "h", pins: [{ path: older, value: OLD }], diffs: new Map([[older, "x".repeat(9_000)]]) });
  assert.match(long.change.description, /\[cut: 8000 of 9000 characters shown\]/);
  assert.match(pinRequestJudgeInput({ task: { id: taskId, title: "t" }, prNumber: 1, headSha: "h", pins: [{ path: older, value: OLD }], diffs: new Map() }).change.description, /\(unreadable\)/);
  assert.deepEqual(await rulePinRequest(long, async () => low, () => { throw new Error("no policy"); }), { outcome: "unavailable", reason: "Error: no policy" });

  // The default is the machine-filing judge itself: its mount, its prompt and its confidence bar.
  const spawned: string[] = [];
  const ports = buildPinRequestJudge(() => {}, (async (args) => {
    spawned.push(args.prompt);
    return { sessionId: "judge", costUsd: 0, numTurns: 1, text: "RISK_VERDICT: LOW\nRISK_CONFIDENCE: 0.91\nRISK_REASONS:\n- the task changes it", blocks: [], stderr: "",
      subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
      tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false } as WorkerResult;
  }) as typeof spawnWorker);
  const threshold = ports.confidenceThreshold();
  assert.ok(threshold > 0 && threshold <= 1);
  assert.equal((await ports.judge(f.asked[0]!)).verdict, "low");
  assert.match(spawned[0]!, /OPERATOR RULE FOR THIS REQUEST/);
});

test("pin request criterion 6: the round is told which failing tests are older ones that pass on main", async (t) => {
  const f = fixture(t, { red: [older, fresh] });
  f.rows.push({ step: "sweep.base_reproduction", pr_number: 42, head_sha: f.head, main_sha: "a".repeat(40),
    files: [older, fresh].map((file) => ({ file, outcome: "passes", duration_ms: 1, cached: false })) });
  await f.round();
  const note = f.prompts[0]!.split("\n").find((line) => line.startsWith("Older tests that pass on main")) ?? "";
  assert.match(note, new RegExp(`fail on this pull request: ${older}\\.`), "a test that is new on the head is not named");
  assert.equal(outdatedTestNote([]), undefined);
  const unread = fixture(t);
  await unread.round();
  assert.doesNotMatch(unread.prompts[0]!, /Older tests that pass on main/, "a test main was not seen to pass is not named");
});

test("W1-T20321 a request goes to the judge when the trial on main ran out of time and main's own CI passed that test", async (t) => {
  // Main's head is still being judged, so the row reads undetermined; its newest finished run was green.
  const green = (f: ReturnType<typeof fixture>) => ({ step: "main.health.observed", state: "undetermined", sha: "f".repeat(40),
    ci_state: "green", ci_sha: f.repo.git("rev-parse", "origin/main") });
  const f = fixture(t, { probe: "unrunnable" });
  f.rows.push(green(f));
  assert.equal((await f.round()).reason, "awaiting scope amendment merge", JSON.stringify(f.rows, null, 1));
  assert.deepEqual([f.asked.length, f.inputs.length], [1, 1]);
  assert.deepEqual(f.rulings().map((row) => [row.outcome, row.main_ci_sha, row.passed_in_main_ci]), [["approved", green(f).ci_sha, [older]]]);

  // The first turn hears of the outdated test too, from a trial that already ran out of time on this head.
  const told = fixture(t);
  const timedOut = { step: "sweep.base_reproduction", pr_number: 42, head_sha: told.head, main_sha: "a".repeat(40),
    files: [{ file: older, outcome: "unrunnable", duration_ms: 180_000, cached: false, reason: "LoopBoundedChildTimeout: stopped" }] };
  told.rows.push(green(told), timedOut);
  await told.round();
  assert.match(told.prompts[0]!, new RegExp(`Older tests that pass on main and fail on this pull request: ${older}\\.`));
});

test("W1-T20321 nothing is asked when main's own CI cannot vouch for the test", async (t) => {
  const unknown = "main's result for a test is unknown";
  const cases: [string, "fails" | "unrunnable", (f: ReturnType<typeof fixture>, main: string) => Row[], string][] = [
    ["no health row", "unrunnable", () => [], unknown],
    ["main's CI is red", "unrunnable", (_f, main) => [{ step: "main.health.observed", ci_state: "red", ci_sha: main }], unknown],
    ["a newer row is not green", "unrunnable", (_f, main) => [{ step: "main.health.observed", ci_state: "green", ci_sha: main },
      { step: "main.health.observed", ci_state: null, ci_sha: null }], unknown],
    ["the green commit cannot be read", "unrunnable", () => [{ step: "main.health.observed", ci_state: "green", ci_sha: "e".repeat(40) }], unknown],
    ["the green commit holds another version of the test", "unrunnable", (f) => {
      const older_ = f.repo.git("commit-tree", `${f.repo.git("mktree")}`, "-m", "no such test");
      return [{ step: "main.health.observed", ci_state: "green", ci_sha: older_ }];
    }, unknown],
    ["an earlier trial for this head saw it fail", "unrunnable", (f, main) => [{ step: "main.health.observed", ci_state: "green", ci_sha: main },
      { step: "sweep.base_reproduction", pr_number: 42, head_sha: f.head, main_sha: main, verdict: "partial",
        files: [{ file: older, outcome: "fails", duration_ms: 1, cached: false }] }], unknown],
    ["the trial saw it fail", "fails", (_f, main) => [{ step: "main.health.observed", ci_state: "green", ci_sha: main }], "a test does not pass on main"],
  ];
  for (const [name, probe, rows, reason] of cases) {
    const f = fixture(t, { probe });
    f.rows.push(...rows(f, f.repo.git("rev-parse", "origin/main")));
    await f.round();
    assert.deepEqual([f.asked.length, f.inputs.length, f.pushed.length, f.rulings().map((row) => row.reason)], [0, 0, 0, [reason]], name);
  }
});

test("pin request criterion 7: the amendment adds the entries below files and keeps every other byte", () => {
  const amend = (files: string, over: { pins?: ReplacedPin[] } = {}) => {
    const written: string[] = [], bodies: string[] = [], keys: string[] = [];
    const deps: ProofAmendmentWritePorts = {
      repoDir: "/fixture", findShard: () => ({ path: recordPath, text: files.startsWith("- ") ? files : `- id: ${taskId}\n${files}  acceptance: []\n` }),
      worktreeAdd: () => {}, worktreeRemove: () => {}, writeFile: (_path, text) => { written.push(text); }, gitAdd: () => {}, gitCommit: () => "amendment-sha",
      gitPush: () => {}, probeExisting: () => undefined, createPr: ({ body }) => { bodies.push(body); return { prUrl: "u", prNumber: 9 }; },
      worktreePathFor: () => "/amendment", lookupIdentity: () => undefined, recordIdentity: (key) => { keys.push(key); }, updateBranch: () => ({ ok: true }),
    };
    const paths = [older];
    const outcome = requestScopeAmendment({ taskId, prNumber: 7, prUrl: "https://github.com/acme/remudero/pull/7", headSha: "h", headRef: `run-${taskId}-1`,
      paths, changedPaths: paths, refusedTests: paths, replacesPinned: over.pins ?? [{ path: older, value: 'assert.equal(a, "x");' }] }, deps);
    return { outcome, text: written[0], body: bodies[0], key: keys[0], task: written[0] === undefined ? undefined : (parseDocument(written[0]).toJSON() as Record<string, unknown>[])[0] };
  };
  const pin = { path: older, value: 'assert.equal(a, "x");' };
  const flow = amend("  files: [src/a.ts] # kept\n");
  assert.deepEqual([flow.task?.files, flow.task?.replaces_pinned], [["src/a.ts", older], [pin]]);
  assert.match(flow.text!, /# kept\n {2}replaces_pinned:\n {4}- path: "test\/older\.test\.ts"\n/);
  assert.match(flow.body!, /replaces_pinned names a replaced value of test\/older\.test\.ts/);
  const others = [amend("  files: [src/a.ts]\n", { pins: [{ path: older, value: "2" }] }).key, amend("  files: [src/a.ts]\n", { pins: [] }).key];
  assert.equal(new Set([flow.key, ...others]).size, 3, "another value for the same file is another amendment");
  const held = { path: "test/b.test.ts", value: "30" };
  const more = amend(`  files:\n  - src/a.ts\n  - ${older}\n  replaces_pinned:\n  - path: ${held.path}\n    value: "30"\n`);
  assert.deepEqual([more.task?.files, more.task?.replaces_pinned], [["src/a.ts", older], [held, pin]], "a declared test needs only its entry");
  const same = amend(`  files: [src/a.ts, ${older}]\n  replaces_pinned:\n    - {path: ${older}, value: 'assert.equal(a, "x");'}\n`);
  assert.equal(same.outcome.kind === "refused" && same.outcome.reason, "already-declared");
  const odd = amend(`  files: [src/a.ts]\n  replaces_pinned: [{path: ${held.path}, value: "30"}]\n`);
  assert.equal(odd.outcome.kind === "refused" && odd.outcome.reason, "shard-drifted", "a list it cannot extend in place is left alone");
  const inline = amend(`- {id: ${taskId}, files: [src/a.ts, ${older}], acceptance: []}\n`);
  assert.equal(inline.outcome.kind === "refused" && inline.outcome.reason, "shard-drifted", "a record that would then read differently is left alone");
});

test("a repair may ask to replace an outdated expected value until 16 January 2027", async (t) => {
  for (const [now, asked] of [["2027-01-16T11:59:59Z", 1], ["2027-01-16T12:00:00Z", 0]] as const) {
    const f = fixture(t, { now: Date.parse(now) });
    await f.round();
    assert.equal(f.asked.length, asked, now);
  }
});

const listText = (list: string, extra = "") => olderText(2).replace('test("the value"', `const ALLOWED = [${list}];\ntest("the value"`)
  .replace("  assert.ok(value > 0);", `  assert.deepEqual([1, 2].filter((n) => n <= value), ALLOWED);${extra}`);

test("an assertion whose text the repair keeps is shown to the judge as one that reads changed values", async (t) => {
  const f = fixture(t, { main: listText("1") });
  f.state.edits = { [older]: listText("1, 2") };
  await f.round();
  const { description } = f.asked[0]!.change;
  const kept = "assert.deepEqual([1, 2].filter((n) => n <= value), ALLOWED)";
  assert.ok(description.includes(`ASSERTIONS THAT KEEP THEIR TEXT in ${older}.`), description);
  assert.ok(description.slice(description.indexOf("ASSERTIONS THAT KEEP THEIR TEXT")).includes(`- ${kept}`));
  assert.doesNotMatch(description, /ASSERTIONS TO REPLACE/, "nothing is called replaced when no assertion's text changed");
  assert.match(description, /-const ALLOWED = \[1\];\n\+const ALLOWED = \[1, 2\];/);
  assert.deepEqual(f.rulings().map((row) => [row.outcome, row.replaces_pinned]), [["approved", [{ path: older, value: kept, textStays: true }]]]);
  const [amended] = parseTasksFromYaml(f.inputs[0]!.content, recordPath);
  assert.deepEqual(amended!.replaces_pinned, [{ path: older, value: kept }]);
  assert.doesNotMatch(f.inputs[0]!.content, /textStays/, "the task record holds a path and a value only");
});

test("an assertion the repair rewrites is listed as one to replace, also when the test keeps an equal copy of it", async (t) => {
  const twice = (second: number) => olderText(1, `\n  assert.equal(value, ${second});`);
  const f = fixture(t, { main: twice(1) });
  f.state.edits = { [older]: twice(2) };
  await f.round();
  const { description } = f.asked[0]!.change;
  assert.ok(description.includes(`ASSERTIONS TO REPLACE in ${older}:\n- assert.equal(value, 1)`), description);
  assert.doesNotMatch(description, /ASSERTIONS THAT KEEP THEIR TEXT/);
});

test("a ruling says that the judge read the repair's diff of each test, and keeps its verdict, confidence and bar", async () => {
  const input = pinRequestJudgeInput({ task: { id: taskId, title: "t" }, prNumber: 1, headSha: "h", pins: [{ path: older, value: OLD }], diffs: new Map([[older, "+x"]]) });
  const rule = (verdict: RiskJudgeVerdict) => rulePinRequest(input, async () => verdict, () => 0.8);
  const shown = "judged on the task and the repair's diff of each test —";
  assert.deepEqual(await rule(low), { outcome: "approved", confidence: 0.95, reason: `low-risk at confidence 0.95 (bar 0.8), ${shown} the task changes this value` });
  assert.deepEqual(await rule({ ...low, confidence: 0.5, reasons: [] }), { outcome: "refused", confidence: 0.5, reason: `low-risk at confidence 0.50 (bar 0.8), ${shown} no reasons stated` });
  assert.equal((await rule({ ...low, verdict: "high" })).outcome, "refused");
  assert.match(input.change.description, /The diffs are the repair's whole edit of these tests, with any cut marked, so no other view of it follows\./);
});
