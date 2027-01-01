/** W1-T20473: the plan garden adds the file that now holds a function to a waiting task whose declared file only forwards it. */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { grepProofHolds, planGardenEdit, planGardenSpec, productionPlanGardenOps, type PlanGardenAction, type PlanGardenOps } from "#src/lib/plan-gardener.js";
import { movedFunctions } from "#src/lib/pinning-tests.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { originWithClone, gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** What an extraction leaves in the old file, by a host object or by an import alias. */
const OLD = `import { fixRound as fixRoundFromModule } from "#src/cli/fix.js";
export async function fixRound(
  opts: Options,
): Promise<number> {
  const prepared = prepare(opts);
  return fixRoundFromModule(prepared, host());
}
export function titleOf(task: Task): string {
  return helpers(host()).titleOf(task);
}
export function parseBoth(text: string): string[] {
  return fromModule.parseBoth(text);
}
export function goneFrom(text: string): string {
  return fromModule.goneFrom(text);
}
export function keptHere(opts: Options): number {
  if (opts.keptHere) return opts.keptHere();
  return 1;
}
export function FixRound(): number {
  return upper.FixRound();
}
`;
const CODE: Record<string, string> = {
  "src/main.ts": OLD,
  "src/cli/fix.ts": "export async function fixRound(opts: Options, host: Host): Promise<number> {\n  return host.count + 1;\n}\n",
  "src/cli/title.ts": "function titleOf(task: Task): string {\n  return task.title.trim();\n}\n",
  "src/cli/upper.ts": "export function FixRound(): number {\n  return 4;\n}\n",
  "src/lib/a.ts": "export function parseBoth(text: string): string[] {\n  return [text];\n}\n",
  "src/lib/b.ts": "export function parseBoth(text: string): string[] {\n  return text.split(\"\");\n}\nexport function onlyCalled(): number {\n  return 2;\n}\n",
  "src/lib/kept.ts": "export function keptHere(): number {\n  return 3;\n}\n",
};

interface Spec { design: string; files?: string; verify?: string; low?: true }
const record = (id: string, o: Spec): string => `- id: ${id}
  title: "a waiting change of ${id}"
  repo: remudero
  depends_on: []
  type: implement
  verify: ${o.verify ?? "auto"}
${o.low ? "  risk: low\n" : "  risk: high\n  band_meaning: span\n"}  status: queued
  origin: test
${o.files ?? "  files:\n    - src/main.ts\n    - test/a.test.ts\n"}  design: |
    ${o.design} Files may move.
    files: [src/main.ts]
  acceptance:
    - claim: "it changes"
      proof: "unit test: ${id} changes"
`;

/** One read of the garden: the code at origin/main, the ops records, and what the pass would land. */
async function garden(t: TestContext, records: Record<string, Spec>, seams: Partial<PlanGardenOps> = {}, publicRecords: Record<string, string> = {}) {
  const { dir } = ownedFixtureDir(t, "moved-code");
  const { clone } = originWithClone(dir, { scope: t, seed: { ...CODE, "plan/tasks.yaml": "[]\n", ...publicRecords } });
  const sources = new Map(Object.entries(records).map(([id, o]) => [`plan/tasks.d/${id}-x.yaml`, record(id, o)]));
  const shards = new Map(Object.keys(records).map((id) => [id, `plan/tasks.d/${id}-x.yaml`]));
  const { tasks } = mergePlanBlobs([...sources].map(([label, text]) => ({ label, text })), {}, { dependencyMode: "preserve-external" });
  const landed: TaskFileInput[] = [];
  const spec = planGardenSpec({ repoRoot: clone.dir, stateDir: join(clone.dir, "state") } as GardenerDeps, {
    read: () => ({ outcome: "ok", pin: "a".repeat(40), tasks, shards, sources }), reservedIds: async () => new Set(),
    claimedIds: async () => new Set(["W1-T90"]), land: (inputs) => void landed.push(...inputs), ...seams,
  });
  const inventory = await spec.inventoryAsync!();
  const actions = spec.candidates(inventory, () => 0.5);
  const plan = { actions, acting: ["repoint"] } as unknown as Parameters<typeof spec.apply>[1];
  const opened = spec.apply({ root: clone.dir } as Parameters<typeof spec.apply>[0], plan, {});
  return { actions, landed, opened, dir: clone.dir, sources, fingerprint: spec.fingerprint(inventory),
    scorecard: spec.scorecard(inventory, plan) as Record<string, unknown> };
}

test("W1-T20625 criterion 1: moved functions are resolved at the plan pin", async (t) => {
  const { dir } = ownedFixtureDir(t, "moved-code-pin");
  const path = "plan/tasks.d/W1-T1-x.yaml";
  const { clone } = originWithClone(dir, { scope: t, seed: { ...CODE, "plan/tasks.yaml": "[]\n",
    [path]: record("W1-T1", { design: "Change fixRound." }) } });
  clone.git("rm", "src/cli/fix.ts");
  clone.git("commit", "-m", "Remove the moved function's destination");
  const spec = planGardenSpec({ repoRoot: clone.dir, stateDir: join(clone.dir, "state") } as GardenerDeps, {
    read: () => ({ outcome: "off" }), land: () => {}, claimedIds: async () => new Set(),
    reservedIds: async () => {
      // The gardener has already read the upstream plan when it checks reservations.
      clone.git("fetch", ".", "HEAD:refs/remotes/origin/main");
      return new Set();
    },
  });
  const inventory = await spec.inventoryAsync!();
  assert.deepEqual(spec.candidates(inventory, () => 0.5), [{ class: "repoint", target: "W1-T1", addFiles: ["src/cli/fix.ts"],
    reason: "fixRound moved from src/main.ts to src/cli/fix.ts." }]);
});

test("W1-T20625 criterion 2: an uppercase design name identifies its moved function", async (t) => {
  const { actions } = await garden(t, { "W1-T1": { design: "Change FixRound." } });
  assert.deepEqual(actions, [{ class: "repoint", target: "W1-T1", addFiles: ["src/cli/upper.ts"],
    reason: "FixRound moved from src/main.ts to src/cli/upper.ts." }]);
});

test("W1-T20473 criterion 1: a waiting record gets the one other file that now holds its named function", async (t) => {
  const { actions, landed, fingerprint } = await garden(t, {
    "W1-T1": { design: "Change fixRound and titleOf." },
    // Each of these is left alone.
    "W1-T2": { design: "Change keptHere, whose body is still in the file." },
    "W1-T3": { design: "Call onlyCalled, which the file never held." },
    "W1-T4": { design: "Change fixRound.", files: "  files: [src/main.ts, src/cli/fix.ts]\n" },
    "W1-T5": { design: "Change fixRound.", verify: "human" },
    "W1-T6": { design: "Change fixRound.", files: "  files: [test/a.test.ts]\n" },
    "W1-T90": { design: "Change fixRound." },
  });
  assert.deepEqual(actions, [{ class: "repoint", target: "W1-T1", addFiles: ["src/cli/fix.ts", "src/cli/title.ts"],
    reason: "fixRound moved from src/main.ts to src/cli/fix.ts; titleOf moved from src/main.ts to src/cli/title.ts." }]);
  assert.deepEqual(landed.map((input) => [input.relPath, input.claim]), [["plan/tasks.d/W1-T1-x.yaml", "the gardener's repoint of W1-T1 is written in its record: " +
    "fixRound moved from src/main.ts to src/cli/fix.ts; titleOf moved from src/main.ts to src/cli/title.ts."]]);
  assert.match(fingerprint, /W1-T1\+src\/cli\/fix\.ts\+src\/cli\/title\.ts$/, "code that moves makes the queue look changed");
});

test("W1-T20473 criterion 2: a function with two possible homes gets no proposal, and the garden's row names it", async (t) => {
  const { actions, landed, scorecard } = await garden(t, { "W1-T1": { design: "Change parseBoth." }, "W1-T2": { design: "Change goneFrom." } });
  assert.deepEqual([actions, landed], [[], []]);
  assert.deepEqual(scorecard.movedWithoutOneHome, ["W1-T1: parseBoth (src/lib/a.ts, src/lib/b.ts)"]);

  const unread = await garden(t, { "W1-T1": { design: "Change fixRound." } }, { claimedIds: async () => { throw new Error("origin is unreachable"); } });
  assert.deepEqual([unread.actions, unread.scorecard.movedCodeUnreadable], [[], "origin is unreachable"], "with its claims unread, no task is touched");
  const unknown = await garden(t, { "W1-T1": { design: "Add newHelper." } });
  assert.deepEqual([unknown.actions, unknown.scorecard.movedCodeUnreadable], [[], undefined], "a function that no file holds yet has not moved");
  const { dir } = gitRepo({ scope: t });
  await assert.rejects(movedFunctions([{ id: "W1-T1", files: ["src/main.ts"], design: "Change fixRound." } as Parameters<typeof movedFunctions>[0][number]], dir, "refs/remotes/origin/none"));
  assert.equal("movedWithoutOneHome" in (await garden(t, { "W1-T1": { design: "Change parseBoth." } }, { claimedIds: undefined })).scorecard, false);
});

test("W1-T20473 criterion 3: the proposed edit leaves every other line of the record as it was", async (t) => {
  const lists = {
    "W1-T1": "  files:\n    - src/main.ts # the entry\n    # its test\n    - test/a.test.ts\n",
    "W1-T2": "  files: [src/main.ts, test/a.test.ts]\n",
  };
  const { landed, sources } = await garden(t, Object.fromEntries(Object.entries(lists).map(([id, files]) => [id, { design: "Change fixRound.", files }])));
  const wanted = [`${lists["W1-T1"]}    - src/cli/fix.ts\n`, "  files: [src/main.ts, test/a.test.ts, src/cli/fix.ts]\n"];
  assert.equal(landed.length, 2);
  const written = (texts: Array<[string, string]>): string => {
    const { dir } = ownedFixtureDir(t, "records");
    mkdirSync(join(dir, "plan", "tasks.d"), { recursive: true });
    for (const [path, text] of texts) writeFileSync(join(dir, path), text);
    return dir;
  };
  const after = written(landed.map((input) => [input.relPath, input.content])), before = written([...sources]);
  landed.forEach((input, i) => {
    assert.equal(input.content, sources.get(input.relPath)!.replace(Object.values(lists)[i]!, wanted[i]!));
    assert.equal(grepProofHolds(after, input.proof), true, input.proof);
    assert.equal(grepProofHolds(before, input.proof), false, "the proof fails on the record as it was");
  });
  const action: PlanGardenAction = { class: "repoint", target: "W1-T1", addFiles: ["src/cli/fix.ts"], reason: "it moved." };
  for (const files of ["  files: []\n", "  files: [src/main.ts,\n    test/a.test.ts]\n", ""]) {
    assert.equal(planGardenEdit(record("W1-T1", { design: "Change fixRound.", files }).replace("    files: [src/main.ts]\n", ""), action), undefined, "a list written in another way is left alone");
  }
  assert.equal(planGardenEdit(sources.get("plan/tasks.d/W1-T1-x.yaml")!.replace("status: queued", "status: done"), action), undefined);
});

test("a public record is repointed in the garden's own pull request, which names the function and both files", async (t) => {
  const path = "plan/tasks.d/W1-T1-x.yaml";
  const { landed, opened, dir } = await garden(t, {}, {}, { [path]: record("W1-T1", { design: "Change fixRound." }) });
  assert.deepEqual([landed, opened?.paths, opened?.title], [[], [path], "chore(plan): the plan gardener proposes to repoint 1 queued task(s)"]);
  assert.match(opened!.body, /^- \*\*repoint\*\* `W1-T1` \(`files:` gets `src\/cli\/fix\.ts`\): fixRound moved from src\/main\.ts to src\/cli\/fix\.ts\.$/m);
  assert.equal(grepProofHolds(dir, /^ {2}proof: (.+)$/m.exec(opened!.body)![1]!), true);
});

test("a record that the added path would make the linter refuse is left alone", async (t) => {
  // One source file may be changed at low risk; a second one may not.
  const { actions } = await garden(t, { "W1-T1": { design: "Change fixRound.", files: "  files: [src/main.ts]\n", low: true }, "W1-T2": { design: "Change fixRound." } });
  assert.deepEqual(actions.map((a) => a.target), ["W1-T2"]);
});

test("a task that a dispatch claim or a build branch on origin holds is read as claimed", async (t) => {
  const origin = gitRepo({ scope: t });
  const head = origin.git("rev-parse", "HEAD").trim();
  for (const ref of ["refs/rmd-dispatch/W1-T7", "refs/heads/run-W1-T8-1798000000000", "refs/heads/run-W1-T9B-1798000000001", "refs/heads/feature"]) origin.git("update-ref", ref, head);
  const checkout = gitRepo({ scope: t });
  checkout.addRemote("origin", origin.dir);
  const { dir } = ownedFixtureDir(t, "claimed-ids");
  const seam = productionPlanGardenOps({ repoRoot: checkout.dir, stateDir: dir, stateRoot: dir, log: () => {} });
  assert.deepEqual([...await seam.claimedIds!()].sort(), ["W1-T7", "W1-T8", "W1-T9B"]);
  checkout.git("remote", "set-url", "origin", join(origin.dir, "nowhere"));
  await assert.rejects(seam.claimedIds!());
});
