import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import { fileRatificationDraft, inboxDraftExampleFragmentYaml, writeRatificationShards } from "#src/lib/inbox.js";
import { loadPlan } from "#src/lib/plan.js";

const known = new Set(["remudero", "none"]);
const task = (id: string, deps = "[]", refs = "") => inboxDraftExampleFragmentYaml()
  .replaceAll("NEW-1", id).replace("depends_on: []", `depends_on: ${deps}${refs}`);

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "rmd-t13686-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const destination = join(root, "catalog");
  const publicRoot = join(root, "public");
  for (const dir of [destination, publicRoot]) {
    fs.mkdirSync(join(dir, "plan", "tasks.d"), { recursive: true });
    fs.mkdirSync(join(dir, "src", "lib"), { recursive: true });
    fs.writeFileSync(join(dir, "src", "lib", "plan.ts"), "");
    fs.writeFileSync(join(dir, "MASTER-PLAN.md"), "# Master plan\n");
    fs.writeFileSync(join(dir, "plan", "tasks.yaml"), `${task("W1-T100")}\n`);
  }
  fs.writeFileSync(join(publicRoot, "plan", "tasks.yaml"), ["W1-T100", "W1-T900", "W1-T901", "W1-T902"].map(id => task(id)).join("\n"));
  fs.writeFileSync(join(destination, "plan", "tasks.d", "W1-T101.yaml"), `${task("W1-T101")}\n`);
  return { destination, publicRoot };
}

const fragment = () => [
  task("W1-T200", "[W1-T900, W1-T100, W1-T201, W1-T901, W1-T900, W1-T101]",
    "\n  plan_refs: [W1-T800, W1-T900, W1-T800]"),
  task("W1-T201", "\n    - W1-T902\n    - W1-T902"),
  task("W1-T202", "[W1-T100, W1-T201]"),
].join("\n");
const payload = () => ({ fragmentYaml: fragment(), proposalId: "P1",
  stampLine: "- P1 (guards) — RATIFIED 2026-10-03 -> W1-T200/W1-T201/W1-T202" });

function file(destination: string, publicRoot: string) {
  return fileRatificationDraft(destination, payload(), fs, join, known, publicRoot);
}

test("W1-T13686 criterion 1: external dependencies become ordered unique plan_refs while local and fragment edges stay", (t) => {
  const { destination, publicRoot } = fixture(t);
  const records = file(destination, publicRoot).flatMap(path => parse(fs.readFileSync(join(destination, path), "utf8")));
  assert.deepEqual(records.map(record => record.depends_on), [
    ["W1-T100", "W1-T201", "W1-T101"], [], ["W1-T100", "W1-T201"],
  ]);
  assert.deepEqual(records[0].plan_refs, ["W1-T800", "W1-T900", "W1-T901"]);
  assert.deepEqual(records[1].plan_refs, ["W1-T902"]);
  assert.equal(records[2].plan_refs, undefined);
});

test("W1-T13686 criterion 2: written catalog shards load on their own with all depends_on ids present", (t) => {
  const { destination, publicRoot } = fixture(t);
  file(destination, publicRoot);
  const plan = loadPlan(join(destination, "plan", "tasks.yaml"));
  assert.equal(plan.tasks.length, 5);
  for (const record of plan.tasks) {
    for (const dep of record.depends_on) assert.ok(plan.byId.has(dep), `${record.id}: ${dep}`);
  }
  assert.deepEqual(plan.byId.get("W1-T201")!.plan_refs, ["W1-T902"]);
});

test("W1-T13686 criterion 3: public filing keeps byte-identical shards and untouched dependencies", (t) => {
  const { publicRoot } = fixture(t);
  const draft = payload();
  const priorPaths = writeRatificationShards(publicRoot, draft.fragmentYaml, draft.proposalId, fs, join, undefined, draft.stampLine);
  const priorBytes = priorPaths.map(path => fs.readFileSync(join(publicRoot, path), "utf8"));
  assert.deepEqual(fileRatificationDraft(publicRoot, draft, fs, join, known), priorPaths);
  assert.deepEqual(priorPaths.map(path => fs.readFileSync(join(publicRoot, path), "utf8")), priorBytes);
  assert.deepEqual(parse(priorBytes[0])[0].depends_on,
    ["W1-T900", "W1-T100", "W1-T201", "W1-T901", "W1-T900", "W1-T101"]);
});
