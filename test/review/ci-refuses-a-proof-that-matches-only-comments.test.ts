import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { staleAndUnknownProofs } from "#src/lib/proof-base-stale.js";

function judge(path: string, text: string, pattern: string, unreadableBase = false) {
  const cwd = mkdtempSync(join(tmpdir(), "rmd-comment-proof-"));
  try {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
    return staleAndUnknownProofs([{ claim: "new behavior", proof: `grep: ${pattern} in ${path}` }], cwd, "base", {
      showBlob: () => {
        if (unreadableBase) throw new Error("base read refused");
        return "export const before = true;\n";
      },
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test("W1-T20055 criterion 1: a proof that matches only comments is stale and the reason names the remedy", () => {
  for (const text of ["// newBehavior\n", "/*\n * newBehavior\n */\n"]) {
    const result = judge("src/example.ts", text, "newBehavior");
    assert.equal(result.stale.length, 1);
    assert.equal(result.stale[0]!.proof, "grep: newBehavior in src/example.ts");
    assert.match(result.stale[0]!.why, /every matching line is a comment/);
    assert.match(result.stale[0]!.why, /unit test:/);
    assert.match(result.stale[0]!.why, /grep on a code line/);
    assert.deepEqual(result.unknown, []);
  }
});

test("W1-T20055 criterion 2: a proof that matches a code line is judged as before", () => {
  for (const text of ["export const newBehavior = true;\n", "// newBehavior\nexport const newBehavior = true;\n"]) {
    assert.deepEqual(judge("src/example.ts", text, "newBehavior"), { stale: [], unknown: [] });
  }
});

test("W1-T20055 criterion 3: the marker proof of a refusal amendment is judged as before", () => {
  const marker = "refusal-amendment (W1-T20055, run R1,";
  assert.deepEqual(judge("plan/tasks.d/W1-T20055-example.yaml", `# ${marker} explanation\n`, marker), {
    stale: [], unknown: [],
  });
});

test("a comment-only proof preserves an unreadable base as unknown", () => {
  const result = judge("src/example.ts", "// newBehavior\n", "newBehavior", true);
  assert.deepEqual(result.stale, []);
  assert.equal(result.unknown.length, 1);
  assert.match(result.unknown[0]!.why, /base target could not be read faithfully/);
});
