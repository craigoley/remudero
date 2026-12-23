/**
 * W1-T17752: a run that has just taken its dispatch claim yields to a fresh `run-<id>-<epochMs>` branch that no run of
 * this instance made. Before it, the claim step read only the claim ref, so a hand builder that can push branches but
 * not `refs/rmd-dispatch/*` was invisible to it. Driven against a REAL bare origin, the real claim reserver and real
 * ledger files (live file plus a gzip rotation).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import * as claimLib from "#src/lib/dispatch-claim.js";
import type { ClaimGitDepsAsync, DispatchClaimReserverAsync } from "#src/lib/dispatch-claim.js";
import { appendLedger } from "#src/lib/ledger.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

Object.assign(process.env, {
  GIT_AUTHOR_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
  GIT_AUTHOR_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
  GIT_COMMITTER_NAME: GIT_REPO_FIXTURE_IDENTITY.name,
  GIT_COMMITTER_EMAIL: GIT_REPO_FIXTURE_IDENTITY.email,
});

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, W = HOUR;
const ID = "W1-T14817";
const REF = claimLib.dispatchClaimRef(ID);
type Row = Record<string, unknown>;
interface YieldDeps {
  run: ClaimGitDepsAsync["run"];
  stateDir: string;
  clock: ReturnType<typeof fixedClock>;
  log: (step: string, fields: Row) => void;
  end: (reason: string) => string;
}
type Yield = (id: string, r: DispatchClaimReserverAsync, anchor: string, d: YieldDeps) => Promise<{ ended?: string; note?: string }>;
// Namespace read: this file loads on a base without the export, so each test fails on its own assertion.
const yieldTo: Yield = async (...args) => {
  const fn = (claimLib as unknown as { yieldToFreshHandBuild?: Yield }).yieldToFreshHandBuild;
  return fn === undefined ? {} : fn(...args);
};

const iso = (ms: number): string => new Date(ms).toISOString();

/** One settled fleet build as the ledger holds it: started, claimed, and given its verdict `durationMs` later. */
function build(runId: string, startMs: number, durationMs: number): Row[] {
  const base = { run_id: runId, task_id: runId.replace(/-\d{13}$/, ""), lane: "run-task", actor: "run_child", host: "9f1c2d3e4a5b" };
  return [
    { ...base, step: "run.start", type: "implement", repo: "remudero", ts: iso(startMs) },
    { ...base, step: "dispatch.claim", ref: claimLib.dispatchClaimRef(base.task_id), outcome: "created", proceed: true, ts: iso(startMs) },
    { ...base, step: "verdict", verdict: "merged", ts: iso(startMs + durationMs) },
  ];
}
const history = (nowMs: number, durationMs = W): Row[] => Array.from({ length: 12 }, (_, i) => {
  const at = nowMs - 5 * DAY + i * HOUR;
  return build(`W1-T${900 + i}-${at}`, at, durationMs);
}).flat();

interface WorldOpts { live?: Row[]; archived?: Row[]; nowMs: number }
function world(t: TestContext, o: WorldOpts) {
  const bare = gitRepo({ bare: true, kind: "hand-branch-origin" });
  const work = gitRepo({ kind: "hand-branch-work" });
  work.addRemote("origin", bare.dir);
  work.git("push", "--quiet", "origin", "main");
  const ledger = writeLedger(o.live ?? [], { scope: t, rotations: [{ at: iso(o.nowMs - 2 * DAY), rows: o.archived ?? history(o.nowMs), gz: true }] });
  t.after(() => { bare.cleanup(); work.cleanup(); });
  const run = claimLib.gitClaimRunnerAsync(work.dir);
  const reserver = claimLib.gitDispatchClaimReserverAsync({ run });
  const events: Array<{ step: string; fields: Row }> = [];
  return {
    ledger, run, reserver, events,
    /** Push `run-<ID>-<epochMs>` whose newest commit was made at `commitMs`. */
    branch(epochMs: number, commitMs: number): string {
      const name = `run-${ID}-${epochMs}`;
      const sha = execFileSync("git", ["-C", work.dir, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "wip"], {
        encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: `@${Math.floor(commitMs / 1000)} +0000` },
      }).trim();
      work.git("push", "--quiet", "--force", "origin", `${sha}:refs/heads/${name}`);
      return name;
    },
    /** One dispatch up to the step under test: take the claim, then ask whether a hand build holds the task. */
    async dispatch(nowMs: number, over: Partial<YieldDeps> = {}, r: DispatchClaimReserverAsync = reserver) {
      events.length = 0;
      const anchor = await reserver.mintAnchor();
      assert.equal(await reserver.attempt(ID, anchor), "created", "this run takes the claim first");
      const out = await yieldTo(ID, r, anchor, {
        run, stateDir: ledger.dir, clock: fixedClock(nowMs),
        log: (step, fields) => void events.push({ step, fields }),
        end: (reason) => (events.push({ step: "verdict", fields: { verdict: "blocked_inflight", reason } }), "blocked_inflight"),
        ...over,
      });
      const held = bare.git("for-each-ref", "--format=%(objectname)", REF) !== "";
      if (held) await reserver.drop(ID, { expect: anchor });
      return { ...out, claimHeld: held, steps: events.map((e) => e.step), row: events.find((e) => e.step === "dispatch.claim")?.fields };
    },
  };
}

test("W1-T17752 criterion 1: a fresh hand-build branch defers the dispatch and is named in its row", async (t) => {
  const nowMs = Date.now();
  const w = world(t, { nowMs });
  const name = w.branch(nowMs - 3 * DAY, nowMs - 30 * MIN); // an old name, still being committed to
  const lastMs = Math.floor((nowMs - 30 * MIN) / 1000) * 1000;
  const held = await w.dispatch(nowMs);
  assert.equal(held.ended, "blocked_inflight", "THE CLAIM: the dispatch ends before any spend");
  assert.equal(held.claimHeld, false, "the claim this run took is gone from origin");
  assert.deepEqual(held.steps, ["dispatch.claim", "verdict", "dispatch.claim_released"], "one claim row, and the verdict lands before the drop");
  const { reason, ...row } = held.row!;
  assert.deepEqual(row, {
    ref: REF, outcome: "hand_build_branch", proceed: false, branch: name, last_sign_of_life: iso(lastMs),
    age_ms: nowMs - lastMs, hold_ends_at: iso(lastMs + 2 * W), window_ms: W, samples: 12,
  });
  assert.ok(String(reason).includes(name) && String(reason).includes(iso(lastMs + 2 * W)), String(reason));

  // A branch cut a moment ago at an old base commit is as fresh: the epoch in its name is a sign of life too.
  const cut = world(t, { nowMs });
  const fresh = cut.branch(nowMs - 5 * MIN, nowMs - 3 * DAY);
  const byName = await cut.dispatch(nowMs);
  assert.equal(byName.row?.branch, fresh);
  assert.equal(byName.row?.last_sign_of_life, iso(nowMs - 5 * MIN));

  // The fleet's own newer leftover beside it neither hides it nor is blamed for the hold.
  const own = cut.branch(nowMs - 2 * MIN, nowMs - MIN);
  appendLedger(cut.ledger.path, { run_id: own.slice(4), task_id: ID, step: "run.start", lane: "run-task" }, { clock: fixedClock(nowMs - 2 * MIN) });
  assert.equal((await cut.dispatch(nowMs)).row?.branch, fresh);

  // A drop that throws is ledgered; the run still ends with its verdict.
  const throwing = { ...cut.reserver, drop: async (): Promise<boolean> => { throw new Error("push refused"); } };
  const kept = await cut.dispatch(nowMs, {}, throwing);
  assert.equal(kept.ended, "blocked_inflight");
  assert.deepEqual(kept.steps, ["dispatch.claim", "verdict", "dispatch.claim_release_error"]);
});

test("W1-T17752 criterion 2: a hand-build branch silent past twice the measured window defers nothing", async (t) => {
  const nowMs = Math.floor(Date.now() / 1000) * 1000;
  const w = world(t, { nowMs });
  w.branch(nowMs - DAY, nowMs - 2 * W + MIN);
  assert.equal((await w.dispatch(nowMs)).ended, "blocked_inflight", "control: a minute short of 2W it still holds");
  const later = await w.dispatch(nowMs + MIN);
  assert.equal(later.ended, undefined, "THE CLAIM: at 2W the branch no longer holds the task");
  assert.equal(later.claimHeld, true, "and the run keeps the claim it took");
  assert.deepEqual(later.steps, []);
  assert.match(later.note!, /has been silent for 7200000ms, 2W or more/);

  // Builds shorter than two renewal intervals: W is raised to that floor, as the claim-silence judge raises it.
  const quick = world(t, { nowMs, archived: history(nowMs, MIN) });
  quick.branch(nowMs - DAY, nowMs - 2 * claimLib.CLAIM_SILENCE_FLOOR_MS + MIN);
  assert.equal((await quick.dispatch(nowMs)).row?.window_ms, claimLib.CLAIM_SILENCE_FLOOR_MS);
  assert.equal((await quick.dispatch(nowMs + MIN)).ended, undefined);

  // Nothing can be fresh past twice the value window, so such a branch is cleared with no ledger at all.
  const ancient = world(t, { nowMs });
  ancient.branch(nowMs - 60 * DAY, nowMs - 60 * DAY);
  assert.match((await ancient.dispatch(nowMs, { stateDir: join(ancient.ledger.dir, "absent") })).note!, /no run branch was active recently/);
});

test("W1-T17752 criterion 3: an own run branch or an unreadable input dispatches as today", async (t) => {
  const nowMs = Date.now();
  const proceeds = async (w: ReturnType<typeof world>, note: RegExp | undefined, over: Partial<YieldDeps> = {}, at = nowMs): Promise<void> => {
    const out = await w.dispatch(at, over);
    assert.equal(out.ended, undefined, `THE CLAIM: nothing defers (${String(note)})`);
    assert.equal(out.claimHeld, true, "the run keeps its claim");
    assert.deepEqual(out.steps, [], "and logs nothing of its own");
    if (note === undefined) assert.equal(out.note, undefined);
    else assert.match(out.note ?? "", note);
  };

  // A stopped fleet build left its branch: its rows are in the live file, or already rotated away.
  const epoch = nowMs - 20 * MIN;
  const live = world(t, { nowMs });
  const own = live.branch(epoch, nowMs - 10 * MIN);
  assert.equal((await live.dispatch(nowMs)).ended, "blocked_inflight", "control: with no row naming it, the same branch holds");
  appendLedger(live.ledger.path, { run_id: own.slice(4), task_id: ID, step: "run.start", lane: "run-task" }, { clock: fixedClock(epoch) });
  await proceeds(live, /this instance's own/);
  const archivedEpoch = nowMs - 3 * DAY;
  const archived = world(t, { nowMs, archived: [...history(nowMs), ...build(`${ID}-${archivedEpoch}`, archivedEpoch, HOUR)] });
  archived.branch(archivedEpoch, nowMs - 10 * MIN);
  await proceeds(archived, /this instance's own/);

  // No branch at all, and one whose name carries no run epoch.
  const none = world(t, { nowMs });
  await proceeds(none, undefined);
  none.branch(7, nowMs - MIN);
  await proceeds(none, /no run branch was active recently/);

  // Unreadable or silent inputs, each on a branch that holds when they are read.
  const w = world(t, { nowMs });
  w.branch(epoch, nowMs - 10 * MIN);
  assert.equal((await w.dispatch(nowMs)).ended, "blocked_inflight", "control: every input readable");
  await proceeds(w, /run branches unreadable: fatal: no route/, { run: async () => ({ status: 128, stdout: "", stderr: "fatal: no route" }) });
  await proceeds(w, /ledger unreadable/, { stateDir: join(w.ledger.dir, "absent") });
  writeFileSync(join(w.ledger.dir, `ledger.${iso(nowMs - MIN).replace(/[:.]/g, "-")}.ndjson.gz`), "not gzip");
  await proceeds(w, /ledger unreadable/);

  const unmeasured = world(t, { nowMs, archived: history(nowMs).filter((r) => r.step !== "verdict") });
  unmeasured.branch(epoch, nowMs - 10 * MIN);
  await proceeds(unmeasured, /no measured claim-to-verdict window/);

  // A ledger that starts after the branch was made cannot say whose it is.
  const young = world(t, { nowMs });
  young.branch(nowMs - 10 * DAY, nowMs - 10 * MIN);
  await proceeds(young, /ledger starts after/);

  // A clock ahead of ours is no sign of life: neither a future name nor a future commit can hold the task.
  const ahead = world(t, { nowMs });
  ahead.branch(nowMs + 30 * DAY, nowMs - 3 * DAY);
  await proceeds(ahead, /2W or more/);
  const future = world(t, { nowMs });
  future.branch(nowMs - 3 * DAY, nowMs + 30 * DAY);
  await proceeds(future, /2W or more/);
});
