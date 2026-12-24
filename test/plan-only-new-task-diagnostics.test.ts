import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  promoteIntroducedPlanOnlyDiagnostics,
  type LintViolation,
} from "../src/lib/task-linter.js";
import { lintPlanCommand } from "../src/run-task.js";
import { isolatedCheckout } from "./helpers/isolated-checkout.js";

const FIXTURE = isolatedCheckout(process.cwd());

test.after(() => FIXTURE.cleanup());

const diagnostic = (check: LintViolation["check"], message = `${check} finding`): LintViolation => ({
  check,
  severity: "warn",
  message,
});

test("W1-T3814: each named diagnostic blocks when introduced on a new shard", () => {
  for (const check of ["shared-proof", "call-site", "proof-scope"] as const) {
    const [result] = promoteIntroducedPlanOnlyDiagnostics([diagnostic(check)], undefined, true);
    assert.equal(result.severity, "block", check);
    assert.match(result.message, /introduced by this plan-only shard/);
  }
});

test("W1-T3814: an inherited diagnostic remains a visible warning", () => {
  const head = diagnostic("shared-proof", "same historical warning");
  const [result] = promoteIntroducedPlanOnlyDiagnostics([head], [head], false);
  assert.deepEqual(result, head);
});

test("W1-T3814: a changed shard with a new diagnostic fails closed, while unrelated checks stay unchanged", () => {
  const inherited = diagnostic("proof-scope", "old warning");
  const newWarning = diagnostic("proof-scope", "new warning");
  const unrelated = diagnostic("duplicate-title");
  const result = promoteIntroducedPlanOnlyDiagnostics(
    [inherited, newWarning, unrelated],
    [inherited],
    false,
  );
  assert.equal(result[0].severity, "warn");
  assert.equal(result[1].severity, "block");
  assert.equal(result[2].severity, "warn");
});

test("W1-T3814: a clean new shard stays clean", () => {
  assert.deepEqual(promoteIntroducedPlanOnlyDiagnostics([], undefined, true), []);
});

test("W1-T3814: the real --base plan-only path blocks an introduced shared-proof diagnostic", async () => {
  const shardDir = join(FIXTURE.root, "plan", "tasks.d");
  mkdirSync(shardDir, { recursive: true });
  const shardPath = join(shardDir, "W1-T3814-fixture.yaml");
  const proof = "unit test: test/plan-only-new-task-diagnostics.test.ts";
  writeFileSync(
    shardPath,
    [
      "- id: W1-T3814-FIXTURE",
      '  title: "plan-only diagnostic fixture"',
      "  repo: remudero",
      "  depends_on: []",
      "  type: implement",
      "  verify: auto",
      "  risk: low",
      "  status: queued",
      "  attempts: 0",
      "  origin: architect",
      "  files: [src/lib/task-linter.ts]",
      "  acceptance:",
      '    - claim: "first criterion"',
      `      proof: "${proof}"`,
      '    - claim: "second criterion"',
      `      proof: "${proof}"`,
      "",
    ].join("\n"),
  );
  const base = execFileSync("git", ["-C", FIXTURE.root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", FIXTURE.root, "add", "plan/tasks.d/W1-T3814-fixture.yaml"]);
  execFileSync("git", ["-C", FIXTURE.root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "fixture(plan): add diagnostic shard"]);

  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = (message?: unknown) => void lines.push(String(message));
  console.warn = (message?: unknown) => void lines.push(String(message));
  console.error = (message?: unknown) => void lines.push(String(message));
  try {
    const exitCode = await lintPlanCommand(["--plan", join(FIXTURE.root, "plan", "tasks.yaml"), "--base", base], {
      repoRoot: FIXTURE.root,
      offline: true,
    });
    assert.equal(exitCode, 1, lines.join("\n"));
    const output = lines.join("\n");
    assert.match(output, /W1-T3814-FIXTURE/);
    assert.match(output, /\[shared-proof\]/);
    assert.match(output, /introduced by this plan-only shard/);
  } finally {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  }
});

// W1-T17762's hold named its own pull request, core 23676. Ending it was refused at 09:18Z on 2026-12-24 for two unmarked
// `invariant:` claims main's copy already had: "2 violation(s) (0 pre-existing on base)".
const HOLD = "  dispatch_hold: true\n";
const UNMARKED = "invariant:the-reader-stays: the reader answers as before";
interface Shape { hold?: boolean; claims?: readonly string[]; design?: string }
const shard = (id: string, { hold = false, claims = [UNMARKED], design = "INVARIANT the-reader-stays: the reader answers as before" }: Shape) => `- id: ${id}
  title: "inherited finding fixture ${id}"
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  risk: low
${hold ? HOLD : ""}  status: queued
  attempts: 0
  origin: architect
  files: [src/lib/plan.ts]
  design: |
    ${design}
  acceptance:
    - claim: "the build adds the new behaviour"
      proof: "unit test: ${id} the new behaviour is there"
${claims.map((claim, i) => `    - claim: "${claim}"\n      proof: "unit test: ${id} claim ${i} still holds"\n`).join("")}`;

/** Commit `before` as main's record, then `after` as a plan-only edit of it, and lint the edit as its pull request is linted. */
async function lintEdit(id: string, before: Shape, after: Shape): Promise<{ exitCode: number; output: string }> {
  const git = (...args: string[]) => execFileSync("git", ["-C", FIXTURE.root, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8" }).trim();
  const rel = `plan/tasks.d/${id}-fixture.yaml`;
  mkdirSync(join(FIXTURE.root, "plan", "tasks.d"), { recursive: true });
  for (const shape of [before, after]) {
    writeFileSync(join(FIXTURE.root, rel), shard(id, shape));
    git("add", rel);
    git("commit", "-q", "-m", `fixture(plan): ${id}`);
  }
  const lines: string[] = [];
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (m?: unknown) => void lines.push(String(m));
  try {
    const exitCode = await lintPlanCommand(["--plan", join(FIXTURE.root, "plan", "tasks.yaml"), "--base", git("rev-parse", "HEAD~1")], { repoRoot: FIXTURE.root, offline: true });
    return { exitCode, output: lines.join("\n") };
  } finally {
    Object.assign(console, original);
  }
}

test("W1-T18630 criterion 1: an edit that only ends a hold passes the lint although main's record has an unmarked invariant claim", async () => {
  const { exitCode, output } = await lintEdit("W1-T9918630", { hold: true }, {});
  assert.match(output, /⚠ W1-T9918630: \[invariant-unguarded\]/, "the finding stays visible");
  assert.doesNotMatch(output, /introduced by this plan-only shard/);
  assert.equal(exitCode, 0, output);
});

test("W1-T18630 criterion 2: a design finding main's record already has is counted as pre-existing", async () => {
  // The design names an invariant no claim maps, which blocks under the same flag.
  const design = "INVARIANT nobody-maps-this: it holds";
  const { output } = await lintEdit("W1-T9918631", { hold: true, design }, { design });
  const [, all, inherited] = /✗ W1-T9918631: (\d+) violation\(s\) \((\d+) pre-existing on base/.exec(output) ?? assert.fail(output);
  assert.ok(Number(all) > 0);
  assert.equal(inherited, all);
});

test("W1-T18630 criterion 3: a finding the edit adds is still refused, beside one main already has", async () => {
  const added = "invariant:the-writer-stays: the writer answers as before";
  const design = "INVARIANT the-reader-stays: it holds\n    INVARIANT the-writer-stays: it holds";
  const { exitCode, output } = await lintEdit("W1-T9918632", {}, { claims: [UNMARKED, added], design });
  assert.equal(exitCode, 1, output);
  const introduced = output.split("\n").filter((line) => line.includes("introduced by this plan-only shard"));
  assert.equal(introduced.length, 1, output);
  assert.match(introduced[0]!, /acceptance claim 3 is an invariant/);
});
