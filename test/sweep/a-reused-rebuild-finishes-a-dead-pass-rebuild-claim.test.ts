/**
 * W1-T16858 — A REUSED REBUILD FINISHES A DEAD PASS'S REBUILD CLAIM.
 *
 * W1-T16852 gave a close-and-rebuild the W1-T13944 claim, keyed on its pull request and head. A pass that stages its
 * rebuild and then stops before it finishes that claim leaves a draft naming the rebuild's id and files. The next pass
 * finds the staged rebuild and reuses it (W1-T15108). Before this change that reuse left the draft, so once the rebuild
 * left the plan and the queue, a later pass replayed the draft and landed the same rebuild a second time. The split's
 * reuse already finished a dead pass's claim on its follow-up; the rebuild's reuse now does the same.
 *
 * Not yet observed on the ledger (the rebuild claim is new with W1-T16852); the fixture is the shape W1-T16852 recorded,
 * remudero#21763 at head 7b4d633, driven through the sweep's own parked pull request host.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import {
  heldFollowUpsOfTaskText, heldRebuildsOfTaskText, PARKED_PR_REMEDY_STEP, remedyStalledCriterion, takeParkedPrRemedy,
  type ParkedPrContext, type ParkedPrDecision, type ParkedPrHost, type ParkedPrSubject, type ParkedPrTarget,
} from "#src/lib/parked-pr-remedy.js";
import type { Plan } from "#src/lib/plan.js";
import { buildSweepEffects } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;

const TASK = "W1-T15026";
const PR_NUMBER = 21763;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const HEAD = "7b4d6338f572b776d96d833789701d7d9b62816a";
const STALL = "coverage-shard (13/16)";
const STALLED_ON = "the coverage shard 13/16 stayed red through every stall remedy; operator input is the only rung left";
const LANDING_PR = "https://github.com/craigoley/remudero-ops/pull/3240";
const OPS: Omit<ParkedPrTarget, "checkoutDir"> = { owner: "craigoley", repo: "remudero-ops" };
const SHARD_REL = `plan/tasks.d/${TASK}-a-worktree-a-live-process-is-working-in-is-never-reaped.yaml`;
const CLAIMS = ["a worktree a live process works in is never reaped", "a worktree no process works in is reaped as before",
  "the reaper names the process it left a worktree for"];
// A record of the original's shape, as the ops catalog holds it (fixture text).
const SHARD = [`- id: ${TASK}`, "  title: \"A worktree a live process is working in is never reaped\"", "  repo: remudero",
  "  depends_on: []", "  priority: 0.5", "  type: implement", "  verify: auto", "  principles: {tdd: strict}",
  "  risk: high # removes git worktrees", "  band_meaning: span", "  origin: \"operator-session#fixture\"", "  files:",
  "    - src/lib/worktree-reaper.ts", "    - test/worktree/a-live-worktree-is-never-reaped.test.ts", "  status: queued",
  "  attempts: 0", "  rationale: |", "    WHY: a fixture of the original's shape.", "  design: |", "    1. Ask who works in a tree.",
  "  acceptance:", ...CLAIMS.flatMap(c => [`    - claim: "${c}"`, `      proof: "unit test: ${c}"`]),
  "  falsifier: \"Drop the liveness read and criterion 1 goes red.\"", ""].join("\n");
const FIRST = "W1-T16166";
const SECOND = "W1-T16167";
const DEAD_PID = 2 ** 22 + 7;

const subject = (): ParkedPrSubject => ({ prNumber: PR_NUMBER, prUrl: PR_URL, headSha: HEAD, taskId: TASK, unmetCriteria: [] });
// Each pass reads this ledger view: a light pass, whose rows hold no taken remedy row for this pull request.
const PASS_VIEW: readonly Row[] = [
  { step: "sweep.disposed", run_id: "a-full-pass", task_id: TASK, pr_number: PR_NUMBER, head_sha: HEAD, disposition: "blocked-fixable",
    blocker: "own-red", ts: "2026-12-06T04:40:12.000Z" },
];
const passCtx = (runId: string, rows: Row[]) => ({ runId, ledgerTaskId: TASK, nowIso: "2026-12-06T04:54:00.000Z",
  append: (row: Row) => { rows.push(row); } });
const remedyRows = (rows: readonly Row[]) => rows.filter(r => r.step === PARKED_PR_REMEDY_STEP);
const never = () => new Promise<void>(() => {});

/**
 * One daemon root and its task-files landing queue. Each host is the sweep's own parked pull request host
 * (buildSweepEffects) with the GitHub writes faked: readHeldRebuilds, readHeldFollowUps' queue and heldFollowUpClaimRoot
 * are production's, over the queue the fake landing stages into as the real landing does.
 */
function world(t: TestContext) {
  const root = ownedFixtureDir(t, "w1-t16858").dir;
  mkdirSync(join(root, "state"), { recursive: true });
  const checkoutDir = join(root, "repos", "remudero-ops");
  const plan = { tasks: [], byId: new Map() } as unknown as Plan;
  const effects = buildSweepEffects({
    owner: "craigoley", repo: "remudero", repoRoot: join(root, "not-cloned"), config: { root, claudeBin: "/bin/true" } as Config,
    plan, reloadPlanForFixImpl: () => plan, ledgerPath: join(root, "state", "ledger.ndjson"), runId: "W1-T16858-test", log: () => {},
    readJsonImpl: async args => { throw new Error(`the remedy makes no API read here: ${args.join(" ")}`); },
  });
  const production = effects.parkedPr!;
  const reserved: string[] = [];
  const landings: TaskFileInput[][] = [];
  const closed: string[] = [];
  let next = 16166;
  const queueDir = join(root, "state", "task-files-landing-pending");
  const stage = (file: TaskFileInput) => {
    const abs = join(queueDir, file.relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, file.content);
    writeFileSync(`${abs}.meta.json`, JSON.stringify({ baseBlob: null }));
  };
  /** The held rebuild leaves the queue (set aside, or withdrawn and removed) and the plan never takes it. */
  const unstage = (relPath: string) => {
    rmSync(join(queueDir, relPath));
    rmSync(join(queueDir, `${relPath}.meta.json`));
  };
  const queued = () => {
    const out: string[] = [];
    const walk = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(dir, e.name));
        else if (e.name.endsWith(".yaml")) out.push(readFileSync(join(dir, e.name), "utf8"));
      }
    };
    walk(queueDir);
    return out;
  };
  /** A pass's host: `beforeStage` runs inside the landing before its files stage, `afterStage` after they staged. */
  const host = (opts: { beforeStage?: () => Promise<void>; afterStage?: () => Promise<void> } = {}): ParkedPrHost => ({
    ...production,
    readTaskShard: async id => id === TASK
      ? { outcome: "read", shard: { relPath: SHARD_REL, text: SHARD }, target: { ...OPS, checkoutDir } }
      : { outcome: "refused", reason: "task-absent" },
    reserveTaskId: async (_target, beforePush) => {
      await new Promise(resolve => setImmediate(resolve));
      const id = `W1-T${next++}`;
      beforePush?.(id, "a".repeat(40));
      reserved.push(id);
      return id;
    },
    reservationHeld: async () => false,
    readHeldFollowUps: async () => queued().flatMap(heldFollowUpsOfTaskText),
    landTaskFiles: async files => {
      landings.push([...files]);
      await opts.beforeStage?.();
      for (const f of files) stage(f);
      await opts.afterStage?.();
      return { prUrl: LANDING_PR, staged: files.map(f => f.relPath), refused: [] };
    },
    closePr: async prUrl => { closed.push(prUrl); },
  });
  const queuedRebuilds = async () => production.readHeldRebuilds!({ ...OPS, checkoutDir });
  return { root, host, reserved, landings, closed, unstage, queuedRebuilds };
}

type Claim = { dir: string; generations: string[]; record: Row };

/** The claim folders under the daemon root: each folder's generation files and its newest generation's record. */
function claims(root: string): Claim[] {
  const base = join(root, "state", "parked-pr-held-follow-up-claims");
  if (!existsSync(base)) return [];
  return readdirSync(base).sort().flatMap(name => {
    const dir = join(base, name);
    const generations = readdirSync(dir).filter(n => /^\d+\.json$/.test(n)).sort();
    const newest = Math.max(...generations.map(n => Number.parseInt(n, 10)));
    return generations.length === 0 ? [] : [{ dir, generations, record: JSON.parse(readFileSync(join(dir, `${newest}.json`), "utf8")) as Row }];
  });
}

/** Writes `record` as the next generation of the claim in `dir`, as the newest state a pass in a dead process left. */
function writeGeneration(dir: string, record: Row): void {
  const gens = readdirSync(dir).flatMap(n => /^(\d+)\.json$/.exec(n)?.[1] ?? []).map(Number);
  writeFileSync(join(dir, `${Math.max(0, ...gens) + 1}.json`), `${JSON.stringify(record)}\n`);
}

const rebuildClaim = `close-and-rebuild of ${PR_URL} at ${HEAD}`;

/** A pass whose landing stages the rebuild and then throws, so its claim is left a draft of that rebuild. */
async function stagedThenThrew(w: ReturnType<typeof world>): Promise<TaskFileInput[]> {
  const out = await remedyStalledCriterion(subject(), STALL, STALLED_ON, PASS_VIEW,
    w.host({ afterStage: async () => { throw new Error("git push of the landing branch failed: the remote hung up"); } }),
    passCtx("ce308e8a", []));
  assert.match(String(out.error), /the remote hung up/, "the dying pass stopped after its rebuild staged");
  assert.deepEqual(await w.queuedRebuilds(), [{ id: FIRST, prUrl: PR_URL, headSha: HEAD }], "its rebuild waits in the queue");
  assert.deepEqual(w.closed, [], "it never closed the pull request");
  const [draft, ...more] = claims(w.root);
  assert.equal(more.length, 0, "one claim, the rebuild's");
  assert.equal(draft!.record.claim, rebuildClaim);
  assert.equal(draft!.record.id, FIRST, "the claim is a draft naming the staged rebuild");
  assert.deepEqual(draft!.record.files, w.landings[0], "with the files it landed");
  assert.equal(draft!.record.completed, undefined, "and is not finished");
  return w.landings[0]!;
}

/** The pass after: it finds the staged rebuild and reuses it. */
async function reuses(w: ReturnType<typeof world>, runId: string, id: string): Promise<void> {
  const rows: Row[] = [];
  const out = await remedyStalledCriterion(subject(), STALL, STALLED_ON, PASS_VIEW, w.host(), passCtx(runId, rows));
  assert.equal(out.heldTaskId, id);
  assert.deepEqual(remedyRows(rows).map(r => [r.outcome, r.held_task_id, r.reused]), [["taken", id, true]], "one taken row, reused");
}

test("W1-T16858 criterion 1: a pass that reuses the staged rebuild finishes the draft claim a pass that threw after staging left", async t => {
  const w = world(t);
  await stagedThenThrew(w);
  await reuses(w, "02e2150e", FIRST);
  assert.deepEqual(w.reserved, [FIRST], "no reserveTaskId call");
  assert.equal(w.landings.length, 1, "nothing lands again");
  const [after] = claims(w.root);
  assert.equal(after!.record.completed, FIRST, "the claim is finished as handed off to the reused rebuild");
  assert.equal("id" in after!.record, false, "no draft is left to replay");
  assert.equal("files" in after!.record, false);
});

test("W1-T16858 criterion 1: a pass that reuses the staged rebuild finishes the claim of a pass whose process died after staging", async t => {
  const w = world(t);
  let staged!: () => void;
  const stagedNow = new Promise<void>(resolve => { staged = resolve; });
  void remedyStalledCriterion(subject(), STALL, STALLED_ON, PASS_VIEW,
    w.host({ afterStage: () => { staged(); return never(); } }), passCtx("ce308e8a", []));
  await stagedNow;
  const [held] = claims(w.root);
  assert.equal(held!.record.id, FIRST);
  // Its process is gone: the newest generation names a pid no process has.
  writeGeneration(held!.dir, { ...held!.record, holder: { pid: DEAD_PID, token: "a-daemon-that-died" } });

  await reuses(w, "02e2150e", FIRST);
  assert.deepEqual(w.reserved, [FIRST], "no reserveTaskId call");
  assert.equal(claims(w.root)[0]!.record.completed, FIRST, "the dead holder's claim is finished as handed off to the reused rebuild");
});

test("W1-T16858 criterion 2: once the reused rebuild leaves the plan and the queue, the next close-and-rebuild does not land its files again", async t => {
  const w = world(t);
  const drafted = await stagedThenThrew(w);
  await reuses(w, "02e2150e", FIRST);
  w.unstage(drafted[0]!.relPath);
  assert.deepEqual(await w.queuedRebuilds(), [], "the rebuild is in neither the queue nor the plan");

  const rows: Row[] = [];
  const out = await remedyStalledCriterion(subject(), STALL, STALLED_ON, PASS_VIEW, w.host(), passCtx("5f1a9c20", rows));
  assert.deepEqual(w.reserved, [FIRST, SECOND], "a new id is reserved rather than the draft replayed");
  assert.equal(w.landings.length, 2);
  assert.notDeepEqual(w.landings[1], drafted, "the recorded draft is not landed again");
  assert.equal(w.landings[1]!.some(f => f.relPath === drafted[0]!.relPath), false, "no file of the reused rebuild lands again");
  assert.deepEqual(heldRebuildsOfTaskText(w.landings[1]![0]!.content), [{ id: SECOND, prUrl: PR_URL, headSha: HEAD }]);
  assert.equal(out.heldTaskId, SECOND);
  assert.deepEqual(remedyRows(rows).map(r => [r.outcome, r.held_task_id]), [["taken", SECOND]]);
});

test("W1-T16858 criterion 3: invariant:live-or-other-claims-untouched, a reuse leaves a live pass's rebuild claim exactly as it was", async t => {
  const w = world(t);
  let staged!: () => void;
  const stagedNow = new Promise<void>(resolve => { staged = resolve; });
  // A pass in this daemon that staged its rebuild and is still inside its landing.
  void remedyStalledCriterion(subject(), STALL, STALLED_ON, PASS_VIEW,
    w.host({ afterStage: () => { staged(); return never(); } }), passCtx("ce308e8a", []));
  await stagedNow;
  const before = claims(w.root);
  assert.equal(before.length, 1);
  assert.equal(before[0]!.record.id, FIRST);

  await reuses(w, "02e2150e", FIRST);
  assert.deepEqual(claims(w.root), before, "the live holder's claim keeps its generation and record");
});

test("W1-T16858 criterion 3: invariant:live-or-other-claims-untouched, a reuse leaves a dead pass's claim naming another id exactly as it was", async t => {
  const w = world(t);
  // A pass reserved and drafted W1-T16166, then its landing failed before anything staged: a draft naming that id.
  const dying = await remedyStalledCriterion(subject(), STALL, STALLED_ON, PASS_VIEW,
    w.host({ beforeStage: async () => { throw new Error("the landing checkout could not be fetched"); } }), passCtx("ce308e8a", []));
  assert.match(String(dying.error), /could not be fetched/);
  assert.deepEqual(await w.queuedRebuilds(), []);
  // A daemon built before W1-T16852 takes no claim and files W1-T16167 for the same head.
  const bare = w.host();
  delete bare.heldFollowUpClaimRoot;
  const filed = await remedyStalledCriterion(subject(), STALL, STALLED_ON, PASS_VIEW, bare, passCtx("9b03e7d1", []));
  assert.equal(filed.heldTaskId, SECOND);
  const before = claims(w.root);
  assert.equal(before.length, 1);
  assert.equal(before[0]!.record.id, FIRST);
  assert.equal(before[0]!.record.holder, null, "its holder is gone");

  await reuses(w, "02e2150e", SECOND);
  assert.deepEqual(claims(w.root), before, "a claim naming another id keeps its generation and record");
});

test("W1-T16858 criterion 3: invariant:live-or-other-claims-untouched, a split's reuse finishes a dead pass's claim and leaves a live one, as before", async t => {
  const claim = CLAIMS[0]!;
  const split: ParkedPrDecision = { remedy: "split-follow-up", reason: "one criterion needs operator input",
    inputCriteria: [{ claim, needsInput: true, ladderSpent: true }] };
  const ctx = (runId: string, rows: Row[]): ParkedPrContext => ({ ...passCtx(runId, rows), cause: `review:${claim}`, text: "which reaper?" });
  const splitReuses = async (w: ReturnType<typeof world>) => {
    const rows: Row[] = [];
    const out = await takeParkedPrRemedy(subject(), split, [], w.host(), ctx("02e2150e", rows));
    assert.equal(out.heldTaskId, FIRST);
    assert.deepEqual(remedyRows(rows).map(r => [r.outcome, r.held_task_id, r.reused]), [["taken", FIRST, true]]);
    assert.deepEqual(w.reserved, [FIRST]);
  };

  // A split whose landing staged its follow-up and then threw: the next split reuses it and finishes the claim.
  const dead = world(t);
  const threw = await takeParkedPrRemedy(subject(), split, [],
    dead.host({ afterStage: async () => { throw new Error("git push of the landing branch failed: the remote hung up"); } }), ctx("ce308e8a", []));
  assert.match(String(threw.error), /the remote hung up/);
  assert.equal(claims(dead.root)[0]!.record.id, FIRST, "the split's claim is a draft of the staged follow-up");
  await splitReuses(dead);
  const finished = claims(dead.root);
  assert.equal(finished.length, 1);
  assert.equal(finished[0]!.record.completed, FIRST, "the split's reuse finishes the dead pass's claim");

  // A split still inside its landing: the next split reuses its follow-up and leaves the claim alone.
  const live = world(t);
  let staged!: () => void;
  const stagedNow = new Promise<void>(resolve => { staged = resolve; });
  void takeParkedPrRemedy(subject(), split, [], live.host({ afterStage: () => { staged(); return never(); } }), ctx("ce308e8a", []));
  await stagedNow;
  const before = claims(live.root);
  assert.equal(before[0]!.record.id, FIRST);
  await splitReuses(live);
  assert.deepEqual(claims(live.root), before, "the live split's claim keeps its generation and record");
});
