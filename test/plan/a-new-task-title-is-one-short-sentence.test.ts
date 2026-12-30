/**
 * W1-T12039: a new task title is one sentence of 15 words or fewer (docs/plain-language.md, "Task title").
 *
 * The Architect's plan prompt asks for the title. The plan lint warns about a new or changed task only, and never refuses one.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { planArchitectPrompt } from "#src/lib/plan-architect.js";
import type { Task } from "#src/lib/plan.js";
import { lintTask, promoteIntroducedPlanOnlyDiagnostics, type LintViolation } from "#src/lib/task-linter.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const FIFTEEN = "the plan lint warns when a task title has more words than our standard allows";
const SIXTEEN = `${FIFTEEN} today`;

const task = (title: string): Task => ({
  id: "ZZ-T1", title, repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "low", status: "queued", attempts: 0,
  origin: "architect", files: ["src/lib/held.ts"], acceptance: [{ claim: "the title is read", proof: "unit test: the title is read" }],
} as Task);
/** The title findings of a task the diff adds, which is what `lint-plan --base` passes for one with no base record. */
const findings = (title: string): LintViolation[] =>
  lintTask(task(title), { blockedDisposition: { baseTask: undefined } }).violations.filter((v) => v.check === "task-title");

const record = (id: string, title: string, note = "as filed"): string => [
  `- id: ${id}`, `  title: ${JSON.stringify(title)}`, "  repo: remudero", "  depends_on: []", "  type: implement", "  design: |",
  "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve", "  verify: auto", "  priority: 1", "  risk: low",
  "  status: queued", "  attempts: 0", "  budget_usd: 1", '  origin: "test-fixture:task-title"', "  files: [src/lib/held.ts]",
  `  note: ${JSON.stringify(note)}`, "  acceptance:", `    - claim: "${id} returns the held value"`,
  `      proof: "unit test: ${id} returns the held value"`, "",
].join("\n");

let repo: GitRepo | undefined;
after(() => repo?.cleanup());

/** One plan-only pull request over a real checkout: ZZ-T1 is untouched, ZZ-T2 is changed and ZZ-T3 is new. All three titles break the rule. */
function planPullRequest(): GitRepo {
  if (repo) return repo;
  repo = gitRepo({ kind: "task-title" });
  const { dir, git } = repo;
  const put = (rel: string, text: string): void => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  repo.addRemote("origin", "https://github.com/fixture-owner/remudero.git");
  put("src/lib/held.ts", "export function heldValue(): number { return 1; }\n");
  put("plan/tasks.yaml", "[]\n");
  put("plan/tasks.d/ZZ-T1-untouched.yaml", record("ZZ-T1", `${SIXTEEN} for an UNTOUCHED record`));
  put("plan/tasks.d/ZZ-T2-changed.yaml", record("ZZ-T2", `${SIXTEEN} for a changed record`));
  git("add", "-A");
  git("commit", "-qm", "base");
  put("plan/tasks.d/ZZ-T2-changed.yaml", record("ZZ-T2", `${SIXTEEN} for a changed record`, "changed here"));
  put("plan/tasks.d/ZZ-T3-new.yaml", record("ZZ-T3", "The DAEMON restarts after a crash"));
  git("add", "-A");
  git("commit", "-qm", "plan pull request");
  return repo;
}

interface TitleRun { code: number | null; output: string; titled: string[] }
let pullRequestRun: TitleRun | undefined;
/** The changed-tasks lint a plan pull request gets. Two tests read the one run. */
const lintPullRequest = (): TitleRun => (pullRequestRun ??= lintPlanTitles("--base", "HEAD~1"));

/** The lines the production lint entry prints about titles, and its exit code. */
function lintPlanTitles(...args: string[]): TitleRun {
  const { dir } = planPullRequest();
  const r = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(REPO_ROOT, "scripts/lint-plan-offline.mjs"),
    "--repo-root", dir, ...args], {
    cwd: dir, encoding: "utf8", timeout: 240_000, maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", LANG: "C", TZ: "UTC" },
  });
  assert.equal(r.error, undefined, "the offline lint child completes");
  const output = `${r.stdout}${r.stderr}`;
  return { code: r.status, output, titled: output.split("\n").filter((line) => line.includes("[task-title]")) };
}

test("W1-T12039 criterion 1: the Architect's plan prompt states the title rule, with a good and a bad example", () => {
  for (const mode of ["create", "clarify", "expand"] as const) {
    const prompt = planArchitectPrompt(mode, "a brief", "run-1");
    assert.match(prompt, /`title:` as one sentence of 15 words or fewer that states what will be true when the task is done/, mode);
    assert.match(prompt, /Put the evidence in `rationale:`/, mode);
    assert.match(prompt, /docs\/plain-language\.md/, mode);
    const good = /^ *Good title: (.+)$/m.exec(prompt)?.[1] ?? assert.fail(`${mode}: no good example`);
    const bad = /^ *Bad title: (.+)$/m.exec(prompt)?.[1] ?? assert.fail(`${mode}: no bad example`);
    assert.deepEqual(findings(good), [], "the good example passes the lint it teaches");
    assert.equal(findings(bad).length, 1, "the bad example gets the lint's warning");
  }
});

test("W1-T12039 criterion 2: a title over 15 words or with a word in capitals gets a warning", () => {
  assert.deepEqual(findings(FIFTEEN), [], "15 words is the limit, not over it");
  assert.match(findings(SIXTEEN)[0]!.message, /has 16 words, more than 15/);
  assert.match(findings("The daemon NEVER stops")[0]!.message, /words in capitals \(NEVER\)/);
  assert.match(findings("The daemon's MUST-RUN step DON'T stop")[0]!.message, /\(MUST, DON'T\)/);
  assert.equal(findings(`${SIXTEEN} and NEVER fewer`).length, 1, "one warning names both defects");
  for (const quiet of ["The CLI reads a PR for W1-T12039", "The gate reads CLAUDE.md and `LEDGER` and MAX_TURNS", "The lint — a gate — warns"]) {
    assert.deepEqual(findings(quiet), [], quiet);
  }
});

test("W1-T12039 criterion 2: the title warning is never a failure", () => {
  const { ok, violations } = lintTask(task(`${SIXTEEN} NEVER`), { blockedDisposition: { baseTask: undefined } });
  assert.deepEqual(violations.filter((v) => v.check === "task-title").map((v) => v.severity), ["warn"]);
  assert.equal(ok, true);
  const promoted = promoteIntroducedPlanOnlyDiagnostics(violations, undefined, true).filter((v) => v.check === "task-title");
  assert.deepEqual(promoted.map((v) => v.severity), ["warn"], "a plan-only filing does not turn it into a block");
  const { code, output, titled } = lintPullRequest();
  assert.equal(code, 0, output);
  assert.ok(titled.some((line) => /⚠ ZZ-T2: .*has 20 words/.test(line)), output);
  assert.ok(titled.some((line) => /⚠ ZZ-T3: .*\(DAEMON\)/.test(line)), output);
});

test("W1-T12039 criterion 3: a task unchanged from the base is never reported", () => {
  const { output, titled } = lintPullRequest();
  assert.deepEqual(titled.map((line) => /ZZ-T\d/.exec(line)?.[0]).sort(), ["ZZ-T2", "ZZ-T3"], output);
  const whole = lintPlanTitles("--all");
  assert.match(whole.output, /3 task\(s\) checked/, "the whole-plan pass reads every record");
  assert.deepEqual(whole.titled, [], whole.output);
});
