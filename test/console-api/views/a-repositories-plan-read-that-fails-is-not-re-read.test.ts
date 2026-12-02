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

// W1-T15657: MEASURED 2026-12-02 00:56Z to 01:57Z on the Azure host, the fast lane's `repositories` unit logged
// calls 0 and builds 0 in every 10-minute window while each pass spent its whole 2.5 s allowance (about 2.1 CPU-s):
// 0.73 cores on a view that never published. Its plan reader kept only a SUCCESSFUL strict read, so a plan whose strict
// read throws was never fresh: every pass read it again, used its step on that read, and ended before the instance was
// summarized. A failed read is now held for the plan's stamp like a parsed one, and the summary step reports it.

const NOW = systemClock.now();
const INSTANCES = ["core", "console"] as const;
const scratchDirs: string[] = [];
after(async () => {
  await flushReadModelTransactions();
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

function plan(repo: string, id: string): string {
  return `- id: ${id}\n  title: t\n  repo: ${repo}\n  depends_on: []\n  type: implement\n  verify: auto\n  files: [src/x.ts]\n  status: queued\n  acceptance:\n    - claim: c\n      proof: "grep: x in y"\n`;
}

/** Two instances, each with its own plan and ledger, projected once so each has a read model a prepare can step over. */
function fixture(): { stateDir: string; dbs: ReturnType<typeof openProjectorReadModel>[] } {
  const root = makeTempDir("repositories-failed-plan");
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
    // Console's plan does not parse, so its strict read throws on every attempt.
    writeFileSync(join(dir, "plan", "tasks.yaml"), name === "console" ? "- id: [unclosed\n" : plan(repo, `${name}-T1`));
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

test("W1-T15657 criterion 1: a stepped repositories build ends when one instance's plan cannot be read", (t) => {
  const { dbs } = fixture();
  t.after(() => dbs.forEach((db) => db.close()));
  const view = createRepositoriesReadModelView<ReadModelInstanceState>(ledgerSource);
  const { ready, passes, now, at } = steppedCycle(dbs, view, 12);
  assert.equal(ready, true, `prepare returned ready within 12 one-step passes (took ${passes})`);
  assert.ok(passes <= 5, `two instances take at most a plan step and a summary step each, plus the closing pass (took ${passes})`);
  const body = view.materialize({ now, instances: at() })[0].data;
  const console = body.instances.find((i) => i.instanceId === "console");
  assert.ok(console?.reason, "the instance whose plan failed is published with the reason it has no summary");
  assert.ok(body.instances.find((i) => i.instanceId === "core")?.summary, "the instance whose plan reads is summarized");
});

test("W1-T15657 criterion 2: an unchanged failing plan is parsed once, and an edit to it is read again", (t) => {
  const { stateDir, dbs } = fixture();
  t.after(() => dbs.forEach((db) => db.close()));
  const view = createRepositoriesReadModelView<ReadModelInstanceState>(ledgerSource);
  const first = steppedCycle(dbs, view, 12);
  assert.equal(first.ready, true, "the first cycle ends");
  const reasonOf = (now: number) => view.materialize({ now, instances: first.at() })[0].data.instances.find((i) => i.instanceId === "console")?.reason;
  assert.match(String(reasonOf(first.now)), /plan|parse|yaml|unclosed|flow/i, "the failure names the plan read");
  // The fix is that a failed read is held for its stamp: a second cycle over the same files never needs a plan step.
  const second = steppedCycle(dbs, view, 12, first.now + 61_000);
  assert.equal(second.ready, true, "the next cycle ends");
  assert.ok(second.passes <= 2, `an unchanged failing plan costs no plan step in the next cycle (took ${second.passes})`);
  // Mended, the plan's stamp moves, so the next cycle reads it again and summarizes the instance.
  writeFileSync(join(stateDir, "..", "instances", "console", "plan", "tasks.yaml"), plan("craigoley/remudero-console", "console-T1"));
  const third = steppedCycle(dbs, view, 12, second.now + 61_000);
  assert.equal(third.ready, true, "the cycle after the edit ends");
  const mended = view.materialize({ now: third.now, instances: third.at() })[0].data.instances.find((i) => i.instanceId === "console");
  assert.ok(mended?.summary, `the mended plan is read again and the instance summarized (reason: ${mended?.reason})`);
});
