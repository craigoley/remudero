/** W1-T19782: a hand build's pull request text keeps the guard mark of its task file and names the task that backs it. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// @ts-expect-error -- plain .mjs script, no type declarations
import { renderHandBuildBody } from "#scripts/hand-build-body.mjs";
import { parseAcceptanceBlock } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const TASK = `- id: W1-T900001
  title: "A fixture"
  acceptance:
    - claim: "The new thing works"
      proof: "unit test: W1-T900001 criterion 1"
    - claim: "invariant:old-thing-stays - the old thing | still works"
      proof: "unit test: W1-T900001 criterion 2"
      kind: guard
`;
const PROSE = "## What changed\n\n- One thing.\n\n## Decisions\n\n- None.\n";
const file = { path: "/somewhere/W1-T900001-a-fixture.yaml", text: TASK };
const taskLines = (body: string): string[] => body.split("\n").filter((line) => line.startsWith("Remudero-Task:"));

test("W1-T19782 criterion 1: the text of a code pull request keeps each guard mark and names its one task", () => {
  const body = renderHandBuildBody(PROSE, "code", [file]) as string;
  assert.deepEqual(parseAcceptanceBlock(body).map((c) => [c.claim, c.proof, (c as { kind?: string }).kind]), [
    ["The new thing works", "unit test: W1-T900001 criterion 1", undefined],
    ["invariant:old-thing-stays - the old thing | still works", "unit test: W1-T900001 criterion 2", "guard"],
  ]);
  assert.deepEqual(taskLines(body), ["Remudero-Task: W1-T900001"]);
  assert.ok(body.indexOf("## What changed") < body.indexOf("Acceptance:") && body.indexOf("Acceptance:") < body.indexOf("## Decisions"));
  const named = renderHandBuildBody(`${PROSE}\nRemudero-Task: W1-T900001\n`, "code", [file]) as string;
  assert.equal(taskLines(named).length, 1, "a task line in the prose is not written twice");
  assert.throws(() => renderHandBuildBody(PROSE, "code", [file, file]), /one task/);
});

test("W1-T19782 criterion 2: a plan-only text carries no guard mark and no task line, and a wrong call says why", (t) => {
  const filing = renderHandBuildBody(PROSE, "filing", [file]) as string;
  assert.deepEqual(parseAcceptanceBlock(filing).map((c) => c.proof), ["grep: W1-T900001 in plan/tasks.d/W1-T900001-a-fixture.yaml"]);
  assert.equal(/kind: guard|Remudero-Task:/.test(filing), false);
  assert.throws(() => renderHandBuildBody(PROSE, "withdraw", [file]), /not "withdrawn"/);
  const retired = { path: file.path, text: `${TASK}  retirement: withdrawn\n  superseded_by: W1-T900002\n` };
  assert.match(renderHandBuildBody(PROSE, "withdraw", [retired]) as string, /grep: superseded_by: W1-T900002 in/);

  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t19782-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const why = join(dir, "why.md"), task = join(dir, "W1-T900001-a-fixture.yaml");
  writeFileSync(why, PROSE);
  writeFileSync(task, TASK);
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", "scripts/hand-build-body.mjs", ...args], { encoding: "utf8" });
  const good = run(why, "code", task);
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout, renderHandBuildBody(PROSE, "code", [{ path: task, text: TASK }]));
  const bad = run(why, "other", task);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /hand-build-body: unknown mode "other"/);
  assert.equal(bad.stdout, "");
  const macros = join(dir, "macros.yaml");
  writeFileSync(macros, "macros:\n  - name: example\n");
  const nonTask = run(why, "filing", macros);
  assert.equal(nonTask.status, 1);
  assert.match(nonTask.stderr, /hand-build-body: .*expected a valid task id/);
  assert.equal(nonTask.stdout, "");
  const malformedAcceptance = join(dir, "W1-T900002-malformed.yaml");
  writeFileSync(malformedAcceptance, "- id: W1-T900002\n  title: malformed\n  acceptance: broken\n");
  const malformed = run(why, "code", malformedAcceptance);
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /expected non-empty acceptance criteria/);
  assert.equal(malformed.stdout, "");
});

test("W1-T19782 criterion 3: the hand-build procedure names the script in this repository", () => {
  for (const path of ["settings/macros.yaml", ".claude/skills/hand-build-ship/SKILL.md"]) {
    const text = readFileSync(path, "utf8");
    assert.match(text, /node --import tsx scripts\/hand-build-body\.mjs <why-file> code/, path);
    assert.equal(text.includes("mkbody.mjs"), false, path);
  }
});
