/**
 * W1-T18481: the plan mover's dry run reads both whole catalogs, and its answer was kept only until any ref of either
 * repository moved. On a busy fleet that is about once a minute, so a mover with nothing to move read everything all day.
 * Each test drives the janitor's own host ports over two real Git origins; the verb runs in process and is counted.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test, type TestContext } from "node:test";
import { opsPatchCanFree, planTaskMovePorts, pullsUnchanged, runPlanTaskMoveTick, type PlanTaskMover, type PlanTaskMoveSwitch } from "#src/lib/plan-task-move-janitor.js";
import { moveWorld, OPS, PUBLIC, record, shard, type ModelPull, type MoveWorld } from "#test/helpers/plan-move-world.js";

const NAMED = "W1-T1", NAMER = "W1-T2", UNRESERVED = "W1-T4";
const RETIRED = record(NAMER, `  retirement: closed\n  superseded_by: ${NAMED}\n`).replace("status: queued", "status: blocked");
const CLAIM = `refs/rmd-dispatch/${NAMER}`;

interface Host { w: MoveWorld; runs: string[]; listings: string[]; mover: PlanTaskMover; tick(): Promise<string> }
/** A pull request as GitHub's REST listing gives it: no files, and a missing body is null. */
const restRow = (pr: ModelPull) => ({ number: pr.number, body: pr.body || null, head: { ref: pr.head, sha: pr.headOid } });
/** A mover over one world whose only open record stays public, because a claimed record names it. */
function stuckHost(t: TestContext, over: { claimed?: boolean; listed?: boolean; editOut?: (out: Record<string, unknown>) => void } = {}): Host {
  const w = moveWorld(t, { [NAMED]: record(NAMED), [NAMER]: RETIRED });
  if (over.claimed !== false) w.pub.origin.git("update-ref", CLAIM, w.main("public"));
  const runs: string[] = [], listings: string[] = [];
  const target = { outcome: "on" as const, repository: OPS, checkoutDir: w.ops.clone.dir };
  const sw: PlanTaskMoveSwitch = { move: target, dispatch: target };
  const ports = planTaskMovePorts({ publicRoot: w.pub.clone.dir, publicRepository: PUBLIC, readSwitch: () => sw, readOpsCatalog: () => "ok",
    cliEntry: "unused", execArgv: [],
    git: root => args => new Promise(done => {
      execFile("git", ["-C", root, ...args], { env: { ...process.env, ...w.env }, encoding: "utf8" }, (error, stdout, stderr) =>
        done({ status: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout, stderr }));
    }),
    openPulls: async args => {
      listings.push(args.join(" "));
      if (over.listed !== true) throw new Error("no listing");
      return w.pulls.filter(pr => pr.repository === "public" && pr.state === "OPEN").map(restRow);
    },
    exec: async (_file, args) => {
      runs.push(args.includes("--apply") ? "apply" : "dry");
      const { out } = await w.run(args.includes("--apply"));
      over.editOut?.(out);
      return { stdout: `${JSON.stringify(out)}\n`, stderr: "" };
    } });
  const mover: PlanTaskMover = { ports, memory: {} };
  return { w, runs, listings, mover, tick: async () => {
    const outcome = await runPlanTaskMoveTick({ opsDispatchHold: undefined, log: () => {} }, mover);
    return outcome.outcome === "stand_down" ? outcome.reason : outcome.outcome === "step" ? outcome.step : "off";
  } };
}

test("W1-T18481 criterion 1: branches, claims, code merges and new ops records that free no public record start no new dry run", async t => {
  const { w, runs, tick } = stuckHost(t, { listed: true });
  assert.equal(await tick(), "nothing_to_move");
  const churn: Array<[string, () => void]> = [
    ["a branch in core", () => w.pub.origin.git("update-ref", "refs/heads/feature", w.main("public"))],
    ["a pull request ref in core", () => w.pub.origin.git("update-ref", "refs/pull/7/head", w.main("public"))],
    ["a claim on an ops task", () => w.pub.origin.git("update-ref", "refs/rmd-dispatch/W1-T900", w.main("public"))],
    ["that claim released", () => w.pub.origin.git("update-ref", "-d", "refs/rmd-dispatch/W1-T900")],
    ["a code merge in core", () => w.commitTo("public", { "src/a.ts": "export {};\n" }, "code")],
    ["a record filed in ops", () => w.commitTo("ops", { [shard("W1-T900")]: record("W1-T900") }, "file")],
    ["that record revised", () => w.commitTo("ops", { [shard("W1-T900")]: record("W1-T900").replace("priority: 1", "priority: 2") }, "revise")],
  ];
  for (const [what, change] of churn) {
    change();
    assert.equal(await tick(), "nothing_to_move");
    assert.deepEqual(runs, ["dry"], `THE CLAIM: ${what} starts no dry run`);
  }
});

test("W1-T18481 criterion 2: invariant:a-freed-record-moves: a released claim, a changed core record, a cited id's reservation and a moved ops record each start a dry run", async t => {
  await t.test("the claim that held the record goes, and the record is copied", async st => {
    const { w, runs, tick } = stuckHost(st);
    assert.equal(await tick(), "nothing_to_move");
    w.pub.origin.git("update-ref", "-d", CLAIM);
    assert.equal(await tick(), "copy");
    assert.deepEqual(runs, ["dry", "dry", "apply"]);
  });
  await t.test("a core record changes", async st => {
    const { w, tick } = stuckHost(st);
    assert.equal(await tick(), "nothing_to_move");
    w.commitTo("public", { [shard("W1-T3")]: record("W1-T3") }, "a new core record");
    w.pub.origin.git("update-ref", "refs/rmd-id/W1-T3", w.main("public"));
    assert.equal(await tick(), "copy");
  });
  await t.test("a moved record lands in ops from elsewhere", async st => {
    const { w, runs, tick } = stuckHost(st);
    assert.equal(await tick(), "nothing_to_move");
    w.commitTo("ops", { [shard(NAMED)]: record(NAMED).replace("\n", `\n  moved_from: remudero@${w.main("public")}:${shard(NAMED)}\n`) }, "a copy");
    await tick();
    assert.equal(runs.filter(run => run === "dry").length, 2);
  });
  await t.test("the id a claimed record cites is reserved", async st => {
    const { w, runs, tick } = stuckHost(st);
    w.commitTo("public", { [shard(NAMER)]: `${RETIRED}  design: "after ${UNRESERVED}"\n`, [shard(UNRESERVED)]: record(UNRESERVED) }, "a citer");
    assert.equal(await tick(), "nothing_to_move");
    w.pub.origin.git("update-ref", `refs/rmd-id/${UNRESERVED}`, w.main("public"));
    assert.equal(await tick(), "copy");
    assert.deepEqual(runs, ["dry", "dry", "apply"]);
  });
});

test("W1-T18481 criterion 3: an answer that rests on an open pull request, or that does not say what it rests on, still ends at any moved ref", async t => {
  await t.test("an open pull request owns the naming record", async st => {
    const { w, runs, tick } = stuckHost(st, { claimed: false });
    const pull = w.openPull("public", { head: "claude/fixture", body: `Remudero-Task: ${NAMER}` });
    assert.equal(await tick(), "nothing_to_move");
    w.pub.origin.git("update-ref", "refs/heads/feature", w.main("public"));
    assert.equal(await tick(), "nothing_to_move");
    assert.deepEqual(runs, ["dry", "dry"]);
    w.close(pull);
    w.pub.origin.git("update-ref", "-d", "refs/heads/feature");
    assert.equal(await tick(), "copy");
  });
  await t.test("a code file cites an unreserved record, until a code merge drops the line", async st => {
    const { w, runs, tick } = stuckHost(st);
    w.commitTo("public", { [shard(UNRESERVED)]: record(UNRESERVED), "src/a.ts": `// ${UNRESERVED}\n` }, "cited in code");
    assert.equal(await tick(), "nothing_to_move");
    w.commitTo("public", { "src/a.ts": "export {};\n" }, "no longer cited");
    assert.equal(await tick(), "copy");
    assert.deepEqual(runs, ["dry", "dry", "apply"]);
  });
  for (const [what, value] of [["nothing", undefined], ["a wrong shape", { owners: "x" }]] as const) {
    await t.test(`the answer says ${what}`, async st => {
      const { w, runs, tick } = stuckHost(st, { editOut: out => { out.restsOn = value; } });
      assert.equal(await tick(), "nothing_to_move");
      w.pub.origin.git("update-ref", "refs/heads/feature", w.main("public"));
      assert.equal(await tick(), "nothing_to_move");
      assert.deepEqual(runs, ["dry", "dry"]);
    });
  }
});

test("W1-T18481 criterion 4: a change that cannot be read starts a dry run", async t => {
  const failures: Array<[string, (mover: PlanTaskMover) => void]> = [
    // A path Git refuses to name fails the comparison, as a missing object would.
    ["core's comparison fails", mover => { mover.memory.answer!.settled!.restsOn.publicPaths = ["/outside/the/repository"]; }],
    ["ops' comparison fails", mover => { mover.memory.answer!.settled!.restsOn.opsPaths = ["/outside/the/repository"]; }],
    ["the comparison throws", mover => { mover.ports.stillHolds = async () => { throw new Error("no git"); }; }],
  ];
  for (const [what, breakIt] of failures) {
    await t.test(what, async st => {
      const { w, runs, mover, tick } = stuckHost(st);
      assert.equal(await tick(), "nothing_to_move");
      breakIt(mover);
      w.commitTo("ops", { [shard("W1-T900")]: record("W1-T900") }, "file");
      assert.equal(await tick(), "nothing_to_move");
      assert.deepEqual(runs, ["dry", "dry"]);
    });
  }
});

test("W1-T18481 criterion 5: an ops change counts only when a record leaves or a moved record comes, goes or changes", () => {
  const header = "diff --git a/plan/tasks.d/W1-T9.yaml b/plan/tasks.d/W1-T9.yaml\n--- a/plan/tasks.d/id: x.yaml\n+++ b/plan/tasks.d/W1-T9.yaml\n@@ -1 +1 @@ - id: W1-T9\n";
  const counts = (line: string) => opsPatchCanFree(`${header}${line}\n`);
  assert.equal(counts("-- id: W1-T9"), true);
  assert.equal(counts('-- {"id": "W1-T9"}'), true);
  assert.equal(counts("+  moved_from: remudero@abc"), true);
  assert.equal(counts("-  moved_from: remudero@abc"), true);
  assert.equal(counts("+- id: W1-T9"), false);
  assert.equal(counts("-  status: queued"), false);
  assert.equal(counts("-  task_id: 3"), false);
});

/** A stuck record held by an open pull request for the record that names it, and a settled first answer. */
async function heldByPull(t: TestContext): Promise<Host & { pull: ModelPull; stir(): void }> {
  const host = stuckHost(t, { claimed: false, listed: true });
  const pull = host.w.openPull("public", { head: `run-${NAMER}-1`, body: `text\n\nRemudero-Task: ${NAMER}` });
  assert.equal(await host.tick(), "nothing_to_move");
  assert.deepEqual([host.runs, host.listings.length], [["dry"], 0], "control: the first answer needs the full read and no listing");
  let refs = 0;
  return { ...host, pull, stir: () => { host.w.pub.origin.git("update-ref", `refs/heads/feature-${++refs}`, host.w.main("public")); } };
}

test("W1-T19379: while a public record's pull request stays as it was, moved refs and code merges start no new dry run", async t => {
  const { w, runs, listings, tick, stir } = await heldByPull(t);
  for (let at = 1; at <= 3; at++) {
    stir();
    if (at === 2) w.commitTo("public", { "src/a.ts": "export {};\n" }, "code");
    assert.equal(await tick(), "nothing_to_move");
    assert.deepEqual([runs, listings.length], [["dry"], at], "one listing for each moved pin");
  }
  for (let n = 0; n < 20; n++) w.openPull("public", { head: `claude/other-${n}`, body: "Remudero-Task: W1-T900" });
  stir();
  assert.equal(await tick(), "nothing_to_move");
  assert.equal(await tick(), "nothing_to_move");
  assert.deepEqual([runs, listings.length], [["dry"], 4], "twenty more pull requests cost no further read, and an unmoved pin none");
  assert.deepEqual([...new Set(listings)], [`api repos/${PUBLIC}/pulls?state=open&per_page=100`]);
});

test("W1-T19379: a pull request that closes, gets a commit or names another task starts a dry run, and what it held then moves", async t => {
  const changes: Array<[string, (w: MoveWorld, pull: ModelPull) => void, string]> = [
    ["closed", (w, pull) => w.close(pull), "copy"],
    ["a new commit", (_w, pull) => { pull.headOid = "f".repeat(40); }, "nothing_to_move"],
    ["another task named", (_w, pull) => { pull.body = "Remudero-Task: W1-T900"; }, "nothing_to_move"],
    ["no task named", (_w, pull) => { pull.head = "claude/other"; pull.body = ""; }, "copy"],
  ];
  for (const [what, change, next] of changes) {
    await t.test(what, async st => {
      const { w, runs, tick, pull, stir } = await heldByPull(st);
      change(w, pull);
      stir();
      assert.equal(await tick(), next);
      assert.deepEqual(runs.slice(0, 2), ["dry", "dry"]);
    });
  }
});

test("W1-T19379: a pull request opened for an open public record starts a dry run, and one for another task does not", async t => {
  const { w, runs, listings, tick } = stuckHost(t, { listed: true });
  assert.equal(await tick(), "nothing_to_move");
  const open = (n: number, body: string) => {
    w.openPull("public", { number: n, head: `claude/${n}`, body });
    w.pub.origin.git("update-ref", `refs/pull/${n}/head`, w.main("public"));
  };
  open(200, "Remudero-Task: W1-T900");
  assert.equal(await tick(), "nothing_to_move");
  w.pub.origin.git("update-ref", "refs/heads/feature", w.main("public"));
  assert.equal(await tick(), "nothing_to_move");
  assert.deepEqual([runs, listings.length], [["dry"], 1], "the new pull request is read once");
  open(201, `Remudero-Task: ${NAMED}`);
  assert.equal(await tick(), "nothing_to_move");
  assert.deepEqual(runs, ["dry", "dry"]);
});

test("W1-T19379: a listing that fails, is full or is misread keeps no answer", async t => {
  const pull = { number: 7, head: "a", names: ["W1-T1"] }, rests = { pulls: [pull], openIds: ["W1-T2"] };
  const row = { number: 7, body: "Remudero-Task: W1-T1", head: { ref: "claude/x", sha: "a" } };
  const other = (number: number) => ({ number, body: null, head: { ref: "claude/y", sha: "b" } });
  assert.equal(pullsUnchanged([row, other(8)], rests, 7), true, "control: the same pull request keeps it");
  assert.equal(pullsUnchanged([row, ...Array.from({ length: 98 }, (_, at) => other(8 + at))], rests, 7), true);
  assert.equal(pullsUnchanged([row, ...Array.from({ length: 99 }, (_, at) => other(8 + at))], rests, 7), false, "a full page may hide one");
  for (const listing of [undefined, { message: "Not Found" }, [null], [row, { number: 8 }], [{ ...row, head: { ref: "claude/x" } }]]) {
    assert.equal(pullsUnchanged(listing, rests, 7), false, JSON.stringify(listing));
  }
  const { mover, runs, tick, stir } = await heldByPull(t);
  mover.memory.answer!.settled!.restsOn.pulls[0]!.number = 999;
  stir();
  assert.equal(await tick(), "nothing_to_move");
  assert.deepEqual(runs, ["dry", "dry"]);
});
