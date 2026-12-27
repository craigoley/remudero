// W1-T16853. W1-T16794 withdraws a queued original once its held rebuild merged, and writes superseded_by only when both
// records share a catalog, because the ops gate refuses a cross-catalog one (W1-T14864). A dependent of an original
// withdrawn across catalogs was then retired as though its dependency would never be built. These suites feed records
// shaped as heldTaskFiles writes them, the original as planGardenEdit withdraws it, and the ops catalog as the ops read
// leaves it, into the real inventory, candidates, edits and ops landing inputs.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse, stringify } from "yaml";

import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { heldRebuildOf } from "#src/lib/parked-pr-remedy.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { planCandidates, planGardenEdit, planGardenSpec, planInventory, type PlanGardenAction, type PlanOpsRead } from "#src/lib/plan-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const PR = "https://github.com/acme/remudero/pull/19733";
const HEAD = "4c1f0a9be2d3e7f6a5b4c3d2e1f0a9b8c7d6e5f4";
const OPS_PIN = "c".repeat(40);
const ORIGINAL = "W1-T14138";
const REBUILD = "W1-T14965";
const DEPENDENT = "W1-T14139";
const SECOND_DEPENDENT = "W1-T14151";

/** A record shaped as a filed record: queued, scoped, one acceptance grep proof, a rationale and a note. */
function record(id: string, o: { title?: string; repo?: string; deps?: string[]; status?: string; retirement?: string; supersededBy?: string } = {}): string {
  return [
    `- id: ${id}`,
    `  title: ${JSON.stringify(o.title ?? "The sweep releases a review claim whose reviewer stopped heartbeating")}`,
    `  repo: ${o.repo ?? "remudero"}`,
    `  depends_on: [${(o.deps ?? []).join(", ")}]`,
    "  priority: 1",
    "  type: implement",
    "  verify: auto",
    "  principles: {tdd: strict}",
    "  risk: medium # one sweep phase",
    '  origin: "operator-session#fixture"',
    "  files:",
    "    - src/lib/sweep.ts",
    `    - test/sweep/${id}-review-claim.test.ts`,
    `  status: ${o.status ?? "queued"}`,
    ...(o.retirement ? [`  retirement: ${o.retirement}`] : []),
    ...(o.supersededBy ? [`  superseded_by: ${o.supersededBy}`] : []),
    "  attempts: 0",
    "  rationale: |",
    "    OBSERVED a review claim outlived its reviewer.",
    "  acceptance:",
    '    - claim: "A claim whose reviewer is silent past the bound is released"',
    `      proof: "grep: ${id} criterion 1: in test/sweep/${id}-review-claim.test.ts"`,
    "  note: |",
    "    Filed by the fixture.",
    "",
  ].join("\n");
}

/** A queued task that depends on `on`, in the catalog it is placed in. */
const dependent = (id: string, on: string, repo = "remudero") => record(id, { title: `The console shows the released claim of ${id}`, deps: [on], repo });

/** The held rebuild of `original` exactly as heldTaskFiles (src/lib/parked-pr-remedy.ts) writes it, in a later state. */
function heldRebuild(id: string, original: string, state: "merged" | "done" | "queued" | "held" | "blocked" | "retired" | "withdrawn"): string {
  const [task] = parse(original) as Array<Record<string, unknown>>;
  const { pr: _pr, note: _note, moved_from: _moved, ...rest } = task!;
  const question = `Pull request ${PR} (task ${String(task!.id)}) cannot merge without your input. What it needs: a design ruling`;
  const status = state === "held" ? "queued" : state === "retired" || state === "withdrawn" ? "blocked" : state;
  const held = {
    ...rest, id, title: `${String(task!.title)} (held rebuild)`, status, attempts: 0,
    ...(state === "retired" || state === "withdrawn" ? { retirement: state } : {}),
    ...(state === "held" ? { needs_input: { question, source_pr: PR, asked_at: "2026-12-01T00:00:00.000Z" } } : {}),
    rationale: `REBUILD of ${String(task!.id)}, filed by the sweep (W1-T12709) from ${PR} at ${HEAD}: the design hold covers 1 red ` +
      `checks and no criterion.\nFINDINGS of the pull request:\n- no unmet criterion was recorded\n${String(task!.rationale)}`,
  };
  return stringify([held], { lineWidth: 0 });
}

const rel = (id: string) => `plan/tasks.d/${id}-review-claim.yaml`;

/** A public checkout holding each record as its own shard, committed so the inventory's git reads work. */
function publicWorld(t: TestContext, records: Record<string, string>): string {
  const repo = gitRepo({ scope: t, kind: "w1-t16853-public" });
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(repo.dir, "state"));
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), "[]\n");
  for (const [id, text] of Object.entries(records)) writeFileSync(join(repo.dir, rel(id)), text);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "file the tasks");
  return repo.dir;
}

/** The ops catalog as the ops read leaves it, with no trailer history read. */
function opsCatalog(records: Record<string, string>): PlanOpsRead {
  const shards = new Map<string, string>();
  const sources = new Map<string, string>();
  for (const [id, text] of Object.entries(records)) {
    shards.set(id, rel(id));
    sources.set(rel(id), text);
  }
  const parsed = mergePlanBlobs([...sources].map(([path, text]) => ({ label: path.replace(/^plan\//, ""), text })), {}, { dependencyMode: "preserve-external" });
  return { outcome: "ok", pin: OPS_PIN, tasks: parsed.tasks, shards, sources };
}

function deps(root: string): GardenerDeps {
  return { stateDir: join(root, "state"), repoRoot: root, openWorkspace: () => { throw new Error("no workspace"); }, log: () => {} } as unknown as GardenerDeps;
}

const candidatesOver = (root: string, ops?: Record<string, string>): PlanGardenAction[] =>
  planCandidates(planInventory(root, join(root, "state"), ops === undefined ? undefined : opsCatalog(ops)), root);

/** The public original as W1-T16794's own pass withdraws it beside its merged ops rebuild: the action the candidates
 *  propose, applied with planGardenEdit. */
function withdrawnAcrossCatalogs(t: TestContext, original: string, rebuild: string): string {
  const root = publicWorld(t, { [ORIGINAL]: original });
  const actions = candidatesOver(root, { [REBUILD]: rebuild });
  assert.deepEqual(actions.map((a) => [a.class, a.target, a.retirement, a.rebuiltAs, a.supersededBy]), [["retire", ORIGINAL, "withdrawn", REBUILD, undefined]]);
  return planGardenEdit(original, actions[0]!)!;
}

test("W1-T16853 criterion 1: a dependent of a public original withdrawn in favour of its merged ops rebuild proposes no action", (t) => {
  const original = record(ORIGINAL);
  for (const state of ["merged", "done"] as const) {
    const rebuild = heldRebuild(REBUILD, original, state);
    const [parsed] = parse(rebuild) as unknown[];
    assert.ok(heldRebuildOf(parsed), "the fixture is a held rebuild as the sweep's reader reads one");
    const withdrawn = withdrawnAcrossCatalogs(t, original, rebuild);
    assert.match(withdrawn, /^ {2}status: blocked\n {2}retirement: withdrawn\n {2}# plan gardener: retire W1-T14138 rebuilt as W1-T14965 — /m);
    assert.doesNotMatch(withdrawn, /superseded_by/, "the ops gate refuses a cross-catalog superseded_by");

    // The live shape: the dependents are ops records naming the public original.
    const root = publicWorld(t, { [ORIGINAL]: withdrawn });
    const inv = planInventory(root, join(root, "state"), opsCatalog({
      [REBUILD]: rebuild, [DEPENDENT]: dependent(DEPENDENT, ORIGINAL), [SECOND_DEPENDENT]: dependent(SECOND_DEPENDENT, ORIGINAL),
    }));
    assert.ok(inv.open.some((task) => task.id === DEPENDENT), "the dependent is an open task the pass judges");
    assert.ok(inv.ops?.shards.has(DEPENDENT), "and its record could be edited");
    assert.deepEqual(planCandidates(inv, root).filter((a) => a.target === DEPENDENT), [], state);
    assert.deepEqual(planCandidates(inv, root), [], `${state}: nothing else is proposed either`);

    // A public dependent of the same original is judged the same way.
    const both = publicWorld(t, { [ORIGINAL]: withdrawn, "W1-T14200": dependent("W1-T14200", ORIGINAL) });
    assert.deepEqual(candidatesOver(both, { [REBUILD]: rebuild }), [], `${state}: public dependent`);
  }
});

test("W1-T16853 criterion 2: two plan gardener passes over a public original and its merged ops rebuild leave the dependent queued", async (t) => {
  const original = record(ORIGINAL);
  const rebuild = heldRebuild(REBUILD, original, "merged");
  const root = publicWorld(t, { [ORIGINAL]: original });
  const ops = opsCatalog({ [REBUILD]: rebuild, [DEPENDENT]: dependent(DEPENDENT, ORIGINAL) });
  const landed: Array<readonly TaskFileInput[]> = [];
  const spec = planGardenSpec(deps(root), { read: async () => ops, land: (inputs) => void landed.push(inputs) });

  // Pass 1 withdraws the original in its own (public) checkout; the dependent waits on it, still queued.
  const first = spec.candidates(await spec.inventoryAsync!(), () => 0);
  assert.deepEqual(first.map((a) => [a.class, a.target, a.retirement, a.rebuiltAs]), [["retire", ORIGINAL, "withdrawn", REBUILD]]);
  const published = spec.apply({ root, land: () => undefined, dispose: () => {} }, { actions: first, acting: ["retire"] } as never, {});
  assert.deepEqual(published?.paths, [rel(ORIGINAL)]);
  assert.deepEqual(landed, [], "no ops record is edited");
  const edited = readFileSync(join(root, rel(ORIGINAL)), "utf8");
  assert.match(edited, /^ {2}retirement: withdrawn\n {2}# plan gardener: retire W1-T14138 rebuilt as W1-T14965 — /m);
  assert.doesNotMatch(edited, /superseded_by/);

  // Pass 2 reads the edited record: the dependent stays queued and nothing is proposed.
  const inv = await spec.inventoryAsync!();
  assert.equal(inv.all.find((task) => task.id === ORIGINAL)?.retirement, "withdrawn", "the second pass reads the withdrawal");
  assert.ok(inv.open.some((task) => task.id === DEPENDENT), "the dependent is still queued");
  assert.deepEqual(spec.candidates(inv, () => 0), []);
  assert.equal(spec.apply({ root, land: () => undefined, dispose: () => {} }, { actions: [], acting: ["retire"] } as never, {}), undefined);
  assert.deepEqual(landed, []);
});

test("W1-T16853 criterion 2: the mirror, an ops original whose merged held rebuild is public, leaves the ops dependent queued", async (t) => {
  const original = record(ORIGINAL);
  const rebuild = heldRebuild(REBUILD, original, "merged");
  const root = publicWorld(t, { [REBUILD]: rebuild });
  let ops = opsCatalog({ [ORIGINAL]: original, [DEPENDENT]: dependent(DEPENDENT, ORIGINAL) });
  const landed: Array<readonly TaskFileInput[]> = [];
  const spec = planGardenSpec(deps(root), { read: async () => ops, land: (inputs) => void landed.push(inputs) });

  // Pass 1 withdraws the ops original through the ops landing's input.
  const first = spec.candidates(await spec.inventoryAsync!(), () => 0);
  assert.deepEqual(first.map((a) => [a.class, a.target, a.retirement, a.rebuiltAs]), [["retire", ORIGINAL, "withdrawn", REBUILD]]);
  assert.equal(spec.apply({ root, land: () => undefined, dispose: () => {} }, { actions: first, acting: ["retire"] } as never, {}), undefined);
  assert.deepEqual(landed.map((l) => l.map((i) => i.relPath)), [[rel(ORIGINAL)]]);
  const content = landed[0]![0]!.content;
  assert.doesNotMatch(content, /superseded_by/);
  assert.match(content, /^ {2}status: blocked\n {2}retirement: withdrawn\n {2}# plan gardener: retire W1-T14138 rebuilt as W1-T14965 — /m);

  // Pass 2 reads the ops catalog with the landed record.
  ops = opsCatalog({ [ORIGINAL]: content, [DEPENDENT]: dependent(DEPENDENT, ORIGINAL) });
  const inv = await spec.inventoryAsync!();
  assert.equal(inv.all.find((task) => task.id === ORIGINAL)?.retirement, "withdrawn", "the second pass reads the withdrawal");
  assert.ok(inv.open.some((task) => task.id === DEPENDENT), "the ops dependent is still queued");
  assert.deepEqual(spec.candidates(inv, () => 0), []);
});

test("W1-T16853 criterion 3: with no merged held rebuild, a withdrawn or retired task's dependents retire exactly as before", (t) => {
  const original = record(ORIGINAL);
  const retire = (target: string, on: string) => ({ class: "retire", target, retirement: "retired", reason: `It depends on ${on}, which will never be built.` });
  for (const retirement of ["withdrawn", "retired"] as const) {
    const gone = record(ORIGINAL, { status: "blocked", retirement });
    // Its held rebuild is already blocked, retired or withdrawn: in the other catalog, and in its own.
    for (const state of ["blocked", "retired", "withdrawn"] as const) {
      const rebuild = heldRebuild(REBUILD, original, state);
      const across = publicWorld(t, { [ORIGINAL]: gone });
      assert.deepEqual(candidatesOver(across, { [REBUILD]: rebuild, [DEPENDENT]: dependent(DEPENDENT, ORIGINAL) }),
        [retire(DEPENDENT, ORIGINAL)], `${retirement}, rebuild ${state} in ops`);
      const same = publicWorld(t, { [ORIGINAL]: gone, [REBUILD]: rebuild, "W1-T14200": dependent("W1-T14200", ORIGINAL) });
      assert.deepEqual(candidatesOver(same), [retire("W1-T14200", ORIGINAL)], `${retirement}, rebuild ${state} public`);
    }
    // W1-T16836: its held rebuild is still open (queued or held), so the question it holds is moot and it is withdrawn too.
    const moot = { class: "retire", target: REBUILD, retirement: "withdrawn",
      reason: `It is a held rebuild of ${ORIGINAL}, which is ${retirement}, so the question it holds is moot.` };
    const byTarget = (actions: readonly PlanGardenAction[]) => [...actions].sort((a, b) => a.target.localeCompare(b.target));
    for (const state of ["queued", "held"] as const) {
      const rebuild = heldRebuild(REBUILD, original, state);
      const across = publicWorld(t, { [ORIGINAL]: gone });
      assert.deepEqual(byTarget(candidatesOver(across, { [REBUILD]: rebuild, [DEPENDENT]: dependent(DEPENDENT, ORIGINAL) })),
        byTarget([moot, retire(DEPENDENT, ORIGINAL)] as PlanGardenAction[]), `${retirement}, rebuild ${state} in ops, withdrawn too`);
      const same = publicWorld(t, { [ORIGINAL]: gone, [REBUILD]: rebuild, "W1-T14200": dependent("W1-T14200", ORIGINAL) });
      assert.deepEqual(byTarget(candidatesOver(same)),
        byTarget([moot, retire("W1-T14200", ORIGINAL)] as PlanGardenAction[]), `${retirement}, rebuild ${state} public, withdrawn too`);
    }
    // No held rebuild at all.
    const none = publicWorld(t, { [ORIGINAL]: gone, "W1-T14200": dependent("W1-T14200", ORIGINAL) });
    assert.deepEqual(candidatesOver(none, { [DEPENDENT]: dependent(DEPENDENT, ORIGINAL) }),
      [retire("W1-T14200", ORIGINAL), retire(DEPENDENT, ORIGINAL)], `${retirement}, no rebuild`);
  }
});

test("W1-T16853 criterion 3: a superseded_by chain with no merged held rebuild is judged exactly as before", (t) => {
  const root = publicWorld(t, {
    // Superseded by a task that is itself abandoned: the work continues nowhere.
    "W1-T15100": record("W1-T15100", { title: "Retire the old sweep path", status: "blocked", retirement: "retired" }),
    "W1-T15200": record("W1-T15200", { title: "Bound the review wait", status: "blocked", retirement: "withdrawn", supersededBy: "W1-T15100" }),
    "W1-T16003": dependent("W1-T16003", "W1-T15200"),
    // Superseded by a queued task: still being built.
    "W1-T15300": record("W1-T15300", { title: "Split the sweep", status: "blocked", retirement: "retired", supersededBy: "W1-T16004" }),
    "W1-T16004": record("W1-T16004", { title: "Split the sweep in two" }),
    "W1-T16005": dependent("W1-T16005", "W1-T15300"),
    // A chain that loops back hands the work to nobody.
    "W1-T15400": record("W1-T15400", { title: "Rename the claim reader", status: "blocked", retirement: "withdrawn", supersededBy: "W1-T15500" }),
    "W1-T15500": record("W1-T15500", { title: "Rename the claim reader again", status: "blocked", retirement: "withdrawn", supersededBy: "W1-T15400" }),
    "W1-T16006": dependent("W1-T16006", "W1-T15400"),
  });
  assert.deepEqual(candidatesOver(root, {}), [
    { class: "retire", target: "W1-T16003", retirement: "retired", reason: "It depends on W1-T15200, which will never be built." },
    { class: "retire", target: "W1-T16006", retirement: "retired", reason: "It depends on W1-T15400, which will never be built." },
  ]);
});
