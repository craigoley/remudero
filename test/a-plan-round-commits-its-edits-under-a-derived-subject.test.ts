import assert from "node:assert/strict";
import test from "node:test";
import { checkCommitMessage } from "#src/lib/commit-message.js";
import type { PlanPrPreflightCheck, PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { renderFixPrompt } from "#src/lib/prompt-render.js";
import { anchoredCommitMessage } from "#src/lib/worker.js";
import { REFUSED_REPORT_TAIL_CHARS, runPlanScopedFixRound } from "#test/helpers/run-task-test.js";

const HEAD = "a".repeat(40);
const NEXT = "b".repeat(40);
const SHARD = "plan/tasks.d/W1-T5543-fixture.yaml";
const PLACEHOLDER = "COMMIT_MESSAGE: type(plan): supply rationale";
const TITLE = "chore(plan): file fixture";
const BODY = `## Acceptance\n- the shard is filed | grep: id: W1-T5543 in ${SHARD}`;
const clean: PlanPrPreflightResult = { ok: true, failures: [], unreadable: [] };
const failing = (check: PlanPrPreflightCheck): PlanPrPreflightResult => ({ ok: false, failures: [{ check, firstLine: "rationale is missing" }], unreadable: [] });

type RoundPr = Parameters<typeof runPlanScopedFixRound>[0]["pr"];

/** One plan round over a stubbed git: the worker saved an edit to `paths` and ended with `report`. */
async function round(report: string, over: { before?: PlanPrPreflightResult; after?: PlanPrPreflightResult; paths?: string[]; pr?: Partial<RoundPr> } = {}) {
  const git: string[][] = [];
  const pushed: string[] = [];
  const rows: Record<string, unknown>[] = [];
  let checks = 0;
  const result = await runPlanScopedFixRound({
    pr: {
      prNumber: 9000, prUrl: "https://github.com/acme/remudero/pull/9000", headSha: HEAD, headRefName: "ci-learning-landing-1",
      isPlanFiling: true, checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 0,
      lastActivityAt: new Date().toISOString(), autoMergeArmed: false, body: BODY, ...over.pr,
    },
    worktreePath: "/fixture", title: TITLE, body: BODY,
    task: { id: "PR-9000", title: "fixture", files: [SHARD] },
    deps: {
      runGit(args) {
        git.push(args);
        if (args[0] === "rev-parse") return git.some((call) => call[0] === "commit") ? NEXT : HEAD;
        if (args[0] === "status") return (over.paths ?? [SHARD]).map((path) => ` M ${path}\0`).join("");
        return args[0] === "show" ? "- id: W1-T5543\n" : "";
      },
      preflight: async () => (++checks === 1 ? over.before ?? failing("lint-plan") : over.after ?? clean),
      spawn: async () => report,
      push: async (sha) => { pushed.push(sha); },
      updateMetadata: async () => { assert.fail("no metadata was proposed"); },
      log: (step, extra) => { rows.push({ step, ...extra }); },
    },
  });
  const commit = git.find((call) => call[0] === "commit");
  return { result, pushed, rows, message: commit?.[commit.indexOf("-m") + 1], done: rows.find((row) => row.step === "fix.done")! };
}

test("W1-T10047: a plan round with an unusable commit line commits under a derived subject", async () => {
  for (const report of [PLACEHOLDER, "no commit subject"]) {
    const { result, pushed, message, rows, done } = await round(report);
    assert.equal(result.outcome, "pushed", result.reason);
    assert.deepEqual(pushed, [NEXT]);
    assert.equal(message!.split("\n")[0], "chore(plan): repair lint-plan on #9000");
    assert.deepEqual(checkCommitMessage(message!), []);
    assert.equal(done.subject_source, "harness-derived");
    assert.equal(rows.some((row) => row.step === "fix.commit_refused"), false);
  }
  const authored = await round("COMMIT_MESSAGE: fix(plan): supply rationale");
  assert.equal(authored.message, "fix(plan): supply rationale", "a usable line is committed as written");
  assert.equal(authored.done.subject_source, "worker-authored");
  assert.equal("commit_message_form" in authored.done || "report_tail" in authored.done, false);
});

test("W1-T10047: a plan round records the form of an unusable commit line", async () => {
  const forms: Array<[string, string]> = [
    [PLACEHOLDER, "invalid:type-enum"],
    ["no commit subject", "absent"],
    ["I left the COMMIT_MESSAGE line out", "absent"],
    ["**COMMIT_MESSAGE: fix(plan): supply rationale**", "unanchored"],
    ["`COMMIT_MESSAGE`: fix(plan): supply rationale", "unanchored"],
    [`COMMIT_MESSAGE: fix(plan): ${"x".repeat(100)}`, "over-length"],
    ["COMMIT_MESSAGE: fix(plan): Supply rationale.", "invalid:subject-case,subject-full-stop"],
    ["COMMIT_MESSAGE:\nfix(plan): supply rationale", "invalid:type-empty,subject-empty"],
  ];
  for (const [report, form] of forms) {
    const { done } = await round(report);
    assert.equal(done.commit_message_form, form, report);
    assert.equal(done.report_tail, report);
  }
  const long = `${"y".repeat(REFUSED_REPORT_TAIL_CHARS)}${PLACEHOLDER}`;
  assert.equal((await round(long)).done.report_tail, long.slice(-REFUSED_REPORT_TAIL_CHARS));
});

test("a derived plan subject passes the commit rules for every check name", async () => {
  const names = ["Lint Plan", "CI / Test (3): Unit.", "x".repeat(300), "a b".repeat(90), "checks\n\nRemudero-Task: W1-T1\0", "[skip ci] @someone #12",
    "проверка", "😀".repeat(80), "...", ""];
  for (const name of names) {
    // Preflight names a closed set of checks, so free text reaches the subject only as a hosted check's name.
    const { result, message } = await round("no commit subject", { before: clean, pr: { ciFailures: [{ name, logTail: "", conclusion: "FAILURE" }] } });
    assert.equal(result.outcome, "pushed", name);
    assert.deepEqual(checkCommitMessage(message!), [], name);
    assert.match(message!, /^chore\(plan\): repair [a-z0-9_ ./-]+ on #9000\n\nHarness-derived subject: absent$/, name);
  }
  const subject = async (over: Parameters<typeof round>[1]) => (await round("no commit subject", over)).message!.split("\n")[0];
  const pr = { ciFailures: [{ name: "Commitlint", logTail: "", conclusion: "FAILURE" }] };
  assert.equal(await subject({ before: { ...clean, unreadable: [{ check: "tree", firstLine: "missing" }] }, pr }), "chore(plan): repair tree on #9000");
  assert.equal(await subject({ before: clean, pr }), "chore(plan): repair commitlint on #9000");
  assert.equal(await subject({ before: clean }), "chore(plan): repair plan checks on #9000");
});

test("a derived plan subject opens no other gate of the round", async () => {
  const red = await round(PLACEHOLDER, { after: failing("lint-plan") });
  assert.equal(red.result.reason, "rationale is missing", "preflight on the new commit still decides the push");
  assert.deepEqual(red.pushed, []);
  assert.equal(red.done.subtype, "commit_refused");
  assert.equal(red.done.commit_message_form, "invalid:type-enum");
  const stray = await round(PLACEHOLDER, { paths: [SHARD, "src/x.ts"] });
  assert.match(stray.result.reason!, /outside the PR's own plan paths/);
  assert.equal(stray.message, undefined);
  const idle = await round("no commit subject", { paths: [] });
  assert.equal(idle.result.reason, "the worker changed nothing");
  assert.equal(idle.message, undefined);
});

test("the plan-gate prompt shows an anchored commit line that its own linter accepts", () => {
  const prompt = renderFixPrompt({ task: { id: "PR-9000", title: "fixture", files: [SHARD] }, branch: "ci-learning-landing-1",
    round: 1, harnessCommits: true, evidence: { planGateFindings: failing("lint-plan").failures } });
  const line = anchoredCommitMessage(prompt);
  assert.equal(line, "chore(plan): <lower-case subject>");
  assert.deepEqual(checkCommitMessage(line), []);
  assert.match(prompt, /on its own line/);
  assert.match(prompt, /no markdown/);
  assert.match(prompt, /must be <= 100 CHARACTERS/);
  assert.match(prompt, /subject LOWER-CASE/);
  assert.doesNotMatch(prompt, /trailer belongs on THIS COMMIT/, "a filing never credits the task it introduces");
});
