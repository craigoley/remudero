import assert from "node:assert/strict";
import { test } from "node:test";
import { renderFixPrompt } from "#src/lib/prompt-render.js";
import { ADDITIVE_REGISTRATION_SURFACES, COMMAND_REGISTRY } from "#src/lib/sweep.js";

const prompt = (files: string[], name: string, logTail = "missing registration") => renderFixPrompt({
  task: { id: "W1-T13558", title: "fixture", files }, round: 1, branch: "run-W1-T13558-1",
  evidence: { ciFailures: [{ name, logTail }] },
});
const exception = (text: string) => {
  const start = text.indexOf("ADDITIVE REGISTRATION EXCEPTION");
  assert.notEqual(start, -1, "positive control: the exception rendered");
  return text.slice(start, text.indexOf("The harness validates the diff", start));
};
const verbRows = ADDITIVE_REGISTRATION_SURFACES.filter((row) => "prVerbsOnly" in row);

test("W1-T13558 criterion 1: the exception names every prVerbsOnly surface as taking only the verbs the PR's diff adds", () => {
  assert.equal(verbRows.length, 3, "positive control: the table marks the three verb surfaces");
  const text = exception(prompt(["src/lib/worker.ts"], "ledger-literal-census"));
  for (const row of verbRows) assert.ok(text.includes(row.path), row.path);
  assert.match(text, /take only rows for the COMMANDS verbs this pull request's own diff adds/);
  assert.ok(text.includes(`${COMMAND_REGISTRY.path} gains between the merge base and HEAD`));
  assert.match(text, /A row for any other verb, an edited or removed row, or any other edit in those files is refused as an instrument path/);
  // The surfaces come from the table, not a second list: a surface not marked prVerbsOnly is not named in that sentence.
  const sentence = text.slice(text.indexOf("take only rows"), text.indexOf("is refused as an instrument path"));
  const before = text.slice(0, text.indexOf("take only rows"));
  for (const row of ADDITIVE_REGISTRATION_SURFACES.filter((r) => !("prVerbsOnly" in r))) {
    assert.ok(!sentence.includes(row.path), row.path);
    assert.ok(!before.slice(before.lastIndexOf("You MAY save")).includes(row.path), row.path);
  }
});

test("W1-T13558 criterion 2: the exception states the one row form each surface admits", () => {
  const text = exception(prompt(["src/lib/worker.ts"], "console-parity-ratchet", "CLI_ONLY has no row for new-verb"));
  const clause = (path: string) => {
    const row = ADDITIVE_REGISTRATION_SURFACES.find((r) => r.path === path)!;
    const at = text.indexOf(`${path} (${row.literal}`);
    assert.notEqual(at, -1, path);
    return text.slice(at, text.indexOf(")", text.indexOf("none for a verb the table already holds", at)));
  };
  assert.match(clause("scripts/console-parity-ratchet.mjs"), /a top-level key-to-reason string entry/);
  assert.match(clause("scripts/console-parity-baseline.json"), /a bare verb string/);
  const guide = clause("docs/operator-guide.md");
  assert.match(guide, /one table row under the `\| Command \| What it does \|` header that begins with the verb's `rmd <verb>` invocation and names no other rmd verb/);
  for (const path of verbRows.map((row) => row.path)) {
    assert.match(clause(path), /one row per verb, none for a verb the table already holds/, path);
  }
});

test("W1-T13558 criterion 3: other registration surfaces and the render condition read as today", () => {
  const text = exception(prompt(["src/lib/worker.ts"], "ledger-literal-census"));
  for (const row of ADDITIVE_REGISTRATION_SURFACES.filter((r) => !("prVerbsOnly" in r))) {
    const rendered = `${row.path} (${row.literal}${"shrinkOnly" in row ? "; removed rows only" : ""})`;
    assert.ok(text.includes(rendered), rendered);
  }
  assert.match(text, /An edited or deleted existing row in a registry, changes outside its literal, or baseline growth remain out of scope\./);
  assert.doesNotMatch(prompt(["plan/tasks.d/task.yaml"], "ledger-literal-census"), /ADDITIVE_REGISTRATION_SURFACES/);
  assert.doesNotMatch(prompt(["src/lib/worker.ts"], "typecheck"), /ADDITIVE_REGISTRATION_SURFACES/);
  assert.match(prompt(["src/lib/worker.ts"], "typecheck", "see scripts/console-parity-ratchet.mjs"), /ADDITIVE_REGISTRATION_SURFACES/);
});
