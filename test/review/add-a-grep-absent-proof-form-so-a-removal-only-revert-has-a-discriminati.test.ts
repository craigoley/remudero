import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { execWhitelistedProof, isDialectPrefixed, parseWhitelistedProof } from "#src/lib/review.js";
import { proofDialectViolations, proofResolvabilityViolations } from "#src/lib/task-linter.js";
import type { Task } from "#src/lib/plan.js";

/** A real checkout-shaped directory holding one file; the REAL default spawner runs `grep` over it. */
function checkout(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}grep-absent-`));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "target.ts"), content);
  return dir;
}

function run(proof: string, dir: string): ReturnType<typeof execWhitelistedProof> {
  const parsed = parseWhitelistedProof(proof);
  assert.notEqual(parsed, null, `proof must parse: ${proof}`);
  return execWhitelistedProof(parsed!, dir);
}

function taskWith(proof: string): Task {
  return {
    id: "FIX-GREP-ABSENT",
    title: "t",
    repo: "remudero",
    depends_on: [],
    type: "implement",
    verify: "auto",
    risk: "medium",
    status: "queued",
    attempts: 0,
    origin: "architect",
    files: ["src/lib/example.ts"],
    acceptance: [{ claim: "the line is gone", proof }],
  } as Task;
}

test("W1-T15604 criterion 1: grep-absent passes only when the pattern occurs zero times in the file at the head", () => {
  const dir = checkout("export const kept = 1;\n");
  try {
    const parsed = parseWhitelistedProof("grep-absent: removedSymbol in src/target.ts");
    assert.equal(parsed?.kind, "grep");
    assert.equal(parsed?.absent, true);
    assert.deepEqual(parsed?.args, ["-arn", "--", "removedSymbol", "src/target.ts"]);
    assert.equal(run("grep-absent: removedSymbol in src/target.ts", dir), "pass");
    assert.equal(parseWhitelistedProof("grep-absent: removedSymbol")?.kind, undefined, "no in-path target never parses");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T15604 criterion 2: grep-absent fails when the pattern still occurs in its file", () => {
  const dir = checkout("export const removedSymbol = 1;\nexport const kept = 2;\n");
  try {
    const proof = parseWhitelistedProof("grep-absent: removedSymbol in src/target.ts")!;
    assert.equal(execWhitelistedProof(proof, dir), "fail");
    assert.deepEqual(proof.matchedLines, ["1:export const removedSymbol = 1;"]);
    // A missing target is grep exit 2: it could not look, so it is no evidence of absence.
    assert.throws(() => run("grep-absent: removedSymbol in src/missing.ts", dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T15604 criterion 3: the linter admits grep-absent and refuses one without an in-path target", () => {
  assert.equal(isDialectPrefixed("grep-absent: foo in src/a.ts"), true);
  assert.deepEqual(proofDialectViolations(taskWith("grep-absent: removedSymbol in src/lib/example.ts")), []);
  assert.deepEqual(proofResolvabilityViolations(taskWith("grep-absent: removedSymbol in src/lib/example.ts")), []);
  for (const bad of ["grep-absent: removedSymbol", "grep-absent: removedSymbol in ../x.ts", "grep-absent: x in /etc/passwd"]) {
    const dialect = proofDialectViolations(taskWith(bad));
    assert.equal(dialect.length, 1, bad);
    assert.equal(dialect[0]!.check, "proof-dialect");
    assert.equal(dialect[0]!.severity, "block");
    assert.match(dialect[0]!.message, /grep-absent/);
  }
  assert.equal(proofResolvabilityViolations(taskWith("grep-absent: removedSymbol")).length, 1);
});

test("W1-T15604 criterion 4: grep proofs keep their verdict and grep-absent inverts presence", () => {
  const present = checkout("export const here = 1;\n");
  const gone = checkout("export const other = 1;\n");
  try {
    const grep = parseWhitelistedProof("grep: here in src/target.ts")!;
    assert.equal(grep.absent, undefined, "a plain grep proof is not flagged absent");
    assert.deepEqual(grep.args, ["-arn", "--", "here", "src/target.ts"]);
    assert.equal(grep.label, "here in src/target.ts");
    assert.equal(parseWhitelistedProof("grep: here")?.kind, undefined, "grep still needs its in-path target");
    assert.equal(execWhitelistedProof(grep, present), "pass");
    assert.equal(execWhitelistedProof(parseWhitelistedProof("grep: here in src/target.ts")!, gone), "fail");
    // Same pattern, same file: the two dialects give opposite verdicts in both worlds.
    assert.equal(run("grep-absent: here in src/target.ts", present), "fail");
    assert.equal(run("grep-absent: here in src/target.ts", gone), "pass");
    // A minimum match count is a presence claim and has no meaning on an absence proof.
    assert.equal(parseWhitelistedProof("grep-absent: here in src/target.ts >= 2"), null);
  } finally {
    rmSync(present, { recursive: true, force: true });
    rmSync(gone, { recursive: true, force: true });
  }
});
