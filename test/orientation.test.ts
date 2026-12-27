import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { regenerateOrientation } from "#src/lib/orientation.js";
import { buildGather } from "#src/lib/retro.js";
import type { Task } from "#src/lib/plan.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// commitlint (W1-T136 class) — same subprocess pattern as test/commit-message.test.ts.
const COMMITLINT_CONFIG = join(REPO_ROOT, "commitlint.config.mjs");
const worktrees = new Set<string>();
afterEach(() => {
  for (const dir of worktrees) rmSync(dir, { recursive: true, force: true });
  worktrees.clear();
});

function lint(message: string) {
  return spawnSync(
    process.execPath,
    [join(REPO_ROOT, "node_modules", ".bin", "commitlint"), "--config", COMMITLINT_CONFIG],
    { cwd: REPO_ROOT, input: message, encoding: "utf8" },
  );
}

// `regenerateOrientation` is the exact mechanism `rmd retro` calls after every
// Architect worker step (src/run-task.ts's retroCommand). Standing rule 13: "A
// doc that DESCRIBES a mechanism is never proof the mechanism EXISTS." — so this
// drives it against a REAL git worktree (not a mock) across TWO simulated retro
// passes with DIFFERENT gather/next-task state, and asserts the second commit's
// OWN `git show` diff — the exact observable artifact a live `rmd retro` run
// produces — names the refreshed state and next task, never the stale ones.

const MASTER_PLAN_V1 = `# MASTER-PLAN

## 12. Standing rules

1. PROVENANCE OR IT DOESN'T GO IN A PROMPT.
2. Trust, scheduling, strikes, budgets = deterministic predicates. Never LLM decisions.

## 12A. Documentation as a gated artifact, in tiers

irrelevant
`;

function fixtureTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "W1-TX",
    title: "placeholder",
    repo: "remudero",
    depends_on: [],
    type: "implement",
    verify: "auto",
    risk: "medium",
    status: "queued",
    attempts: 0,
    ...overrides,
  };
}

function makeWorktree(): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-orientation-"));
  worktrees.add(dir);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
  const git = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env });
  execFileSync("git", ["init", "--quiet", "-b", "main", dir], { encoding: "utf8", env });
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  mkdirSync(join(dir, "docs"), { recursive: true });
  writeFileSync(join(dir, "MASTER-PLAN.md"), MASTER_PLAN_V1);
  git("add", "-A");
  git("commit", "--quiet", "-m", "seed");
  return dir;
}

const LEDGER_PASS_1 = [
  `{"ts":"2026-01-01T00:00:00.000Z","run_id":"R1","task_id":"W1-T1","step":"run.start","type":"implement"}`,
  `{"ts":"2026-01-01T00:01:00.000Z","run_id":"R1","task_id":"W1-T1","step":"verdict","verdict":"merged","pr_url":"https://github.com/o/r/pull/1","cost_usd":1}`,
].join("\n");

const LEDGER_PASS_2 = [
  LEDGER_PASS_1,
  `{"ts":"2026-01-02T00:00:00.000Z","run_id":"R2","task_id":"W1-T2","step":"run.start","type":"implement"}`,
  `{"ts":"2026-01-02T00:01:00.000Z","run_id":"R2","task_id":"W1-T2","step":"verdict","verdict":"merged","pr_url":"https://github.com/o/r/pull/2","cost_usd":2}`,
].join("\n");

test("regenerateOrientation: a REAL retro pass commits docs/ORIENTATION.md naming the CURRENT next task and shipped list", () => {
  const worktreePath = makeWorktree();
  const gather = buildGather({ ledgerNdjson: LEDGER_PASS_1, learningsMd: "# L\n" });
  const result = regenerateOrientation({
    worktreePath,
    generatedAt: "2026-01-01T12:00:00.000Z",
    gather,
    nextTask: fixtureTask({ id: "W1-T7", title: "Transient-vs-strike classifier" }),
  });

  assert.equal(result.committed, true);
  assert.ok(result.diff, "a committed regeneration must return its OWN observable diff");
  // The committed diff itself — not a description of it — names the file and the content.
  assert.match(result.diff!, /docs\/ORIENTATION\.md/);
  assert.match(result.diff!, /\*\*W1-T7\*\* — Transient-vs-strike classifier/);
  assert.match(result.diff!, /W1-T1 → https:\/\/github\.com\/o\/r\/pull\/1/);

  // And the commit is REAL, on-disk, git-verifiable independent of the returned diff string.
  const log = execFileSync("git", ["-C", worktreePath, "log", "--oneline", "-1"], { encoding: "utf8" });
  assert.match(log, /chore\(plan\): regenerate docs\/ORIENTATION\.md/);
  const onDisk = readFileSync(join(worktreePath, "docs", "ORIENTATION.md"), "utf8");
  assert.match(onDisk, /W1-T7/);
});

test("regenerateOrientation: the commit message passes the REAL commitlint CLI (W1-T136 — the old \"rmd retro: ...\" literal did not)", () => {
  // W1-T136: "rmd" is not a valid commitlint type, so the OLD literal
  // "rmd retro: regenerate docs/ORIENTATION.md" shipped a red REQUIRED check on every
  // retro that touched ORIENTATION.md. This proves the fixed literal against the real CLI,
  // not just a string match on the log — the same class of falsifier
  // test/commit-message.test.ts uses for every other machine-built commit message.
  const worktreePath = makeWorktree();
  const gather = buildGather({ ledgerNdjson: LEDGER_PASS_1, learningsMd: "# L\n" });
  regenerateOrientation({
    worktreePath,
    generatedAt: "2026-01-01T12:00:00.000Z",
    gather,
    nextTask: fixtureTask({ id: "W1-T7", title: "Transient-vs-strike classifier" }),
  });
  const message = execFileSync("git", ["-C", worktreePath, "log", "-1", "--format=%B"], { encoding: "utf8" });
  const result = lint(message);
  assert.equal(result.status, 0, `orientation regen commit must pass commitlint:\n${message}\n${result.stdout}${result.stderr}`);
});

test("regenerateOrientation: the SECOND retro pass's diff refreshes the next task AND the shipped list — never re-shows stale state", () => {
  const worktreePath = makeWorktree();

  // Pass 1 (simulates the FIRST rmd retro run).
  const gather1 = buildGather({ ledgerNdjson: LEDGER_PASS_1, learningsMd: "# L\n" });
  const pass1 = regenerateOrientation({
    worktreePath,
    generatedAt: "2026-01-01T12:00:00.000Z",
    gather: gather1,
    nextTask: fixtureTask({ id: "W1-T7", title: "Transient-vs-strike classifier" }),
  });
  assert.equal(pass1.committed, true);

  // Pass 2 (simulates the NEXT rmd retro run, later: one more merge shipped, and
  // the next runnable task has moved on now that W1-T7 presumably merged too).
  const gather2 = buildGather({ ledgerNdjson: LEDGER_PASS_2, learningsMd: "# L\n" });
  const pass2 = regenerateOrientation({
    worktreePath,
    generatedAt: "2026-01-02T12:00:00.000Z",
    gather: gather2,
    nextTask: fixtureTask({ id: "W1-T8", title: "A different, unrelated later task" }),
  });

  assert.equal(pass2.committed, true, "the second pass must commit AGAIN — the doc keeps regenerating, never goes stale");
  assert.ok(pass2.diff);
  // THE FALSIFIER: pass 2's own commit diff shows the REFRESHED next task...
  assert.match(pass2.diff!, /\*\*W1-T8\*\* — A different, unrelated later task/);
  assert.match(pass2.diff!, /W1-T2 → https:\/\/github\.com\/o\/r\/pull\/2/);
  // ...and the diff's ADDED lines (`+`) never re-assert the now-stale W1-T7 pick —
  // a diff is a CHANGE, so the old value appears only on a removed (`-`) line, if at all.
  const addedLines = pass2.diff!.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++"));
  assert.ok(!addedLines.some((l) => l.includes("W1-T7")), "pass 2's diff must not ADD the stale pass-1 next-task pick");

  // Two real, distinct, chronologically-ordered commits — not one commit amended, not a no-op.
  const log = execFileSync("git", ["-C", worktreePath, "log", "--oneline"], { encoding: "utf8" }).trim().split("\n");
  assert.equal(log.length, 3); // seed + pass1 + pass2
  assert.equal(log.filter((l) => l.includes("chore(plan): regenerate docs/ORIENTATION.md")).length, 2);
});

test("regenerateOrientation: an UNCHANGED gather/next-task on the next pass commits NOTHING (no spurious churn)", () => {
  const worktreePath = makeWorktree();
  const gather = buildGather({ ledgerNdjson: LEDGER_PASS_1, learningsMd: "# L\n" });
  const nextTask = fixtureTask({ id: "W1-T7", title: "Transient-vs-strike classifier" });

  const first = regenerateOrientation({ worktreePath, generatedAt: "SAME", gather, nextTask });
  const second = regenerateOrientation({ worktreePath, generatedAt: "SAME", gather, nextTask });

  assert.equal(first.committed, true);
  assert.equal(second.committed, false);
  assert.equal(second.diff, undefined);
  const log = execFileSync("git", ["-C", worktreePath, "log", "--oneline"], { encoding: "utf8" }).trim().split("\n");
  assert.equal(log.length, 2); // seed + the ONE real regeneration commit, no duplicate
});

test("regenerateOrientation: an existing directory at the page path surfaces the read error", () => {
  const worktreePath = makeWorktree();
  mkdirSync(pagePathOf(worktreePath));
  const inputs = {
    worktreePath,
    generatedAt: "SAME",
    gather: buildGather({ ledgerNdjson: LEDGER_PASS_1, learningsMd: "# L\n" }),
  };

  assert.throws(() => regenerateOrientation(inputs), { code: "EISDIR" });
});

// W1-T17181: the shape W1-T16516 added by hand and a later retro dropped. It carries a `###` child, a
// fenced `## ` line and a `$&`, each of which a careless section cut or string replace would mangle.
const RECOVERED_RECORD = [
  "## W1-T15817 recovered record",
  "",
  "Source PR #21921  ",
  "",
  "### PR #21921 Acceptance block",
  "",
  "```text",
  "## not a heading $& $'",
  "```",
  "",
  "- recovered-criterion evidence: W1-T15817: a run with no per-turn usage is unmeasured",
].join("\n");

const pagePathOf = (dir: string) => join(dir, "docs", "ORIENTATION.md");

function commitPage(dir: string, page: string): void {
  writeFileSync(pagePathOf(dir), page);
  execFileSync("git", ["-C", dir, "add", "docs/ORIENTATION.md"], { encoding: "utf8" });
  execFileSync("git", ["-C", dir, "commit", "--quiet", "-m", "hand edit"], { encoding: "utf8" });
}

/** One retro pass, then the record hand-added ahead of the next-task section. */
function worktreeWithRecoveredRecord() {
  const worktreePath = makeWorktree();
  const inputs = {
    worktreePath,
    generatedAt: "2026-01-01T12:00:00.000Z",
    gather: buildGather({ ledgerNdjson: LEDGER_PASS_1, learningsMd: "# L\n" }),
    nextTask: fixtureTask({ id: "W1-T7", title: "Transient-vs-strike classifier" }),
  };
  const { content } = regenerateOrientation(inputs);
  commitPage(worktreePath, content.replace("## Next runnable task", () => `${RECOVERED_RECORD}\n\n## Next runnable task`));
  const refreshed = {
    worktreePath,
    generatedAt: "2026-01-02T12:00:00.000Z",
    gather: buildGather({ ledgerNdjson: LEDGER_PASS_2, learningsMd: "# L\n" }),
    nextTask: fixtureTask({ id: "W1-T8", title: "A different, unrelated later task" }),
  };
  return { worktreePath, inputs, refreshed };
}

test("W1-T17181 criterion 1: a recovered-record section survives the next regeneration byte-for-byte", () => {
  const { worktreePath, refreshed } = worktreeWithRecoveredRecord();
  // A human edit can supply CRLF and extra trailing blank lines; retain those bytes too.
  const tail = "## Recovered record 4 — W1-T16731\r\n\r\nsource locator  \r\n\r\n\r\n";
  commitPage(worktreePath, `${readFileSync(pagePathOf(worktreePath), "utf8")}\n\n${tail}`);

  regenerateOrientation(refreshed);

  const page = readFileSync(pagePathOf(worktreePath), "utf8");
  assert.ok(page.includes(`\n\n${RECOVERED_RECORD}\n\n${tail}## Next runnable task\n`), page);
  assert.equal(page.split(RECOVERED_RECORD).length, 2, "the record appears exactly once");
  assert.equal(page.split(tail).length, 2, "the trailing record appears exactly once");
});

test("W1-T17181 criterion 2: current state and next task refresh while the recovered record remains", () => {
  const { worktreePath, refreshed } = worktreeWithRecoveredRecord();
  writeFileSync(join(worktreePath, "MASTER-PLAN.md"), MASTER_PLAN_V1.replace(
    "PROVENANCE OR IT DOESN'T GO IN A PROMPT.", "REFRESHED invariant from the current plan.",
  ));

  const result = regenerateOrientation(refreshed);

  assert.equal(result.committed, true);
  const page = readFileSync(pagePathOf(worktreePath), "utf8");
  assert.ok(page.includes(RECOVERED_RECORD), "the record remains");
  assert.match(page, /^2 run\(s\) since the last retro marker/m);
  assert.match(page, /W1-T2 → https:\/\/github\.com\/o\/r\/pull\/2/);
  assert.match(page, /\*\*W1-T8\*\* — A different, unrelated later task/);
  assert.doesNotMatch(page, /W1-T7/, "the stale next task is gone");
  assert.match(page, /REFRESHED invariant from the current plan/);
  assert.doesNotMatch(page, /PROVENANCE OR IT DOESN'T GO IN A PROMPT/);
});

test("W1-T17181 criterion 3: unchanged inputs and preserved record produce no second commit", () => {
  const worktreePath = makeWorktree();
  commitPage(worktreePath, `# ORIENTATION\n\n${RECOVERED_RECORD}\n`);
  const inputs = { worktreePath, generatedAt: "SAME", gather: buildGather({ ledgerNdjson: LEDGER_PASS_1, learningsMd: "# L\n" }) };

  const first = regenerateOrientation(inputs);
  const head = execFileSync("git", ["-C", worktreePath, "rev-parse", "HEAD"], { encoding: "utf8" });
  const second = regenerateOrientation(inputs);

  assert.equal(first.committed, true);
  assert.equal(second.committed, false);
  assert.equal(second.content, first.content);
  assert.equal(second.diff, undefined);
  assert.equal(execFileSync("git", ["-C", worktreePath, "rev-parse", "HEAD"], { encoding: "utf8" }), head);
  assert.ok(readFileSync(pagePathOf(worktreePath), "utf8").includes(RECOVERED_RECORD), "the record is still there");
});

test("regenerateOrientation: an unclosed fence in a recovered record never swallows the generated sections", () => {
  const worktreePath = makeWorktree();
  const open = "## W1-T1 recovered record\n\n```text\nnever closed";
  commitPage(worktreePath, `${open}\n\n## Next runnable task\n\nstale pick\n`);
  const inputs = { worktreePath, generatedAt: "SAME", gather: buildGather({ ledgerNdjson: LEDGER_PASS_1, learningsMd: "# L\n" }) };

  const first = regenerateOrientation(inputs);
  const second = regenerateOrientation(inputs);

  assert.ok(first.content.includes(`${open}\n\n## Next runnable task\n`));
  assert.doesNotMatch(first.content, /stale pick/);
  assert.equal(second.committed, false, "the page must not grow on each pass");
});
