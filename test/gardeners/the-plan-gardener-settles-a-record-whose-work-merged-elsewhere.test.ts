// W1-T16794. Two kinds of queued record stayed queued after their work merged elsewhere: an original whose held rebuild
// (the sweep's W1-T12709 filing) merged, and a remudero-ops task whose Remudero-Task trailer is on an ops main commit. And a
// dependent of a superseded task was retired although its work continues in the task named. These suites feed records
// shaped as heldTaskFiles writes them, and a real ops history read through the production ops seam, into the real
// inventory, candidates and edits.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse, stringify } from "yaml";

import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import type { GardenerDeps, GardenLandOpts } from "#src/lib/gardener.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { heldRebuildOf } from "#src/lib/parked-pr-remedy.js";
import { loadPlan, mergePlanBlobs } from "#src/lib/plan.js";
import {
  opsLandingInputs,
  planCandidates,
  planGardenEdit,
  planGardenSpec,
  planInventory,
  productionPlanGardenOps,
  type PlanOpsRead,
} from "#src/lib/plan-gardener.js";
import { gitRepo, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PR = "https://github.com/acme/remudero/pull/21039";
const HEAD = "918a61ed32661f6130c9a7a7548eabaa088ee06b";
const OPS_PIN = "b".repeat(40);
const ORIGINAL = "W1-T14872";
const REBUILD = "W1-T15152";
const TITLE = "An orphaned review claim is released a bounded time after its reviewer's last heartbeat";

/** A record shaped as a filed record: queued, scoped, one acceptance grep proof, a rationale and a note. */
function record(id: string, o: { title?: string; repo?: string; deps?: string[]; status?: string; retirement?: string; supersededBy?: string } = {}): string {
  return [
    `- id: ${id}`,
    `  title: ${JSON.stringify(o.title ?? TITLE)}`,
    `  repo: ${o.repo ?? "remudero"}`,
    `  depends_on: [${(o.deps ?? []).join(", ")}]`,
    "  priority: 1",
    "  type: implement",
    "  verify: auto",
    "  principles: {tdd: strict}",
    "  risk: high # spans the review command and the sweep",
    '  origin: "operator-session#fixture"',
    "  files:",
    "    - src/lib/sweep.ts",
    `    - test/sweep/${id}-orphaned-claim.test.ts`,
    `  status: ${o.status ?? "queued"}`,
    ...(o.retirement ? [`  retirement: ${o.retirement}`] : []),
    ...(o.supersededBy ? [`  superseded_by: ${o.supersededBy}`] : []),
    "  attempts: 0",
    "  rationale: |",
    "    OBSERVED a pending claim whose reviewer died waited for the pending ceiling.",
    "  acceptance:",
    '    - claim: "A pending claim whose reviewer heartbeat is older than the silence bound is re-run"',
    `      proof: "grep: ${id} criterion 1: in test/sweep/${id}-orphaned-claim.test.ts"`,
    "  note: |",
    "    Filed by the fixture.",
    "",
  ].join("\n");
}

/** The held rebuild of `original` exactly as heldTaskFiles (src/lib/parked-pr-remedy.ts) writes it, in a later state:
 *  `merged`/`done` once its pull request merged, `held` while its question waits, or blocked and retired. */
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

const rel = (id: string) => `plan/tasks.d/${id}-orphaned-claim.yaml`;

/** A public checkout holding each record as its own shard, committed so the inventory's git reads work. */
function publicWorld(t: TestContext, records: Record<string, string>): string {
  const repo = gitRepo({ scope: t, kind: "w1-t16794-public" });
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

function deps(root: string, stateDir = join(root, "state")): GardenerDeps {
  return { stateDir, repoRoot: root, openWorkspace: () => { throw new Error("no workspace"); }, log: () => {} } as unknown as GardenerDeps;
}

test("W1-T16794 criterion 1: a queued original whose held rebuild merged in its own catalog is withdrawn, superseded_by the rebuild", async (t) => {
  const original = record(ORIGINAL);
  for (const state of ["merged", "done"] as const) {
    const rebuild = heldRebuild(REBUILD, original, state);
    const [parsed] = parse(rebuild) as unknown[];
    assert.ok(heldRebuildOf(parsed), "the fixture is a held rebuild as the sweep's reader reads one");

    // Both in the public catalog: the spec proposes one withdrawal and its public PR writes superseded_by.
    const root = publicWorld(t, { [ORIGINAL]: original, [REBUILD]: rebuild });
    const spec = planGardenSpec(deps(root));
    const actions = spec.candidates(spec.inventory(), () => 0);
    assert.deepEqual(actions.map((a) => [a.class, a.target, a.retirement, a.landingCommit]), [["retire", ORIGINAL, "withdrawn", undefined]], state);
    assert.match(actions[0]!.reason, new RegExp(REBUILD), "the reason names the rebuild");
    const published = spec.apply({ root, land: () => undefined, dispose: () => {} }, { actions, acting: ["retire"] } as never, {}) as GardenLandOpts;
    assert.deepEqual(published.paths, [rel(ORIGINAL)]);
    const edited = readFileSync(join(root, rel(ORIGINAL)), "utf8");
    assert.match(edited, new RegExp(`^ {2}status: blocked\\n {2}retirement: withdrawn\\n {2}superseded_by: ${REBUILD}\\n {2}# plan gardener: retire ${ORIGINAL}[^\\n]*${REBUILD}`, "m"));
    assert.match(published.body, new RegExp(`proof: grep: \\^  retirement: withdrawn\\$ in ${rel(ORIGINAL)}`), "the proof stays on the retirement line");
    // The strict loader resolves superseded_by inside the one catalog, so the edited plan still loads.
    const plan = loadPlan(join(root, "plan", "tasks.yaml"));
    assert.equal(plan.byId.get(ORIGINAL)!.retirement, "withdrawn");
    assert.equal(plan.byId.get(ORIGINAL)!.superseded_by, REBUILD);

    // Both in the ops catalog: the ops landing input writes superseded_by too.
    const empty = publicWorld(t, {});
    const ops = opsCatalog({ [ORIGINAL]: original, [REBUILD]: rebuild });
    const inv = planInventory(empty, join(empty, "state"), ops);
    const opsActions = planCandidates(inv, empty);
    assert.deepEqual(opsActions.map((a) => [a.target, a.retirement]), [[ORIGINAL, "withdrawn"]], state);
    const { inputs } = opsLandingInputs(inv.ops!, opsActions);
    assert.equal(inputs.length, 1);
    assert.match(inputs[0]!.content, new RegExp(`^ {2}retirement: withdrawn\\n {2}superseded_by: ${REBUILD}\\n`, "m"));
    assert.equal(inputs[0]!.proof, `grep: ^  retirement: withdrawn$ in ${rel(ORIGINAL)}`);
  }
});

test("W1-T16794 criterion 1: across catalogs the original is withdrawn naming the rebuild only in its marker, never in superseded_by", async (t) => {
  const original = record(ORIGINAL);
  const rebuild = heldRebuild(REBUILD, original, "merged");
  // The original in the ops catalog, its rebuild in the public one.
  const root = publicWorld(t, { [REBUILD]: rebuild });
  const ops = opsCatalog({ [ORIGINAL]: original });
  const landed: Array<readonly TaskFileInput[]> = [];
  const spec = planGardenSpec(deps(root), { read: async () => ops, land: (inputs) => void landed.push(inputs) });
  const actions = spec.candidates(await spec.inventoryAsync!(), () => 0);
  assert.deepEqual(actions.map((a) => [a.class, a.target, a.retirement]), [["retire", ORIGINAL, "withdrawn"]]);
  assert.equal(spec.apply({ root, land: () => undefined, dispose: () => {} }, { actions, acting: ["retire"] } as never, {}), undefined);
  assert.equal(landed.length, 1);
  const content = landed[0]![0]!.content;
  assert.doesNotMatch(content, /superseded_by/, "an ops record never names a public task in superseded_by");
  assert.match(content, new RegExp(`^ {2}status: blocked\\n {2}retirement: withdrawn\\n {2}# plan gardener: retire ${ORIGINAL}[^\\n]*${REBUILD}`, "m"));
  // The original in the public catalog, its rebuild in the ops one.
  const publicOriginal = publicWorld(t, { [ORIGINAL]: original });
  const inv = planInventory(publicOriginal, join(publicOriginal, "state"), opsCatalog({ [REBUILD]: rebuild }));
  const publicActions = planCandidates(inv, publicOriginal);
  assert.deepEqual(publicActions.map((a) => [a.target, a.retirement]), [[ORIGINAL, "withdrawn"]]);
  const edited = planGardenEdit(original, publicActions[0]!)!;
  assert.doesNotMatch(edited, /superseded_by/);
  assert.match(edited, new RegExp(`# plan gardener: retire ${ORIGINAL}[^\\n]*${REBUILD}`));
});

test("W1-T16794 criterion 1: a held rebuild that is still queued, held, retired or withdrawn changes nothing", (t) => {
  const original = record(ORIGINAL);
  for (const state of ["queued", "held", "blocked", "retired", "withdrawn"] as const) {
    const rebuild = heldRebuild(REBUILD, original, state);
    const root = publicWorld(t, { [ORIGINAL]: original, [REBUILD]: rebuild });
    assert.deepEqual(planCandidates(planInventory(root, join(root, "state")), root), [], state);
    const empty = publicWorld(t, {});
    assert.deepEqual(planCandidates(planInventory(empty, join(empty, "state"), opsCatalog({ [ORIGINAL]: original, [REBUILD]: rebuild })), empty), [], `${state} in ops`);
  }
});

/** The ops repository's read-only GitHub routes the catalog read takes, served from a real checkout's objects. */
function opsApiOver(ops: GitRepo, repository: string): OpsCatalogApi {
  const prefix = `repos/${repository}`;
  return async (path) => {
    if (path === prefix) return { id: 42, full_name: repository, default_branch: "main" };
    if (path === `${prefix}/git/ref/heads/main`) return { object: { type: "commit", sha: ops.git("rev-parse", "origin/main") } };
    const commit = new RegExp(`^${prefix}/git/commits/([0-9a-f]{40})$`).exec(path);
    if (commit) return { sha: commit[1], tree: { sha: ops.git("rev-parse", `${commit[1]}^{tree}`) } };
    const tree = new RegExp(`^${prefix}/git/trees/([0-9a-f]{40})$`).exec(path);
    if (tree) {
      const entries = ops.git("ls-tree", tree[1]!).split("\n").filter(Boolean).map((line) => {
        const [meta, name] = line.split("\t");
        const [mode, type, sha] = meta!.split(" ");
        return { path: name, mode, type, sha };
      });
      return { sha: tree[1], truncated: false, tree: entries };
    }
    const blob = new RegExp(`^${prefix}/git/blobs/([0-9a-f]{40})$`).exec(path);
    assert.ok(blob, `only the catalog's read-only routes are served: ${path}`);
    const bytes = execFileSync("git", ["-C", ops.dir, "cat-file", "blob", blob[1]!]);
    return { sha: blob[1], encoding: "base64", size: bytes.length, content: bytes.toString("base64") };
  };
}

const OPS_TASK = "W1-T13599";
const PLAN_ONLY = "W1-T16001";
const CORE_TASK = "W1-T15950";

/** A state folder naming acme/remudero-ops as the plan destination, its checkout at `<root>/repos/remudero-ops` holding
 *  three queued records, then two commits shaped as the ops main's: a squash merge whose body carries the trailer and
 *  changes code (ff222aa7, #171), and a plan filing carrying a trailer that changes only plan/ (#2854). */
function opsWorld(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "w1-t16794-ops");
  mkdirSync(join(root, "state"));
  mkdirSync(join(root, "repos"));
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: "acme/remudero-ops", kinds: ["task"] }));
  const opsRecord = (id: string, repo: string) => record(id, { title: `The ops task ${id}`, repo });
  const seed = {
    "plan/tasks.yaml": "[]\n",
    [rel(OPS_TASK)]: opsRecord(OPS_TASK, "remudero-ops"),
    [rel(PLAN_ONLY)]: opsRecord(PLAN_ONLY, "remudero-ops"),
    [rel(CORE_TASK)]: opsRecord(CORE_TASK, "remudero"),
    "README.md": "ops\n",
  };
  const { clone: ops } = originWithClone(join(root, "repos", "remudero-ops"), { scope: t, seed });
  mkdirSync(join(ops.dir, ".github", "workflows"), { recursive: true });
  writeFileSync(join(ops.dir, ".github", "workflows", "review-gate.yml"), "on: pull_request_target\n");
  writeFileSync(join(ops.dir, "README.md"), "ops, reviewed by the fleet\n");
  ops.git("add", "-A");
  ops.git("commit", "-q", "-m", [
    `feat(ci): fleet review merges ops pull requests outside plan/ (${OPS_TASK}) (#171)`, "",
    `* plan: retire W1-T13598 and point ${OPS_TASK} at it`, "",
    `* feat(ci): fleet review merges ops pull requests outside plan/ (${OPS_TASK})`, "",
    `Remudero-Task: ${OPS_TASK}`, "", "---------", "", "Co-authored-by: Claude <noreply@anthropic.com>",
  ].join("\n"));
  const code = ops.git("rev-parse", "HEAD");
  // A core task's trailer on an ops code commit completes nothing: only an ops-repo task is built in the ops repository.
  writeFileSync(join(ops.dir, "scripts.rb"), "puts 1\n");
  ops.git("add", "-A");
  ops.git("commit", "-q", "-m", `feat: a core task's trailer in ops (#200)\n\nRemudero-Task: ${CORE_TASK}`);
  writeFileSync(join(ops.dir, rel(PLAN_ONLY)), opsRecord(PLAN_ONLY, "remudero-ops").replace("    - src/lib/sweep.ts\n", "    - src/lib/sweep.ts\n    - scripts/x.rb\n"));
  ops.git("add", "-A");
  ops.git("commit", "-q", "-m", `plan(${PLAN_ONLY}): add scripts/x.rb to scope (#2854)\n\nRemudero-Task: ${PLAN_ONLY}`);
  ops.git("push", "-q", "origin", "HEAD:main");
  const publicRoot = publicWorld(t, {});
  return { root, stateDir: join(root, "state"), ops, code, pin: ops.git("rev-parse", "HEAD"), publicRoot, api: opsApiOver(ops, "acme/remudero-ops") };
}

test("W1-T16794 criterion 2: an ops-repo task whose trailer is on an ops code commit gets a completion carrying that commit, and its edit writes status: done", async (t) => {
  const w = opsWorld(t);
  const rows: string[] = [];
  const seam = productionPlanGardenOps({ repoRoot: w.publicRoot, stateDir: w.stateDir, stateRoot: w.root, log: (s) => void rows.push(s), api: w.api });
  const landed: Array<readonly TaskFileInput[]> = [];
  const pins: string[] = [];
  const spec = planGardenSpec(deps(w.publicRoot, w.stateDir), { read: seam.read, land: (inputs, pin) => void (landed.push(inputs), pins.push(pin)) });
  const actions = spec.candidates(await spec.inventoryAsync!(), () => 0);
  assert.deepEqual(actions.map((a) => [a.class, a.target, a.retirement, a.landingCommit]), [["retire", OPS_TASK, "closed", w.code]],
    "the plan-only trailer and the core task's trailer complete nothing");
  assert.equal(spec.apply({ root: w.publicRoot, land: () => undefined, dispose: () => {} }, { actions, acting: ["retire"] } as never, {}), undefined);
  assert.deepEqual(pins, [w.pin]);
  assert.deepEqual(landed.map((l) => l.map((i) => i.relPath)), [[rel(OPS_TASK)]]);
  const input = landed[0]![0]!;
  assert.match(input.content, new RegExp(`^ {2}status: done\\n {2}# plan gardener: retire ${OPS_TASK} commit ${w.code} — `, "m"));
  assert.doesNotMatch(input.content, /retirement:/);
  assert.equal(input.proof, `grep: ^  status: done$ in ${rel(OPS_TASK)}`);
  assert.equal(mergePlanBlobs([{ label: rel(OPS_TASK).replace(/^plan\//, ""), text: input.content }], {}, { dependencyMode: "preserve-external" }).tasks[0]!.status, "done");
  assert.deepEqual(rows, []);
});

test("W1-T16794 criterion 2: a trailer only on a commit that changes plan/ files alone completes nothing", async (t) => {
  const w = opsWorld(t);
  // The positive control: the plan-only commit at the pin does carry the task's trailer.
  assert.equal(w.ops.git("log", "--format=%H", `--grep=^Remudero-Task: ${PLAN_ONLY}$`, w.pin), w.pin);
  assert.deepEqual(w.ops.git("show", "--name-only", "--format=", w.pin).split("\n"), [rel(PLAN_ONLY)]);
  const read = await productionPlanGardenOps({ repoRoot: w.publicRoot, stateDir: w.stateDir, stateRoot: w.root, log: () => {}, api: w.api }).read();
  const inv = planInventory(w.publicRoot, w.stateDir, read);
  assert.ok(inv.open.some((task) => task.id === PLAN_ONLY && task.repo === "remudero-ops"), "the plan-only task is a queued ops-repo task");
  assert.ok(inv.ops?.shards.has(PLAN_ONLY), "and its record could be edited");
  assert.deepEqual(planCandidates(inv, w.publicRoot).filter((a) => a.target === PLAN_ONLY), []);
});

test("W1-T16794 criterion 3: the production ops read finds trailer commits at the pin: one code commit and one plan-only commit yield exactly the code commit's task", async (t) => {
  const w = opsWorld(t);
  const rows: string[] = [];
  const read = await productionPlanGardenOps({ repoRoot: w.publicRoot, stateDir: w.stateDir, stateRoot: w.root, log: (s) => void rows.push(s), api: w.api }).read();
  assert.equal(read.outcome, "ok");
  if (read.outcome !== "ok") return;
  assert.equal(read.pin, w.pin);
  assert.equal(read.repo, "remudero-ops");
  // The core task's commit changes code too, so it is read; only the candidates decide by the task's repo.
  assert.deepEqual([...read.landed!].sort(), [[OPS_TASK, w.code], [CORE_TASK, w.ops.git("rev-parse", `${w.pin}~1`)]]);
  assert.equal(read.landed!.has(PLAN_ONLY), false);
  assert.deepEqual(rows, []);
  // A checkout ahead of the pin is read at the pin: a local commit past it carrying a trailer is not read.
  writeFileSync(join(w.ops.dir, "later.rb"), "puts 2\n");
  w.ops.git("add", "-A");
  w.ops.git("commit", "-q", "-m", `feat: later (#300)\n\nRemudero-Task: ${PLAN_ONLY}`);
  const again = await productionPlanGardenOps({ repoRoot: w.publicRoot, stateDir: w.stateDir, stateRoot: w.root, log: () => {}, api: w.api }).read();
  assert.equal(again.outcome, "ok");
  assert.equal(again.outcome === "ok" && again.pin, w.pin);
  assert.deepEqual(again.outcome === "ok" ? [...again.landed!.keys()].sort() : [], [OPS_TASK, CORE_TASK]);
});

test("W1-T16794 criterion 3: an unreadable trailer history leaves the ops completions out and logs one row, and the pass goes on", async (t) => {
  const w = opsWorld(t);
  // The code commit's own tree is gone: git log cannot list its paths, while every record at the pin still reads.
  const tree = w.ops.git("rev-parse", `${w.code}^{tree}`);
  rmSync(join(w.ops.dir, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
  const rows: string[] = [];
  const seam = productionPlanGardenOps({ repoRoot: w.publicRoot, stateDir: w.stateDir, stateRoot: w.root, log: (s) => void rows.push(s), api: w.api });
  const read = await seam.read();
  assert.equal(read.outcome, "ok", "the catalog itself still reads");
  if (read.outcome !== "ok") return;
  assert.equal(read.landed, undefined);
  assert.deepEqual(rows, ["plan.ops_trailers_unreadable"]);
  const spec = planGardenSpec(deps(w.publicRoot, w.stateDir), { read: async () => read, land: () => {} });
  assert.deepEqual(spec.candidates(await spec.inventoryAsync!(), () => 0), []);
});

test("W1-T16794 criterion 4: a dependent of a task withdrawn in favour of a live task is not retired; an abandoned dependency retires it as before", (t) => {
  const original = record(ORIGINAL);
  const rebuild = heldRebuild(REBUILD, original, "merged");
  // The original as the operator's hand withdrawal left it, and as criterion 1's edit writes it in one catalog.
  const superseded = record(ORIGINAL, { status: "blocked", retirement: "withdrawn", supersededBy: REBUILD });
  const root = publicWorld(t, {
    [ORIGINAL]: superseded,
    [REBUILD]: rebuild,
    "W1-T16001": record("W1-T16001", { title: "Read the heartbeat in the console", deps: [ORIGINAL] }),
    // Retired with no superseded_by: its dependents retire exactly as on origin/main.
    "W1-T15100": record("W1-T15100", { title: "Retire the old sweep path", status: "blocked", retirement: "retired" }),
    "W1-T16002": record("W1-T16002", { title: "Move the old sweep path's callers", deps: ["W1-T15100"] }),
    // Superseded by a task that is itself abandoned: the work continues nowhere.
    "W1-T15200": record("W1-T15200", { title: "Bound the review wait", status: "blocked", retirement: "withdrawn", supersededBy: "W1-T15100" }),
    "W1-T16003": record("W1-T16003", { title: "Report the bounded review wait", deps: ["W1-T15200"] }),
    // Superseded by a queued task: still being built.
    "W1-T15300": record("W1-T15300", { title: "Split the sweep", status: "blocked", retirement: "retired", supersededBy: "W1-T16004" }),
    "W1-T16004": record("W1-T16004", { title: "Split the sweep in two" }),
    "W1-T16005": record("W1-T16005", { title: "Name the split sweep's halves", deps: ["W1-T15300"] }),
  });
  assert.deepEqual(planCandidates(planInventory(root, join(root, "state")), root), [
    { class: "retire", target: "W1-T16002", retirement: "retired", reason: "It depends on W1-T15100, which will never be built." },
    { class: "retire", target: "W1-T16003", retirement: "retired", reason: "It depends on W1-T15200, which will never be built." },
  ]);
});
