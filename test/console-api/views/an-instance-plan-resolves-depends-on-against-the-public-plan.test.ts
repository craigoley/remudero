import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import { daemonInstanceRegistryPath } from "#src/lib/deployer.js";
import { openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { flushReadModelTransactions } from "#src/lib/read-model-db.js";
import { createReadModelTicker, ledgerSource, type ReadModelInstanceState } from "#src/lib/read-model-worker.js";
import { createRepositoriesReadModelView, createRepositoriesSourcePublisher, type RepositoriesSources } from "#src/lib/repositories-view.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

// W1-T15661: MEASURED 2026-12-02 on the Azure host, the ops plan's strict read threw on every pass ("task W1-T10052:
// depends_on unknown task 'W1-T9710'"). The edge is valid: 327 of 654 ops depends_on edges name core tasks by design,
// and the release path composes ops with the public plan. The view read each plan alone, so the ops instance could never
// be summarized. Another instance's plan now resolves its depends_on against itself plus core's; an id neither holds is
// still refused.

const NOW = systemClock.now();
const INSTANCES = ["core", "console"] as const;
const scratchDirs: string[] = [];
after(async () => {
  await flushReadModelTransactions();
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

function plan(repo: string, id: string, depends: string[] = []): string {
  return `- id: ${id}\n  title: t\n  repo: ${repo}\n  depends_on: ${JSON.stringify(depends)}\n  type: implement\n  verify: auto\n  files: [src/x.ts]\n  status: queued\n  acceptance:\n    - claim: c\n      proof: "grep: x in y"\n`;
}

/** Two instances, each with its own plan and ledger, projected once so each has a read model a prepare can step over. */
function fixture(consoleDepends: string[]): { stateDir: string; dbs: ReturnType<typeof openProjectorReadModel>[] } {
  const root = makeTempDir("repositories-composed-plan");
  scratchDirs.push(root);
  const stateDir = join(root, "state");
  mkdirSync(join(root, ".remudero"), { recursive: true });
  writeFileSync(daemonInstanceRegistryPath(root), ["instances:", "  core:", "    repo: remudero", "    github_repo: craigoley/remudero", "    project: remudero",
    "  console:", "    repo: remudero-console", "    github_repo: craigoley/remudero-console", "    project: remudero", ""].join("\n"));
  const sources: RepositoriesSources["instances"] = INSTANCES.map((name) => {
    const dir = name === "core" ? root : join(root, "instances", name);
    const ledgerDir = name === "core" ? stateDir : join(dir, "state");
    mkdirSync(join(dir, "plan"), { recursive: true });
    mkdirSync(ledgerDir, { recursive: true });
    const repo = name === "core" ? "craigoley/remudero" : "craigoley/remudero-console";
    // Console's task depends on what the test names: core's task, or an id no plan holds.
    writeFileSync(join(dir, "plan", "tasks.yaml"), plan(repo, `${name}-T1`, name === "console" ? consoleDepends : []));
    const rows = [
      { ts: new Date(NOW - 3_600_000).toISOString(), step: "run.start", run_id: `${name}1`, task_id: `${name}-T1`, repo },
      { ts: new Date(NOW - 60_000).toISOString(), step: "daemon.tick" },
    ];
    writeFileSync(join(ledgerDir, "ledger.ndjson"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    return { instanceId: name, options: { root: dir, ledgerPath: join(ledgerDir, "ledger.ndjson"), planPath: join(dir, "plan", "tasks.yaml"), controlRoot: dir, incidentsDir: ledgerDir,
      ...(name === "core" ? { repoRegistryPath: daemonInstanceRegistryPath(root), ownInstance: "core" } : { instanceRepository: { owner: "craigoley", repo: "remudero-console" } }) } };
  });
  createRepositoriesSourcePublisher({ stateDir, instances: () => sources })();
  switchViewsOn(stateDir, ["repositories"], "shadow");
  const ticker = createReadModelTicker({
    stateDir, instances: INSTANCES.map((name) => ({ name, ledgerDir: name === "core" ? stateDir : join(stateDir, "..", "instances", name, "state") })),
    views: [createRepositoriesReadModelView<ReadModelInstanceState>(ledgerSource)], clock: systemClock, holder: "serve-a", post: () => {},
  });
  ticker.tick();
  ticker.release();
  return { stateDir, dbs: INSTANCES.map((name) => openProjectorReadModel(stateDir, name)) };
}

/** Passes 31 s apart, each with one prepare step and a moved generation, as the loaded host gave them. */
function steppedCycle(dbs: ReturnType<typeof openProjectorReadModel>[], view: ReturnType<typeof createRepositoriesReadModelView<ReadModelInstanceState>>, maxPasses: number, from = NOW) {
  let now = from;
  let generation = 1;
  let passes = 0;
  let ready = false;
  const at = () => dbs.map((db, i) => ({ state: { instance: INSTANCES[i], generation, lease: "held" as const, failures: 0, newestTs: null, tickedAt: now }, db }));
  while (!ready && passes < maxPasses) {
    passes++;
    now += 31_000;
    generation++;
    let allowed = true;
    ready = view.prepare({ now, instances: at() }, () => (allowed ? ((allowed = false), true) : false));
  }
  return { ready, passes, now, at };
}

const instanceOf = (view: ReturnType<typeof createRepositoriesReadModelView<ReadModelInstanceState>>, cycle: ReturnType<typeof steppedCycle>, id: string) =>
  view.materialize({ now: cycle.now, instances: cycle.at() })[0].data.instances.find((i) => i.instanceId === id);

test("W1-T15661 criterion 1: an instance plan whose task depends on a core task is summarized", (t) => {
  const { dbs } = fixture(["core-T1"]);
  t.after(() => dbs.forEach((db) => db.close()));
  const view = createRepositoriesReadModelView<ReadModelInstanceState>(ledgerSource);
  const cycle = steppedCycle(dbs, view, 12);
  assert.equal(cycle.ready, true, `prepare returned ready (took ${cycle.passes} passes)`);
  const console = instanceOf(view, cycle, "console");
  assert.ok(console?.summary, `console's plan resolves core-T1 against core's plan and is summarized (reason: ${console?.reason})`);
});

test("W1-T15661 criterion 2: an id neither plan holds is still refused, and so is a core id core's plan drops", (t) => {
  const unknown = fixture(["NOPE-T9"]);
  t.after(() => unknown.dbs.forEach((db) => db.close()));
  const view = createRepositoriesReadModelView<ReadModelInstanceState>(ledgerSource);
  const cycle = steppedCycle(unknown.dbs, view, 12);
  const refused = instanceOf(view, cycle, "console");
  assert.equal(refused?.summary, undefined, "a plan naming an unknown id is not summarized");
  assert.match(String(refused?.reason), /depends_on unknown task 'NOPE-T9'/, "and its reason names the unknown edge");

  const known = fixture(["core-T1"]);
  t.after(() => known.dbs.forEach((db) => db.close()));
  const composed = createRepositoriesReadModelView<ReadModelInstanceState>(ledgerSource);
  const first = steppedCycle(known.dbs, composed, 12);
  assert.ok(instanceOf(composed, first, "console")?.summary, "console is summarized while core holds core-T1");
  // Core's plan drops core-T1: the composed stamp moves with core's, so console's plan is checked again and refused.
  writeFileSync(join(known.stateDir, "..", "plan", "tasks.yaml"), plan("craigoley/remudero", "core-T2"));
  const second = steppedCycle(known.dbs, composed, 12, first.now + 61_000);
  assert.match(String(instanceOf(composed, second, "console")?.reason), /depends_on unknown task 'core-T1'/,
    "the dropped core id is refused once core's plan changes");
});
