/**
 * test/ops-alert-reconcile.test.ts — impl-EV.
 *
 * THE CHAIN THIS CLOSES. `rmd ops` captured a feedback entry per open alert and NOTHING ever
 * closed one when the alert was dismissed or fixed on GitHub. Those entries sat at `status: new`
 * forever, aged into being the OLDEST such entry, and auto-triage — which selects exactly that —
 * bought a task for them. On 2026-08-02 it spent $1.48 filing W1-T286 against alerts #60/#61,
 * dismissed as false positives eleven days earlier; implementing that non-issue then raised a
 * real high-severity alert on the helper it added.
 *
 * Every test below drives the REAL `pollAlerts` / `staleAlertFeedbackIds`, never a hand-built
 * fixture that already carries the state being asserted.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parse as parseYaml } from "yaml";

import { captureFeedback, feedbackDir, listFeedback, stageFeedbackCapture } from "#src/lib/feedback.js";
import { queuedFeedbackDir, queuedFeedbackLandings } from "#src/lib/feedback-landing.js";
import { belowFloorRetirementReason, mergeFeedbackRecord, recaptureReason } from "#src/lib/feedback-record-merge.js";
import { DECISION_RELEVANT_LEDGER_STEPS } from "#src/lib/ledger.js";
import {
  alertFeedbackId,
  pollAlerts,
  priorReconciledAlertFeedbackIds,
  staleAlertFeedbackIds,
  type OpsPollDeps,
  type RawAlert,
} from "#src/lib/ops.js";
import { readLedgerLines } from "#src/lib/status.js";

const SANDBOX = mkdtempSync(join(tmpdir(), "rmd-ev-reconcile-"));
after(() => rmSync(SANDBOX, { recursive: true, force: true }));

const OWNER = "craigoley";
const REPO = "remudero";
let seq = 0;

function newRoot(): string {
  const root = join(SANDBOX, `root-${seq++}`);
  mkdirSync(join(root, "plan", "feedback"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  return root;
}

function alert(id: number, state: "open" | "dismissed" | "fixed" = "open"): RawAlert {
  return {
    source: "code-scanning",
    id: String(id),
    severity: "high",
    summary: `Potential file system race condition (#${id})`,
    url: `https://github.com/${OWNER}/${REPO}/security/code-scanning/${id}`,
    state,
    createdAt: "2026-07-21T17:40:35Z",
  } as unknown as RawAlert;
}

/** Capture an entry the way `rmd ops` really does — never a hand-written yaml. */
function captureAlertEntry(root: string, a: RawAlert): string {
  const id = alertFeedbackId(OWNER, REPO, a);
  captureFeedback(root, {
    id,
    raw: `${OWNER}/${REPO} code-scanning alert #${a.id}`,
    origin: `alert#code-scanning-${a.id}`,
    land: { git: () => "", gh: () => "" } as never, // bridge stubbed: no network, no bot branch
  });
  return id;
}

function statusOf(root: string, id: string): string {
  return /^status:\s*(\S+)\s*$/m.exec(readFileSync(join(feedbackDir(root), `${id}.yaml`), "utf8"))?.[1] ?? "?";
}

/** A `pollAlerts` deps bag with every network edge stubbed and the bridge recorded. */
function deps(root: string, open: RawAlert[], ledger: Array<Record<string, unknown>>, landed: string[]) {
  return {
    alerts: {
      codeScanning: () => open,
      dependabot: () => [],
      secretScanning: () => [],
    },
    issues: { create: () => "https://github.com/x/y/issues/1" },
    ledgerPath: join(root, "state", "ledger.ndjson"),
    runId: "OPS-TEST",
    root,
    readLedger: () => ledger,
    now: () => Date.parse("2026-08-02T00:00:00Z"),
    // The landing bridge, recorded rather than executed: asserts we went THROUGH it.
    land: { git: (args: string[]) => (landed.push(args.join(" ")), ""), gh: () => "" } as never,
  } as never;
}

describe("ops alert reconciliation", () => {
  it("an entry whose alert is DISMISSED is reconciled to rejected", async () => {
    const root = newRoot();
    const dismissed = captureAlertEntry(root, alert(60));
    assert.equal(statusOf(root, dismissed), "new", "fixture must start as a live triage candidate");

    // The poll observes NO open alerts — #60 was dismissed on GitHub since capture.
    const result = (await pollAlerts(OWNER, REPO, deps(root, [], [], []))) as { reconciled?: string[] };

    assert.deepEqual(result.reconciled, [dismissed], "the stale entry must be reconciled");
  });

  it("an entry whose alert is STILL OPEN is left alone — the false-positive lock", async () => {
    const root = newRoot();
    const stillOpen = captureAlertEntry(root, alert(11));
    const dismissed = captureAlertEntry(root, alert(60));

    const result = (await pollAlerts(OWNER, REPO, deps(root, [alert(11)], [], []))) as { reconciled?: string[] };

    assert.deepEqual(result.reconciled, [dismissed], "only the closed alert's entry may be touched");
    assert.equal(statusOf(root, stillOpen), "new", "an open alert's entry must remain a candidate");
  });

  it("a human's decision is never overridden — only status:new is reconciled", () => {
    const root = newRoot();
    const id = captureAlertEntry(root, alert(61));
    // Stand in for the operator (or triage) having already moved it on.
    const p = join(feedbackDir(root), `${id}.yaml`);
    writeFileSync(p, readFileSync(p, "utf8").replace(/^status: new$/m, "status: proposed"));

    assert.deepEqual(staleAlertFeedbackIds(root, OWNER, REPO, []), [], "a non-new entry is out of scope");
  });

  it("non-alert entries are never touched", () => {
    const root = newRoot();
    captureFeedback(root, { raw: "a human typed this", origin: "cli", land: { git: () => "", gh: () => "" } as never });
    assert.deepEqual(staleAlertFeedbackIds(root, OWNER, REPO, []), [], "only fb-alert- ids are in scope");
    assert.equal(listFeedback(root, {}).length, 1);
  });

  it("an unreadable entry is skipped, never a reason to refuse the whole poll", () => {
    const root = newRoot();
    const good = captureAlertEntry(root, alert(60));
    // A DIRECTORY named like an entry: readFileSync raises EISDIR on it.
    mkdirSync(join(feedbackDir(root), "fb-alert-craigoley-remudero-code-scanning-999.yaml"));

    const stale = staleAlertFeedbackIds(root, OWNER, REPO, []);

    assert.deepEqual(stale, [good], "the readable stale entry is still found; the unreadable one is skipped");
  });

  // ── TRAP 1: stability and re-capture ────────────────────────────────────────

  it("repeated polls with unchanged input do NOT thrash — the second poll reconciles nothing", async () => {
    const root = newRoot();
    const id = captureAlertEntry(root, alert(60));
    const ledger: Array<Record<string, unknown>> = [];
    const landed: string[] = [];

    const first = (await pollAlerts(OWNER, REPO, deps(root, [], ledger, landed))) as { reconciled?: string[] };
    assert.deepEqual(first.reconciled, [id], "first poll closes it");

    // The ledger is the dedup — feed the first poll's own line back, exactly as a real re-poll would.
    const written = readFileSync(join(root, "state", "ledger.ndjson"), "utf8")
      .split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(priorReconciledAlertFeedbackIds(written).has(id), "the poll must ledger its own dedup key");

    const second = (await pollAlerts(OWNER, REPO, deps(root, [], written, landed))) as { reconciled?: string[] };
    assert.deepEqual(second.reconciled, [], "a second poll with unchanged input must be a no-op");
  });

  it("a REOPENED alert stops being stale and its entry is not re-captured (same id)", async () => {
    const root = newRoot();
    const id = captureAlertEntry(root, alert(60));
    const before = readdirSync(feedbackDir(root)).filter((n) => n.endsWith(".yaml")).length;

    // Reopened on GitHub: same alert NUMBER, so the same feedback id returns to the open set.
    assert.deepEqual(staleAlertFeedbackIds(root, OWNER, REPO, [alert(60)]), [], "a reopened alert is not stale");

    const result = (await pollAlerts(OWNER, REPO, deps(root, [alert(60)], [], []))) as { feedbackCreated?: unknown[] };
    assert.deepEqual(result.feedbackCreated, [], "the existsSync dedup must not double-create");
    assert.equal(readdirSync(feedbackDir(root)).filter((n) => n.endsWith(".yaml")).length, before);
    assert.ok(id.endsWith("-60"), "identity is the alert NUMBER");
  });

  it("a REGRESSED finding arrives as a NEW number and is captured fresh", async () => {
    const root = newRoot();
    captureAlertEntry(root, alert(60));
    // CodeQL re-raises the same rule at a new location: a new alert number, hence a new id.
    const result = (await pollAlerts(OWNER, REPO, deps(root, [alert(84)], [], []))) as {
      feedbackCreated?: Array<{ id: string }>;
    };
    assert.equal(result.feedbackCreated?.length, 1, "a new alert number must still be captured");
    assert.equal(result.feedbackCreated?.[0].id, alertFeedbackId(OWNER, REPO, alert(84)));
  });

  // ── THE BRIDGE ──────────────────────────────────────────────────────────────

  it("the reconcile goes THROUGH the landing bridge — the working tree is untouched", async () => {
    const root = newRoot();
    const id = captureAlertEntry(root, alert(60));
    const landed: string[] = [];

    await pollAlerts(OWNER, REPO, deps(root, [], [], landed));

    assert.equal(statusOf(root, id), "new", "the LOCAL entry must be untouched — the bridge lands it, not a raw write");
    assert.ok(landed.length > 0, "the bridge must actually have been driven");
  });
});

// ── THE CAPTURE FLOOR (W1-T16429) ─────────────────────────────────────────────

/** A root whose policy is the shipped floor, with its own landing queue. */
function flooredRoot(): { root: string; stateRoot: string } {
  const root = newRoot();
  writeFileSync(join(root, "plan", "alert-policy.yaml"), "feedback_capture_severities: [critical, high, unknown]\n");
  return { root, stateRoot: join(root, "queue") };
}

function graded(id: number, severity: string): RawAlert {
  return { ...alert(id), severity } as RawAlert;
}

/** One poll that stages through the landing queue and reads back every ledger row written so far. */
function poll(f: { root: string; stateRoot: string }, open: RawAlert[]) {
  const bag = deps(f.root, open, [], []) as unknown as OpsPollDeps;
  return pollAlerts(OWNER, REPO, { ...bag, readLedger: readLedgerLines, landingStateRoot: f.stateRoot });
}

function rowsFor(root: string, step: string, id: string): Array<Record<string, unknown>> {
  return readLedgerLines(join(root, "state", "ledger.ndjson")).filter((row) => row.step === step && row.feedback_id === id);
}

function recordText(dir: string, id: string): string {
  return readFileSync(join(dir, `${id}.yaml`), "utf8");
}

function queuedRecord(f: { stateRoot: string }, id: string): { status?: string; settled_reason?: string } {
  return parseYaml(recordText(queuedFeedbackDir(f.stateRoot), id)) as { status?: string; settled_reason?: string };
}

/** Stand in for a human (or a landing) that moved the checkout's record. */
function moveRecordStatus(root: string, id: string, status: string): string {
  const path = join(feedbackDir(root), `${id}.yaml`);
  writeFileSync(path, readFileSync(path, "utf8").replace(/^status: \S+$/m, `status: ${status}`));
  return readFileSync(path, "utf8");
}

/** The queued record merged and self-sync pulled it: the checkout reads it and the queue lets it go. */
function land(f: { root: string; stateRoot: string }, id: string): void {
  writeFileSync(join(feedbackDir(f.root), `${id}.yaml`), recordText(queuedFeedbackDir(f.stateRoot), id));
  rmSync(join(queuedFeedbackDir(f.stateRoot), `${id}.yaml`));
}

describe("ops alert reconciliation below the capture floor", () => {
  it("a below-floor alert entry is retired once through the landing bridge", async () => {
    const f = flooredRoot();
    const id = captureAlertEntry(f.root, alert(70));
    const before = recordText(feedbackDir(f.root), id);

    const first = await poll(f, [graded(70, "medium")]);
    assert.deepEqual(first.reconciled, [id]);
    assert.equal(queuedRecord(f, id).status, "rejected");
    assert.equal(queuedRecord(f, id).settled_reason, "below the capture floor (retirement #1)");
    assert.equal(recordText(feedbackDir(f.root), id), before, "no working-tree write");
    assert.deepEqual(rowsFor(f.root, "ops.feedback_reconciled", id).map((r) => r.reason), ["below the capture floor (retirement #1)"]);

    const second = await poll(f, [graded(70, "medium")]);
    assert.deepEqual(second.reconciled, [], "a second poll retires nothing");
    assert.equal(rowsFor(f.root, "ops.feedback_reconciled", id).length, 1);
  });

  it("an in-floor open alert entry is kept while its below-floor sibling retires", async () => {
    const f = flooredRoot();
    const kept = captureAlertEntry(f.root, alert(71));
    const unknown = captureAlertEntry(f.root, alert(72));
    const low = captureAlertEntry(f.root, alert(73));

    const result = await poll(f, [graded(71, "high"), graded(72, "unknown"), graded(73, "low")]);

    assert.deepEqual(result.reconciled, [low]);
    assert.deepEqual(queuedFeedbackLandings(f.stateRoot), [`plan/feedback/${low}.yaml`]);
    for (const id of [kept, unknown]) assert.equal(statusOf(f.root, id), "new");
  });

  it("a below-floor entry is captured again once its alert rises into the floor", async () => {
    const f = flooredRoot();
    const id = captureAlertEntry(f.root, alert(74));
    await poll(f, [graded(74, "medium")]);

    const risen = await poll(f, [graded(74, "critical")]);
    assert.deepEqual(risen.feedbackCreated, [], "the same entry returns, never a second one");
    assert.equal(queuedRecord(f, id).status, "new");
    const queued = recordText(queuedFeedbackDir(f.stateRoot), id);
    assert.equal(mergeFeedbackRecord(recordText(feedbackDir(f.root), id), queued).kind, "take-local", "the bridge can land it");

    await poll(f, [graded(74, "critical")]);
    assert.equal(rowsFor(f.root, "ops.feedback_recaptured", id).length, 1, "exactly once");
    assert.equal(recordText(queuedFeedbackDir(f.stateRoot), id), queued);
    assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has("ops.feedback_recaptured"), "rotation must keep it");

    const fallen = await poll(f, [graded(74, "low")]);
    assert.deepEqual(fallen.reconciled, [id], "a recaptured entry can be retired again");
    assert.equal(queuedRecord(f, id).settled_reason, belowFloorRetirementReason(2));
  });

  it("a capture that exists only in the landing queue is retired and captured again", async () => {
    const f = flooredRoot();
    const id = alertFeedbackId(OWNER, REPO, alert(82));
    stageFeedbackCapture(f.root, f.stateRoot, { id, raw: "queued alert #82", origin: "alert#code-scanning-82" });
    assert.ok(!existsSync(join(feedbackDir(f.root), `${id}.yaml`)), "fixture: the checkout holds no copy");

    assert.deepEqual((await poll(f, [graded(82, "low")])).reconciled, [id]);
    await poll(f, [graded(82, "high")]);

    assert.equal(queuedRecord(f, id).status, "new");
    assert.equal(rowsFor(f.root, "ops.feedback_recaptured", id).length, 1);
  });

  it("a human-decided below-floor entry is left exactly where it was", async () => {
    const f = flooredRoot();
    const decided = captureAlertEntry(f.root, alert(75));
    const decidedBytes = moveRecordStatus(f.root, decided, "proposed");
    const answered = captureAlertEntry(f.root, alert(76)); // the decision still waits in the queue
    mkdirSync(queuedFeedbackDir(f.stateRoot), { recursive: true });
    const waiting = recordText(feedbackDir(f.root), answered).replace(/^status: new$/m, "status: accepted");
    writeFileSync(join(queuedFeedbackDir(f.stateRoot), `${answered}.yaml`), waiting);
    const sibling = captureAlertEntry(f.root, alert(77));

    const open = [graded(75, "low"), graded(76, "low"), graded(77, "low")];
    assert.deepEqual((await poll(f, open)).reconciled, [sibling]);
    await poll(f, open.map((a) => ({ ...a, severity: "critical" }) as RawAlert));

    assert.equal(recordText(feedbackDir(f.root), decided), decidedBytes);
    assert.ok(!queuedFeedbackLandings(f.stateRoot).includes(`plan/feedback/${decided}.yaml`));
    assert.equal(recordText(queuedFeedbackDir(f.stateRoot), answered), waiting);
  });

  it("W1-T19951 criterion 5: a human rejection is never recaptured or successored", async () => {
    const f = flooredRoot();
    const id = captureAlertEntry(f.root, alert(78));
    await poll(f, [graded(78, "low")]);
    rmSync(queuedFeedbackDir(f.stateRoot), { recursive: true }); // landed, then a human rejected it on their own terms
    const bytes = moveRecordStatus(f.root, id, "rejected");

    assert.deepEqual((await poll(f, [graded(78, "critical")])).feedbackCreated, []);

    assert.deepEqual(rowsFor(f.root, "ops.feedback_recaptured", id), []);
    assert.deepEqual(queuedFeedbackLandings(f.stateRoot), []);
    assert.equal(recordText(feedbackDir(f.root), id), bytes);
  });

  it("W1-T19951 criterion 1: a landed numbered retirement is recaptured in place with no successor filed", async () => {
    const f = flooredRoot();
    const id = captureAlertEntry(f.root, alert(79));
    await poll(f, [graded(79, "low")]);
    assert.equal(queuedRecord(f, id).settled_reason, belowFloorRetirementReason(1));
    land(f, id);
    const landed = recordText(feedbackDir(f.root), id);

    const risen = await poll(f, [graded(79, "critical")]);
    assert.deepEqual(risen.feedbackCreated, []);
    assert.equal(queuedRecord(f, id).status, "new");
    assert.equal(queuedRecord(f, id).settled_reason, recaptureReason(1));
    assert.deepEqual(queuedFeedbackLandings(f.stateRoot), [`plan/feedback/${id}.yaml`]);
    assert.equal(recordText(feedbackDir(f.root), id), landed);
    assert.equal(mergeFeedbackRecord(landed, recordText(queuedFeedbackDir(f.stateRoot), id)).kind, "take-local");
  });

  it("W1-T19951 criterion 2: the second retirement of a recaptured entry is numbered #2 under the same id", async () => {
    const f = flooredRoot();
    const id = captureAlertEntry(f.root, alert(84));
    await poll(f, [graded(84, "low")]);
    land(f, id);
    await poll(f, [graded(84, "high")]);
    land(f, id);

    assert.deepEqual((await poll(f, [graded(84, "low")])).reconciled, [id]);
    assert.equal(queuedRecord(f, id).status, "rejected");
    assert.equal(queuedRecord(f, id).settled_reason, belowFloorRetirementReason(2));
    assert.deepEqual(rowsFor(f.root, "ops.feedback_reconciled", id).map((r) => r.reason), [
      belowFloorRetirementReason(1), belowFloorRetirementReason(2),
    ]);
    land(f, id);
    assert.deepEqual((await poll(f, [graded(84, "high")])).feedbackCreated, []);
    assert.equal(queuedRecord(f, id).settled_reason, recaptureReason(2));
    assert.deepEqual(queuedFeedbackLandings(f.stateRoot), [`plan/feedback/${id}.yaml`]);
  });

  it("W1-T19951 criterion 3: the in-place recapture row names the entry and carries no successor", async () => {
    const f = flooredRoot();
    const id = captureAlertEntry(f.root, alert(85));
    await poll(f, [graded(85, "low")]);
    land(f, id);
    await poll(f, [graded(85, "high")]);

    const rows = rowsFor(f.root, "ops.feedback_recaptured", id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].feedback_id, id);
    assert.equal(rows[0].reason, recaptureReason(1));
    assert.ok(!Object.hasOwn(rows[0], "successor_id"));
  });

  it("W1-T19951 criterion 4: an unnumbered legacy retirement keeps its -risen successor entry", async () => {
    const f = flooredRoot();
    const id = captureAlertEntry(f.root, alert(86));
    await poll(f, [graded(86, "low")]);
    const path = join(queuedFeedbackDir(f.stateRoot), `${id}.yaml`);
    writeFileSync(path, readFileSync(path, "utf8").replace(belowFloorRetirementReason(1), "below the capture floor"));
    land(f, id);
    const landed = recordText(feedbackDir(f.root), id);
    const successor = `${id}-risen-1`;

    const risen = await poll(f, [graded(86, "critical")]);
    assert.deepEqual(risen.feedbackCreated.map((e) => e.id), [successor]);
    assert.equal(queuedRecord(f, successor).status, "new");
    assert.deepEqual(queuedFeedbackLandings(f.stateRoot), [`plan/feedback/${successor}.yaml`]);
    assert.equal(recordText(feedbackDir(f.root), id), landed);
    assert.deepEqual(rowsFor(f.root, "ops.feedback_recaptured", id).map((r) => r.successor_id), [successor]);
    assert.deepEqual((await poll(f, [graded(86, "critical")])).feedbackCreated, []);
    assert.deepEqual((await poll(f, [graded(86, "low")])).reconciled, [successor]);
    land(f, successor);
    assert.deepEqual((await poll(f, [graded(86, "high")])).feedbackCreated, []);
    assert.equal(queuedRecord(f, successor).settled_reason, recaptureReason(1));
  });

  it("W1-T19951 criterion 6: a rise is recaptured once across repeated polls", async () => {
    const f = flooredRoot();
    const id = captureAlertEntry(f.root, alert(87));
    await poll(f, [graded(87, "low")]);
    land(f, id);
    await poll(f, [graded(87, "high")]);
    const queued = recordText(queuedFeedbackDir(f.stateRoot), id);

    for (let n = 0; n < 3; n++) {
      const again = await poll(f, [graded(87, "high")]);
      assert.deepEqual([again.feedbackCreated, again.reconciled], [[], []]);
      assert.equal(recordText(queuedFeedbackDir(f.stateRoot), id), queued);
    }
    assert.equal(queuedRecord(f, id).settled_reason, recaptureReason(1));
    assert.equal(rowsFor(f.root, "ops.feedback_recaptured", id).length, 1, "exactly once while queued");
    land(f, id);
    await poll(f, [graded(87, "high")]);
    assert.equal(rowsFor(f.root, "ops.feedback_recaptured", id).length, 1, "exactly once after landing");
  });

  it("a landed recapture waiting for checkout sync is not repeated by inline polls", async () => {
    const f = flooredRoot();
    const id = captureAlertEntry(f.root, alert(88));
    await poll(f, [graded(88, "low")]);
    land(f, id);
    const landed = recordText(feedbackDir(f.root), id);
    const inline = deps(f.root, [graded(88, "high")], [], []) as unknown as OpsPollDeps;

    for (let n = 0; n < 3; n++) {
      const result = await pollAlerts(OWNER, REPO, { ...inline, readLedger: readLedgerLines });
      assert.deepEqual(result.feedbackCreated, []);
    }
    assert.equal(recordText(feedbackDir(f.root), id), landed);
    assert.equal(rowsFor(f.root, "ops.feedback_recaptured", id).length, 1);
    assert.equal(rowsFor(f.root, "ops.feedback_recaptured", id)[0].reason, recaptureReason(1));
  });

  it("a move back to new that the landed retirement overtook is replaced by a successor", async () => {
    const f = flooredRoot();
    const id = captureAlertEntry(f.root, alert(83));
    await poll(f, [graded(83, "low")]);
    const path = join(queuedFeedbackDir(f.stateRoot), `${id}.yaml`);
    writeFileSync(path, readFileSync(path, "utf8").replace(belowFloorRetirementReason(1), "below the capture floor"));
    const retired = recordText(queuedFeedbackDir(f.stateRoot), id);
    await poll(f, [graded(83, "critical")]); // moved back in the queue, then the open retirement PR merged
    writeFileSync(join(feedbackDir(f.root), `${id}.yaml`), retired);

    await poll(f, [graded(83, "critical")]);

    assert.deepEqual(queuedFeedbackLandings(f.stateRoot), [`plan/feedback/${id}-risen-1.yaml`], "the stuck move is dropped");
    assert.deepEqual((await poll(f, [graded(83, "critical")])).feedbackCreated, []);
  });

  it("an unreadable landing queue or record retires nothing and never fails the poll", () => {
    const f = flooredRoot();
    captureAlertEntry(f.root, alert(80));
    const floor = new Set(["critical", "high"] as const);
    mkdirSync(queuedFeedbackDir(f.stateRoot), { recursive: true });
    writeFileSync(join(queuedFeedbackDir(f.stateRoot), "fb-broken.yaml"), "status: [\n");
    assert.deepEqual(staleAlertFeedbackIds(f.root, OWNER, REPO, [graded(80, "low")], new Set(), floor, f.stateRoot), []);

    mkdirSync(join(feedbackDir(f.root), `${alertFeedbackId(OWNER, REPO, alert(81))}.yaml`));
    assert.deepEqual(staleAlertFeedbackIds(f.root, OWNER, REPO, [alert(80), graded(81, "low")], new Set(), floor), []);
  });
});
