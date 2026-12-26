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
import { createPlanTaskMover, PLAN_TASK_MOVE_CHILD_TIMEOUT_MS, planTaskMovePorts, runPlanTaskMoveTick, stallObservationOf,
  type MovePin, type PlanTaskMover, type StallObservation } from "#src/lib/plan-task-move-janitor.js";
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

/** File open public records, each with its reservation ref, as the fleet files them. */
function file(w: MoveWorld, ids: string[]): void {
  const publicPin = w.commitTo("public", Object.fromEntries(ids.map(id => [shard(id), record(id)])), `file ${ids.join(" ")}`);
  for (const id of ids) w.pub.origin.git("update-ref", `refs/rmd-id/${id}`, publicPin);
}

/** A copy the mover opens directly, landed at `at` (criterion 2's mover-only proofs). */
async function copy(w: MoveWorld, ids: string[], at: number): Promise<string> {
  file(w, ids);
  const run = await runAt(w, at);
  assert.equal(run.out.step, "copy", run.lines.join("\n"));
  assert.equal(w.ledger.at(-1)?.step, MOVE_STEP);
  const pr = w.pulls.at(-1)!;
  assert.equal(pr.repository, "ops");
  assert.deepEqual(pr.files, ids.map(shard));
  return landAt(w, pr, at);
}

/** The verb the production janitor spawns as its observation, `move-task --observe-stalls` at the tick's pin, run in
 *  process here on the fixture's GitHub model and clock. It reads both catalogs and writes only a stall row; it never previews or opens a step. */
async function observeAt(w: MoveWorld, pin: MovePin, at: number): Promise<StallObservation> {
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
  const answer = stallObservationOf(JSON.parse(lines.at(-1)!));
  assert.ok(answer, lines.join("\n"));
  return answer;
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
    observeStalls: async pin => { const answer = await observeAt(w, pin, at()); observed.push(at()); return answer; },
    readPull: async (_pin, _side, number) => {
      const state = w.pulls.find(pr => pr.number === number)!.state;
      return state === "MERGED" ? { state, mergeCommit: "0".repeat(40) } : { state };
    },
    onMain: async () => true,
  });
}

/** A janitor over `w` on the daemon's clock, `now`, with the rows it logs. */
function daemonJanitor(w: MoveWorld) {
  const clock = { now: start };
  const observed: number[] = [];
  const janitor = janitorAt(w, () => clock.now, observed);
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const tick = async (at: number) => {
    clock.now = at;
    return await runPlanTaskMoveTick({ opsDispatchHold: undefined, startedAtMs: at, log: (step, data) => { rows.push({ step, ...data }); } }, janitor);
  };
  /** The janitor starts a move: it opens the ops copy of the filed `ids`, which lands at `at`. Returns the copy commit. */
  const startMove = async (ids: string[], at: number): Promise<string> => {
    file(w, ids);
    assert.deepEqual(await tick(at), { outcome: "step", step: "copy" });
    const pr = w.pulls.at(-1)!;
    assert.deepEqual([pr.repository, pr.files], ["ops", ids.map(shard)]);
    return landAt(w, pr, at);
  };
  /** The janitor opens the public removal of the move's `ids` at `at`, and leaves it open. */
  const openRemoval = async (ids: string[], at: number): Promise<ModelPull> => {
    assert.deepEqual(await tick(at), { outcome: "step", step: "remove" });
    const removal = w.pulls.at(-1)!;
    assert.deepEqual([removal.repository, removal.state, removal.files], ["public", "OPEN", ids.map(shard)]);
    assert.deepEqual(janitor.memory.lastStep, { side: "public", number: removal.number }, "the janitor remembers the removal it opened");
    return removal;
  };
  return { janitor, observed, rows, tick, startMove, openRemoval };
}

test("W1-T16038 criterion 1: a removal the janitor opened, left open past the finished moves' p90, writes exactly one stall row", async t => {
  const w = moveWorld(t, {});
  const { observed, rows, tick, startMove, openRemoval } = daemonJanitor(w);
  // Five moves the janitor itself finishes: its copy lands, its removal lands `duration` minutes later.
  const durations = [4, 2, 5, 3, 6];
  for (const [index, duration] of durations.entries()) {
    const ids = index === 0 ? ["W1-T1", "W1-T2"] : [`W1-T${index + 2}`];
    const at = start + index * 10 * minute;
    await startMove(ids, at);
    landAt(w, await openRemoval(ids, at + duration * minute), at + duration * minute);
  }
  assert.deepEqual(observed, [], "no step held the gate across a tick, so nothing was observed outside the mover's own runs");

  const at = start + 60 * minute, bound = 6 * minute;
  const ids = ["W1-T7", "W1-T8"];
  const move = await startMove(ids, at);
  const removal = await openRemoval(ids, at + bound);
  const stepRows = rows.length;

  // Negative: at the bound, its removal open and both copies held, the observation writes no row.
  assert.deepEqual(await tick(at + bound), { outcome: "stand_down", reason: "mover_pull_request_open" });
  assert.deepEqual(observed, [at + bound], "the remembered open removal was observed, completely");
  assert.deepEqual(await stalled(w), [], "a move inside the bound writes no row");

  // Past the bound, the removal still open: one row naming the move, its age, the p90 bound and both held ids.
  assert.deepEqual(await tick(at + bound + 1), { outcome: "stand_down", reason: "mover_pull_request_open" });
  assert.deepEqual(observed, [at + bound, at + bound + 1]);
  const row = { move_id: `${OPS}@${move}`, age_ms: bound + 1, bound_ms: bound, held_ids: ids, samples: 5 };
  assert.deepEqual(await stalled(w), [row]);
  assert.deepEqual(ids.map(id => [w.holds("public", id), w.holds("ops", id)]), ids.map(() => [true, true]), "both copies are still held");

  // The row survives rotation, and an observation after it (a new pin) reads the archive and writes no second row.
  const ledger = ledgerPathFor({ root: w.root });
  writeFileSync(ledger, JSON.stringify({ step: "fixture.noise", run_id: "noise", task_id: ids[0], detail: "x".repeat(1024) }) + "\n", { flag: "a" });
  assert.equal(rotateLedger(ledger, { ceilingBytes: 1024 }).rotated, true);
  assert.deepEqual(readLedgerLines(ledger).filter(line => line.step === "plan_move.stalled").map(line => line.move_id), [`${OPS}@${move}`]);
  w.commitTo("public", { "notes/unrelated.md": "unrelated\n" }, "an unrelated change moves the pin");
  assert.deepEqual(await tick(at + bound + minute), { outcome: "stand_down", reason: "mover_pull_request_open" });
  assert.deepEqual(observed, [at + bound, at + bound + 1, at + bound + minute]);
  assert.deepEqual(await stalled(w), [row], "one row per move per crossing");
  assert.equal(removal.state, "OPEN");
  assert.deepEqual(rows.slice(stepRows).map(r => [r.step, r.reason]), [["plan.move.stand_down", "mover_pull_request_open"]], "no further step");

  landAt(w, removal, at + bound + minute);
  assert.deepEqual(await tick(at + 2 * day), { outcome: "stand_down", reason: "nothing_to_move" });
  assert.deepEqual(await stalled(w), [row]);
});

test("W1-T16038 criterion 1: with fewer than five finished moves, a removal the janitor left open past 24 hours writes one row", async t => {
  const w = moveWorld(t, {});
  const { observed, rows, tick, startMove, openRemoval } = daemonJanitor(w);
  const ids = ["W1-T1", "W1-T2"];
  const move = await startMove(ids, start);
  const removal = await openRemoval(ids, start + minute);

  // Negative: inside the 24-hour backstop, up to and at it, no row. The open removal is observed once on its new pin;
  // that observation names when the move crosses, so a tick the crossing has not reached spawns no second child.
  for (const at of [start + 2 * minute, start + day]) {
    assert.deepEqual(await tick(at), { outcome: "stand_down", reason: "mover_pull_request_open" });
    assert.deepEqual(await stalled(w), [], `no stall row at ${at - start}ms`);
  }
  assert.deepEqual(observed, [start + 2 * minute]);

  // Past it, the removal still open and both copies of each id held: one row. Later ticks of the crossing write none.
  for (const at of [start + day + 1, start + day + minute, start + 2 * day]) {
    assert.deepEqual(await tick(at), { outcome: "stand_down", reason: "mover_pull_request_open" });
  }
  assert.deepEqual(observed, [start + 2 * minute, start + day + 1], "observed again once the crossing passed, then covered by the row");
  assert.deepEqual(await stalled(w), [{ move_id: `${OPS}@${move}`, age_ms: day + 1, bound_ms: day, held_ids: ids, samples: 0 }]);
  assert.deepEqual(ids.map(id => [w.holds("public", id), w.holds("ops", id)]), ids.map(() => [true, true]), "both copies are still held");
  assert.equal(removal.state, "OPEN");
  assert.equal(w.pulls.length, 2, "the observation opened no step");
  assert.deepEqual(rows.map(row => [row.step, row.move_step ?? row.reason]),
    [["plan.move.janitor_step", "copy"], ["plan.move.janitor_step", "remove"], ["plan.move.stand_down", "mover_pull_request_open"]]);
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

test("W1-T16038 criterion 1: a held step is observed again on a new pin, a passed crossing, no clock or an unknown answer", async () => {
  const on = { outcome: "on" as const, repository: OPS, checkoutDir: "/ops" };
  const held = (applied: Record<string, unknown>) => {
    const answers: Array<StallObservation | Error> = [];
    const state = { key: "k1", observations: 0 };
    const janitor = createPlanTaskMover({
      readSwitch: () => ({ move: on, dispatch: on }), readOpsCatalog: () => "ok",
      readHeads: async ops => ({ ops, publicRepository: PUBLIC, publicCommit: "a".repeat(40), opsCommit: "b".repeat(40), key: state.key }),
      move: async (_pin, apply) => ({ status: 0, out: apply ? { step: "remove", applied: true, repository: PUBLIC, pullRequest: 7, ...applied } : { step: "remove" } }),
      observeStalls: async () => {
        state.observations++;
        const next = answers.shift();
        if (next === undefined || next instanceof Error) throw next ?? new Error("unexpected_observation");
        return next;
      },
      readPull: async () => ({ state: "OPEN" }), onMain: async () => true,
    });
    const tick = async (at: number | undefined) => await runPlanTaskMoveTick({ opsDispatchHold: undefined, log: () => undefined,
      ...(at === undefined ? {} : { startedAtMs: at }) }, janitor);
    return { answers, state, tick };
  };
  const open = { outcome: "stand_down", reason: "mover_pull_request_open" };

  // The applying run saw a crossing due at 1000: until the clock passes it on the same pin, the step is covered.
  const due = held({ stallDueAtMs: 1000 });
  assert.deepEqual(await due.tick(0), { outcome: "step", step: "remove" });
  for (const at of [500, 1000]) assert.deepEqual(await due.tick(at), open);
  assert.equal(due.state.observations, 0, "a crossing the clock has not passed needs no child");
  due.answers.push({ dueAtMs: undefined });
  assert.deepEqual(await due.tick(1001), open);
  assert.equal(due.state.observations, 1, "the passed crossing is observed");
  assert.deepEqual(await due.tick(5000), open);
  assert.equal(due.state.observations, 1, "no crossing ahead on this pin");
  due.state.key = "k2";
  due.answers.push(new Error("observation_failed"), { dueAtMs: 9000 }, { dueAtMs: 9000 });
  assert.deepEqual(await due.tick(5000), open);
  assert.equal(due.state.observations, 2, "a new pin is observed");
  assert.deepEqual(await due.tick(5001), open);
  assert.equal(due.state.observations, 3, "a failed observation leaves no record, so the next tick observes");
  assert.deepEqual(await due.tick(undefined), open);
  assert.equal(due.state.observations, 4, "a tick without the daemon clock cannot place the crossing, so it observes");
  assert.deepEqual(await due.tick(6000), open);
  assert.equal(due.state.observations, 4);

  // An applying run whose observation failed, or whose answer is unreadable, is no record: the first held tick observes.
  for (const applied of [{ stallObservation: "failed" }, { stallDueAtMs: "soon" }]) {
    const unknown = held(applied);
    assert.deepEqual(await unknown.tick(0), { outcome: "step", step: "remove" });
    unknown.answers.push({ dueAtMs: undefined });
    assert.deepEqual(await unknown.tick(1), open);
    assert.equal(unknown.state.observations, 1, JSON.stringify(applied));
  }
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
  assert.equal(boundary.out.stallDueAtMs, start + day, "the opened step names when its move crosses");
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

test("W1-T16038 criterion 2: the production janitor observes in its own move-task child, never on the daemon loop", async () => {
  const invocations: Array<{ file: string; args: string[]; cwd: string | undefined; timeout: number }> = [];
  let answer: () => Promise<{ stdout: string; stderr: string }> = async () => ({ stdout: "{\"step\":\"none\"}\n", stderr: "" });
  const ports = planTaskMovePorts({ publicRoot: "/public", publicRepository: PUBLIC, readSwitch: () => ({ move: { outcome: "off" }, dispatch: { outcome: "off" } }),
    readOpsCatalog: () => undefined, cliEntry: "/repo/cli.js", execArgv: ["--import", "tsx"], exec: async (file, args, options) => {
      invocations.push({ file, args: [...args], cwd: options.cwd, timeout: options.timeout });
      return await answer();
    } });
  const pin = { ops: { repository: OPS, checkoutDir: "/ops" }, publicRepository: PUBLIC,
    publicCommit: "a".repeat(40), opsCommit: "b".repeat(40), key: "pinned" };

  // The catalog parse happens in the child: the port only spawns the read-only verb and waits on it.
  assert.deepEqual(await ports.observeStalls!(pin), { dueAtMs: undefined }, "no crossing ahead");
  assert.deepEqual(invocations, [{ file: process.execPath, cwd: "/public", timeout: PLAN_TASK_MOVE_CHILD_TIMEOUT_MS, args: ["--import", "tsx", "/repo/cli.js", "move-task",
    "--public-root", "/public", "--public-commit", pin.publicCommit, "--public-repo", PUBLIC,
    "--ops-root", "/ops", "--ops-commit", pin.opsCommit, "--ops-repo", OPS, "--observe-stalls"] }]);
  assert.ok(!invocations[0]!.args.includes("--apply"), "an observation never applies a step");
  answer = async () => ({ stdout: "{\"step\":\"none\",\"stallDueAtMs\":1234}\n", stderr: "" });
  assert.deepEqual(await ports.observeStalls!(pin), { dueAtMs: 1234 }, "the child's crossing still ahead");

  // A child that could not read its evidence answers its reason, which the janitor's stand-down then swallows.
  answer = async () => { throw Object.assign(new Error("exit 1"), { code: 1, stdout: "{\"step\":\"unknown\",\"reason\":\"unreadable_evidence\"}\n" }); };
  await assert.rejects(ports.observeStalls!(pin), { message: "unreadable_evidence" });
  answer = async () => ({ stdout: "{\"step\":\"none\",\"stallDueAtMs\":\"soon\"}\n", stderr: "" });
  await assert.rejects(ports.observeStalls!(pin), { message: "observation_unparsable" });
  assert.equal(invocations.length, 4);
});

test("W1-T16085 criterion 1: runPlanTaskMoveTick observes a janitor-opened removal that remains open past the finished moves' p90 and records one stall row", async t => {
  const w = moveWorld(t, {});
  const { observed, rows, tick, startMove, openRemoval } = daemonJanitor(w);
  // Five moves the janitor finishes, each removal landing 2 to 6 minutes after it opened: their p90 is 6 minutes.
  for (const [index, duration] of [3, 6, 2, 5, 4].entries()) {
    const ids = [`W1-T${index + 1}`];
    const at = start + index * 10 * minute;
    await startMove(ids, at);
    landAt(w, await openRemoval(ids, at + duration * minute), at + duration * minute);
  }
  assert.deepEqual(await stalled(w), [], "finished moves write no stall row");

  const at = start + 60 * minute, bound = 6 * minute;
  const ids = ["W1-T7"];
  const move = await startMove(ids, at);
  const removal = await openRemoval(ids, at + bound);
  const stepRows = rows.length;

  // Every tick below stands down on the open removal the janitor remembers; only the one past the bound records a row.
  for (const offset of [bound, bound + 1, bound + minute, bound + 2 * minute]) {
    assert.deepEqual(await tick(at + offset), { outcome: "stand_down", reason: "mover_pull_request_open" });
  }
  assert.ok(observed.length >= 2 && observed.every(seen => seen >= at + bound), "the open removal was observed on the janitor's own ticks");
  assert.deepEqual(await stalled(w), [{ move_id: `${OPS}@${move}`, age_ms: bound + 1, bound_ms: bound, held_ids: ids, samples: 5 }],
    "one row for the move, however many ticks the removal stays open");
  assert.equal(removal.state, "OPEN");
  assert.equal(w.pulls.length, 12, "observation opened no further step");
  assert.deepEqual(rows.slice(stepRows).map(row => row.step), ["plan.move.stand_down"], "the stand-down row is written once per reason");
});

test("W1-T16085 criterion 2: invariant:open-mover-step-remains-held — while a remembered step holds the gate, observation runs before stand-down and the mover is not called", async () => {
  const pin = { ops: { repository: OPS, checkoutDir: "/ops" }, publicRepository: PUBLIC,
    publicCommit: "a".repeat(40), opsCommit: "b".repeat(40), key: "pinned" };
  const on = { outcome: "on" as const, repository: OPS, checkoutDir: "/ops" };
  for (const observation of ["answers", "fails"] as const) {
    const order: string[] = [];
    const janitor = createPlanTaskMover({
      readSwitch: () => ({ move: on, dispatch: on }), readOpsCatalog: () => "ok", readHeads: async () => pin,
      move: async (_pin, apply) => { order.push(apply ? "apply" : "preview"); return { status: 0, out: { step: "copy", id: "W1-T1" } }; },
      observeStalls: async () => {
        order.push("observe");
        if (observation === "fails") throw new Error("observation_failed");
        return { dueAtMs: undefined };
      },
      readPull: async () => ({ state: "OPEN" }), onMain: async () => true,
      readLedgerLines: () => [JSON.stringify({ step: "plan.move.janitor_step", applied: true, side: "public", pull_request: 7 })],
    });
    for (let tick = 0; tick < 3; tick++) {
      const outcome = await runPlanTaskMoveTick({ opsDispatchHold: undefined, startedAtMs: tick,
        log: step => { order.push(step); } }, janitor);
      assert.deepEqual(outcome, { outcome: "stand_down", reason: "mover_pull_request_open" }, observation);
    }
    assert.deepEqual(janitor.memory.lastStep, { side: "public", number: 7 }, "the remembered step still holds the gate");
    assert.ok(!order.includes("preview") && !order.includes("apply"), `${observation}: the mover is never called: ${order.join(",")}`);
    // Observed before the stand-down row; a failed observation is retried on the next tick, an answered one covers it.
    assert.deepEqual(order, observation === "fails" ? ["observe", "plan.move.stand_down", "observe", "observe"]
      : ["observe", "plan.move.stand_down"], observation);
  }
});
