/**
 * W1-T18747 — a claim whose run has ended does not block its task.
 * OBSERVED 2026-12-24: a run failed while its worktree was made, the drop of its claim failed on the same half-changed
 * checkout, and nothing said so. The daemon that made the claim lived on, so no arm could judge it, and two later runs
 * of the task were refused as "already claimed by another lane".
 */
import assert from "node:assert/strict";
import { hostname } from "node:os";
import { test, type TestContext } from "node:test";
import * as claimLib from "#src/lib/dispatch-claim.js";
import type { ClaimSilenceJudgeInputs, DispatchClaimListing, DispatchClaimReserverAsync } from "#src/lib/dispatch-claim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
type Log = (step: string, fields: Row) => void;
type Release = (taskId: string, r: DispatchClaimReserverAsync, anchor: string, log: Log, sleep: (ms: number) => Promise<void>) => Promise<void>;
type Judge = ClaimSilenceJudgeInputs & { hostProbe?: { hostname(): string; pidPresent(pid: number): boolean } };
// Namespace reads: this file loads on a base without the new export, so each test fails on its own assertion.
const release: Release = (...args) => (claimLib as unknown as { releaseHeldDispatchClaim: Release }).releaseHeldDispatchClaim(...args);
const { dispatchClaimRef, reclaimSilentDispatchClaim, sweepSilentDispatchClaims } = claimLib;

const HOST = "0123456789ab";
const MINTED = "2026-12-24T18:20:37.000Z";

/** Origin's claim refs, with every claim's message. `refuse` makes that many drops fail before one takes. */
class Origin {
  readonly refs = new Map<string, string>();
  readonly messages = new Map<string, string>();
  readonly drops: string[] = [];
  refuse = 0;
  listing: "ok" | "fails" = "ok";
  put(taskId: string, sha: string, message: string): void {
    this.refs.set(taskId, sha);
    this.messages.set(sha, message);
  }
  readonly reserver: DispatchClaimReserverAsync = {
    mintAnchor: () => "fresh-sha",
    attempt: (id, sha) => (this.refs.has(id) ? "taken" : (this.refs.set(id, sha), "created")),
    holder: (id) => this.refs.get(id),
    drop: (id, o) => {
      this.drops.push(`${id}:${o?.expect ?? "-"}`);
      if (this.refuse > 0) return (this.refuse--, false);
      return this.refs.get(id) === o?.expect && this.refs.delete(id);
    },
    anchorMessage: (id, sha) => this.messages.get(sha ?? this.refs.get(id) ?? ""),
    listHeld: () => this.held(),
  };
  held(): DispatchClaimListing {
    if (this.listing === "fails") return { ok: false, stderr: "fatal: unreachable" };
    return { ok: true, claims: [...this.refs].map(([taskId, holder]) => ({ taskId, holder })) };
  }
}

function recorder(): { rows: Array<Row & { step: string }>; log: Log; waits: number[]; sleep: (ms: number) => Promise<void> } {
  const rows: Array<Row & { step: string }> = [], waits: number[] = [];
  return { rows, waits, log: (step, fields) => void rows.push({ step, ...fields }), sleep: async (ms) => void waits.push(ms) };
}

const claimMessage = (pid: number, host = HOST): string => `rmd-dispatch claim ${pid}@${host} ${MINTED}`;
const mintRow = (taskId: string, actor = "daemon", host = HOST): Row =>
  ({ ts: "2026-12-24T18:20:37.736Z", step: "dispatch.claim", ref: dispatchClaimRef(taskId), outcome: "created", task_id: taskId, run_id: `${taskId}-1`, host, actor });

function judge(t: TestContext, log: Log, ledger: Row[], alive: readonly number[]): Judge {
  return {
    run: async () => ({ status: 0, stdout: "", stderr: "" }),
    stateDir: writeLedger(ledger, { scope: t }).dir,
    localHost: HOST,
    log,
    readRows: async () => [],
    hostProbe: { hostname: () => HOST, pidPresent: (pid) => alive.includes(pid) },
  };
}

test("W1-T18747 criterion 2: a claim that a finished run could not free is freed by the same daemon's next sweep, though its process still lives", async (t) => {
  const origin = new Origin(), { rows, waits, log, sleep } = recorder();
  origin.put("T-LEFT", "left-sha", claimMessage(process.pid, hostname()));
  origin.refuse = 4;
  await release("T-LEFT", origin.reserver, "left-sha", log, sleep);
  assert.equal(origin.refs.get("T-LEFT"), "left-sha", "control: every try of the run itself failed");
  assert.equal(waits.length, 3, "it waited between its tries");
  assert.deepEqual(rows.map((r) => [r.step, r.dropped, r.claim_after, r.tries]), [["dispatch.claim_released", false, "mine", 4]], "one row says that the claim still stands");

  const judged = await sweepSilentDispatchClaims(origin.reserver, origin.held(), judge(t, log, [], [process.pid]));
  assert.equal(origin.refs.has("T-LEFT"), false, "THE CLAIM: the next sweep freed it");
  assert.deepEqual(judged.map((j) => [j.verdict, j.dropped, j.anchor]), [["reclaim", true, undefined]]);
  assert.deepEqual([rows.at(-1)!.step, rows.at(-1)!.cause, rows.at(-1)!.surface], ["dispatch.claim_reclaimed", "claimant-gone", "tick-sweep"]);

  // The memory of it ends with it: a later claim of the same task belongs to whoever made it.
  origin.put("T-LEFT", "next-sha", claimMessage(process.pid, hostname()));
  await sweepSilentDispatchClaims(origin.reserver, origin.held(), judge(t, log, [], [process.pid]));
  assert.equal(origin.refs.get("T-LEFT"), "next-sha");
});

test("W1-T18747 criterion 3: a claim whose process no longer exists on this host is freed, though it was made after the host started", async (t) => {
  for (const actor of ["daemon", "run_child"]) {
    const origin = new Origin(), { rows, log } = recorder();
    origin.put("T-GONE", "gone-sha", claimMessage(203885));
    // A lane that meets the claim frees it and takes the task itself.
    const judged = await reclaimSilentDispatchClaim("T-GONE", origin.reserver, judge(t, log, [mintRow("T-GONE", actor)], [291887]));
    assert.equal(judged.anchor, "fresh-sha", `${actor}: ${judged.reason}`);
    assert.equal(origin.refs.get("T-GONE"), "fresh-sha", "THE CLAIM: the dead claim is gone and this lane holds the task");
    assert.deepEqual(origin.drops, ["T-GONE:gone-sha"], "the drop is pinned to the sha it judged");
    assert.match(String(rows[0]!.reason), /pid 203885 no longer exists/);
  }
});

test("W1-T18747 criterion 4: invariant: a claim whose holder may still be at work stays, on any doubt", async (t) => {
  const kept = async (why: string, message: string, ledger: Row[], alive: readonly number[]): Promise<void> => {
    const origin = new Origin(), { log } = recorder();
    origin.put("T-KEEP", "held-sha", message);
    await sweepSilentDispatchClaims(origin.reserver, origin.held(), judge(t, log, ledger, alive));
    assert.equal(origin.refs.get("T-KEEP"), "held-sha", `THE CLAIM: ${why}`);
    assert.deepEqual(origin.drops, [], why);
  };
  const row = mintRow("T-KEEP");
  await kept("its process lives", claimMessage(203885), [row], [203885]);
  await kept("another process that lives renewed it", `${claimMessage(203885)}\nrenewed 77@${HOST} 2026-12-24T18:30:37.000Z`, [row], [77]);
  await kept("another host renewed it", `${claimMessage(203885)}\nrenewed 77@ba9876543210 2026-12-24T18:30:37.000Z`, [row], []);
  await kept("another host made it, where this host cannot see a process", claimMessage(203885, "ba9876543210"), [mintRow("T-KEEP", "daemon", "ba9876543210")], []);
  await kept("a hand session made it", claimMessage(203885), [mintRow("T-KEEP", "operator_human")], []);
  await kept("no row says who made it", claimMessage(203885), [], []);
  await kept("its message is unreadable", "something else", [row], []);
});

test("W1-T18747: a release that did not take ends at once when the claim is gone or belongs to another run", async () => {
  // The push landed and its answer was lost: nothing is left to free.
  const landed = new Origin(), a = recorder();
  landed.refuse = 1;
  await release("T-LANDED", landed.reserver, "mine-sha", a.log, a.sleep);
  assert.deepEqual([a.rows[0]!.dropped, a.rows[0]!.claim_after, a.waits.length], [false, "absent", 0]);

  // Another run took the task since: its claim is never touched.
  const taken = new Origin(), b = recorder();
  taken.messages.set("mine-sha", claimMessage(1));
  taken.put("T-TAKEN", "their-sha", claimMessage(2));
  await release("T-TAKEN", taken.reserver, "mine-sha", b.log, b.sleep);
  assert.equal(taken.refs.get("T-TAKEN"), "their-sha");
  assert.deepEqual([b.rows[0]!.dropped, b.rows[0]!.claim_after, b.waits.length], [false, "another-claim", 0]);

  // A renewal landed though it was reported as failed: the newer sha is still this run's claim.
  const renewed = new Origin(), c = recorder();
  renewed.messages.set("mine-sha", claimMessage(1));
  renewed.put("T-RENEWED", "renewed-sha", `${claimMessage(1)}\nrenewed 1@${HOST} 2026-12-24T18:30:37.000Z`);
  await release("T-RENEWED", renewed.reserver, "mine-sha", c.log, c.sleep);
  assert.equal(renewed.refs.has("T-RENEWED"), false);
  assert.deepEqual(renewed.drops, ["T-RENEWED:mine-sha", "T-RENEWED:renewed-sha"]);
});

test("W1-T18747: a release that cannot see origin keeps trying, and one that throws is logged and never replaces the run's own result", async (t) => {
  const blind = new Origin(), a = recorder();
  blind.put("T-BLIND", "mine-sha", claimMessage(1));
  blind.refuse = 2;
  blind.listing = "fails";
  await release("T-BLIND", blind.reserver, "mine-sha", a.log, a.sleep);
  assert.deepEqual([a.rows[0]!.dropped, a.rows[0]!.tries], [true, 3]);

  // Nothing says whose claim stands now: not this run's to say, so it stops trying and leaves the ref alone.
  const unreadable = new Origin(), b = recorder();
  unreadable.put("T-ODD", "odd-sha", "something else");
  await release("T-ODD", unreadable.reserver, "mine-sha", b.log, b.sleep);
  assert.equal(unreadable.refs.get("T-ODD"), "odd-sha");
  assert.equal(b.rows[0]!.claim_after, "unreadable");

  // A reserver that cannot list claims is asked once.
  const plain = new Origin(), c = recorder();
  plain.put("T-PLAIN", "mine-sha", claimMessage(1));
  plain.refuse = 1;
  await release("T-PLAIN", { ...plain.reserver, listHeld: undefined }, "mine-sha", c.log, c.sleep);
  assert.deepEqual([c.rows[0]!.claim_after, c.waits.length], ["unlisted", 0]);

  const throwing = new Origin(), d = recorder();
  throwing.put("T-THROW", "mine-sha", claimMessage(1));
  await release("T-THROW", { ...throwing.reserver, drop: () => { throw new Error("refused"); } }, "mine-sha", d.log, d.sleep);
  assert.deepEqual(d.rows.map((r) => [r.step, r.error]), [["dispatch.claim_release_error", "refused"]]);
  await sweepSilentDispatchClaims(throwing.reserver, throwing.held(), judge(t, d.log, [], [1]));
  assert.equal(throwing.refs.has("T-THROW"), false, "the next sweep frees it");
});
