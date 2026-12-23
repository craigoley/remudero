import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { loadPlanFromYaml } from "#src/lib/plan.js";
import { isScoutInvestigation, scoutFilings, scoutShard } from "#src/lib/scout-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** The record the scout drafts for `step` over a repository of these tracked files: its source files, and whether it asks for a fix. */
const draft = (t: TestContext, step: string, files: Record<string, string>) => record(step, tracked(t, files));
function tracked(t: TestContext, files: Record<string, string>): string {
  const repo = gitRepo({ scope: t, kind: "scout-parts" });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", ".");
  return repo.dir;
}
function record(step: string, repoRoot: string) {
  const task = loadPlanFromYaml(scoutShard({ step, older: 2, newer: 3, total: 5, files: [] }, "W1-T9001", [5], repoRoot).text, "draft.yaml").tasks[0]!;
  return { files: task.files!.slice(0, -1), investigation: isScoutInvestigation(task) };
}

test("a step whose first part the code adds is traced to the file that writes the rest", (t) => {
  assert.deepEqual(draft(t, "ci-friction.garden_filing_failed", {
    "src/gardener.ts": 'log(`${spec.name}.${repeat ? "skipped" : "garden_filing_failed"}`);',
    "src/other.ts": '// "garden_filing_failed"\nlog(`${name}.garden_filing_failed_twice`);',
  }), { files: ["src/gardener.ts"], investigation: false });
  assert.deepEqual(draft(t, "shadow.review.hosted_ci.unavailable", { "src/review.ts": 'log("review.hosted_ci.unavailable", {});' }),
    { files: ["src/review.ts"], investigation: false });
});

test("of the files that share an ending, the one that names the first part comes first", (t) => {
  assert.deepEqual(draft(t, "config.gardener_failed", {
    "src/a-shared.ts": "log(`${name}.gardener_failed`); log(`${name}.gardener_failed`);",
    "src/config.ts": 'const NAME = "config"; log(`${NAME}.gardener_failed`);',
  }).files, ["src/config.ts"]);
});

test("a step that several files name is filed for the file that logs it, and its text names the others", (t) => {
  const repo = tracked(t, {
    "src/lib/reader.ts": 'const a = r.step === "fix.commit_refused"; const b = steps.includes("fix.commit_refused"); new Set(["fix.commit_refused"]);',
    "src/lib/fixer.ts": 'log("fix.commit_refused", { reason });',
    "src/lib/other.ts": 'append({ run_id, step: "other.sync_failed" }); if (row.step === "other.sync_failed") stop();',
    "scripts/census.mjs": 'const STEPS = ["other.sync_failed", "other.sync_failed", "other.sync_failed"];',
    // OBSERVED on #23518: product-notes.ts looks rows up through its own helper, twice, and run-task.ts logs the step once.
    "src/lib/notes.ts": 'const refused = last("plan.relint_refused")?.violations; const again = last("plan.relint_refused");',
    "src/run-task.ts": 'log("plan.relint_refused", { stop });',
  });
  for (const [step, writer, reader] of [["fix.commit_refused", "src/lib/fixer.ts", "src/lib/reader.ts"], ["other.sync_failed", "src/lib/other.ts", "scripts/census.mjs"],
    ["plan.relint_refused", "src/run-task.ts", "src/lib/notes.ts"]] as const) {
    const [filing] = scoutFilings([{ step, older: 2, newer: 3, total: 5, files: [] }], () => "W1-T9001", repo);
    assert.equal(filing!.refused, undefined, `${step} is filed, not refused for its size`);
    const task = loadPlanFromYaml(filing!.text, "draft.yaml").tasks[0]!;
    assert.deepEqual(task.files!.slice(0, -1), [writer]);
    assert.match(task.rationale!, new RegExp(`locate this step in: ${writer}, ${reader}`));
  }

  // Five files: the writer is declared, and the text leaves out none of the four that only read the step.
  const readers = ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"];
  const many = tracked(t, { ...Object.fromEntries(readers.map((file) => [file, 'if (row.step === "wide.sync_failed") use(["wide.sync_failed"]);'])), "src/z-writer.ts": 'log("wide.sync_failed");' });
  const task = loadPlanFromYaml(scoutFilings([{ step: "wide.sync_failed", older: 2, newer: 3, total: 5, files: [] }], () => "W1-T9001", many)[0]!.text, "draft.yaml").tasks[0]!;
  assert.deepEqual(task.files!.slice(0, -1), ["src/z-writer.ts"]);
  assert.ok(task.rationale!.includes(["src/z-writer.ts", ...readers].join(", ")), task.rationale);
});

test("a step handed to its log by an optional call, a constant or a condition is still traced to its writer", (t) => {
  for (const [step, code] of [["a.sync_failed", 'ctx.log?.("a.sync_failed", {});'], ["b.sync_failed", 'const STEP = "b.sync_failed";'],
    ["d.sync_failed", 'opts.log?.({ event: "d.sync_failed", reason });'],
    ["e.sync_failed", 'record(args.log, "e.sync_failed", { lane });'],
    ["f.sync_failed", 'log(ok ? "f.synced" : "f.sync_failed");'], ["c.sync_failed", 'log(ok ? "c.done" : pick()); return bad ? "c.sync_failed" : "c.skipped";']] as const) {
    assert.deepEqual(draft(t, step, { "src/a-reader.ts": `if (row.step !== "${step}") skip(); if (row.step === "${step}") use();`, "src/writer.ts": code }).files, ["src/writer.ts"], step);
  }
});

test("rows that name several files are filed for the first of them", () => {
  const { text, refused } = scoutShard({ step: "widget.sync_failed", older: 2, newer: 3, total: 5, files: ["src/lib/a.ts", "src/lib/b.ts"] }, "W1-T9001", [5]);
  assert.equal(refused, undefined);
  assert.deepEqual(loadPlanFromYaml(text, "draft.yaml").tasks[0]!.files!.slice(0, -1), ["src/lib/a.ts"]);
  assert.match(text, /src\/lib\/a\.ts, src\/lib\/b\.ts/);
});

test("a whole step name still wins over its parts", (t) => {
  assert.deepEqual(draft(t, "fix.push_failed", { "src/fix.ts": 'log("fix.push_failed");', "src/part.ts": 'log("push_failed"); log("push_failed");' }).files, ["src/fix.ts"]);
});

test("a one-word ending or a step list in a data file names no writer, so the record stays an investigation", (t) => {
  assert.deepEqual(draft(t, "widget.failed", { "src/a.ts": 'log("failed");', "src/b.ts": "log(`${name}.failed`);" }), { files: [], investigation: true });
  assert.deepEqual(draft(t, "widget.sync_failed", { "scripts/baseline.json": '["widget.sync_failed"]' }), { files: [], investigation: true });
});

test("the two steps filed only to locate their writer are located in this repository", () => {
  for (const step of ["ci-friction.garden_filing_failed", "shadow.review.hosted_ci.unavailable"]) {
    const { files, investigation } = record(step, REPO_ROOT);
    assert.deepEqual([files.length > 0, investigation], [true, false], step);
  }
});
