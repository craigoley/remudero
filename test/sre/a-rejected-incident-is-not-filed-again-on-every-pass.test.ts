/**
 * W1-T14032 — a fingerprint whose feedback entry was rejected is passed over by the SRE lane's filing, not filed again
 * on every pass.
 *
 * Measured 2026-12-13 on the core host: over seven days of the ledger union, 8,126 `sre_lane.filed` rows carried
 * `landing: checkout` and no refiled flag, every one naming one of four fingerprints whose entry is `status: rejected`
 * on origin/main (fc02119ad9d1 alone: 2,994). Each was the capture returning the entry that already existed, a store
 * rewrite and a filed row, once a pass, while that pass's one filing went to nothing.
 *
 * The rows below are shaped as production writes them: the incident rows are the lane's own idle-capacity and
 * intervention `incident.event` lines read through incidentEventFromLedgerRow (as daemonSreLaneInput's reader does),
 * the rejected entry is the YAML triage left on main for fc02119ad9d1, and the filing is staged in the landing queue of
 * a state root beside the state directory, as the daemon wires it.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { feedbackDir, feedbackEntryPath, listFeedback, type FeedbackStatus } from "#src/lib/feedback.js";
import { queuedFeedbackDir, queueFeedbackRecord, readQueuedFeedbackRecords } from "#src/lib/feedback-landing.js";
import {
  incidentEventFromLedgerRow, incidentFeedbackId, incidentFeedbackOrigin, runSreLanePass, sreLaneStorePath,
  type IncidentEvidence, type IncidentLedgerEvent, type SreLaneInput, type SreLanePass,
} from "#src/lib/sre-lane.js";
import type { RunbookPassResult } from "#src/lib/sre-runbooks.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-12-13T22:20:00.000Z");
const iso = (ms: number) => fixedClock(ms).iso();

/** The production fingerprint the lane re-filed on every pass on 2026-12-13. */
const FP_REJECTED = "fc02119ad9d1b7578aad7dbfa1f5d5c4bfdac61d48e0841d268c64847c569034";
const FP_NEXT = "3d9a51c07be24f18a6c2e0d4b7f19835c6a0e2d4f8b13579ace02468bdf13579";
const FP_THIRD = "7e1c4a9f02b86d3e5a7c9e1b3d5f7092a4c6e8f0b2d4f6a8c0e2a4c6e8f0b2d4";
const REL_DIR = "plan/feedback";

/** An idle-capacity finding as the lane's flow detector writes it (a live core ledger row, 2026-12-13T16:28Z). */
function flowRow(fingerprint: string, atMs: number, hold = "unknown:unnamed"): Record<string, unknown> {
  const since = iso(atMs - 28 * MIN);
  return {
    ts: iso(atMs), host: "a607ae02cc14", actor_pid: 151, run_id: `FLOW-${atMs}-idle-capacity`, task_id: "INCIDENT", step: "incident.event",
    source: "sre-lane", kind: "flow", name: `idle-capacity:${hold.split(":")[0]}`, fingerprint,
    subject: `instance=core hold=${hold} setter=unrecorded since=${since}`, population: "unknown", measured: 222.58, bound: 221.46,
    message: `instance=core hold=${hold} setter=unrecorded since=${since} since=${since} slot_minutes=222.58 dispatchable=2 cause=unknown ` +
      `reason="${hold}" — idle lane slots held by a named hold beyond the cause's own history`,
    actor: "daemon",
  };
}

const CAUSE = "own-red:fix-lane:required-checks-red-ci-log-fix-fix-round";
/** A hand-push intervention's fingerprint: its kind, cause class and most-changed file, as interventionFingerprint hashes them. */
const FP_INTERVENTION = createHash("sha256").update(`intervention\u0000${CAUSE}\u0000src/lib/sweep.ts`, "utf8").digest("hex");

/** The keyed `incident.event` line routeOperatorInterventions writes for one PR-surface hand push (W1-T14005's shape). */
function interventionRow(target: string, atMs: number): Record<string, unknown> {
  return {
    ts: iso(atMs), host: "a607ae02cc14", actor_pid: 151, run_id: `INTERVENTION-${atMs}`, task_id: "INCIDENT", step: "incident.event",
    source: "sre-lane", kind: "intervention", name: CAUSE, fingerprint: FP_INTERVENTION, subject: `cause=${CAUSE} file=src/lib/sweep.ts`,
    message: `surface=pr action=push target=${target} actor=craigoley cause=${CAUSE} file=src/lib/sweep.ts — a hand action answered a fleet ` +
      "state no lane resolved",
    intervention_key: `pr|push|${target}|${iso(NOW - 4 * HOUR)}`, actor: "daemon",
  };
}

/** The entry triage left on origin/main for fc02119ad9d1 (plan/feedback/incident-fc02119ad9d1b757.yaml), for `fingerprint`. */
function entryYaml(fingerprint: string, status: FeedbackStatus, id = incidentFeedbackId(fingerprint)): string {
  return [
    `id: ${id}`,
    "ts: 2026-10-15T06:17:14.586Z",
    "raw: >-",
    `  Incident ${fingerprint.slice(0, 12)}: flow idle-capacity:unknown`,
    "",
    "  First seen: 2026-10-15T06:16:55.671Z",
    "",
    "  Count: 1, burn: 1.00/hr",
    "attachments: []",
    `origin: incident#${fingerprint}`,
    `status: ${status}`,
    "reply_to: null",
    "proposal_pr: null",
    "summary: null",
    "expansion: null",
    "submission_key: null",
    "thread_id: null",
    "answered_by: null",
    "",
  ].join("\n");
}

type Placement = "checkout" | "queue" | "landed";
type Log = { step: string; extra?: Record<string, unknown> };

interface Lane {
  root: string;
  stateRoot: string;
  stateDir: string;
  rows: Record<string, unknown>[];
  logs: Log[];
  runbookCalls: IncidentEvidence[];
  mergedReads: Array<string | undefined>;
  pass: (nowMs: number, over?: Partial<SreLaneInput>) => Promise<SreLanePass>;
}

/** A checkout whose fetched origin/main holds `yaml` while its working tree does not: the daemon's checkout after a landing. */
function landedEntryRoot(rel: string, yaml: string): string {
  const origin = gitRepo({ bare: true, kind: "rejected-incident-origin" });
  const writer = gitRepo({ cloneFrom: origin.dir, kind: "rejected-incident-writer" });
  writer.git("commit", "--quiet", "--allow-empty", "-m", "chore: seed");
  writer.git("push", "--quiet", "origin", "HEAD:main");
  const checkout = gitRepo({ cloneFrom: origin.dir, kind: "rejected-incident-checkout" });
  mkdirSync(join(writer.dir, REL_DIR), { recursive: true });
  writeFileSync(join(writer.dir, rel), yaml);
  writer.git("add", rel);
  writer.git("commit", "--quiet", "-m", "chore(feedback): land pending filings");
  writer.git("push", "--quiet", "origin", "HEAD:main");
  checkout.git("fetch", "--quiet", "origin");
  assert.equal(existsSync(join(checkout.dir, rel)), false, "fixture: the working tree lacks the landed entry");
  return checkout.dir;
}

/**
 * One daemon-shaped lane. `entries` are placed where the pass reads them: in the checkout, in the landing queue, or
 * only on origin/main (read by the lane's own default landed reader).
 */
function lane(t: TestContext, entries: Array<{ yaml: string; id: string; at: Placement }> = [], runbook?: () => RunbookPassResult): Lane {
  const landed = entries.filter((e) => e.at === "landed");
  assert.ok(landed.length <= 1, "fixture: one landed entry a lane");
  const root = landed.length ? landedEntryRoot(`${REL_DIR}/${landed[0].id}.yaml`, landed[0].yaml) : mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}rejected-incident-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateRoot = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}rejected-incident-state-`));
  t.after(() => rmSync(stateRoot, { recursive: true, force: true }));
  const stateDir = join(stateRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  for (const entry of entries.filter((e) => e.at !== "landed")) {
    mkdirSync(feedbackDir(root), { recursive: true });
    writeFileSync(feedbackEntryPath(root, entry.id), entry.yaml);
    if (entry.at !== "queue") continue;
    assert.equal(queueFeedbackRecord(root, `${REL_DIR}/${entry.id}.yaml`, stateRoot).error, undefined, "fixture: queued");
    assert.ok(readQueuedFeedbackRecords(stateRoot).has(`${REL_DIR}/${entry.id}.yaml`) && !existsSync(feedbackEntryPath(root, entry.id)),
      "fixture: the record waits in the landing queue only");
  }
  const rows: Record<string, unknown>[] = [];
  const logs: Log[] = [];
  const runbookCalls: IncidentEvidence[] = [];
  const mergedReads: Array<string | undefined> = [];
  const pass = (nowMs: number, over: Partial<SreLaneInput> = {}) => runSreLanePass({
    stateDir, root, landingStateRoot: stateRoot, mergedLastDay: () => 10, clock: fixedClock(nowMs), detectors: [],
    readFlowRows: async () => [], readRoutingHistory: async () => [],
    // daemonSreLaneInput's reader: the INCIDENT rows' incident.event/incident.sampled lines, parsed.
    readEvents: () => rows.filter((r) => r.task_id === "INCIDENT" && (r.step === "incident.event" || r.step === "incident.sampled"))
      .map((r) => incidentEventFromLedgerRow(r, "core")).filter((e): e is IncidentLedgerEvent => e !== undefined),
    hasOpenTask: () => false, framesFor: () => [],
    mergedPrsSince: (sha) => { mergedReads.push(sha); return []; },
    ...(landed.length ? {} : { readLandedEntry: () => null }),
    runbookPass: async (incident) => { runbookCalls.push(incident); return runbook ? runbook() : { outcome: "no_match", fileFeedback: true }; },
    log: (step, extra) => logs.push({ step, extra }),
    ...over,
  });
  return { root, stateRoot, stateDir, rows, logs, runbookCalls, mergedReads, pass };
}

const rejectedAt = (at: Placement, fingerprint = FP_REJECTED) => ({ yaml: entryYaml(fingerprint, "rejected"), id: incidentFeedbackId(fingerprint), at });
const steps = (l: Lane, step: string) => l.logs.filter((x) => x.step === step).map((x) => x.extra!);
const fileText = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "<absent>");
const listing = (dir: string) => (existsSync(dir) ? readdirSync(dir).sort().map((name) => [name, fileText(join(dir, name))]) : []);

/** Everything a filing writes, with its bytes: the checkout's entries, the landing queue, the decisions store. */
function written(l: Lane): string {
  return JSON.stringify([listing(feedbackDir(l.root)), listing(queuedFeedbackDir(l.stateRoot)), fileText(sreLaneStorePath(l.stateDir))]);
}

/** What a filing of `fingerprint` produced, without the capture's wall-clock `ts`. */
function filing(l: Lane, id: string): Record<string, unknown> {
  const queued = readQueuedFeedbackRecords(l.stateRoot).get(`${REL_DIR}/${id}.yaml`);
  assert.ok(queued, `the filing of ${id} is staged in the landing queue`);
  const { ts: _ts, ...entry } = queued;
  return entry;
}

test("W1-T14032 criterion 1: a rejected, not-doubled top survivor is handed to the runbook, not filed, and declined once per count", async (t) => {
  for (const at of ["checkout", "queue", "landed"] as const) {
    const l = lane(t, [rejectedAt(at)]);
    // The store as an earlier pass left it: the doubling base a declined pass must never move.
    writeFileSync(sreLaneStorePath(l.stateDir), JSON.stringify({ [FP_REJECTED]: { ts: iso(NOW - 2 * HOUR), count: 3 } }) + "\n");
    l.rows.push(flowRow(FP_REJECTED, NOW - 20 * MIN), flowRow(FP_REJECTED, NOW - 15 * MIN), flowRow(FP_REJECTED, NOW - 10 * MIN));
    const before = written(l);

    const first = await l.pass(NOW);
    assert.deepEqual(l.runbookCalls.map((i) => [i.fingerprint, i.count]), [[FP_REJECTED, 3]], `${at}: the runbook gets the top survivor, as on main`);
    assert.deepEqual(steps(l, "sre_lane.filed"), [], `${at}: no sre_lane.filed row for a rejected fingerprint`);
    assert.equal(first.filed, undefined, `${at}: nothing filed`);
    assert.equal(first.room, 9, `${at}: the pass's filing was not spent`);
    assert.deepEqual(l.mergedReads, [], `${at}: no suspect-commit read for it`);
    assert.equal(written(l), before, `${at}: no capture and no store rewrite`);
    assert.deepEqual(steps(l, "sre_lane.declined"),
      [{ fingerprint: FP_REJECTED, count: 3, feedback_id: incidentFeedbackId(FP_REJECTED), status: "rejected" }], `${at}: one declined row`);
    assert.equal(JSON.parse(readFileSync(join(l.stateDir, "sre-lane-declined.json"), "utf8"))[FP_REJECTED].count, 3);

    // The same evidence on the next passes: still handed to the runbook, still not filed, and no second declined row.
    await l.pass(NOW + MIN);
    await l.pass(NOW + 2 * MIN);
    assert.equal(l.runbookCalls.length, 3);
    assert.equal(steps(l, "sre_lane.declined").length, 1, `${at}: an unchanged count writes no declined row`);
    assert.deepEqual(steps(l, "sre_lane.filed"), []);
    assert.equal(written(l), before);

    // A new event moves the count: one more declined row, at the new count, and still nothing filed.
    l.rows.push(flowRow(FP_REJECTED, NOW + 3 * MIN));
    await l.pass(NOW + 4 * MIN);
    assert.deepEqual(steps(l, "sre_lane.declined").map((r) => r.count), [3, 4], `${at}: declined again only at a new count`);
    assert.deepEqual(steps(l, "sre_lane.filed"), []);
    assert.deepEqual(l.mergedReads, []);
    assert.equal(written(l), before, `${at}: the doubling base stays the count it was filed at`);

    // A torn declined memory reads as empty: one repeated declined row, rewritten whole, and still nothing filed.
    writeFileSync(join(l.stateDir, "sre-lane-declined.json"), "{\"" + FP_REJECTED.slice(0, 9));
    await l.pass(NOW + 5 * MIN);
    assert.deepEqual(steps(l, "sre_lane.declined").map((r) => r.count), [3, 4, 4], `${at}: a torn memory repeats one declined row`);
    assert.equal(JSON.parse(readFileSync(join(l.stateDir, "sre-lane-declined.json"), "utf8"))[FP_REJECTED].count, 4);
    assert.deepEqual(steps(l, "sre_lane.filed"), []);
    assert.equal(written(l), before);
  }
});

test("W1-T14032 criterion 2: the filing passes over a rejected top survivor and files the next one exactly as main files it as the top", async (t) => {
  // The pass under test: the rejected fingerprint out-burns an unfiled one.
  const l = lane(t, [rejectedAt("checkout")]);
  l.rows.push(flowRow(FP_REJECTED, NOW - 20 * MIN), flowRow(FP_REJECTED, NOW - 15 * MIN), flowRow(FP_REJECTED, NOW - 10 * MIN));
  l.rows.push(flowRow(FP_NEXT, NOW - 12 * MIN, "operator:maintenance"));
  // The control: the same second fingerprint's rows when it is itself the top survivor, the filing origin/main makes.
  const control = lane(t);
  control.rows.push(flowRow(FP_NEXT, NOW - 12 * MIN, "operator:maintenance"));

  const pass = await l.pass(NOW);
  const controlPass = await control.pass(NOW);
  assert.deepEqual(l.runbookCalls.map((i) => i.fingerprint), [FP_REJECTED], "the runbook still gets the top survivor by burn");
  assert.deepEqual(control.runbookCalls.map((i) => i.fingerprint), [FP_NEXT]);
  assert.equal(pass.filed, FP_NEXT, "the pass's filing goes to the next survivor");
  assert.deepEqual([pass.filed, pass.room], [controlPass.filed, controlPass.room]);
  assert.deepEqual(steps(l, "sre_lane.filed"), steps(control, "sre_lane.filed"), "the same sre_lane.filed fields");
  assert.deepEqual(steps(l, "sre_lane.filed"), [{ fingerprint: FP_NEXT, count: 1, burn_per_hour: 1, suspect_prs: 0, landing: "queued" }]);
  const id = incidentFeedbackId(FP_NEXT);
  assert.deepEqual(filing(l, id), filing(control, id), "the same entry id, origin and raw text");
  assert.equal(filing(l, id).origin, incidentFeedbackOrigin(FP_NEXT));
  assert.deepEqual(JSON.parse(readFileSync(sreLaneStorePath(l.stateDir), "utf8")), JSON.parse(readFileSync(sreLaneStorePath(control.stateDir), "utf8")),
    "the same store row, and none for the rejected fingerprint");
  assert.deepEqual(l.mergedReads, control.mergedReads, "one suspect-commit read, for the filed fingerprint");
  assert.equal(readFileSync(feedbackEntryPath(l.root, incidentFeedbackId(FP_REJECTED)), "utf8"), entryYaml(FP_REJECTED, "rejected"),
    "the rejected entry is untouched");

  // The next pass: the filed one is open, the rejected one is passed over again, and nothing more is filed.
  const after = await l.pass(NOW + MIN);
  assert.equal(after.filed, undefined);
  assert.equal(steps(l, "sre_lane.filed").length, 1);
  assert.equal(steps(l, "sre_lane.declined").length, 1, "no second declined row at an unchanged count");
  assert.deepEqual(l.runbookCalls.map((i) => i.fingerprint), [FP_REJECTED, FP_REJECTED]);
});

test("W1-T14032 criterion 3: an entry-less or open fingerprint files as on main, and a rejected one whose count doubled is filed again", async (t) => {
  // No entry: filed under its own id, as main files it.
  const none = lane(t);
  none.rows.push(flowRow(FP_REJECTED, NOW - 20 * MIN), flowRow(FP_REJECTED, NOW - 15 * MIN), flowRow(FP_REJECTED, NOW - 10 * MIN));
  const filed = await none.pass(NOW);
  assert.deepEqual([filed.filed, filed.room], [FP_REJECTED, 9]);
  assert.deepEqual(steps(none, "sre_lane.filed"), [{ fingerprint: FP_REJECTED, count: 3, burn_per_hour: 3, suspect_prs: 0, landing: "queued" }]);
  assert.deepEqual(JSON.parse(readFileSync(sreLaneStorePath(none.stateDir), "utf8")), { [FP_REJECTED]: { ts: iso(NOW), count: 3 } });
  const entry = filing(none, incidentFeedbackId(FP_REJECTED));
  assert.deepEqual([entry.id, entry.origin, entry.status], [incidentFeedbackId(FP_REJECTED), incidentFeedbackOrigin(FP_REJECTED), "new"]);
  assert.match(String(entry.raw), /Count: 3/);
  assert.deepEqual(none.mergedReads, [undefined]);
  assert.deepEqual(steps(none, "sre_lane.declined"), []);

  // An open entry, in the checkout or only on origin/main: skipped as on main, neither filed nor declined.
  for (const at of ["checkout", "landed"] as const) {
    const open = lane(t, [{ yaml: entryYaml(FP_REJECTED, "grilling"), id: incidentFeedbackId(FP_REJECTED), at }]);
    open.rows.push(flowRow(FP_REJECTED, NOW - 20 * MIN), flowRow(FP_REJECTED, NOW - 10 * MIN));
    const before = written(open);
    const pass = await open.pass(NOW);
    assert.deepEqual([pass.filed, pass.runbook, open.runbookCalls.length], [undefined, undefined, 0], `${at}: an open entry is no survivor`);
    assert.deepEqual([steps(open, "sre_lane.filed"), steps(open, "sre_lane.declined")], [[], []]);
    assert.equal(written(open), before);
  }

  // A rejected intervention fingerprint filed at 2: at 3 it is passed over, at 4 (doubled) it is filed again under -n4.
  const fp = FP_INTERVENTION;
  const l = lane(t, [rejectedAt("checkout", fp)]);
  writeFileSync(sreLaneStorePath(l.stateDir), JSON.stringify({ [fp]: { ts: iso(NOW - 30 * HOUR), count: 2 } }) + "\n");
  l.rows.push(interventionRow("pr#16240@4dcacfa5e", NOW - 3 * HOUR), interventionRow("pr#16240@17cfcb412", NOW - 2 * HOUR),
    interventionRow("pr#16240@aaaaaaaaa", NOW - HOUR));
  // A repeat routing of one intervention does not move the count (W1-T14005), so it writes no declined row either.
  l.rows.push(interventionRow("pr#16240@17cfcb412", NOW - 30 * MIN));
  assert.equal((await l.pass(NOW)).filed, undefined, "count 3 against a filed 2 has not doubled");
  assert.deepEqual(steps(l, "sre_lane.declined").map((r) => [r.fingerprint, r.count]), [[fp, 3]]);
  l.rows.push(interventionRow("pr#16240@bbbbbbbbb", NOW + MIN));
  const refiled = await l.pass(NOW + 2 * MIN);
  assert.equal(refiled.filed, fp, "a doubled count is filed again");
  assert.deepEqual(steps(l, "sre_lane.filed"), [{ fingerprint: fp, count: 4, refiled: true, prior_count: 2, burn_per_hour: 4 / ((MIN + 3 * HOUR) / HOUR),
    suspect_prs: 0, landing: "queued" }]);
  assert.equal(filing(l, `${incidentFeedbackId(fp)}-n4`).origin, incidentFeedbackOrigin(fp));
  assert.deepEqual(JSON.parse(readFileSync(sreLaneStorePath(l.stateDir), "utf8"))[fp], { ts: iso(NOW + 2 * MIN), count: 4 });
  assert.equal(steps(l, "sre_lane.declined").length, 1, "a doubled count is filed, not declined");
  assert.deepEqual(listFeedback(l.root).map((e) => [e.id, e.status]), [[incidentFeedbackId(fp), "rejected"]], "the rejected entry is untouched");
});

test("W1-T14032 criterion 4: only the filing passes over a rejected fingerprint: pacing, the open skip, burn order and the runbook are as on main", async (t) => {
  const seed = (l: Lane) => {
    l.rows.push(flowRow(FP_REJECTED, NOW - 20 * MIN), flowRow(FP_REJECTED, NOW - 15 * MIN), flowRow(FP_REJECTED, NOW - 10 * MIN));
    l.rows.push(flowRow(FP_THIRD, NOW - 9 * MIN, "operator:freeze"));
    l.rows.push(flowRow(FP_NEXT, NOW - 12 * MIN, "operator:maintenance"), flowRow(FP_NEXT, NOW - 8 * MIN, "operator:maintenance"));
  };

  // One filing a pass, in burn order: the next survivor (burn 2) before the third (burn 1), then nothing.
  const l = lane(t, [rejectedAt("checkout")]);
  seed(l);
  assert.deepEqual((await l.pass(NOW)).filed, FP_NEXT);
  assert.deepEqual((await l.pass(NOW + MIN)).filed, FP_THIRD);
  assert.deepEqual((await l.pass(NOW + 2 * MIN)).filed, undefined);
  assert.deepEqual(steps(l, "sre_lane.filed").map((r) => r.fingerprint), [FP_NEXT, FP_THIRD], "one filing a pass");
  assert.deepEqual(l.runbookCalls.map((i) => i.fingerprint), [FP_REJECTED, FP_REJECTED, FP_REJECTED], "the runbook gets the top survivor every pass");
  assert.equal(steps(l, "sre_lane.declined").length, 1);

  // The pace spent (the fleet merged nothing): the runbook still runs on the rejected top survivor; nothing filed or declined.
  const paced = lane(t, [rejectedAt("checkout")]);
  seed(paced);
  const before = written(paced);
  const pacedPass = await paced.pass(NOW, { mergedLastDay: () => 0 });
  assert.deepEqual([pacedPass.filed, pacedPass.room, pacedPass.runbook?.outcome], [undefined, 0, "no_match"]);
  assert.deepEqual(paced.runbookCalls.map((i) => i.fingerprint), [FP_REJECTED]);
  assert.deepEqual([steps(paced, "sre_lane.filed"), steps(paced, "sre_lane.declined")], [[], []]);
  assert.equal(written(paced), before);

  // Today's filings fill the pace: the same.
  const full = lane(t, [rejectedAt("checkout")]);
  seed(full);
  writeFileSync(sreLaneStorePath(full.stateDir), JSON.stringify(Object.fromEntries(["1", "2"].map((n) => [n.repeat(64), { ts: iso(NOW - HOUR), count: 1 }]))) + "\n");
  assert.deepEqual((await full.pass(NOW, { mergedLastDay: () => 2 })).filed, undefined);
  assert.deepEqual([steps(full, "sre_lane.filed"), steps(full, "sre_lane.declined")], [[], []]);

  // A runbook that holds the filing: the pass returns as on main, with no filing and no declined row.
  const held = lane(t, [rejectedAt("checkout")], () => ({ runbook: "fast-burn", outcome: "escalated", fileFeedback: false }));
  seed(held);
  const heldPass = await held.pass(NOW);
  assert.deepEqual([heldPass.filed, heldPass.runbook?.fileFeedback], [undefined, false]);
  assert.deepEqual(held.runbookCalls.map((i) => i.fingerprint), [FP_REJECTED]);
  assert.deepEqual([steps(held, "sre_lane.filed"), steps(held, "sre_lane.declined")], [[], []]);

  // The open-task skip is unchanged: the next survivor with an open task is skipped, and the third is filed.
  const tasked = lane(t, [rejectedAt("checkout")]);
  seed(tasked);
  assert.equal((await tasked.pass(NOW, { hasOpenTask: (fp) => fp === FP_NEXT })).filed, FP_THIRD);
  assert.deepEqual(tasked.runbookCalls.map((i) => i.fingerprint), [FP_REJECTED]);

  // With no runbook wired, the rejected one is still passed over, and the next survivor filed.
  const bare = lane(t, [rejectedAt("queue")]);
  seed(bare);
  assert.equal((await bare.pass(NOW, { runbookPass: undefined })).filed, FP_NEXT);
});
