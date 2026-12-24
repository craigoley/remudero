import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createBoardSnapshotCache, type BoardDeps } from "#src/lib/board.js";
import { loadPlanQuarantiningDuplicates, PlanBlobCache, type Plan, type Task } from "#src/lib/plan.js";
import { assessGatewayCheckout, gateStaleCodeExit, type StaleCodeExitDeps } from "#src/lib/serve.js";
import { planFromText, readServePlanAtRef, reloadServePlan, SERVE_PLAN_RELOADABLE_PATHS, type PlanRead } from "#src/lib/serve-plan-reload.js";
import { serveRestartRelevant, type ChangedPathsRead } from "#src/lib/serve-restart-relevance.js";
import { swapThreadPlanParser, adoptThreadPlan, threadPlanLoad, threadPlanPin } from "#src/lib/thread-plan.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { gitRepo } from "#test/helpers/git-repo.js";

// W1-T4481: a plan-only advance reloads serve's plan in place instead of restarting it.

const BOOT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function task(id: string, over: Partial<Task> = {}): Task {
  return { id, title: `title ${id}`, repo: "remudero", depends_on: [], type: "implement", risk: "medium", verify: "auto", status: "queued", attempts: 0, ...over };
}

function planOf(tasks: Task[]): Plan {
  return { tasks, byId: new Map(tasks.map((t) => [t.id, t])) };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function gateWith(read: ChangedPathsRead, extra: Partial<StaleCodeExitDeps> = {}) {
  const exits: number[] = [];
  const logs: string[] = [];
  const gate = gateStaleCodeExit({
    bootSha: BOOT,
    resolveCurrentSha: () => NEW,
    exit: (code) => exits.push(code),
    log: (step) => logs.push(step),
    scheduleRecheck: () => () => {},
    resolveCommitsBehind: () => 1,
    changedPathsSince: () => read,
    ...extra,
  });
  return { gate, exits, logs };
}

test("a plan-only merge does not make serve restart", async () => {
  const reloads: string[] = [];
  const rec = gateWith(
    { changedPaths: ["plan/tasks.d/W1-T9-x.yaml", "plan/tasks.yaml"] },
    { reloadPlan: async (ref) => (reloads.push(ref), true) },
  );
  await rec.gate.recheck();
  await settle();
  await rec.gate.recheck();
  await settle();
  assert.deepEqual(rec.exits, [], "the plan is reloaded in place, so the restart buys a cold read and nothing else");
  assert.deepEqual(reloads, [NEW], "reloaded once at the advanced sha, not once a minute");
  assert.equal(serveRestartRelevant(["plan/tasks.d/W1-T9-x.yaml"]), false);
  assert.deepEqual(SERVE_PLAN_RELOADABLE_PATHS, ["plan/tasks.yaml", "plan/tasks.d/"]);
});

test("a plan merge that also touches src still restarts serve", async () => {
  const reloads: string[] = [];
  const mixed = gateWith(
    { changedPaths: ["plan/tasks.d/W1-T9-x.yaml", "src/lib/serve.ts"] },
    { reloadPlan: async (ref) => (reloads.push(ref), true) },
  );
  await mixed.gate.recheck();
  await settle();
  assert.deepEqual(mixed.exits, [0]);
  const policy = gateWith({ changedPaths: ["plan/policy.yaml"] }, { reloadPlan: async (ref) => (reloads.push(ref), true) });
  await policy.gate.recheck();
  await settle();
  assert.deepEqual(policy.exits, [0], "plan/policy.yaml is read once at boot, so it still restarts");
  for (const path of ["plan/decisions.d/x.yaml", "plan/claims.yaml", "plan/policy.yaml"]) {
    assert.equal(serveRestartRelevant(["plan/tasks.d/a.yaml", path]), true, path);
  }
  assert.deepEqual(reloads, [], "a diff that restarts never reloads first");
});

test("a plan-only advance swaps the served plan in place", async () => {
  const before = planOf([task("W1-T1")]);
  const after = planOf([task("W1-T1"), task("W1-T2")]);
  const board = { plan: before };
  const logs: Array<[string, Record<string, unknown> | undefined]> = [];
  const rec = gateWith(
    { changedPaths: ["plan/tasks.d/W1-T2-x.yaml"] },
    { reloadPlan: (ref) => reloadServePlan(board, "/nonexistent", ref, { read: async () => ({ plan: after, quarantined: [] }), log: (s, e) => logs.push([s, e]) }) },
  );
  await rec.gate.recheck();
  await settle();
  await settle();
  assert.equal(board.plan, after, "one assignment installs the plan at the advanced sha");
  assert.deepEqual(rec.exits, []);
  const reloaded = logs.find(([step]) => step === "serve.plan_reloaded");
  assert.equal(reloaded?.[1]?.ref, NEW);
  assert.equal(reloaded?.[1]?.tasks, 2);
  assert.equal(typeof reloaded?.[1]?.elapsedMs, "number");
});

test("the board snapshot drops rows from the replaced plan", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-serve-plan-reload-"));
  const ledgerPath = join(dir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const deps: BoardDeps = { plan: planOf([task("W1-T1"), task("W1-T2", { title: "old title" })]), ledgerPath, github: fakeGitHub({}) };
  const cache = createBoardSnapshotCache();
  assert.deepEqual(cache.get(deps).tasks.map((row) => row.taskId).sort(), ["W1-T1", "W1-T2"]);
  deps.plan = planOf([task("W1-T2", { title: "new title" }), task("W1-T3")]);
  const rows = cache.get(deps).tasks;
  assert.deepEqual(rows.map((row) => row.taskId).sort(), ["W1-T2", "W1-T3"], "W1-T1 left the plan and must leave the board");
  assert.equal(rows.find((row) => row.taskId === "W1-T2")?.title, "new title", "a memoised projection is not served for a replaced task");
});

test("a failed plan reload keeps the old plan serving", async () => {
  const before = planOf([task("W1-T1")]);
  const board = { plan: before };
  const logs: Array<[string, Record<string, unknown> | undefined]> = [];
  let attempts = 0;
  const rec = gateWith(
    { changedPaths: ["plan/tasks.d/W1-T2-x.yaml"] },
    {
      reloadPlan: (ref) =>
        reloadServePlan(board, "/nonexistent", ref, {
          read: async () => {
            attempts += 1;
            throw new Error("git exploded");
          },
          log: (s, e) => logs.push([s, e]),
        }),
    },
  );
  await rec.gate.recheck();
  await settle();
  await settle();
  assert.equal(board.plan, before, "the previous plan is still serving");
  assert.deepEqual(rec.exits, [], "a bad plan does not become a restart: a restarted serve would read the same one");
  const failed = logs.find(([step]) => step === "serve.plan_reload_failed");
  assert.equal(failed?.[1]?.ref, NEW);
  assert.match(String(failed?.[1]?.reason), /git exploded/);
  await rec.gate.recheck();
  await settle();
  assert.equal(attempts, 2, "the ref was not recorded as loaded, so the next check retries");
});

test("a duplicate id in a reloaded serve plan is quarantined", async () => {
  const repo = gitRepo({ kind: "serve-plan-reload" });
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  const record = (id: string, title: string, deps = "[]") =>
    `- id: ${id}\n  title: "${title}"\n  repo: remudero\n  depends_on: ${deps}\n  type: implement\n  verify: auto\n  risk: medium\n  status: queued\n  attempts: 0\n`;
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), record("W1-T1", "monolith"));
  writeFileSync(join(repo.dir, "plan", "tasks.d", "W1-T2-a.yaml"), record("W1-T2", "first"));
  writeFileSync(join(repo.dir, "plan", "tasks.d", "W1-T2-b.yaml"), record("W1-T2", "second"));
  writeFileSync(join(repo.dir, "plan", "tasks.d", "W1-T3-c.yaml"), record("W1-T3", "child", '["W1-T2"]'));
  repo.git("add", "plan");
  repo.git("commit", "--quiet", "-m", "plan");
  const ref = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), "not: [valid");
  const read = await readServePlanAtRef(repo.dir, ref);
  assert.deepEqual(read.plan.tasks.map((t) => t.id), ["W1-T1"], "the duplicated id and its dependent are held out; the working tree is never read");
  assert.deepEqual(read.quarantined.map((q) => [q.id, q.reason]).sort(), [["W1-T2", "duplicate_id"], ["W1-T3", "depends_on_quarantined"]]);

  const board = { plan: planOf([]) };
  const logs: Array<[string, Record<string, unknown> | undefined]> = [];
  assert.equal(await reloadServePlan(board, repo.dir, ref, { log: (s, e) => logs.push([s, e]) }), true);
  assert.deepEqual(board.plan.tasks.map((t) => t.id), ["W1-T1"]);
  const quarantined = logs.find(([step]) => step === "serve.plan_quarantined");
  assert.deepEqual(quarantined?.[1]?.ids, ["W1-T2", "W1-T3"]);
  assert.ok(logs.some(([step]) => step === "serve.plan_reloaded"));
  const missing: PlanRead | undefined = await readServePlanAtRef(repo.dir, "deadbeef").catch(() => undefined);
  assert.equal(missing, undefined, "an unreadable ref throws rather than yielding an empty plan");
});

test("a plan-only advance of the gateway checkout reloads at origin's sha instead of restarting", async () => {
  const assess = (diff: string) =>
    assessGatewayCheckout({
      repoDir: "/nonexistent",
      env: {},
      fetch: async () => {},
      git: (args) => {
        if (args[0] === "rev-parse") return args[1] === "HEAD" ? `${BOOT}\n` : `${NEW}\n`;
        if (args[0] === "diff") return diff;
        if (args[0] === "rev-list") return "1\n";
        return "";
      },
    });
  const planOnly = await assess("plan/tasks.d/W1-T2-x.yaml\n");
  assert.equal(planOnly.restartDue, false);
  assert.equal(planOnly.reloadPlanAt, NEW);
  const mixed = await assess("plan/tasks.d/W1-T2-x.yaml\nsrc/lib/serve.ts\n");
  assert.equal(mixed.restartDue, true);
  assert.equal(mixed.reloadPlanAt, NEW, "the plan half of a mixed merge reloads now; the code half waits for its handoff");
  assert.equal((await assess("docs/a.md\n")).reloadPlanAt, undefined);

  const reloads: string[] = [];
  const rec = gateWith({ changedPaths: ["docs/a.md"] }, {
    resolveCurrentSha: () => BOOT,
    assessCheckout: async () => planOnly,
    reloadPlan: async (ref) => (reloads.push(ref), true),
  });
  await rec.gate.recheck();
  assert.deepEqual(reloads, [NEW]);
  assert.deepEqual(rec.exits, []);
});

// W1-T18746: each of serve's threads parsed every plan file again, at the moment serve and its view worker are fullest.
const record = (id: string, extra = ""): string =>
  `- id: ${id}\n  title: "${id} \u2014 t\u00eftle"\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  status: queued\n  attempts: 0\n${extra}`;

function committedPlan(shards: Record<string, string>): { dir: string; commit: (files: Record<string, string>) => string } {
  const repo = gitRepo();
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  const commit = (files: Record<string, string>): string => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(repo.dir, "plan", name), text);
    repo.git("add", "plan");
    repo.git("commit", "-q", "-m", "plan");
    return repo.git("rev-parse", "HEAD");
  };
  commit({ "tasks.yaml": record("W1-T1"), ...shards });
  return { dir: repo.dir, commit };
}

const SHARDS = {
  "tasks.d/a.yaml": record("W1-T2", "  expedite: 7\n"),
  "tasks.d/b.yaml": record("W1-T3").replace("depends_on: []", "depends_on: [W1-T2]"),
  "tasks.d/c.yaml": record("W1-T4"),
  "tasks.d/d.yaml": record("W1-T4"),
  "tasks.d/e.yaml": record("W1-T5", "  risk: impossible\n"),
  "tasks.d/f.yaml": record("W1-T6").replace("depends_on: []", "depends_on: [W1-T5]"),
};

test("W1-T18746 criterion 1: a thread takes over the parse serve's reload made, and answers what its own parse answers", async () => {
  const plan = committedPlan(SHARDS);
  const first = await readServePlanAtRef(plan.dir, plan.commit({ "tasks.d/g.yaml": record("W1-T7") }));
  const cache = new PlanBlobCache();
  const taken = planFromText(first.text!, cache);
  assert.equal(cache.parsedBlobs, 0, "no plan file is parsed a second time");
  assert.deepStrictEqual(taken, { plan: first.plan, quarantined: first.quarantined }, "the same tasks, undefined fields included, and the same quarantine");
  assert.equal(taken.plan.byId.get("W1-T2")!.expedite_invalid, first.plan.byId.get("W1-T2")!.expedite_invalid);
  assert.notEqual(taken.plan.byId.get("W1-T2")!.expedite_invalid, undefined, "positive control: the fixture's expedite is one the plan refuses");
  assert.deepEqual(taken.quarantined.map((q) => [q.id, q.reason]), [["W1-T4", "duplicate_id"], ["W1-T5", "shard_invalid"], ["W1-T6", "depends_on_quarantined"]]);

  const next = await readServePlanAtRef(plan.dir, plan.commit({ "tasks.d/g.yaml": record("W1-T8") }));
  const kept = taken.plan.byId.get("W1-T3")!;
  const moved = planFromText(next.text!, cache);
  assert.deepStrictEqual(moved, { plan: next.plan, quarantined: next.quarantined }, "a later commit answers its own plan and labels");
  assert.equal(cache.parsedBlobs, 0);
  assert.equal(cache.reusedBlobs, 6, "a file whose content did not move is not read again, except the refused one");
  assert.equal(moved.plan.byId.get("W1-T2")!.expedite_invalid, taken.plan.byId.get("W1-T2")!.expedite_invalid);
  assert.equal(moved.plan.byId.get("W1-T3")!.depends_on, kept.depends_on);
});

test("W1-T18746 criterion 4: a thread that cannot use the handed-over plan reads the plan files itself", async (t) => {
  const plan = committedPlan({ "tasks.d/a.yaml": record("W1-T2") });
  const path = join(plan.dir, "plan", "tasks.yaml");
  const { text } = await readServePlanAtRef(plan.dir, plan.commit({ "tasks.d/b.yaml": record("W1-T3") }));
  let fileReads = 0;
  const prior = swapThreadPlanParser((at) => (fileReads++, loadPlanQuarantiningDuplicates(at)));
  t.after(() => void swapThreadPlanParser(prior));
  const pinned = (ref: string, broken?: typeof text) => adoptThreadPlan({ pin: { path, repoDir: plan.dir, ref }, ...(broken ? { text: broken } : {}) });
  const zeroed = { ...text!, buffer: new SharedArrayBuffer(text!.buffer.byteLength) };
  for (const [ref, broken] of [["missing", undefined], ["damaged", zeroed]] as const) {
    pinned(ref, broken);
    assert.equal(threadPlanPin(path), "", `${ref}: the thread follows its files, not the pin`);
  }
  assert.deepEqual(threadPlanLoad(path).plan.tasks.map((x) => x.id), ["W1-T1", "W1-T2", "W1-T3"]);
  assert.equal(fileReads, 1);
});

test("W1-T18746 criterion 3: a part that is not the file its list names is refused", async () => {
  const plan = committedPlan({ "tasks.d/a.yaml": record("W1-T2") });
  const { text } = await readServePlanAtRef(plan.dir, plan.commit({ "tasks.d/b.yaml": record("W1-T3") }));
  const swapped = { ...text!, hashes: [text!.hashes![0]!, text!.hashes![2]!, text!.hashes![1]!] };
  assert.throws(() => planFromText(swapped, new PlanBlobCache()), /is not that file's/);
});
