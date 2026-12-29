import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acceptanceAuthorTimeCheck, wrappedGrepPattern } from "#src/lib/review.js";
import { checkAcceptanceCommand, wrappedGrepBodyRepair } from "#test/helpers/run-task-test.js";

// @ts-expect-error The JavaScript gate has no declaration file.
const { evaluateGate } = await import("#scripts/acceptance-author-gate.mjs") as {
  evaluateGate: (input: { body: string }) => { ok: boolean; defect?: string; message: string };
};

const bareProof = "grep: wrappedGrepPattern in src/lib/review.ts";
const wrappedProof = 'grep: "wrappedGrepPattern", in src/lib/review.ts';
const suggestion = "use: grep: wrappedGrepPattern in <path>";

function bodyFor(proof: string): string {
  return `## Why\n\nThe pattern exists.\n\n## Acceptance\n\n- claim: the pattern exists\n  proof: ${proof}\n`;
}

test("W1-T9277: a quoted grep pattern with a trailing comma is a wrapped pattern", () => {
  for (const delimiter of ['"', "'", "`"]) {
    const proof = `grep: ${delimiter}wrappedGrepPattern${delimiter}, \t in src/lib/review.ts`;
    assert.deepEqual(wrappedGrepPattern(proof), { delimiter, bare: "wrappedGrepPattern" }, proof);
  }
  const advisory = acceptanceAuthorTimeCheck(bodyFor(wrappedProof));
  assert.equal(advisory.ok, true);
  assert.ok(advisory.message.includes("grep: wrappedGrepPattern in <path>"), advisory.message);
});

test("W1-T9277: the gate refuses the trailing-comma form and the body repair unwraps it", () => {
  const body = bodyFor(wrappedProof);
  const gate = evaluateGate({ body });
  const repair = wrappedGrepBodyRepair(body);
  assert.deepEqual(
    { ok: gate.ok, defect: gate.defect, repair },
    { ok: false, defect: "proof-shape", repair: { defect: "proof-shape", repairedBody: bodyFor(bareProof) } },
  );
  assert.ok(gate.message.includes(suggestion), gate.message);
  assert.equal(evaluateGate({ body: bodyFor(bareProof) }).ok, true);
});

test("W1-T9277: check-acceptance names the trailing-comma form before the PR opens", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-check-acceptance-comma-"));
  const bodyPath = join(dir, "body.md");
  const lines: string[] = [];
  const log = console.log;
  try {
    writeFileSync(bodyPath, bodyFor(wrappedProof));
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    const code = checkAcceptanceCommand([bodyPath], { planPath: join(dir, "no-plan.yaml") });
    const output = lines.join("\n");
    assert.equal(code, 1, output);
    assert.match(output, /REFUSED by acceptance-author-gate \(proof-shape\)/);
    assert.ok(output.includes(suggestion), output);
  } finally {
    console.log = log;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T9277: a bare comma or an inner quote is not a wrap", () => {
  for (const pattern of ["foo,", 'a "b", c', '"a" b,', '"a "b"",', '"a", b', '"a",,', '"",', ""]) {
    assert.equal(wrappedGrepPattern(`grep: ${pattern} in src/lib/review.ts`), undefined, pattern);
  }
});
