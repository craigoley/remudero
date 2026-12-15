// A recon task that names ledger steps gets a read-only extract of those rows in its checkout, because a worker
// cannot read the state directory; without it the report says "unmeasured" and the PR stalls on review.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { LEDGER_EVIDENCE_DIR, prepareLedgerEvidenceBlock, stageLedgerEvidence } from "#src/lib/ledger-evidence.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { implementPromptParts, renderImplementPromptWithParts } from "#src/lib/prompt-render.js";
import { excludeNodeModulesFromGit } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-15T00:00:00.000Z");
const iso = (hoursAgo: number) => fixedClock(NOW - hoursAgo * 3_600_000).iso();
const SPEC = { steps: ["deps.installed", "review.proof_install"], window_days: 1 };

function fixture() {
  const ledger = writeLedger([
    { ts: iso(2), step: "deps.installed", run_id: "W1-T1-1", hash: "h1", duration_ms: 9 },
    { ts: iso(3), step: "worker.activity", run_id: "W1-T1-1" },
    { ts: iso(-1), step: "deps.installed", run_id: "after-window" },
  ], { rotations: [
    { at: iso(5), gz: true, rows: [{ ts: iso(6), step: "review.proof_install", install: "reused", checkout: "/c" }] },
    { at: iso(40), gz: true, rows: [{ ts: iso(41), step: "deps.installed", run_id: "before-window" }] },
  ] });
  const worktree = gitRepo({ kind: "ledger-evidence-wt" }).dir;
  return { ledger, worktree, done: () => { rmSync(ledger.dir, { recursive: true, force: true }); rmSync(worktree, { recursive: true, force: true }); } };
}

test("a recon task that names ledger steps gets their rows inside its window, from live and rotated files", async () => {
  const f = fixture();
  try {
    const staged = await stageLedgerEvidence({ stateDir: f.ledger.dir, worktreePath: f.worktree, taskId: "W1-T1", spec: SPEC, nowMs: NOW });
    const rows = readFileSync(join(f.worktree, LEDGER_EVIDENCE_DIR, "W1-T1.ledger.ndjson"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => r.step).sort(), ["deps.installed", "review.proof_install"]);
    assert.equal(staged.rows, 2);
    assert.deepEqual(staged.byStep, { "deps.installed": 1, "review.proof_install": 1 });
    assert.equal(staged.windowStart, "2026-12-14T00:00:00.000Z");
    assert.equal(staged.windowEnd, "2026-12-15T00:00:00.000Z");
    assert.equal(staged.sourcesRead.live, 1);
    assert.ok(staged.sourcesRead.gzip >= 1, "the rotation inside the window was opened");
    const summary = JSON.parse(readFileSync(staged.summaryPath, "utf8"));
    assert.equal(summary.rows, 2);
  } finally { f.done(); }
});

test("a recon task that names ledger steps is told the extract's path and coverage in its implement prompt", async () => {
  const f = fixture();
  const logged: string[] = [];
  try {
    const block = await prepareLedgerEvidenceBlock({ id: "W1-T1", ledger_evidence: SPEC },
      { stateDir: f.ledger.dir, worktreePath: f.worktree, nowMs: NOW }, (step) => logged.push(step));
    assert.match(block, /LEDGER EVIDENCE for W1-T1: the daemon extracted 2 host ledger rows/);
    assert.match(block, /deps\.installed=1, review\.proof_install=1/);
    assert.deepEqual(logged, ["ledger_evidence.staged"]);
    const status = execFileSync("git", ["-C", f.worktree, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" });
    assert.equal(status, "", "the extract is invisible to git, so the scope guard never counts it as an edit");
    const [task] = parseTasksFromYaml(`- id: W1-T1\n  title: t\n  repo: remudero\n  type: recon\n  verify: auto\n  status: queued\n  attempts: 0\n  ledger_evidence:\n    steps: [deps.installed]\n    window_days: 1\n`, "fixture");
    const { prompt, parts } = renderImplementPromptWithParts(task, "", "run", "", "", "", "", false, "", "", block);
    assert.ok(prompt.includes(block));
    assert.ok(parts.some((p) => p.name === "ledger_evidence"));
    const directParts = implementPromptParts(task, "", "run", "", "", "", "", false, "", "", block);
    assert.ok(directParts.some((p) => p.name === "ledger_evidence" && p.value === block));
    assert.equal(renderImplementPromptWithParts(task, "", "run").parts.some((p) => p.name === "ledger_evidence"), false);
  } finally { f.done(); }
});

test("a task that names no ledger steps stages nothing and its prompt is unchanged", async () => {
  const f = fixture();
  try {
    const block = await prepareLedgerEvidenceBlock({ id: "W1-T1" }, { stateDir: f.ledger.dir, worktreePath: f.worktree, nowMs: NOW },
      () => { throw new Error("must not log"); });
    assert.equal(block, "");
    assert.equal(existsSync(join(f.worktree, LEDGER_EVIDENCE_DIR)), false);
  } finally { f.done(); }
});

test("an unreadable ledger or a failed git exclude tells the worker to report the figures unmeasured", async () => {
  const f = fixture();
  const notGit = mkdtempSync(join(tmpdir(), "rmd-ledger-evidence-nogit-"));
  const logged: string[] = [];
  try {
    const failedExclude = await prepareLedgerEvidenceBlock({ id: "W1-T1", ledger_evidence: SPEC },
      { stateDir: f.ledger.dir, worktreePath: notGit, nowMs: NOW }, (step) => logged.push(step));
    assert.match(failedExclude, /could not extract .* kept out of git/);
    assert.equal(existsSync(join(notGit, LEDGER_EVIDENCE_DIR)), false, "nothing is written where git would see it");
    const failedRead = await prepareLedgerEvidenceBlock({ id: "W1-T1", ledger_evidence: SPEC },
      { stateDir: f.ledger.dir, worktreePath: f.worktree, nowMs: NOW, open: () => { throw new Error("EACCES ledger"); } },
      (step) => logged.push(step));
    assert.match(failedRead, /could not extract .*EACCES ledger.* unmeasured/);
    assert.deepEqual(logged, ["ledger_evidence.unavailable", "ledger_evidence.unavailable"]);
  } finally { f.done(); rmSync(notGit, { recursive: true, force: true }); }
});

test("the extract directory is excluded from git by its own pattern beside node_modules", () => {
  const written: string[] = [];
  const result = excludeNodeModulesFromGit("/wt", { commonDir: () => "/common", read: () => "node_modules\n", write: (_p, b) => written.push(b), mkdir: () => {} },
    `/${LEDGER_EVIDENCE_DIR}/`);
  assert.equal(result, "added");
  assert.equal(written[0], "node_modules\n/.rmd-evidence/\n");
  assert.equal(excludeNodeModulesFromGit("/wt", { commonDir: () => "/common", read: () => "node_modules\n", write: () => { throw new Error("no"); }, mkdir: () => {} }), "already-excluded");
});

test("a task record whose ledger_evidence names no steps or no whole-day window is refused at load", () => {
  const record = (body: string) => `- id: W1-T1\n  title: t\n  repo: remudero\n  type: recon\n  verify: auto\n  status: queued\n  attempts: 0\n  ledger_evidence:\n${body}`;
  assert.throws(() => parseTasksFromYaml(record("    steps: []\n    window_days: 1\n"), "fixture"), /ledger_evidence requires steps/);
  assert.throws(() => parseTasksFromYaml(record("    steps: [deps.installed]\n    window_days: 0.5\n"), "fixture"), /ledger_evidence requires/);
  assert.throws(() => parseTasksFromYaml(record("    steps: ['a b']\n    window_days: 1\n"), "fixture"), /ledger_evidence requires/);
  const [task] = parseTasksFromYaml(record("    steps: [deps.installed, deps.installed]\n    window_days: 7\n"), "fixture");
  assert.deepEqual(task.ledger_evidence, { steps: ["deps.installed"], window_days: 7 });
});
