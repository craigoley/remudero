// W1-T16758. The plan gardener's merge class folded duplicates in the public catalog only, so a queued ops task repeating an
// older one took its own build lane; and every action stated a proof that grepped the YAML comment marker its edit
// writes, which review grades executed_stale and the ops landing's preflight refuses as comment-only. These suites feed
// production-shaped ops records through the real inventory, candidates, landing inputs and public PR body, and judge
// each stated proof with the executor's grep and review's own comment-only classifier.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { GardenerDeps, GardenLandOpts } from "#src/lib/gardener.js";
import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import {
  duplicateTasks,
  grepProofHolds,
  opsLandingInputs,
  planCandidates,
  planGardenEdit,
  planGardenMarker,
  planGardenSpec,
  planInventory,
  type PlanGardenAction,
  type PlanGardenOps,
  type PlanOpsRead,
} from "#src/lib/plan-gardener.js";
import { commentOnlyGrepProofRefusal, parseAcceptanceBlock } from "#src/lib/review.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

interface RecordSpec {
  title?: string;
  deps?: string[];
  status?: string;
  retirement?: string;
  rationale?: string;
  needsInput?: true;
  /** The lines the record holds where `  status: queued` stands, for an expected edit. */
  statusLines?: string[];
}

const COMPRESS = (n: number) => `Compress the ${n} comment lines in src/run-task.ts without changing executable code`;

/** A record shaped like a filed ops record (status queued, files, an acceptance grep proof, rationale and note). */
function record(id: string, o: RecordSpec = {}): string {
  return [
    `- id: ${id}`,
    `  title: "${o.title ?? COMPRESS(12848)}"`,
    "  repo: remudero",
    `  depends_on: [${(o.deps ?? []).join(", ")}]`,
    "  priority: 0.5",
    "  type: implement",
    "  verify: auto",
    "  principles: {tdd: strict}",
    "  risk: high",
    "  band_meaning: span # one module and the suite that pins it",
    '  origin: "operator-session#fixture"',
    "  files:",
    "    - src/run-task.ts",
    "    - test/the-run-task-comments-stay-compressed.test.ts",
    ...(o.statusLines ?? [`  status: ${o.status ?? "queued"}`, ...(o.retirement ? [`  retirement: ${o.retirement}`] : [])]),
    ...(o.needsInput ? ["  needs_input:", '    question: "build it or fold it?"', '    asked_at: "2026-12-12T00:00:00Z"'] : []),
    "  attempts: 0",
    "  acceptance:",
    '    - claim: "The comment lines are compressed and no executable line changes"',
    `      proof: "grep: ${id} criterion 1: in test/the-run-task-comments-stay-compressed.test.ts"`,
    ...(o.rationale ? [`  rationale: ${JSON.stringify(o.rationale)}`] : ["  rationale: |", "    The module's comments outgrew its code."]),
    "  note: |",
    "    Filed by the fixture.",
    "",
  ].join("\n");
}

const rel = (id: string) => `plan/tasks.d/${id}-compress.yaml`;
const OPS_PIN = "b".repeat(40);
const PR = "https://github.com/acme/remudero/pull/7";
const rebuildOf = (original: string) => `REBUILD of ${original}, filed by the sweep (W1-T12709) from ${PR} at 0123456789abcdef: it was parked.`;

/** A public checkout holding each record as its own shard, committed so the inventory's git reads work. */
function publicWorld(t: TestContext, records: Record<string, string>): string {
  const repo = gitRepo({ scope: t, kind: "w1-t16758-public" });
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(repo.dir, "state"));
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), "[]\n");
  for (const [id, text] of Object.entries(records)) writeFileSync(join(repo.dir, rel(id)), text);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "file the tasks");
  return repo.dir;
}

/** The ops catalog as the ops read leaves it: each record's bytes, its path, and the tasks the plan loader parses from them. */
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

/** A directory holding `text` at `path`, so a proof is read the way the executor reads it. */
function treeWith(t: TestContext, kind: string, path: string, text: string): string {
  const { dir } = ownedFixtureDir(t, kind);
  mkdirSync(join(dir, dirname(path)), { recursive: true });
  writeFileSync(join(dir, path), text);
  return dir;
}

/** A proof as review and check-proof read it: whether it holds on the edited record and on the record as read, and whether
 *  review's comment rule calls it comment-only on the edited record. */
function judge(t: TestContext, proof: string, path: string, edited: string, asRead: string) {
  const editedTree = treeWith(t, "w1-t16758-edited", path, edited);
  const readTree = treeWith(t, "w1-t16758-read", path, asRead);
  return {
    holdsEdited: grepProofHolds(editedTree, proof),
    holdsAsRead: grepProofHolds(readTree, proof),
    commentOnly: commentOnlyGrepProofRefusal(proof, (p) => p === path ? edited : undefined) !== undefined,
  };
}

/** The proof the gardener stated before W1-T16758: a grep on its comment marker. */
const markerProof = (a: PlanGardenAction, path: string) => `grep: ${planGardenMarker(a)}${a.landingCommit ? ` commit ${a.landingCommit}` : ""} in ${path}`;

const MERGE_REASON = "Its title and files repeat an older queued task.";

test("W1-T16758 criterion 1: a queued ops task whose title (numbers aside) and files repeat an older ops task is proposed as a merge, and its ops landing input withdraws it", async (t) => {
  const root = publicWorld(t, { "W1-T15001": record("W1-T15001", { title: "Teach the sweep to read its own ledger" }) });
  const ops = opsCatalog({
    "W1-T15939": record("W1-T15939", { title: COMPRESS(12848) }),
    "W1-T16611": record("W1-T16611", { title: COMPRESS(12919) }),
    "W1-T16612": record("W1-T16612", { title: "Split the review module by verdict kind" }),
  });
  const inv = planInventory(root, join(root, "state"), ops);
  assert.deepEqual(planCandidates(inv, root).map((a) => [a.class, a.target, a.into, a.retirement]), [["merge", "W1-T16611", "W1-T15939", "withdrawn"]]);
  const landed: Array<readonly TaskFileInput[]> = [];
  const seam: PlanGardenOps = { read: async () => ops, land: (inputs) => void landed.push(inputs) };
  const spec = planGardenSpec(deps(root), seam);
  const actions = spec.candidates(await spec.inventoryAsync!(), () => 0);
  const published = spec.apply({ root, land: () => undefined, dispose: () => {} }, { actions, acting: ["merge"] } as never, {});
  assert.equal(published, undefined, "no public record changes");
  assert.deepEqual(landed.map((l) => l.map((i) => i.relPath)), [[rel("W1-T16611")]], "only the newer record is edited");
  const { content } = landed[0]![0]!;
  assert.match(content, /^ {2}status: blocked\n {2}retirement: withdrawn\n {2}# plan gardener: merge W1-T16611 into W1-T15939 — Its title and files repeat an older queued task\.$/m);
  assert.equal(mergePlanBlobs([{ label: "tasks.d/W1-T16611-compress.yaml", text: content }], {}, { dependencyMode: "preserve-external" }).tasks[0]!.retirement, "withdrawn");
});

test("W1-T16758 criterion 1: a queued ops task repeating an older public task is folded into it, and only the newer ops record is edited", async (t) => {
  const older = record("W1-T15939", { title: COMPRESS(12848) });
  const root = publicWorld(t, { "W1-T15939": older });
  const ops = opsCatalog({ "W1-T16611": record("W1-T16611", { title: COMPRESS(12919) }) });
  const landed: Array<readonly TaskFileInput[]> = [];
  const spec = planGardenSpec(deps(root), { read: async () => ops, land: (inputs) => void landed.push(inputs) });
  const actions = spec.candidates(await spec.inventoryAsync!(), () => 0);
  assert.deepEqual(actions.map((a) => [a.class, a.target, a.into]), [["merge", "W1-T16611", "W1-T15939"]]);
  assert.equal(spec.apply({ root, land: () => undefined, dispose: () => {} }, { actions, acting: ["merge"] } as never, {}), undefined);
  assert.equal(readFileSync(join(root, rel("W1-T15939")), "utf8"), older, "the older public record is never edited");
  assert.deepEqual(landed.map((l) => l.map((i) => i.relPath)), [[rel("W1-T16611")]]);
});

/** One record per action class, in one catalog: a duplicate pair (merge), a task whose dependency was retired (retire
 *  retired), a held rebuild whose original merged (retire withdrawn), and a task whose work landed (a completion). */
function everyClass(): Record<string, string> {
  return {
    "W1-T15939": record("W1-T15939", { title: COMPRESS(12848) }),
    "W1-T16611": record("W1-T16611", { title: COMPRESS(12919), needsInput: true }),
    "W1-T15100": record("W1-T15100", { title: "Retire the old sweep path", status: "blocked", retirement: "retired" }),
    "W1-T16620": record("W1-T16620", { title: "Move the old sweep path's callers", deps: ["W1-T15100"] }),
    "W1-T15200": record("W1-T15200", { title: "Bound the review lane's wait", status: "merged" }),
    "W1-T16630": record("W1-T16630", { title: "Bound the review lane's wait (held rebuild)", rationale: rebuildOf("W1-T15200") }),
    "W1-T16640": record("W1-T16640", { title: "Name the landing commit of shipped work" }),
  };
}

/** The completion retirementCandidates proposes for a public task whose proofs landed: the shape its push writes. */
const completion: PlanGardenAction = {
  class: "retire", target: "W1-T16640", retirement: "closed", landingCommit: "c".repeat(40),
  reason: "Every acceptance proof now holds on main, and did not when it was filed.",
};

test("W1-T16758 criterion 2: every proof an ops landing input states greps the non-comment line its edit writes, holds on the edited record, misses the record as read and is never comment-only", (t) => {
  const root = publicWorld(t, {});
  const ops = opsCatalog(everyClass());
  const inv = planInventory(root, join(root, "state"), ops);
  // The merge as planCandidates builds it from duplicateTasks' pair (criterion 1 proves it is proposed), and the retirements it proposes.
  const pairs = duplicateTasks(inv.open).map(([newer, older]) => [newer.id, older.id]);
  assert.deepEqual(pairs, [["W1-T16611", "W1-T15939"]]);
  const merge: PlanGardenAction = { class: "merge", target: "W1-T16611", into: "W1-T15939", retirement: "withdrawn", reason: MERGE_REASON };
  const retirements = planCandidates(inv, root).filter((a) => a.class === "retire");
  assert.deepEqual(retirements.map((a) => [a.target, a.retirement]), [["W1-T16620", "retired"], ["W1-T16630", "withdrawn"]]);
  const actions = [merge, ...retirements, completion];
  const { inputs, landed } = opsLandingInputs(inv.ops!, actions);
  assert.equal(inputs.length, 4);
  assert.deepEqual(landed, actions);
  const expected = [
    `grep: ^  retirement: withdrawn$ in ${rel("W1-T16611")}`,
    `grep: ^  retirement: retired$ in ${rel("W1-T16620")}`,
    `grep: ^  retirement: withdrawn$ in ${rel("W1-T16630")}`,
    `grep: ^  status: done$ in ${rel("W1-T16640")}`,
  ];
  assert.deepEqual(inputs.map((i) => i.proof), expected);
  for (const [n, input] of inputs.entries()) {
    const a = actions[n]!;
    const asRead = inv.ops!.sources.get(input.relPath)!;
    assert.deepEqual(judge(t, input.proof, input.relPath, input.content, asRead), { holdsEdited: true, holdsAsRead: false, commentOnly: false }, input.proof);
    assert.doesNotMatch(input.proof, /plan gardener/, "no proof greps the comment marker");
    // The marker proof it replaces held only on a comment, which is why every ops landing was refused.
    assert.equal(judge(t, markerProof(a, input.relPath), input.relPath, input.content, asRead).commentOnly, true, `${a.target}'s marker proof is comment-only`);
  }
});

test("W1-T16758 criterion 2: every proof the public PR body states greps the non-comment line its edit writes, holds on the edited shard, misses the shard as read and is never comment-only", (t) => {
  const records = everyClass();
  const root = publicWorld(t, records);
  const spec = planGardenSpec(deps(root));
  const proposed = spec.candidates(spec.inventory(), () => 0);
  assert.deepEqual(proposed.map((a) => [a.class, a.target]), [["merge", "W1-T16611"], ["retire", "W1-T16620"], ["retire", "W1-T16630"]]);
  const actions = [...proposed, completion];
  const published = spec.apply({ root, land: () => undefined, dispose: () => {} }, { actions, acting: ["retire"] } as never, {}) as GardenLandOpts;
  assert.deepEqual(published.paths, [rel("W1-T16611"), rel("W1-T16620"), rel("W1-T16630"), rel("W1-T16640")]);
  const criteria = parseAcceptanceBlock(published.body);
  assert.equal(criteria.length, 5, "one criterion per action, and the completion's done claim beside it");
  const byPath = (proof: string) => /^grep: .+ in (\S+)$/.exec(proof)![1]!;
  for (const { proof } of criteria) {
    const path = byPath(proof);
    const id = /tasks\.d\/(W1-T\d+)-/.exec(path)![1]!;
    assert.deepEqual(judge(t, proof, path, readFileSync(join(root, path), "utf8"), records[id]!), { holdsEdited: true, holdsAsRead: false, commentOnly: false }, proof);
    assert.doesNotMatch(proof, /plan gardener/, "no proof greps the comment marker");
  }
  assert.deepEqual([...new Set(criteria.map((c) => c.proof))], [
    `grep: ^  retirement: withdrawn$ in ${rel("W1-T16611")}`,
    `grep: ^  retirement: retired$ in ${rel("W1-T16620")}`,
    `grep: ^  retirement: withdrawn$ in ${rel("W1-T16630")}`,
    `grep: ^  status: done$ in ${rel("W1-T16640")}`,
  ]);
  for (const a of actions) {
    const path = rel(a.target);
    assert.equal(judge(t, markerProof(a, path), path, readFileSync(join(root, path), "utf8"), records[a.target]!).commentOnly, true, `${a.target}'s marker proof is comment-only`);
  }
});

test("W1-T16758 criterion 3: the edited record bytes are as on origin/main, and a public merge and every retirement are proposed as on origin/main", (t) => {
  // The bytes: the status, the retirement, the comment marker with its reason (and commit), and no needs_input.
  const merge: PlanGardenAction = { class: "merge", target: "W1-T16611", into: "W1-T15939", retirement: "withdrawn", reason: MERGE_REASON };
  assert.equal(planGardenEdit(record("W1-T16611", { title: COMPRESS(12919), needsInput: true }), merge), record("W1-T16611", {
    title: COMPRESS(12919),
    statusLines: ["  status: blocked", "  retirement: withdrawn", `  # plan gardener: merge W1-T16611 into W1-T15939 — ${MERGE_REASON}`],
  }));
  const retire: PlanGardenAction = { class: "retire", target: "W1-T16620", retirement: "retired", reason: "It depends on W1-T15100, which will never be built." };
  assert.equal(planGardenEdit(record("W1-T16620", { deps: ["W1-T15100"] }), retire), record("W1-T16620", {
    deps: ["W1-T15100"],
    statusLines: ["  status: blocked", "  retirement: retired", "  # plan gardener: retire W1-T16620 — It depends on W1-T15100, which will never be built."],
  }));
  assert.equal(planGardenEdit(record("W1-T16640"), completion), record("W1-T16640", {
    statusLines: ["  status: done", `  # plan gardener: retire W1-T16640 commit ${"c".repeat(40)} — ${completion.reason}`],
  }));
  assert.equal(planGardenEdit(record("W1-T16640", { status: "blocked", retirement: "retired" }), completion), undefined, "a record no longer queued is left alone");

  // The proposals: a public merge, and every retirement in either catalog, exactly as before.
  const publicRecords = {
    "W1-T15939": record("W1-T15939", { title: COMPRESS(12848) }),
    "W1-T16611": record("W1-T16611", { title: COMPRESS(12919) }),
    "W1-T15100": record("W1-T15100", { title: "Retire the old sweep path", status: "blocked", retirement: "retired" }),
    "W1-T16620": record("W1-T16620", { title: "Move the old sweep path's callers", deps: ["W1-T15100"] }),
  };
  const root = publicWorld(t, publicRecords);
  const ops = opsCatalog({
    "W1-T15200": record("W1-T15200", { title: "Bound the review lane's wait", status: "merged" }),
    "W1-T16630": record("W1-T16630", { title: "Bound the review lane's wait (held rebuild)", rationale: rebuildOf("W1-T15200") }),
    "W1-T16650": record("W1-T16650", { title: "Read the queue from both catalogs", deps: ["W1-T15100", "GONE-T9"] }),
  });
  const actions = planCandidates(planInventory(root, join(root, "state"), ops), root);
  assert.deepEqual(actions, [
    { class: "merge", target: "W1-T16611", into: "W1-T15939", retirement: "withdrawn", reason: MERGE_REASON },
    { class: "retire", target: "W1-T16620", retirement: "retired", reason: "It depends on W1-T15100, which will never be built." },
    { class: "retire", target: "W1-T16630", retirement: "withdrawn", reason: "It is a held rebuild of W1-T15200, which is merged, so the question it holds is moot." },
    { class: "retire", target: "W1-T16650", retirement: "retired",
      reason: "It depends on W1-T15100, which will never be built. It depends on GONE-T9, which no catalog holds and no reservation covers." },
  ]);
});
