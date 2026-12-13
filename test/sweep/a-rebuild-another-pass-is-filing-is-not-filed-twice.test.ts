/**
 * W1-T16852 — A CLOSE-AND-REBUILD ANOTHER PASS IS ALREADY FILING IS NOT FILED TWICE.
 *
 * On 2026-12-06 one daemon ran two light sweep passes at once (ce308e8a from 04:52:06Z, 02e2150e from 04:53:39Z). Both
 * walked remudero#21763 (task W1-T15026, head 7b4d633) to a close-and-rebuild with cause "stall:coverage-shard (13/16)".
 * The second pass read the landing queue before the first pass's rebuild staged there, so the W1-T15108 check found
 * nothing, and it reserved W1-T16167 beside the first pass's W1-T16166: two held rebuilds of one pull request and head.
 * The rebuild now takes the W1-T13944 claim a split takes, keyed on the pull request and head, before it reserves an id.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

// The live shape: the pull request, its task and head, and the stall the remedy acted on.
const TASK = "W1-T15026";
const PR_NUMBER = 21763;
const PR_URL = `https://github.com/craigoley/remudero/pull/${PR_NUMBER}`;
const HEAD = "7b4d6338f572b776d96d833789701d7d9b62816a";
const STALL = "coverage-shard (13/16)";
const CAUSE = `stall:${STALL}`;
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

const subject = (): ParkedPrSubject => ({ prNumber: PR_NUMBER, prUrl: PR_URL, headSha: HEAD, taskId: TASK, unmetCriteria: [] });
// Each pass reads the same ledger view: rows for this pull request, and no taken remedy row.
const ledgerView = (): Row[] => [
  { step: "sweep.disposed", run_id: "a-full-pass", task_id: TASK, pr_number: PR_NUMBER, head_sha: HEAD, disposition: "blocked-fixable",
    blocker: "own-red", ts: "2026-12-06T04:40:12.000Z" },
];
const passCtx = (runId: string, rows: Row[]) => ({ runId, ledgerTaskId: TASK, nowIso: "2026-12-06T04:54:00.000Z",
  append: (row: Row) => { rows.push(row); } });
const remedyRows = (rows: readonly Row[]) => rows.filter(r => r.step === PARKED_PR_REMEDY_STEP);

/**
 * One daemon root and its task-files landing queue. Each host is the sweep's own parked pull request host
 * (buildSweepEffects) with the GitHub writes faked: readHeldRebuilds and heldFollowUpClaimRoot are production's, over
 * the queue the fake landing stages into as the real landing does, at state/task-files-landing-pending.
 */
function world(t: TestContext) {
  const root = ownedFixtureDir(t, "w1-t16852").dir;
  mkdirSync(join(root, "state"), { recursive: true });
  const checkoutDir = join(root, "repos", "remudero-ops");
  const plan = { tasks: [], byId: new Map() } as unknown as Plan;
  const effects = buildSweepEffects({
    owner: "craigoley", repo: "remudero", repoRoot: join(root, "not-cloned"), config: { root, claudeBin: "/bin/true" } as Config,
    plan, reloadPlanForFixImpl: () => plan, ledgerPath: join(root, "state", "ledger.ndjson"), runId: "W1-T16852-test", log: () => {},
    readJsonImpl: async args => { throw new Error(`the remedy makes no API read here: ${args.join(" ")}`); },
  });
  const production = effects.parkedPr!;
  const reserved: string[] = [];
  const landings: TaskFileInput[][] = [];
  const closed: Array<{ prUrl: string; comment: string }> = [];
  let next = 16166;
  const queueDir = join(root, "state", "task-files-landing-pending");
  const stage = (file: TaskFileInput) => {
    const abs = join(queueDir, file.relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, file.content);
    writeFileSync(`${abs}.meta.json`, JSON.stringify({ baseBlob: null }));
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
  /** A pass's host: `beforeStage` runs inside the landing before its files stage; `afterRead` after the rebuild read. */
  const host = (opts: { beforeStage?: () => Promise<void>; afterRead?: () => Promise<void> | void } = {}): ParkedPrHost => ({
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
    readHeldRebuilds: async target => {
      const read = await production.readHeldRebuilds!(target);
      await opts.afterRead?.();
      return read;
    },
    readHeldFollowUps: async () => queued().flatMap(heldFollowUpsOfTaskText),
    landTaskFiles: async files => {
      landings.push([...files]);
      await opts.beforeStage?.();
      for (const f of files) stage(f);
      return { prUrl: LANDING_PR, staged: files.map(f => f.relPath), refused: [] };
    },
    closePr: async (prUrl, comment) => { closed.push({ prUrl, comment }); },
  });
  const queuedRebuilds = async () => production.readHeldRebuilds!({ ...OPS, checkoutDir });
  return { root, host, reserved, landings, closed, queuedRebuilds };
}

/** The claim folders under the daemon root, each with its newest generation. */
function claims(root: string): Array<{ dir: string; record: Row }> {
  const base = join(root, "state", "parked-pr-held-follow-up-claims");
  if (!existsSync(base)) return [];
  return readdirSync(base).sort().flatMap(name => {
    const dir = join(base, name);
    const gens = readdirSync(dir).flatMap(n => /^(\d+)\.json$/.exec(n)?.[1] ?? []).map(Number);
    return gens.length === 0 ? [] : [{ dir, record: JSON.parse(readFileSync(join(dir, `${Math.max(...gens)}.json`), "utf8")) as Row }];
  });
}

/** Writes `record` as the next generation of the claim in `dir`, as a pass in another process would. */
function writeGeneration(dir: string, record: Row): void {
  mkdirSync(dir, { recursive: true });
  const gens = readdirSync(dir).flatMap(n => /^(\d+)\.json$/.exec(n)?.[1] ?? []).map(Number);
  writeFileSync(join(dir, `${Math.max(0, ...gens) + 1}.json`), `${JSON.stringify(record)}\n`);
}

/** The folder of a split's claim on a task's criterion (W1-T13944). */
const splitClaimDir = (root: string, parent: string, claim: string) => join(root, "state", "parked-pr-held-follow-up-claims",
  createHash("sha256").update(JSON.stringify({ parent, claim })).digest("hex").slice(0, 32));

const DEAD_PID = 2 ** 22 + 7;

test("W1-T16852 criterion 1: two overlapping passes over remudero#21763 at one head reserve one id and land one held rebuild", async t => {
  const w = world(t);
  let entered!: () => void;
  const landingEntered = new Promise<void>(resolve => { entered = resolve; });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const firstRows: Row[] = [], secondRows: Row[] = [];
  // Pass ce308e8a reserves, drafts and enters its landing, which holds its files back until pass 02e2150e has read.
  const first = remedyStalledCriterion(subject(), STALL, STALLED_ON, ledgerView(),
    w.host({ beforeStage: async () => { entered(); await gate; } }), passCtx("ce308e8a", firstRows));
  await landingEntered;
  let secondRead = 0;
  const second = remedyStalledCriterion(subject(), STALL, STALLED_ON, ledgerView(),
    w.host({ afterRead: () => { secondRead++; release(); } }), passCtx("02e2150e", secondRows));
  const [a, b] = await Promise.all([first, second]);

  assert.equal(secondRead, 1, "the second pass read the queue while the first pass's landing was open");
  assert.deepEqual(w.reserved, ["W1-T16166"], "exactly one reserveTaskId call");
  assert.equal(w.landings.length, 1, "one landing");
  assert.deepEqual(await w.queuedRebuilds(), [{ id: "W1-T16166", prUrl: PR_URL, headSha: HEAD }], "one held rebuild waits in the queue");
  assert.equal(a.heldTaskId, "W1-T16166");
  assert.deepEqual(remedyRows(firstRows).map(r => [r.outcome, r.held_task_id, r.cause]), [["taken", "W1-T16166", CAUSE]]);
  assert.deepEqual(w.closed.map(c => c.prUrl), [PR_URL], "the pull request is closed once");

  const refused = remedyRows(secondRows);
  assert.equal(refused.length, 1, "the second pass appends one parked_pr.remedy row");
  assert.equal(refused[0]!.outcome, "refused");
  assert.equal(refused[0]!.remedy, "close-and-rebuild");
  assert.equal("held_task_id" in refused[0]!, false, "the refused row names no held task");
  assert.match(String(refused[0]!.reason), /another pass holds the claim or just handed off the held rebuild of https:\/\/github\.com\/craigoley\/remudero\/pull\/21763 at 7b4d633/);
  assert.equal(b.heldTaskId, undefined);
  assert.match(String(b.error), /reserves no id/);
});

test("W1-T16852 criterion 2: a dead holder's drafted rebuild is replayed with its id and files, reserving none", async t => {
  const w = world(t);
  // A pass that reserved W1-T16166 and drafted its files, then died inside its landing before anything staged.
  let entered!: () => void;
  const landingEntered = new Promise<void>(resolve => { entered = resolve; });
  void remedyStalledCriterion(subject(), STALL, STALLED_ON, ledgerView(),
    w.host({ beforeStage: () => { entered(); return new Promise<void>(() => {}); } }), passCtx("ce308e8a", []));
  await landingEntered;
  const [held] = claims(w.root);
  assert.ok(held !== undefined, "the dying pass holds a claim");
  assert.equal(held.record.id, "W1-T16166");
  const drafted = held.record.files as TaskFileInput[];
  assert.deepEqual(drafted, w.landings[0], "the claim records the drafted files");
  // Its process is gone: the newest generation names a pid no process has.
  writeGeneration(held.dir, { ...held.record, holder: { pid: DEAD_PID, token: "a-daemon-that-died" } });

  const rows: Row[] = [];
  const out = await remedyStalledCriterion(subject(), STALL, STALLED_ON, ledgerView(), w.host(), passCtx("02e2150e", rows));
  assert.deepEqual(w.reserved, ["W1-T16166"], "no reserveTaskId call: only the dead pass's reservation");
  assert.equal(w.landings.length, 2, "the dead pass's landing and this one");
  assert.deepEqual(w.landings[1], drafted, "the replay lands the recorded files");
  assert.equal(out.heldTaskId, "W1-T16166");
  const taken = remedyRows(rows);
  assert.deepEqual(taken.map(r => [r.outcome, r.held_task_id]), [["taken", "W1-T16166"]], "one taken row naming that id");
  assert.deepEqual(await w.queuedRebuilds(), [{ id: "W1-T16166", prUrl: PR_URL, headSha: HEAD }]);
  assert.equal(claims(w.root)[0]!.record.completed, "W1-T16166", "the replay completes the claim");
});

test("W1-T16852 criterion 2: a claim another pass completed after this pass's read began refuses this pass, and its next pass reuses that rebuild", async t => {
  const w = world(t);
  const otherRows: Row[] = [];
  let other: Awaited<ReturnType<typeof remedyStalledCriterion>> | undefined;
  // While this pass reads the queue (and finds nothing), another pass files its rebuild from start to finish.
  const rows: Row[] = [];
  const out = await remedyStalledCriterion(subject(), STALL, STALLED_ON, ledgerView(), w.host({ afterRead: async () => {
    other = await remedyStalledCriterion(subject(), STALL, STALLED_ON, ledgerView(), w.host(), passCtx("ce308e8a", otherRows));
  } }), passCtx("02e2150e", rows));
  assert.equal(other?.heldTaskId, "W1-T16166", "the other pass filed its rebuild during this pass's read");
  assert.deepEqual(w.reserved, ["W1-T16166"], "this pass reserves nothing");
  assert.equal(claims(w.root)[0]?.record.completed, "W1-T16166", "the other pass completed the claim");
  assert.equal(w.landings.length, 1);
  assert.deepEqual(remedyRows(rows).map(r => r.outcome), ["refused"]);
  assert.match(String(out.error), /another pass holds the claim or just handed off the held rebuild/);

  // Its next pass re-reads, finds the rebuild in the queue, and reuses it.
  const nextRows: Row[] = [];
  const next = await remedyStalledCriterion(subject(), STALL, STALLED_ON, ledgerView(), w.host(), passCtx("02e2150e-next", nextRows));
  assert.equal(next.heldTaskId, "W1-T16166");
  assert.deepEqual(w.reserved, ["W1-T16166"]);
  assert.equal(w.landings.length, 1);
  assert.deepEqual(remedyRows(nextRows).map(r => [r.outcome, r.held_task_id, r.reused]), [["taken", "W1-T16166", true]]);
});

test("W1-T16852 criterion 3: invariant:one-pass-rebuild-unchanged, a lone rebuild files, closes and records as before", async t => {
  const withClaims = world(t);
  const rows: Row[] = [];
  const out = await remedyStalledCriterion(subject(), STALL, STALLED_ON, ledgerView(), withClaims.host(), passCtx("ce308e8a", rows));
  // The same pass on a host with no claim root, as every host was before the claim covered rebuilds.
  const without = world(t);
  const bareHost = without.host();
  delete bareHost.heldFollowUpClaimRoot;
  const bareRows: Row[] = [];
  const bare = await remedyStalledCriterion(subject(), STALL, STALLED_ON, ledgerView(), bareHost, passCtx("ce308e8a", bareRows));
  assert.deepEqual(claims(without.root), [], "a host with no claim root takes no claim");

  assert.deepEqual(withClaims.reserved, ["W1-T16166"], "one id is reserved");
  assert.equal(withClaims.landings.length, 1);
  const [file] = withClaims.landings[0]!;
  assert.equal(withClaims.landings[0]!.length, 1, "a rebuild lands one file");
  assert.equal(file!.relPath, "plan/tasks.d/W1-T16166-a-worktree-a-live-process-is-working-in-is-never-reaped.yaml");
  assert.equal(file!.newFile, true);
  assert.deepEqual(heldRebuildsOfTaskText(file!.content), [{ id: "W1-T16166", prUrl: PR_URL, headSha: HEAD }]);
  assert.deepEqual(withClaims.landings, without.landings, "the landed files are the same as with no claim");
  const comment = "Closed by the sweep (W1-T12709): no part of this pull request can merge without operator input. The held " +
    `rebuild task W1-T16166 carries the question and this pull request's findings. Its record waits to land in ${LANDING_PR}. ` +
    "Answer it in the inbox once it lands.";
  assert.deepEqual(withClaims.closed, [{ prUrl: PR_URL, comment }]);
  assert.deepEqual(without.closed, withClaims.closed);
  const reason = "no part of the pull request can merge without operator input, and the stall remedies were tried; " +
    "the pull request is closed and rebuilt as a held task";
  assert.deepEqual(remedyRows(rows), [{ run_id: "ce308e8a", task_id: TASK, step: PARKED_PR_REMEDY_STEP, pr_number: PR_NUMBER,
    head_sha: HEAD, cause: CAUSE, remedy: "close-and-rebuild", text: STALLED_ON, outcome: "taken", reason, held_task_id: "W1-T16166",
    criteria: [STALL], landing_pr_url: LANDING_PR, closed: true }]);
  assert.deepEqual(remedyRows(bareRows), remedyRows(rows));
  assert.deepEqual(out, bare);
});

test("W1-T16852 criterion 3: a split's claims behave as before, and a rebuild never shares a split's claim", async t => {
  const w = world(t);
  const claim = CLAIMS[0]!;
  const split: ParkedPrDecision = { remedy: "split-follow-up", reason: "one criterion needs operator input",
    inputCriteria: [{ claim, needsInput: true, ladderSpent: true }] };
  const rebuild: ParkedPrDecision = { remedy: "close-and-rebuild", reason: "no part of the pull request can merge without operator input",
    inputCriteria: [{ claim, needsInput: true, ladderSpent: true }] };
  const ctx = (runId: string, rows: Row[]): ParkedPrContext => ({ ...passCtx(runId, rows), cause: `review:${claim}`, text: "which reaper?" });

  // A split of this criterion held by a live daemon (the parent process) does not stand a rebuild of the pull request back.
  writeGeneration(splitClaimDir(w.root, TASK, claim), { parent: TASK, claim, holder: { pid: process.ppid, token: "another-daemon" }, pending: [] });
  const rebuildRows: Row[] = [];
  const filed = await takeParkedPrRemedy(subject(), rebuild, ledgerView(), w.host(), ctx("rebuild", rebuildRows));
  assert.equal(filed.heldTaskId, "W1-T16166", "the rebuild is not stood back by a split's claim");
  assert.deepEqual(w.reserved, ["W1-T16166"]);

  // A split of the same task and criterion at another pull request, while a rebuild's claim is live, files as before.
  const w2 = world(t);
  let entered!: () => void;
  const landingEntered = new Promise<void>(resolve => { entered = resolve; });
  void takeParkedPrRemedy(subject(), rebuild, ledgerView(), w2.host({ beforeStage: () => { entered(); return new Promise<void>(() => {}); } }),
    ctx("rebuild", []));
  await landingEntered;
  const splitRows: Row[] = [];
  const other = { ...subject(), prNumber: 21764, prUrl: "https://github.com/craigoley/remudero/pull/21764" };
  const splitOut = await takeParkedPrRemedy(other, split, [], w2.host(), ctx("split", splitRows));
  assert.equal(splitOut.heldTaskId, "W1-T16167", "the split reserves its own id beside the live rebuild claim");
  assert.equal(w2.landings.length, 2);
  assert.deepEqual(w2.landings[1]!.map(f => f.newFile === true), [true, false], "the split lands its held file and the parent's edit");
  const splitClaim = claims(w2.root).find(c => c.dir === splitClaimDir(w2.root, TASK, claim));
  assert.equal(splitClaim?.record.completed, "W1-T16167", "the split's claim is the task-and-criterion folder, completed with its id");
  // A second split of that criterion reuses the first through the queue, as before.
  const again = await takeParkedPrRemedy(other, split, [], w2.host(), ctx("split-again", []));
  assert.equal(again.heldTaskId, "W1-T16167");
  assert.deepEqual(w2.reserved, ["W1-T16166", "W1-T16167"]);
});
