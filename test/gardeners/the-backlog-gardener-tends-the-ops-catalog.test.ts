// W1-T16788. The backlog gardener (W1-T4941) bands unprioritized queued tasks and retires the ones main already
// satisfies, but it read only the public catalog: on 2026-12-12 it saw the 14 open public tasks while the ops catalog
// held 71 queued tasks with no priority. These suites give the gardener the plan gardener's ops seam (W1-T14642): the
// ops records come from the production read (a fake GitHub api over a real ops checkout) or from a read shaped as that
// read returns it, the evidence comes from ledger rows shaped as their writers emit them, and every proposal is judged
// against the same record filed as a public shard.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { applyBacklogActions, backlogGardenSpec, productionBacklogGarden, type BacklogAction, type BacklogSources } from "#src/lib/backlog-gardener.js";
import { fixedClock } from "#src/lib/clock.js";
import type { EscalateDeps } from "#src/lib/escalate.js";
import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import type { GardenerDeps, GardenLandOpts } from "#src/lib/gardener.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { grepProofHolds, productionPlanGardenOps, type PlanGardenOps, type PlanOpsRead } from "#src/lib/plan-gardener.js";
import { PrOpenRefusedError, recordRefusedPrOpen } from "#src/lib/pr-open.js";
import { commentOnlyGrepProofRefusal, parseAcceptanceBlock } from "#src/lib/review.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-12-12T18:01:00.000Z");
const NOW_ISO = new Date(NOW).toISOString();
const HOUR = 3_600_000;

/** W1-T13178 as main files it (prose abridged): a public queued record with no priority and no live symptom. */
const PUBLIC_ID = "W1-T13178";
const PUBLIC_REL = `plan/tasks.d/${PUBLIC_ID}-the-beat-tells-a-clean-stop-from-a-spent-restart-budget.yaml`;
const PUBLIC = `- id: ${PUBLIC_ID}
  title: "The beat tells a clean stop from a spent restart budget: one inspect also returns the running flag and the exit code"
  repo: remudero
  type: implement
  verify: auto
  principles:
    tdd: strict
  risk: high # it changes the one inspect the restart verdict is parsed from
  band_meaning: span
  origin: "operator-session#workflow-held-tasks-2026-11-16"
  plan_refs:
    - W1-T2874
  files:
    - scripts/fleet-heartbeat.sh
    - test/fleet-heartbeat.test.ts
  status: queued
  attempts: 0
  acceptance:
    - claim: "invariant:a-clean-stop-is-never-a-crash — a clean exited container is reported as operator_stopped"
      proof: "grep: W1-T13178 criterion 1 in test/fleet-heartbeat.test.ts"
  rationale: |
    The inspect reads no exit code and no running flag, so a container that exited 0 at its cap reads \`STOPPED_RETRY_EXHAUSTED\`.
    NO PRIORITY IS SET.
`;

/** An ops record in the shape the operator session files them since 2026-11-17: no priority, one record per file. Its
 *  rationale cites the \`backlog.scorecard\` step and a symbol of a file it declares, so its band rests on real evidence. */
const OPS_ID = "W1-T16745";
const OPS_REL = `plan/tasks.d/${OPS_ID}-the-backlog-scorecard-names-its-ops-tasks.yaml`;
const OPS = `- id: ${OPS_ID}
  title: "The backlog.scorecard row names the ops tasks the backlog gardener examined beside the public ones"
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  principles: {tdd: strict}
  risk: low
  band_meaning: span # one module and its suite
  origin: "operator-session#backlog-scorecard-2026-12-12"
  plan_refs: [W1-T4941, W1-T16788]
  files:
    - src/lib/backlog-gardener.ts
    - test/gardeners/a-backlog-scorecard-names-its-ops-tasks.test.ts
  status: queued
  attempts: 0
  acceptance:
    - claim: "the backlog.scorecard row names each ops task the pass examined"
      proof: "grep: W1-T16745 criterion 1: in test/gardeners/a-backlog-scorecard-names-its-ops-tasks.test.ts"
  rationale: |
    MEASURED 2026-12-12: the newest backlog.scorecard row reads open 14, examined 2, and names no task.
    \`backlogInventory\` counts what it examined but the row carries only the count.
  design: |
    1. Add the examined ids to the scorecard.
  falsifier: |
    Drop the ids and criterion 1 goes red.
  note: |
    Filed by the operator session.
`;

/** A second ops record, which a test-only build showed main already satisfies: the gardener retires it. */
const SATISFIED_ID = "W1-T16747";
const SATISFIED_REL = `plan/tasks.d/${SATISFIED_ID}-a-retired-task-leaves-the-dispatch-queue.yaml`;
const SATISFIED = OPS.replaceAll(OPS_ID, SATISFIED_ID)
  .replace(/^ {2}title: .*$/m, '  title: "A retired task leaves the dispatch queue on the next catalog read"')
  .replace("test/gardeners/a-backlog-scorecard-names-its-ops-tasks.test.ts", "test/a-retired-task-leaves-the-dispatch-queue.test.ts")
  .replace("test/gardeners/a-backlog-scorecard-names-its-ops-tasks.test.ts", "test/a-retired-task-leaves-the-dispatch-queue.test.ts");

/** An ops record of another repository, with no priority and a cited step: the backlog gardener never examines it. */
const CONSOLE_ID = "W1-T16746";
const CONSOLE_REL = `plan/tasks.d/${CONSOLE_ID}-the-console-retries-a-failed-deploy-once.yaml`;
const CONSOLE = OPS.replaceAll(OPS_ID, CONSOLE_ID)
  .replace("  repo: remudero\n", "  repo: remudero-console\n")
  .replace(/^ {2}title: .*$/m, '  title: "The console retries a deploy once when console.deploy_failed names a transient cause"');

/** The ops main commit a read is pinned at. */
const OPS_PIN = "a".repeat(40);

/** The source a declared file holds on public main: it defines the symbol the ops record's rationale names. */
const GARDENER_SOURCE = "export function backlogInventory() {}\n";

/** A public checkout holding `shards`, committed and recorded as origin/main, as a garden workspace is cut. */
function publicWorld(t: TestContext, shards: Record<string, string>) {
  const repo = gitRepo({ scope: t, kind: "w1-t16788-public" });
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(repo.dir, "src", "lib"), { recursive: true });
  mkdirSync(join(repo.dir, "state"));
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(repo.dir, "src", "lib", "backlog-gardener.ts"), GARDENER_SOURCE);
  for (const [rel, text] of Object.entries(shards)) writeFileSync(join(repo.dir, rel), text);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "file the tasks");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return { root: repo.dir, stateDir: join(repo.dir, "state"), read: (rel: string) => readFileSync(join(repo.dir, rel), "utf8") };
}

/** The ops catalog as the production read leaves it: the catalog's tasks, each sole record's path and its bytes at the pin. */
function opsRead(records: Record<string, string>): Extract<PlanOpsRead, { outcome: "ok" }> {
  const sources = new Map(Object.entries(records));
  const parsed = mergePlanBlobs([...sources].map(([rel, text]) => ({ label: rel.replace(/^plan\//, ""), text })), {}, { dependencyMode: "preserve-external" });
  const shards = new Map(parsed.tasks.map((task) => [task.id, Object.keys(records).find((rel) => records[rel]!.startsWith(`- id: ${task.id}\n`))!]));
  return { outcome: "ok", pin: OPS_PIN, tasks: parsed.tasks, shards, sources };
}

/** The `pr.open_satisfied_by_main` row the PR opener writes for a test-only build whose filed proof passed at its base. */
function satisfiedRow(taskId: string, declaredFiles: string[], changedFiles: string[]): Record<string, unknown> {
  const rows: Record<string, unknown>[] = [];
  const at = { taskId, branch: `run-${taskId}-1797105880373`, headSha: "e".repeat(40), declaredFiles, changedFiles };
  const err = new PrOpenRefusedError("stale-proof", `a filed proof of ${taskId} already passes at the merge base`);
  assert.equal(recordRefusedPrOpen(err, at, (step, extra) => void rows.push({ ts: NOW_ISO, step, ...extra }), {} as EscalateDeps), null);
  assert.deepEqual(rows.map((r) => r.step), ["pr.open_refused", "pr.open_satisfied_by_main"]);
  return rows[1]!;
}

/** `backlog.scorecard` rows as the garden pass logs them: one in the trailing day and one the day before, a live symptom. */
const scorecardRow = (ageMs: number) => ({ ts: new Date(NOW - ageMs).toISOString(), step: "backlog.scorecard", open: 14, examined: 2,
  merge_budget: 2, proposed: 2, acting: ["place"], actions: 2, pr_url: null, awaiting: null });
const LEDGER = [scorecardRow(HOUR), scorecardRow(30 * HOUR), satisfiedRow(SATISFIED_ID,
  ["src/lib/backlog-gardener.ts", "test/a-retired-task-leaves-the-dispatch-queue.test.ts"], ["test/a-retired-task-leaves-the-dispatch-queue.test.ts"])];

/** The backlog garden spec over a public world, on the real plan inventory; only the host-wide reads are given. */
function spec(w: { root: string; stateDir: string }, seam?: Pick<PlanGardenOps, "read" | "land" | "landingBranch">, o: { budget?: number; asked?: string[][] } = {}) {
  const deps = { stateDir: w.stateDir, repoRoot: w.root, clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("no workspace"); } } as unknown as GardenerDeps;
  const sources: Partial<BacklogSources> = {
    ledger: (steps) => { o.asked?.push([...steps]); return LEDGER.filter((r) => steps.includes(String(r.step))); },
    history: () => [],
    mergedLastDay: () => o.budget ?? 4,
    proofsHolding: () => new Set(),
    openDecisions: async () => [],
    openPrs: async () => ({ repo: "craigoley/remudero", numbers: new Set<number>() }),
  };
  return seam === undefined ? backlogGardenSpec(deps, sources) : backlogGardenSpec(deps, sources, undefined, seam);
}

/** An ops seam answering `read`, recording every landing. */
function stubSeam(read: PlanOpsRead) {
  const landed: Array<{ inputs: readonly TaskFileInput[]; pin: string }> = [];
  const seam: Pick<PlanGardenOps, "read" | "land" | "landingBranch"> = { read: async () => read, land: (inputs, pin) => void landed.push({ inputs, pin }) };
  return { seam, landed };
}

/** What the garden spec's apply drafts for `actions` in `root`. */
function apply(root: string, s: ReturnType<typeof spec>, actions: BacklogAction[]): GardenLandOpts | undefined {
  return s.apply({ root, land: () => undefined, dispose: () => {} } as never, { actions, acting: [actions[0]!.class] } as never, {});
}

const view = (a: BacklogAction) => ({ target: a.target, class: a.class, disposition: a.disposition, reason: a.reason, evidence: a.evidence });

/** A directory holding `text` at `path`, so a proof is read the way the executor reads it. */
function treeWith(t: TestContext, kind: string, path: string, text: string): string {
  const { dir } = ownedFixtureDir(t, kind);
  mkdirSync(join(dir, dirname(path)), { recursive: true });
  writeFileSync(join(dir, path), text);
  return dir;
}

test("W1-T16788 criterion 1: an unprioritized queued remudero record in the ops catalog is examined and banded from the evidence its public twin gets", async (t) => {
  const w = publicWorld(t, { [PUBLIC_REL]: PUBLIC });
  const { seam } = stubSeam(opsRead({ [OPS_REL]: OPS }));
  const inv = await spec(w, seam).inventoryAsync!();
  assert.deepEqual(inv.candidates.map((a) => [a.target, a.disposition]), [
    [PUBLIC_ID, { kind: "band", band: 4 }],
    [OPS_ID, { kind: "band", band: 3 }],
  ], "the ops record is examined beside the public one");
  assert.equal(inv.examined, 2);
  // The same bytes filed as a public shard: the ops record is judged on exactly the evidence the public one would be.
  const twin = publicWorld(t, { [OPS_REL]: OPS });
  const asPublic = await spec(twin).inventoryAsync!();
  assert.deepEqual(asPublic.candidates.map(view), [view(inv.candidates[1]!)]);
  const evidence = inv.candidates[1]!.evidence;
  assert.deepEqual([evidence.symptoms, evidence.presentFiles, evidence.presentSymbols], [
    [{ step: "backlog.scorecard", recent: 1, previousDay: 1, earlier: 1 }], ["src/lib/backlog-gardener.ts"], ["backlogInventory"],
  ], "positive control: the band rests on its cited step, its declared file and its named symbol");
});

test("W1-T16788 criterion 1: public and ops records share one merge budget, taken in filing order across both catalogs", async (t) => {
  const w = publicWorld(t, { [PUBLIC_REL]: PUBLIC });
  const read = opsRead({ [OPS_REL]: OPS });
  const one = await spec(w, stubSeam(read).seam, { budget: 1 }).inventoryAsync!();
  assert.deepEqual([one.candidates.map((a) => a.target), one.examined, one.mergeBudget], [[PUBLIC_ID], 1, 1]);
  const two = await spec(w, stubSeam(read).seam, { budget: 2 }).inventoryAsync!();
  assert.deepEqual([two.candidates.map((a) => a.target), two.examined], [[PUBLIC_ID, OPS_ID], 2]);
  const none = await spec(w, stubSeam(read).seam, { budget: 0 }).inventoryAsync!();
  assert.deepEqual([none.candidates, none.examined], [[], 0]);
});

/** A real ops checkout at `<root>/repos/ops` holding `files` on its one main commit, named by the plan destination. */
function opsWorld(t: TestContext, files: Record<string, string>) {
  const { dir: root } = ownedFixtureDir(t, "w1-t16788-ops");
  mkdirSync(join(root, "state"));
  mkdirSync(join(root, "repos"));
  const { clone } = originWithClone(join(root, "repos", "ops"), { scope: t, seed: files });
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: "acme/ops", kinds: ["task"] }));
  return { root, stateDir: join(root, "state"), checkoutDir: clone.dir, commit: clone.git("rev-parse", "HEAD") };
}

const sha1 = (s: string) => createHash("sha1").update(s).digest("hex");

/** A GET-only fake GitHub api serving `files` (plan-relative paths) as the ops repository's plan folder at `commit`. */
function fakeOpsApi(repository: string, commit: string, files: Record<string, string>): OpsCatalogApi {
  const blobs = new Map<string, string>();
  const put = (s: string) => { const id = sha1(`blob ${Buffer.byteLength(s)}\0${s}`); blobs.set(id, s); return id; };
  const entry = (path: string, sha: string, type = "tree") => ({ path, sha, type, mode: type === "tree" ? "040000" : "100644" });
  const shardEntries = Object.entries(files).map(([rel, s]) => entry(rel.replace(/^plan\/tasks\.d\//, ""), put(s), "blob"));
  const rootBlob = put("[]\n");
  const tree = sha1(`${commit}root`), plan = sha1(`${commit}plan`), shardTree = sha1(`${commit}shards`);
  const prefix = `repos/${repository}`;
  return async (path) => {
    if (path === prefix) return { id: 42, full_name: repository, default_branch: "main" };
    if (path === `${prefix}/git/ref/heads/main`) return { object: { type: "commit", sha: commit } };
    if (path === `${prefix}/git/commits/${commit}`) return { sha: commit, tree: { sha: tree } };
    if (path === `${prefix}/git/trees/${tree}`) return { sha: tree, truncated: false, tree: [entry("plan", plan)] };
    if (path === `${prefix}/git/trees/${plan}`) return { sha: plan, truncated: false, tree: [entry("tasks.yaml", rootBlob, "blob"), entry("tasks.d", shardTree)] };
    if (path === `${prefix}/git/trees/${shardTree}`) return { sha: shardTree, truncated: false, tree: shardEntries };
    const sha = path.slice(`${prefix}/git/blobs/`.length), s = blobs.get(sha);
    assert.ok(path.startsWith(`${prefix}/git/blobs/`) && s !== undefined, `only recorded GET routes are permitted: ${path}`);
    return { sha, encoding: "base64", size: Buffer.byteLength(s), content: Buffer.from(s).toString("base64") };
  };
}

test("W1-T16788 criterion 1: through the production ops read, the remudero records are examined and the other repository's is not", async (t) => {
  const files = { [OPS_REL]: OPS, [CONSOLE_REL]: CONSOLE, [SATISFIED_REL]: SATISFIED };
  const ops = opsWorld(t, files);
  const pub = publicWorld(t, { [PUBLIC_REL]: PUBLIC });
  const seam = productionPlanGardenOps({ repoRoot: pub.root, stateDir: ops.stateDir, stateRoot: ops.root, log: () => {}, api: fakeOpsApi("acme/ops", ops.commit, files) });
  const read = await seam.read();
  assert.equal(read.outcome, "ok", "positive control: the production read answers");
  const inv = await spec({ root: pub.root, stateDir: ops.stateDir }, seam).inventoryAsync!();
  assert.deepEqual(inv.candidates.map((a) => [a.target, a.disposition]), [
    [PUBLIC_ID, { kind: "band", band: 4 }],
    [OPS_ID, { kind: "band", band: 3 }],
    [SATISFIED_ID, { kind: "retire", retirement: "closed" }],
  ]);
  assert.equal(inv.plan.ops?.pin, ops.commit);
});

test("W1-T16788 criterion 2: each ops band or retirement is edited on the pinned bytes and handed to the ops plan landing as one input proving its priority or retirement line; the public landing carries no ops path", async (t) => {
  const w = publicWorld(t, { [PUBLIC_REL]: PUBLIC });
  const { seam, landed } = stubSeam(opsRead({ [OPS_REL]: OPS, [SATISFIED_REL]: SATISFIED }));
  const s = spec(w, seam);
  const actions = s.candidates(await s.inventoryAsync!(), () => 0);
  assert.deepEqual(actions.map((a) => a.target), [PUBLIC_ID, OPS_ID, SATISFIED_ID]);
  const landing = apply(w.root, s, actions);
  assert.ok(landing);
  assert.deepEqual(landing.paths, [PUBLIC_REL], "the public PR carries the public record only");
  for (const text of [landing.body, landing.title]) for (const ops of [OPS_ID, OPS_REL, SATISFIED_ID, SATISFIED_REL]) assert.equal(text.includes(ops), false, ops);
  assert.equal(existsSync(join(w.root, OPS_REL)) || existsSync(join(w.root, SATISFIED_REL)), false, "no ops record is written into the public checkout");
  assert.deepEqual(landed.map((l) => [l.pin, l.inputs.map((i) => i.relPath)]), [[OPS_PIN, [OPS_REL, SATISFIED_REL]]], "one landing, at the pin its bytes were read at");
  const [band, retire] = landed[0]!.inputs;
  assert.deepEqual([band!.claim, band!.proof], [`${OPS_ID} carries the proposed backlog decision`, `grep: ^  priority: 3$ in ${OPS_REL}`]);
  assert.deepEqual([retire!.claim, retire!.proof], [`${SATISFIED_ID} carries the proposed backlog decision`, `grep: ^  retirement: closed$ in ${SATISFIED_REL}`]);
  // The edit is the very one a public shard of the same bytes takes.
  const twin = publicWorld(t, { [OPS_REL]: OPS, [SATISFIED_REL]: SATISFIED });
  const twinActions = actions.filter((a) => a.target !== PUBLIC_ID);
  assert.deepEqual(applyBacklogActions(twin.root, new Map([[OPS_ID, OPS_REL], [SATISFIED_ID, SATISFIED_REL]]), twinActions, new Date(NOW)), [OPS_REL, SATISFIED_REL].sort());
  assert.equal(band!.content, twin.read(OPS_REL));
  assert.equal(retire!.content, twin.read(SATISFIED_REL));
  assert.match(band!.content, /^ {2}priority: 3\n {2}status: queued\n {2}# backlog gardener: band=3 evidence=[a-f0-9]{16}\n {2}# backlog gardener: placed=2026-12-12T18:01:00\.000Z\n/m);
  // Each proof holds on the edited record, misses the record as read, and matches a line that is not a comment.
  for (const [input, asRead] of [[band!, OPS], [retire!, SATISFIED]] as const) {
    assert.equal(grepProofHolds(treeWith(t, "w1-t16788-edited", input.relPath, input.content), input.proof), true, input.proof);
    assert.equal(grepProofHolds(treeWith(t, "w1-t16788-read", input.relPath, asRead), input.proof), false, input.proof);
    assert.equal(commentOnlyGrepProofRefusal(input.proof, (p) => p === input.relPath ? input.content : undefined), undefined, input.proof);
  }
});

test("W1-T16788 criterion 2: the ops edit is made on the bytes the catalog read at its pin, through the production landing into the ops checkout", async (t) => {
  const files = { [OPS_REL]: OPS };
  const ops = opsWorld(t, files);
  const pub = publicWorld(t, { [PUBLIC_REL]: PUBLIC });
  const calls: Array<{ root: string; inputs: readonly TaskFileInput[]; target: unknown }> = [];
  const seam = productionPlanGardenOps({
    repoRoot: pub.root, stateDir: ops.stateDir, stateRoot: ops.root, log: () => {}, api: fakeOpsApi("acme/ops", ops.commit, files),
    landTaskFiles: async (root, inputs, opts) => {
      calls.push({ root, inputs, target: opts.targetRepository });
      return { prUrl: "https://github.com/acme/ops/pull/9", landed: inputs.map((i) => i.relPath), waiting: [], refused: [], setAside: [], pushed: true };
    },
  });
  const s = spec({ root: pub.root, stateDir: ops.stateDir }, seam);
  const actions = s.candidates(await s.inventoryAsync!(), () => 0);
  // The ops checkout moves after the read: the edit is still made on the pinned bytes.
  writeFileSync(join(ops.checkoutDir, OPS_REL), OPS.replace("  attempts: 0\n", "  attempts: 1\n"));
  const landing = apply(pub.root, s, actions);
  await seam.settled();
  assert.deepEqual(landing?.paths, [PUBLIC_REL]);
  assert.deepEqual(calls.map((c) => [c.root, c.target, c.inputs.map((i) => [i.relPath, i.proof])]),
    [[ops.checkoutDir, { owner: "acme", repo: "ops" }, [[OPS_REL, `grep: ^  priority: 3$ in ${OPS_REL}`]]]]);
  assert.match(calls[0]!.inputs[0]!.content, /^ {2}attempts: 0$/m, "the bytes read at the pin, not the moved checkout's");
});

test("W1-T16788 criterion 3: the daemon's backlog pass builds its spec over the production ops seam, which reads the plan destination's catalog and lands into its checkout", async (t) => {
  const files = { [OPS_REL]: OPS };
  const ops = opsWorld(t, files);
  const pub = publicWorld(t, { [PUBLIC_REL]: PUBLIC });
  const calls: Array<{ root: string; paths: string[]; target: unknown; stateRoot: string }> = [];
  const rows: string[] = [];
  const deps = { stateDir: ops.stateDir, repoRoot: pub.root, clock: fixedClock(NOW), log: () => {}, openWorkspace: () => { throw new Error("no workspace"); } } as unknown as GardenerDeps;
  // The options run-task.ts's backlog case passes, with the GitHub api and the sealed landing stood in for.
  const backlog = productionBacklogGarden(deps, {
    repoRoot: pub.root, stateDir: ops.stateDir, stateRoot: ops.root, log: (step) => void rows.push(step), api: fakeOpsApi("acme/ops", ops.commit, files),
    landTaskFiles: async (root, inputs, opts) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      calls.push({ root, paths: inputs.map((i) => i.relPath), target: opts.targetRepository, stateRoot: opts.stateRoot });
      return { prUrl: "https://github.com/acme/ops/pull/11", landed: inputs.map((i) => i.relPath), waiting: [], refused: [], setAside: [], pushed: true };
    },
  }, {
    ledger: (steps) => LEDGER.filter((r) => steps.includes(String(r.step))), history: () => [], mergedLastDay: () => 4, proofsHolding: () => new Set(),
    openDecisions: async () => [], openPrs: async () => ({ repo: "craigoley/remudero", numbers: new Set<number>() }),
  });
  const inv = await backlog.spec.inventoryAsync!();
  assert.equal(inv.plan.ops?.pin, ops.commit, "the catalog is the plan destination's, read through the production read");
  const actions = backlog.spec.candidates(inv, () => 0);
  assert.deepEqual(actions.map((a) => a.target), [PUBLIC_ID, OPS_ID]);
  assert.deepEqual(apply(pub.root, backlog.spec, actions)?.paths, [PUBLIC_REL]);
  assert.deepEqual(calls, [], "the landing is started, not yet answered");
  await backlog.settled();
  assert.deepEqual(calls, [{ root: ops.checkoutDir, paths: [OPS_REL], target: { owner: "acme", repo: "ops" }, stateRoot: ops.root }], "the pass's wait covers the landing it started");
  assert.deepEqual(rows, ["plan.ops_landing"]);
});

/** One full pass over a fresh copy of the public world: inventory, proposals, drafted landing and the edited bytes. */
async function publicPass(t: TestContext, seam?: Pick<PlanGardenOps, "read" | "land" | "landingBranch">, sync = false) {
  const w = publicWorld(t, { [PUBLIC_REL]: PUBLIC });
  const asked: string[][] = [];
  const s = spec(w, seam, { asked });
  const inv = sync ? s.inventory() : await s.inventoryAsync!();
  const actions = s.candidates(inv, () => 0);
  const landing = apply(w.root, s, actions);
  return {
    inventory: { open: inv.plan.open.map((task) => task.id), candidates: inv.candidates.map(view), examined: inv.examined, mergeBudget: inv.mergeBudget },
    scorecard: s.scorecard(inv, { actions, acting: [actions[0]!.class] } as never),
    asked, landing, bytes: w.read(PUBLIC_REL),
  };
}

test("W1-T16788 criterion 4: with no ops seam, or an ops read that is off or unavailable, the inventory, proposals, public edit and public body are exactly as before", async (t) => {
  const baseline = await publicPass(t);
  // Main's own output for this record, byte for byte: a band 4 with its marker, and the body that proves its priority line.
  const sig = baseline.inventory.candidates[0]!.evidence.signature;
  assert.equal(baseline.bytes, PUBLIC.replace("  status: queued\n", `  priority: 4\n  status: queued\n  # backlog gardener: band=4 evidence=${sig}\n  # backlog gardener: placed=${NOW_ISO}\n`));
  assert.deepEqual(baseline.landing, {
    paths: [PUBLIC_REL], sealedLanding: false, title: "chore(plan): backlog gardener proposes place for 1 task(s)",
    body: ["The backlog gardener (W1-T4941) proposes these plan-only changes. Close this PR to decline them.", "",
      `- **${PUBLIC_ID}**: band 4. No observed live symptom or open dependent; the task remains valid. Evidence: fanout=0; symptoms=no ledger step cited; files present=none; missing=scripts/fleet-heartbeat.sh, test/fleet-heartbeat.test.ts; symbols present=none; missing=STOPPED_RETRY_EXHAUSTED; merged surface=none; proofs=not proven; satisfied by main=no; class value=unavailable. Shard: \`${PUBLIC_REL}\`.`,
      "", "## Acceptance", `- claim: ${PUBLIC_ID} carries the proposed backlog decision\n  proof: grep: ^  priority: 4$ in ${PUBLIC_REL}`].join("\n"),
  });
  assert.deepEqual(baseline.scorecard, { open: 1, examined: 1, merge_budget: 4, proposed: 1 });
  for (const [name, read] of [["off", { outcome: "off" }], ["unavailable", { outcome: "unavailable", reason: "ops-checkout-unreadable" }]] as const) {
    const { seam, landed } = stubSeam(read);
    assert.deepEqual(await publicPass(t, seam), baseline, `an ${name} ops read`);
    assert.deepEqual(landed, [], `an ${name} ops read lands nothing in the ops catalog`);
  }
  // A sync caller cannot await the read, so it sees the ops catalog as unreadable: the public pass, unchanged.
  const { seam, landed } = stubSeam(opsRead({ [OPS_REL]: OPS }));
  assert.deepEqual(await publicPass(t, seam, true), baseline, "a sync inventory with an ops seam");
  assert.deepEqual(landed, []);
});

test("W1-T16788 criterion 4: an ops record whose repo is not remudero is never examined, and its cited steps are never read", async (t) => {
  const baseline = await publicPass(t);
  const { seam, landed } = stubSeam(opsRead({ [CONSOLE_REL]: CONSOLE }));
  const withConsole = await publicPass(t, seam);
  assert.deepEqual(withConsole.inventory.candidates, baseline.inventory.candidates);
  assert.equal(withConsole.inventory.examined, baseline.inventory.examined);
  assert.deepEqual(withConsole.landing, baseline.landing);
  assert.equal(withConsole.bytes, baseline.bytes);
  assert.deepEqual(withConsole.asked, baseline.asked, "the ledger read is bounded to the steps the examined records cite");
  assert.equal(withConsole.asked.flat().includes("console.deploy_failed"), false);
  assert.deepEqual(landed, []);
  // Positive control: the same record filed for remudero is examined, so the repository rule is what holds it back.
  const remudero = CONSOLE.replace("  repo: remudero-console\n", "  repo: remudero\n");
  const { seam: control, landed: controlLanded } = stubSeam(opsRead({ [CONSOLE_REL]: remudero }));
  const examined = await publicPass(t, control);
  assert.deepEqual(examined.inventory.candidates.map((a) => a.target), [PUBLIC_ID, CONSOLE_ID]);
  assert.ok(examined.asked.flat().includes("console.deploy_failed"));
  assert.deepEqual(controlLanded.map((l) => l.inputs.map((i) => i.relPath)), [[CONSOLE_REL]]);
  // And with an ops record examined, the public landing is still exactly the one a public-only pass drafts.
  assert.deepEqual(examined.landing, baseline.landing);
  assert.equal(examined.bytes, baseline.bytes);
});
