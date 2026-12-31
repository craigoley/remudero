// A launch picks its engine, waits for memory, and only then writes the spec that names the engine. When main moves
// during the wait, another run publishes a newer engine and removes this one, which no spec names yet. The launch then
// gave up, and the build ran inside the daemon, where it holds every restart until it ends.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ENGINE_RECORD, enginePath, pruneEngineTrees } from "#src/lib/engine-tree.js";
import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import { readSpec, type RunChildProbe } from "#src/lib/run-child-contract.js";
import { spawnRunChild } from "#src/lib/run-child.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TASKS = [{ id: "T-1", title: "t", repo: "remudero", depends_on: [], type: "implement", verify: "auto", status: "queued" }];
const OLD = "a".repeat(64);
const NEW = "b".repeat(64);
const probe: RunChildProbe = { process: () => ({ state: "alive", start: "proc:1" }), generation: () => ({ containerId: "c", initStart: "i" }) };

/** Launches T-1 on the engine cut at main's first commit. `whileWaiting` runs once the launch waits for its memory;
 *  `kindOf` names the entry an engine's child starts from. */
async function launch(t: TestContext, whileWaiting: (host: { moveMain: () => string; publish: (hash: string, sha: string) => void; unpublish: (hash: string) => void; prune: () => Promise<string[]> }) => Promise<void>,
  kindOf: (hash: string) => "bundle" | "tsx" = () => "bundle") {
  const repo = gitRepo({ scope: t, kind: "engine-replaced" });
  const state = join(ownedFixtureDir(t, "engine-replaced").dir, "state");
  const first = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", first);
  let builtAt = 0;
  const publish = (hash: string, sha: string): void => {
    mkdirSync(enginePath(state, hash), { recursive: true });
    writeFileSync(join(enginePath(state, hash), ENGINE_RECORD), JSON.stringify({ sha, sourceHash: hash, builtAt: ++builtAt }));
  };
  publish(OLD, first);
  const rows: ({ step: string } & Record<string, unknown>)[] = [];
  const spawned: { cwd: string }[] = [];
  let released = 0;
  const reservation = { id: "reservation-1", workerClass: "implement", estimateMib: 1, estimateSource: "default",
    bindRoot: () => {}, releaseOccupancy: () => { released++; } } as unknown as LearnedReservation;
  const launched = await spawnRunChild({
    taskId: "T-1", stateRoot: state, repoDir: repo.dir, root: join(state, ".."),
    options: { skipGitSync: false, handOffAtPrOpen: true, pairedTrialHost: "daemon" },
    plan: async () => ({ plan: { tasks: TASKS } }) as never, log: (step, extra) => { rows.push({ step, ...extra }); },
  }, {
    engine: { isCurrent: () => true }, refreshEngine: () => {}, probe, pollMs: 20, abort: { pollMs: 20 }, enginePin: { waitMs: 0 },
    launch: (engine, args) => ({ kind: kindOf(engine.sourceHash), reason: "test", argv: [...args], cwd: engine.root, engineRoot: engine.root }),
    reserve: async () => {
      await whileWaiting({
        moveMain: () => {
          const next = repo.git("commit-tree", repo.git("rev-parse", "HEAD^{tree}"), "-p", first, "-m", "main moved on");
          repo.git("update-ref", "refs/remotes/origin/main", next);
          return next;
        },
        publish,
        unpublish: (hash) => rmSync(enginePath(state, hash), { recursive: true }),
        prune: () => pruneEngineTrees(state, { repoDir: repo.dir, probe, git: async () => "" }),
      });
      return reservation;
    },
    spawn: (_command, _args, options) => {
      spawned.push({ cwd: options.cwd });
      return Object.assign(new EventEmitter(), { pid: 424_242, unref: () => {} }) as never;
    },
  });
  if (launched.started) {
    launched.settled.catch((error: unknown) => { void error; }); // The fake child never settles; the test only starts it.
    launched.detach?.();
  }
  const find = (step: string) => rows.filter((row) => row.step === step);
  return { launched, state, first, spawned, find, released: () => released };
}

test("a launch whose engine was replaced while it waited for memory starts on the newer engine", async (t) => {
  let second = "";
  const run = await launch(t, async (host) => {
    second = host.moveMain();
    host.publish(NEW, second);
    assert.deepEqual(await host.prune(), [OLD], "the control: the real prune removes the engine the launch chose");
  });
  assert.ok(run.launched.started, JSON.stringify(run.find("run_child.fallback")));
  assert.deepEqual(run.spawned, [{ cwd: enginePath(run.state, NEW) }]);
  const spec = readSpec(run.launched.dir);
  assert.ok(spec.ok);
  assert.deepEqual(spec.value.engine, { sourceHash: NEW, sha: second }, "the spec pins the engine the child runs from");
  assert.ok(existsSync(spec.value.planSnapshotPath));
  const [row] = run.find("run_child.spawned");
  assert.deepEqual([row!.engine_sha, row!.replaced_engine_sha], [second, run.first]);
});

test("a launch whose engine is still published when its memory is granted keeps that engine", async (t) => {
  const run = await launch(t, async (host) => { host.publish(NEW, host.moveMain()); });
  assert.ok(run.launched.started);
  assert.deepEqual(run.spawned, [{ cwd: enginePath(run.state, OLD) }]);
  assert.ok(!("replaced_engine_sha" in run.find("run_child.spawned")[0]!));
});

test("a launch starts no child when no engine it can use is left", async (t) => {
  // None published; and one whose child starts another way, for which the granted memory was not sized.
  const cases = [
    { name: "none", replace: false, kindOf: () => "bundle" as const },
    { name: "another entry", replace: true, kindOf: (hash: string) => hash === OLD ? "bundle" as const : "tsx" as const },
  ];
  for (const { name, replace, kindOf } of cases) {
    const run = await launch(t, async (host) => {
      const second = host.moveMain();
      host.publish(NEW, second);
      await host.prune();
      if (!replace) host.unpublish(NEW);
    }, kindOf);
    assert.equal(run.launched.started, false, name);
    assert.deepEqual(run.find("run_child.fallback").map((row) => row.reason),
      [`the run child could not be started: engine ${OLD.slice(0, 12)} is no longer published`], name);
    assert.deepEqual([run.spawned.length, run.released()], [0, 1], `${name}: the memory goes back`);
    assert.deepEqual(readdirSync(join(run.state, "runs")), [], `${name}: no run directory is left`);
  }
});
