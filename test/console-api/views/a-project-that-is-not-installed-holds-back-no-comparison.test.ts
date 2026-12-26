// W1-T18976: the instance list names a project from the merge of its registry entry until the host installs it. That can
// take days, so it must not hold back the comparison of a view that reads every instance.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Clock } from "#src/lib/clock.js";
import { daemonInstanceRegistryPath } from "#src/lib/deployer.js";
import { openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { createReadModelTicker, ledgerSource, READ_MODEL_MAX_BACKOFF_MS, type ReadModelInstanceState, type ReadModelView, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { createRepositoriesReadModelView, createRepositoriesSourcePublisher, type RepositoriesSources } from "#src/lib/repositories-view.js";
import { createViewShadow, readShadowEvidence } from "#src/lib/view-shadow.js";
import { oldestAsOf, type ViewSource } from "#src/lib/views.js";
import { createWorkstreamsView } from "#src/lib/workstreams-view.js";
import { closeReadModelFixture, readModelFixtureDir, type ReadModelFixtureScope } from "#test/helpers/read-model-fixture.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";

const NOW = Date.parse("2026-12-25T12:00:00.000Z");
const VIEWS = ["workstreams", "repositories"] as const;
type ViewName = (typeof VIEWS)[number];
type Body = { data: unknown; sources: readonly ViewSource[] };

const plan = (repo: string, id: string): string => `- id: ${id}
  title: a task
  repo: ${repo}
  type: implement
  depends_on: []
  status: queued
  files: [src/x.ts]
  acceptance:
    - claim: c
      proof: "grep: x in y"
`;
const rows = (repo: string, tag: string): string => [
  { ts: new Date(NOW - 3_600_000).toISOString(), step: "run.start", run_id: tag, task_id: "A", repo, run_type: "implement" },
  { ts: new Date(NOW - 1_800_000).toISOString(), step: "implement.done", run_id: tag, billing_mode: "api", total_cost_usd: 1.25, tokens: { input: 100, output: 50 } },
].map((row) => `${JSON.stringify(row)}\n`).join("");

/** `name` over core and `game`: a registered project whose folder this host does not have. */
function fleet(t: ReadModelFixtureScope, name: ViewName) {
  const root = readModelFixtureDir(t, `not-installed-${name}`);
  const mount = join(readModelFixtureDir(t, `not-installed-${name}-mounts`), "game");
  const stateDir = join(root, "state");
  const write = (path: string, text: string): string => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, text), path);
  write(daemonInstanceRegistryPath(root), `instances:\n  core:\n    repo: core\n    github_repo: acme/core\n    project: acme\n  game:\n    repo: game\n    github_repo: acme/game\n    project: acme\n`);
  const corePlan = write(join(root, "plan", "tasks.yaml"), plan("acme/core", "A"));
  write(join(stateDir, "ledger.ndjson"), rows("acme/core", "core-run"));
  const gameState = join(mount, "state");
  const gamePlan = join(mount, "repos", "game", "plan", "tasks.yaml");
  const instances = [
    { name: "core", ledgerDir: stateDir, repo: "acme/core", planPath: corePlan },
    { name: "game", ledgerDir: gameState, repo: "acme/game", planPath: gamePlan },
  ];
  const published: RepositoriesSources["instances"] = [
    { instanceId: "core", options: { root, repoRegistryPath: daemonInstanceRegistryPath(root), ownInstance: "core", controlRoot: root, incidentsDir: stateDir, ledgerPath: join(stateDir, "ledger.ndjson"), planPath: corePlan } },
    { instanceId: "game", options: { root: mount, instanceRepository: { owner: "acme", repo: "game" }, controlRoot: mount, incidentsDir: gameState, ledgerPath: join(gameState, "ledger.ndjson"), planPath: gamePlan } },
  ];
  createRepositoriesSourcePublisher({ stateDir, instances: () => published })();
  let ms = NOW;
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  const create = (): ReadModelView => name === "workstreams" ? createWorkstreamsView<ReadModelInstanceState>({ instances, ledgerSource, clock }) : createRepositoriesReadModelView<ReadModelInstanceState>(ledgerSource);
  const view = create();
  const posted: ReadModelWorkerMessage[] = [];
  switchViewsOn(stateDir, [name], "shadow");
  const ticker = createReadModelTicker({ stateDir, instances, views: [view], clock, holder: "not-installed", oracle: "off", post: (m) => posted.push(m) });
  closeReadModelFixture(t, () => ticker.release());
  ticker.start();
  const shadow = createViewShadow({ clock, log: () => {}, evidence: (input) => readShadowEvidence([], input) });
  const compare = (by: ReadModelView, body: Body) =>
    shadow.compare({ view: name, key: "", requests: 1, legacy: by.legacy!("", ms, body.data)!, body: { data: body.data, asOf: oldestAsOf([...body.sources]), sources: [...body.sources] } });
  return {
    compare: (body: Body) => compare(view, body),
    /** The body after one pass: one that is unchanged is not posted again, and only its sources are. */
    pass: (afterMs: number): Body => {
      ms = NOW + afterMs;
      ticker.tick();
      const body = posted.flatMap((m) => (m.type === "body" && m.entry.view === name ? [m.entry.body] : [])).at(-1)!;
      return { data: body.data, sources: posted.flatMap((m) => (m.type === "sources" ? m.bodies ?? [] : [])).filter((b) => b.view === name).at(-1)?.sources ?? body.sources };
    },
    /** One build and its comparison in a thread that only reads, with the stores in `open` and the worker's last states, each through `as`. */
    elsewhere: (open: readonly string[], as: (state: ReadModelInstanceState) => ReadModelInstanceState = (state) => state) => {
      const states = posted.flatMap((m) => (m.type === "state" ? [m.instances] : [])).at(-1)!;
      const stores = new Map(open.map((instance) => [instance, openProjectorReadModel(stateDir, instance)] as const));
      closeReadModelFixture(t, () => stores.forEach((db) => db.close()));
      const reader = create();
      const body = reader.materialize({ now: ms, instances: states.map((state) => ({ state: as(state), ...(stores.has(state.instance) ? { db: stores.get(state.instance)! } : {}) })) } as never)[0]! as Body;
      return { body, compared: compare(reader, body) };
    },
    streak: () => shadow.readiness().find((r) => r.view === name)?.streakSamples ?? 0,
    /** The host installs the project, and its first rows are written. */
    install: () => (write(gamePlan, plan("acme/game", "G")), write(join(gameState, "ledger.ndjson"), rows("acme/game", "game-run"))),
  };
}

const ofGame = (body: Body): Array<[string, string, string | undefined]> => body.sources.filter((s) => /^(ledger|repositories):game$/.test(s.name)).map((s) => [s.name, s.state, s.phase]);

function countsEverySample(t: ReadModelFixtureScope, name: ViewName): void {
  const f = fleet(t, name);
  for (const [n, afterMs] of [0, READ_MODEL_MAX_BACKOFF_MS + 1, 3 * READ_MODEL_MAX_BACKOFF_MS].entries()) {
    const body = f.pass(afterMs);
    assert.deepEqual(ofGame(body)[0], ["ledger:game", "unavailable", undefined], "the project's lasting state");
    const compared = f.compare(body);
    assert.deepEqual([compared.skipped, compared.diffs.filter((d) => d.classification === "real")], [undefined, []]);
    assert.equal(f.streak(), n + 1, "the sample counts");
  }
  for (const open of [["core", "game"], ["core"]]) {
    const { compared } = f.elsewhere(open);
    assert.deepEqual([compared.skipped, compared.diffs.filter((d) => d.classification === "real")], [undefined, []], `a thread with ${open.join(" and ")} open`);
  }
}

test("W1-T18976 criterion 1: the workstreams comparison counts its samples beside a project that is not installed", (t) => {
  countsEverySample(t, "workstreams");
});

test("W1-T18976 criterion 2: the repositories comparison counts its samples beside a project that is not installed", (t) => {
  countsEverySample(t, "repositories");
});

test("W1-T18976 criterion 3: in both views a project that is installed but not read yet is warming, and the sample is skipped", (t) => {
  for (const name of VIEWS) {
    const f = fleet(t, name);
    f.pass(0);
    for (const open of [["core", "game"], ["core"]]) {
      const { body, compared } = f.elsewhere(open, ({ notInstalled: _gone, reason: _why, ...beforeItsFirstRead }) => beforeItsFirstRead);
      const phases = ofGame(body).map(([, , phase]) => phase);
      assert.deepEqual(phases, name === "repositories" ? ["warming", "warming"] : ["warming"]);
      assert.match(compared.skipped ?? "", /:game warming/);
    }
    assert.equal(f.streak(), 0, "nothing is counted");
    // Installed long before the next retry of a project that was not there: read at the next pass all the same.
    f.install();
    const read = f.pass(READ_MODEL_MAX_BACKOFF_MS / 4);
    assert.deepEqual([...new Set(ofGame(read).map(([, state]) => state))], ["fresh"], JSON.stringify(ofGame(read)));
    const compared = f.compare(read);
    assert.deepEqual([compared.skipped, compared.diffs.filter((d) => d.classification === "real")], [undefined, []], "once it is read, samples count again");
    assert.equal(f.streak(), 1);
  }
});
