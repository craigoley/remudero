import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fixedClock, systemClock } from "#src/lib/clock.js";
import { configPath } from "#src/lib/config.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { readLedgerUnionRawLinesAsync } from "#src/lib/ledger-union.js";
import { MOVE_STEP, withMovedFromLine } from "#src/lib/plan-task-move.js";
import { createPlanTaskMover, planTaskMovePorts, runPlanTaskMoveTick, type PlanTaskMover } from "#src/lib/plan-task-move-janitor.js";
import { readLedgerLines } from "#src/lib/status.js";
import { GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import { moveWorld, OPS, PUBLIC, record, shard, type ModelPull, type MoveWorld } from "#test/helpers/plan-move-world.js";

const minute = 60_000;
const day = 24 * 60 * minute;
const start = Math.floor(systemClock.now() / minute) * minute - 3 * day;
const runAt = (w: MoveWorld, at: number, apply = true) => w.run(apply, { clock: fixedClock(at), stallLedgerPath: ledgerPathFor({ root: w.root }) });

async function stalled(w: MoveWorld) {
  const state = dirname(ledgerPathFor({ root: w.root }));
  mkdirSync(state, { recursive: true });
  const history = await readLedgerUnionRawLinesAsync(state, { step: "plan_move.stalled", refuseIncomplete: true });
  assert.deepEqual(history.unread, []);
  return history.rawLines.map(line => {
    const { move_id, age_ms, bound_ms, held_ids, samples } = JSON.parse(line);
    return { move_id, age_ms, bound_ms, held_ids, samples };
  });
}

/** Land the actual mover's PR, stamping its squash commit with the fixture's clock. */
function landAt(w: MoveWorld, pr: ModelPull, at: number): string {
  const previous = w.merge(pr);
  const { clone } = w.sides[pr.repository];
  const date = new Date(at).toISOString();
  execFileSync("git", ["-C", clone.dir, "commit", "--quiet", "--amend", "--no-edit", "--date", date], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
      GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
      GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
      GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
      GIT_COMMITTER_DATE: date,
    },
  });
  clone.git("push", "--quiet", `--force-with-lease=refs/heads/main:${previous}`, "origin", "main");
  return w.main(pr.repository);
}

async function copy(w: MoveWorld, ids: string[], at: number): Promise<string> {
  const publicPin = w.commitTo("public", Object.fromEntries(ids.map(id => [shard(id), record(id)])), `file ${ids.join(" ")}`);
  for (const id of ids) w.pub.origin.git("update-ref", `refs/rmd-id/${id}`, publicPin);
  const run = await runAt(w, at);
  assert.equal(run.out.step, "copy", run.lines.join("\n"));
  assert.equal(w.ledger.at(-1)?.step, MOVE_STEP);
  const pr = w.pulls.at(-1)!;
  assert.equal(pr.repository, "ops");
  assert.deepEqual(pr.files, ids.map(shard));
  return landAt(w, pr, at);
}

test("W1-T16038 criterion 1: a held batch writes one stall row only after exceeding the finished moves' p90", async t => {
  const w = moveWorld(t, {});
  const durations = [4, 2, 5, 3, 6];
  for (const [index, duration] of durations.entries()) {
    const ids = index === 0 ? ["W1-T1", "W1-T2"] : [`W1-T${index + 2}`];
    const at = start + index * 10 * minute;
    await copy(w, ids, at);
    const finished = await runAt(w, at + duration * minute);
    assert.equal(finished.out.step, "remove", finished.lines.join("\n"));
    const removal = w.pulls.at(-1)!;
    assert.deepEqual(removal.files, ids.map(shard));
    landAt(w, removal, at + duration * minute);
  }

  const at = start + 60 * minute, bound = 6 * minute;
  const ids = ["W1-T7", "W1-T8"];
  const move = await copy(w, ids, at);
  const boundary = await runAt(w, at + bound);
  assert.equal(boundary.out.step, "remove");
  assert.deepEqual(await stalled(w), []);

  assert.equal((await runAt(w, at + bound + 1)).out.step, "wait");
  const ledger = ledgerPathFor({ root: w.root });
  const noise = { step: "fixture.noise", run_id: "noise", task_id: ids[0], detail: "x".repeat(1024) };
  writeFileSync(ledger, JSON.stringify(noise) + "\n", { flag: "a" });
  assert.equal(rotateLedger(ledger, { ceilingBytes: 1024 }).rotated, true);
  const retained = readLedgerLines(ledger).filter(row => row.step === "plan_move.stalled");
  assert.deepEqual(retained.map(row => row.move_id), [`${OPS}@${move}`]);
  assert.equal((await runAt(w, at + bound + minute)).out.step, "wait");
  assert.deepEqual(await stalled(w), [{ move_id: `${OPS}@${move}`, age_ms: bound + 1, bound_ms: bound, held_ids: ids, samples: 5 }]);

  landAt(w, w.pulls.at(-1)!, at + bound + minute);
  assert.equal((await runAt(w, at + 2 * day)).out.step, "complete");
  assert.equal((await stalled(w)).length, 1);
});

test("W1-T16038 criterion 2: the backstop observation preserves the mover's steps and leaves the moving copies held", async t => {
  const w = moveWorld(t, {});
  const id = "W1-T1";
  const move = await copy(w, [id], start);
  const publicBytes = w.bytes("public", shard(id));
  const opsBytes = w.bytes("ops", shard(id));
  assert.equal(opsBytes, withMovedFromLine(publicBytes!, id, w.main("public")));
  const boundary = await runAt(w, start + day);
  assert.equal(boundary.out.step, "remove");
  assert.deepEqual(await stalled(w), []);

  const warn = t.mock.method(console, "warn", () => undefined);
  const blocker = join(w.root, "blocked-state");
  writeFileSync(blocker, "a file cannot hold the observation lock");
  const tooOld = fixedClock(start + day + 1);
  // A failed observation, with and without --apply, leaves the step each run takes as it was.
  const badLedger = await w.run(true, { clock: tooOld, stallLedgerPath: join(blocker, "ignored") });
  const preview = await w.run(false, { clock: tooOld, stallLedgerPath: join(blocker, "ignored") });
  assert.deepEqual(badLedger, preview);
  assert.deepEqual(await stalled(w), []);

  const home = process.env.HOME;
  process.env.HOME = join(w.root, "home");
  try {
    mkdirSync(dirname(configPath()), { recursive: true });
    writeFileSync(configPath(), JSON.stringify({ root: w.root, claudeBin: process.execPath }));
    // The dry run the janitor makes, on the CLI's default ledger: it writes the row and takes the same step.
    const observed = await w.run(false, { clock: tooOld });
    assert.deepEqual(observed, preview);
  } finally {
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
  }
  assert.deepEqual(await stalled(w), [{ move_id: `${OPS}@${move}`, age_ms: day + 1, bound_ms: day, held_ids: [id], samples: 0 }]);
  assert.equal(warn.mock.callCount(), 2);
  assert.deepEqual([w.bytes("public", shard(id)), w.bytes("ops", shard(id))], [publicBytes, opsBytes]);
  assert.equal(w.pulls.length, 2);
});

/** The daemon janitor over this world, created as a fresh process creates it, each mover run at `at()`. */
function janitorAt(w: MoveWorld, at: () => number): PlanTaskMover {
  const on = { outcome: "on" as const, repository: OPS, checkoutDir: "" };
  return createPlanTaskMover({
    readSwitch: () => ({ move: on, dispatch: on }),
    readOpsCatalog: () => "ok",
    readHeads: async ops => ({ ops, publicRepository: PUBLIC, publicCommit: w.main("public"), opsCommit: w.main("ops"),
      key: `${w.sides.public.origin.git("for-each-ref")}\n${w.sides.ops.origin.git("for-each-ref")}` }),
    move: async (_pin, apply) => { const run = await runAt(w, at(), apply); return { status: run.status, out: run.out }; },
    observeStalls: async () => { await runAt(w, at(), false); },
    readPull: async (_pin, _side, number) => ({ state: w.pulls.find(pr => pr.number === number)!.state === "OPEN" ? "OPEN" : "CLOSED" }),
    onMain: async () => true,
  });
}

test("W1-T16038 criterion 1: the janitor, standing down on a mover pull request left open past the bound, writes the stall row", async t => {
  const w = moveWorld(t, {});
  const id = "W1-T1";
  const move = await copy(w, [id], start);
  assert.equal((await runAt(w, start + minute)).out.step, "remove");
  assert.equal(w.pulls.at(-1)!.state, "OPEN", "the public removal stays open");
  let now = start + day;
  const janitor = janitorAt(w, () => now);
  const rows: Array<{ step: string; reason: unknown }> = [];
  const tick = () => runPlanTaskMoveTick({ opsDispatchHold: undefined, log: (step, data) => { rows.push({ step, reason: data.reason }); } }, janitor);

  // Inside the bound (no finished moves: the 24-hour backstop) the janitor stands down and nothing is reported.
  assert.deepEqual(await tick(), { outcome: "stand_down", reason: "mover_pull_request_open" });
  assert.deepEqual(await stalled(w), []);
  // Past the bound, the janitor observes independently while the remembered removal pull remains open.
  w.pub.origin.git("update-ref", "refs/heads/fleet-churn", w.main("public"));
  now = start + day + 1;
  assert.deepEqual(await tick(), { outcome: "stand_down", reason: "mover_pull_request_open" });
  assert.deepEqual(await stalled(w), [{ move_id: `${OPS}@${move}`, age_ms: day + 1, bound_ms: day, held_ids: [id], samples: 0 }]);
  assert.deepEqual(rows, [{ step: "plan.move.stand_down", reason: "mover_pull_request_open" }], "one stand-down row, and no step taken");
  assert.equal(w.pulls.length, 2);
});

test("W1-T16038 criterion 1: the production janitor port invokes the observation-only mover mode", async () => {
  const invocations: string[][] = [];
  const ports = planTaskMovePorts({ publicRoot: "/public", publicRepository: PUBLIC, readSwitch: () => ({ move: { outcome: "off" }, dispatch: { outcome: "off" } }),
    readOpsCatalog: () => undefined, cliEntry: "/repo/cli.js", exec: async (_file, args) => {
      invocations.push([...args]);
      return { stdout: "{\"step\":\"none\"}\n", stderr: "" };
    } });
  const pin = { ops: { repository: OPS, checkoutDir: "/ops" }, publicRepository: PUBLIC,
    publicCommit: "a".repeat(40), opsCommit: "b".repeat(40), key: "pinned" };

  await ports.observeStalls?.(pin);

  assert.equal(invocations.length, 1);
  assert.ok(invocations[0]!.includes("--observe-stalls"));
  assert.ok(!invocations[0]!.includes("--apply"));
});
