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
import { MOVE_STEP, movePlanTask, withMovedFromLine } from "#src/lib/plan-task-move.js";
import { createPlanTaskMover, planTaskMovePorts, runPlanTaskMoveTick, type MovePin, type PlanTaskMover } from "#src/lib/plan-task-move-janitor.js";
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

/** The production janitor's observation: `move-task --observe-stalls` in process at the tick's pin, on the fixture's
 *  GitHub model and clock. It reads both catalogs and writes only a stall row; it never previews or opens a step. */
async function observeAt(w: MoveWorld, pin: MovePin, at: number): Promise<void> {
  for (const side of ["public", "ops"] as const) w.sides[side].clone.git("fetch", "--quiet", "origin");
  const args = ["--public-root", w.pub.clone.dir, "--public-commit", pin.publicCommit, "--public-repo", pin.publicRepository,
    "--ops-root", w.ops.clone.dir, "--ops-commit", pin.opsCommit, "--ops-repo", pin.ops.repository, "--observe-stalls"];
  const previous = new Map(Object.keys(w.env).map(key => [key, process.env[key]]));
  Object.assign(process.env, w.env);
  const lines: string[] = [];
  let status: number;
  try {
    status = await movePlanTask(args, { ledger: row => assert.fail(`observation wrote a mover row: ${row.step}`),
      graphql: async query => w.answer(query), clock: fixedClock(at), stallLedgerPath: ledgerPathFor({ root: w.root }),
      print: line => { lines.push(line); } });
  } finally {
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  assert.equal(status, 0, lines.join("\n"));
}

/** The daemon janitor over this world, created as a fresh process creates it, each mover run at `at()`. */
function janitorAt(w: MoveWorld, at: () => number, observed: number[]): PlanTaskMover {
  const on = { outcome: "on" as const, repository: OPS, checkoutDir: "" };
  return createPlanTaskMover({
    readSwitch: () => ({ move: on, dispatch: on }),
    readOpsCatalog: () => "ok",
    readHeads: async ops => ({ ops, publicRepository: PUBLIC, publicCommit: w.main("public"), opsCommit: w.main("ops"),
      key: `${w.sides.public.origin.git("for-each-ref")}\n${w.sides.ops.origin.git("for-each-ref")}` }),
    move: async (_pin, apply) => { const run = await runAt(w, at(), apply); return { status: run.status, out: run.out }; },
    // Counted only once the observation read completed: the janitor swallows a failed one.
    observeStalls: async pin => { await observeAt(w, pin, at()); observed.push(at()); },
    readPull: async (_pin, _side, number) => ({ state: w.pulls.find(pr => pr.number === number)!.state === "OPEN" ? "OPEN" : "CLOSED" }),
    onMain: async () => true,
  });
}

test("W1-T16038 criterion 1: a removal the janitor opened, left open past the bound, writes exactly one stall row", async t => {
  const w = moveWorld(t, {});
  const ids = ["W1-T1", "W1-T2"];
  const move = await copy(w, ids, start);
  let now = start + minute;
  const observed: number[] = [];
  const janitor = janitorAt(w, () => now, observed);
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const tick = () => runPlanTaskMoveTick({ opsDispatchHold: undefined, log: (step, data) => { rows.push({ step, ...data }); } }, janitor);

  // The janitor itself opens the public removal of the batch, so it remembers that pull request as its last step.
  assert.deepEqual(await tick(), { outcome: "step", step: "remove" });
  const removal = w.pulls.at(-1)!;
  assert.deepEqual([removal.repository, removal.state, removal.files], ["public", "OPEN", ids.map(shard)]);
  assert.deepEqual(janitor.memory.lastStep, { side: "public", number: removal.number });
  assert.deepEqual(rows.map(row => [row.step, row.applied, row.pull_request]), [["plan.move.janitor_step", true, removal.number]]);

  // Negative: inside the bound (no finished moves, so the 24-hour backstop), up to and at it, the open step is
  // observed and no row is written.
  for (const at of [start + 2 * minute, start + day]) {
    now = at;
    assert.deepEqual(await tick(), { outcome: "stand_down", reason: "mover_pull_request_open" });
    assert.deepEqual(await stalled(w), [], `no stall row at ${at - start}ms`);
  }
  assert.deepEqual(observed, [start + 2 * minute, start + day], "the remembered open step was observed, completely, on each tick");

  // Past the bound, the removal still open and both copies of each id still held: one row naming the move, its age,
  // the bound and both held ids. Later ticks of the same crossing write no second row.
  for (const at of [start + day + 1, start + day + minute, start + 2 * day]) {
    now = at;
    assert.deepEqual(await tick(), { outcome: "stand_down", reason: "mover_pull_request_open" });
  }
  assert.equal(observed.length, 5, "every tick past the bound observed too");
  assert.deepEqual(await stalled(w), [{ move_id: `${OPS}@${move}`, age_ms: day + 1, bound_ms: day, held_ids: ids, samples: 0 }]);
  assert.deepEqual(ids.map(id => [w.holds("public", id), w.holds("ops", id)]), ids.map(() => [true, true]), "both copies are still held");
  assert.equal(removal.state, "OPEN");
  assert.equal(w.pulls.length, 2, "the observation opened no step");
  assert.deepEqual(rows.map(row => [row.step, row.reason ?? null]),
    [["plan.move.janitor_step", null], ["plan.move.stand_down", "mover_pull_request_open"]], "one stand-down row, and no further step");
});

test("W1-T16038 criterion 1: every remembered step that holds the gate is observed before the janitor stands down", async () => {
  const pin = { ops: { repository: OPS, checkoutDir: "/ops" }, publicRepository: PUBLIC,
    publicCommit: "a".repeat(40), opsCommit: "b".repeat(40), key: "pinned" };
  const on = { outcome: "on" as const, repository: OPS, checkoutDir: "/ops" };
  const replies: Array<[string, () => Promise<{ state: "OPEN" } | { state: "CLOSED" } | { state: "MERGED"; mergeCommit: string }>, boolean]> = [
    ["mover_pull_request_open", async () => ({ state: "OPEN" }), true],
    ["last_step_unreadable", async () => { throw new Error("pull_request_unreadable"); }, true],
    ["last_step_unverified", async () => ({ state: "MERGED", mergeCommit: "c".repeat(40) }), false],
  ];
  for (const [reason, readPull, onMain] of replies) {
    let observations = 0, moves = 0;
    const janitor = createPlanTaskMover({
      readSwitch: () => ({ move: on, dispatch: on }), readOpsCatalog: () => "ok", readHeads: async () => pin,
      move: async () => { moves++; return { status: 0, out: { step: "none" } }; },
      observeStalls: async seen => { assert.equal(seen, pin); observations++; throw new Error("observation_failed"); },
      readPull, onMain: async () => onMain,
      readLedgerLines: () => [JSON.stringify({ step: "plan.move.janitor_step", applied: true, side: "public", pull_request: 7 })],
    });
    const outcome = await runPlanTaskMoveTick({ opsDispatchHold: undefined, log: () => undefined }, janitor);
    assert.equal(outcome.outcome === "stand_down" && outcome.reason, reason);
    assert.deepEqual([observations, moves], [1, 0], `${reason}: observed once, a failed observation changes nothing, no mover run`);
  }
});

test("W1-T16038 criterion 1: the production janitor observes stalls without spawning another mover child", async () => {
  const invocations: string[][] = [];
  const ports = planTaskMovePorts({ publicRoot: "/public", publicRepository: PUBLIC, readSwitch: () => ({ move: { outcome: "off" }, dispatch: { outcome: "off" } }),
    readOpsCatalog: () => undefined, cliEntry: "/repo/cli.js", exec: async (_file, args) => {
      invocations.push([...args]);
      return { stdout: "{\"step\":\"none\"}\n", stderr: "" };
    } });
  const pin = { ops: { repository: OPS, checkoutDir: "/ops" }, publicRepository: PUBLIC,
    publicCommit: "a".repeat(40), opsCommit: "b".repeat(40), key: "pinned" };

  await ports.observeStalls?.(pin);

  assert.equal(invocations.length, 0, "the open-step observer stays in the janitor process");
});
