import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { systemClock } from "#src/lib/clock.js";
import { SRE_GOVERNOR_GLOBAL_HOLD_TEXT, startDaemonSreLane, stepSreGovernor } from "#src/lib/daemon.js";
import { isPaused, isStopped, pauseDetail, requestPause, requestStop, resumeFleet, setQuietHours } from "#src/lib/fleet-control.js";
import { evaluateForeignPauseDetectors, foreignPauseDetector } from "#src/lib/foreign-pause-detector.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { incidentEventFromLedgerRow, sreLaneOffPath, type IncidentLedgerEvent } from "#src/lib/sre-lane.js";
import {
  daemonSreGovernorEnforcer, daemonSreRunbookHost, daemonSreRunbookPass, readRunbookReceipts, runMatchingRunbook, sreRunbookCatalog,
  type IncidentEvidence, type SreGovernorVerdict,
} from "#src/lib/sre-runbooks.js";

const MINUTE = 60_000;
const START = Date.parse("2026-10-11T12:44:00.000Z");
const ID = "resume-forbidden-hold";
const RESTORATION = "maintenance: supervised serve restoration window (core only)";
const LIVE: SreGovernorVerdict = { tier: "live", reason: "shadow completed" };

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: START - 24 * 60 * MINUTE });
  const root = mkdtempSync(join(tmpdir(), "rmd-forbidden-pause-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = ledgerPathFor({ root });
  const daemonHost = daemonSreRunbookHost({ root, repoDir: root, owner: "test", repo: "test" });
  const diskHost = daemonHost.forbiddenHold!;
  const stateDir = join(root, "state");
  const enforcer = daemonSreGovernorEnforcer({ ledgerPath: path, laneOffPath: sreLaneOffPath(stateDir) });
  const actor = { actor: () => "unknown" as const };
  const log = (step: string, fields: Record<string, unknown> = {}) =>
    appendLedger(path, { run_id: "test-8262", task_id: "FLEET", step, ...fields }, actor);
  function idle(cause: string | null) {
    log("lane.idle_changed", {
      idle_slots: cause === null ? 0 : 2, dispatchable: 2, cause,
      hold: cause === "recycle_drain" ? { reason: "container recycle (deploy/recycle-container.sh)" } : null,
    });
  }
  for (let i = 0; i < 5; i++) {
    idle("recycle_drain");
    t.mock.timers.tick(MINUTE);
    idle(null);
    t.mock.timers.tick(MINUTE);
  }
  t.mock.timers.setTime(START);

  function pause(reason: string, until?: string) {
    const info = requestPause(root, reason, undefined, {
      instance: "core",
      until,
      actorProbe: {
        env: { SSH_CONNECTION: "192.0.2.1 12345 192.0.2.2 22" },
        osUser: () => "codex", host: () => "Remudero", containerId: () => undefined,
        stdinIsTTY: () => false, stdoutIsTTY: () => false, parents: () => [],
      },
    });
    t.mock.timers.tick(17); // CLI ledger timestamp follows the flag write.
    log("fleet.pause", {
      scope: "instance", instance: "core", reason, session_id: info.sessionId,
      actor_evidence: info.actor_evidence, expires_at: info.expiresAt, requested_by_pid: info.pid,
    });
    idle("operator_pause");
    return info;
  }

  async function detect(): Promise<IncidentEvidence> {
    t.mock.timers.tick(10 * MINUTE);
    const events = await evaluateForeignPauseDetectors({
      detectors: [foreignPauseDetector("core")], nowMs: Date.now(), stateDir: join(root, "state"),
      readRows: diskHost.ledger,
    });
    assert.equal(events.length, 1);
    const event = events[0]!;
    return {
      fingerprint: String(event.fingerprint), kind: "flow", name: String(event.name),
      instances: ["core"], deployShas: [], sampleMessages: [String(event.message)],
      firstSeenMs: Date.now(), lastSeenMs: Date.now(), count: 1, burnPerHour: 1,
    };
  }

  let control: string | undefined;
  let onControlRead: (() => void) | undefined;
  let beforeAct: (() => void) | undefined;
  let afterResume: (() => void) | undefined;
  const pages: string[] = [];
  const resumeRows: { actor: string; reason: string }[] = [];
  const receipts = () => readRunbookReceipts(path);
  const observer = { ...diskHost, controlHold: async () => { onControlRead?.(); return control; } };
  // Keep the real daemon host's resume callback: only replace the shared-hold read so
  // this fixture stays offline. The named proofs must exercise the production writer.
  const productionCatalog = sreRunbookCatalog({ ...daemonHost, forbiddenHold: observer }, receipts);
  const lanePass = daemonSreRunbookPass(productionCatalog, path, "test", "test", log);
  const catalog = sreRunbookCatalog({
    ...daemonHost,
    forbiddenHold: {
      ...observer,
      resumeIfCurrent: async (expected, audit) => {
        assert.deepEqual(diskHost.pause(), expected);
        if (!resumeFleet(root).clearedPause) return false;
        resumeRows.push(audit);
        log("fleet.resume", { scope: "instance", instance: "core", ...audit });
        idle(null);
        afterResume?.();
        return true;
      },
    },
  }, receipts);
  return {
    root, pause, detect, receipts, pages, resumeRows, diskHost, log, enforcer,
    govern: () => stepSreGovernor(enforcer, { pause: pauseDetail(root) }, log, systemClock.now()),
    earnLive: () => {
      t.mock.timers.setTime(START - 25 * 60 * MINUTE);
      log("sre.runbook", { id: ID, fingerprint: "past-hold", mode: "shadow", outcome: "would_act" });
      t.mock.timers.setTime(START);
    },
    daemonTick: async (laggingReader = false) => {
      const readEvents = () => diskHost.ledger().filter((row) => row.task_id === "INCIDENT")
        .map((row) => incidentEventFromLedgerRow(row, "core")).filter((event): event is IncidentLedgerEvent => event !== undefined);
      const priorEvents = laggingReader ? readEvents() : undefined;
      const lane = startDaemonSreLane(() => ({
        root, stateDir, log, runbookPass: lanePass,
        detectors: [foreignPauseDetector("core")],
        readEvents: () => priorEvents ?? readEvents(),
        readFlowRows: diskHost.ledger,
        hasOpenTask: () => { throw new Error("ordinary SRE work ran while the lane was held"); },
        readLandedEntry: () => { throw new Error("ordinary SRE work read landed feedback"); },
        framesFor: () => [],
        mergedPrsSince: () => [],
        mergedLastDay: () => 10,
      }), async () => 10, log)(MINUTE);
      try {
        await lane.settled();
      } finally {
        lane.stop();
      }
      assert.equal(diskHost.ledger().find((row) => row.step === "sre_lane.failed"), undefined);
    },
    shadowPass: daemonSreRunbookPass(
      sreRunbookCatalog({ ...daemonHost, forbiddenHold: observer }, receipts), path, "test", "test", log,
    ),
    setControl: (value: string | undefined) => { control = value; },
    onControlRead: (callback: () => void) => { onControlRead = callback; },
    productionPass: (incident: IncidentEvidence, verdict = LIVE) =>
      runMatchingRunbook(incident, productionCatalog, () => verdict, receipts,
        (escalation) => { pages.push(escalation.summary); return "https://example.test/issues/1"; }, log, systemClock.now),
    replaceBeforeAct: (replace: () => void) => { beforeAct = replace; },
    repauseAfterResume: (repause: () => void) => { afterResume = repause; },
    pass: (incident: IncidentEvidence, verdict = LIVE) =>
      runMatchingRunbook(incident, catalog, () => { beforeAct?.(); return verdict; }, receipts,
        (escalation) => { pages.push(escalation.summary); return "https://example.test/issues/1"; }, log, systemClock.now),
  };
}

describe("test/a-pause-an-operator-ruling-forbids-is-resumed-by-a-runbook.test.ts", () => {
  test("W1-T8262: a hold an operator ruling forbids is resumed", async (t) => {
    const replay = fixture(t);
    replay.earnLive();
    replay.pause(RESTORATION);
    replay.log("sre.runbook", { id: "rerun-failed-ci-once", fingerprint: "old-ci", mode: "shadow", outcome: "would_act" });
    replay.log("incident.event", {
      task_id: "INCIDENT", source: "sre-lane", kind: "flow", name: "other-finding",
      template_id: "sre-lane.flow-finding", fingerprint: "a".repeat(64), message: "ordinary lane work",
    });
    const verdicts = replay.govern();
    assert.equal(verdicts["rerun-failed-ci-once"].global, true);
    assert.equal(replay.enforcer.laneOff(), `${SRE_GOVERNOR_GLOBAL_HOLD_TEXT}\n`);
    t.mock.timers.tick(10 * MINUTE);
    await replay.daemonTick();
    assert.equal(replay.receipts().at(-1)?.outcome, "cleared", JSON.stringify(replay.receipts()));
    assert.equal(isPaused(replay.root), false);
    const resume = replay.diskHost.ledger().find((row) => row.step === "fleet.resume");
    assert.equal(resume?.actor, `sre-runbook:${ID}`);
    assert.match(String(resume?.reason), /2026-10-11: serve work never pauses core/);
    assert.equal(typeof replay.receipts().at(-1)!.resume_started_ms, "number");
    assert.match(replay.receipts().at(-1)!.after!, /dispatch released/);
    assert.equal(replay.enforcer.laneOff(), `${SRE_GOVERNOR_GLOBAL_HOLD_TEXT}\n`);
    replay.govern();
    assert.equal(replay.enforcer.laneOff(), undefined);
  });

  test("the held lane records shadow and leaves a foreign PAUSE without a ruling in place", async (t) => {
    const replay = fixture(t);
    replay.log("sre.runbook", { id: "rerun-failed-ci-once", fingerprint: "old-ci", mode: "shadow", outcome: "would_act" });
    const permitted = replay.pause("database maintenance");
    replay.govern();
    t.mock.timers.tick(10 * MINUTE);
    await replay.daemonTick();
    assert.deepEqual(replay.diskHost.pause(), permitted);
    assert.equal(replay.receipts().length, 1);

    t.mock.timers.tick(MINUTE);
    const forbidden = replay.pause(RESTORATION);
    t.mock.timers.tick(10 * MINUTE);
    await replay.daemonTick(true);
    assert.deepEqual(replay.diskHost.pause(), forbidden);
    assert.equal(replay.receipts().at(-1)?.id, ID);
    assert.equal(replay.receipts().at(-1)?.outcome, "would_act");
  });

  test("a fleet-wide hold can lift without requiring a new incident for the same PAUSE", async (t) => {
    const replay = fixture(t);
    replay.earnLive();
    const pause = replay.pause(RESTORATION);
    replay.govern();
    t.mock.timers.tick(10 * MINUTE);
    replay.setControl("fleet-wide PAUSE is active");
    await replay.daemonTick();
    const refusal = replay.receipts().at(-1)!;
    assert.equal(refusal.outcome, "precheck_refused");
    assert.match(refusal.before!, /fleet-wide PAUSE/);
    assert.deepEqual(replay.diskHost.pause(), pause);
    await replay.daemonTick();
    assert.equal(replay.receipts().length, 2);

    replay.setControl(undefined);
    await replay.daemonTick();
    assert.equal(replay.receipts().at(-1)?.outcome, "cleared");
    assert.equal(replay.receipts().at(-1)?.fingerprint, refusal.fingerprint);
    assert.equal(isPaused(replay.root), false);
  });

  test("an explicit lane stop, quiet hours, and STOP each block the held-lane resume", async (t) => {
    const replay = fixture(t);
    replay.earnLive();
    const pause = replay.pause(RESTORATION);
    replay.govern();
    t.mock.timers.tick(10 * MINUTE);
    const laneHold = replay.enforcer.laneOff()!;
    const operatorHold = `${SRE_GOVERNOR_GLOBAL_HOLD_TEXT}: operator investigating\n`;
    replay.enforcer.pauseLane(operatorHold);
    await replay.daemonTick();
    assert.equal(replay.enforcer.laneOff(), operatorHold);

    replay.enforcer.pauseLane(laneHold);
    setQuietHours(replay.root, true);
    await replay.daemonTick();
    setQuietHours(replay.root, false);
    requestStop(replay.root, "operator STOP");
    await replay.daemonTick();
    assert.equal(replay.receipts().length, 1);
    assert.deepEqual(replay.diskHost.pause(), pause);
  });

  test("a STOP that arrives during the shared-hold read still blocks the action", async (t) => {
    const replay = fixture(t);
    replay.earnLive();
    const pause = replay.pause(RESTORATION);
    replay.govern();
    t.mock.timers.tick(10 * MINUTE);
    let reads = 0;
    replay.onControlRead(() => {
      if (++reads === 2) requestStop(replay.root, "operator STOP during the action check");
    });
    await replay.daemonTick();
    assert.equal(reads, 2);
    assert.equal(isStopped(replay.root), true);
    assert.deepEqual(replay.diskHost.pause(), pause);
    assert.match(replay.receipts().at(-1)?.after ?? "", /SRE lane hold changed before resume/);
  });

  test("W1-T8262: a foreign hold no ruling forbids is left in place", async (t) => {
    const replay = fixture(t);
    const pause = replay.pause("database maintenance");
    assert.equal((await replay.pass(await replay.detect())).outcome, "precheck_refused");
    assert.match(replay.receipts()[0]!.before!, /no operator ruling forbids/);
    assert.deepEqual(replay.diskHost.pause(), pause);
  });

  test("W1-T8262: a newer hold is never cleared", async (t) => {
    const replay = fixture(t);
    const until = new Date(START + 4 * 60 * MINUTE).toISOString();
    replay.pause(RESTORATION, until);
    const incident = await replay.detect();
    replay.replaceBeforeAct(() => replay.pause(RESTORATION, until));
    assert.equal((await replay.pass(incident)).outcome, "failed");
    assert.match(replay.receipts()[0]!.after!, /differs from the hold named by the incident/);
    assert.equal(isPaused(replay.root), true);
    assert.deepEqual(replay.resumeRows, []);
  });

  test("W1-T8262: a re-pause after a resume is flapping evidence", async (t) => {
    const replay = fixture(t);
    replay.pause(RESTORATION);
    const first = await replay.detect();
    assert.equal((await replay.productionPass(first)).outcome, "cleared");
    t.mock.timers.tick(MINUTE);
    replay.pause(RESTORATION);
    const second = await replay.detect();
    assert.notEqual(second.fingerprint, first.fingerprint);
    assert.equal((await replay.productionPass(second)).outcome, "held");
    assert.equal((await replay.productionPass(second)).outcome, "no_new_evidence");
    assert.equal(isPaused(replay.root), true);
    assert.equal(replay.diskHost.ledger().filter((row) => row.step === "fleet.resume").length, 1);
    assert.equal(replay.pages.length, 1);
    assert.match(replay.pages[0]!, /governor stopped resume-forbidden-hold: flapping/);
  });

  test("a shared hold refuses the precheck and a new runbook starts in shadow", async (t) => {
    const replay = fixture(t);
    replay.pause(RESTORATION);
    assert.equal((await replay.shadowPass(await replay.detect())).outcome, "would_act");
    assert.equal(isPaused(replay.root), true);
    t.mock.timers.tick(MINUTE);
    replay.pause(RESTORATION);
    replay.setControl("fleet-wide PAUSE is active");
    assert.equal((await replay.pass(await replay.detect())).outcome, "precheck_refused");
    assert.match(replay.receipts().at(-1)!.before!, /fleet-wide PAUSE/);
    assert.deepEqual(replay.resumeRows, []);
  });

  test("a re-pause during verification is also charged to the resume", async (t) => {
    const replay = fixture(t);
    replay.pause(RESTORATION);
    replay.repauseAfterResume(() => {
      t.mock.timers.tick(100);
      replay.pause(RESTORATION);
    });
    assert.equal((await replay.pass(await replay.detect())).outcome, "failed");
    assert.match(replay.receipts()[0]!.after!, /dispatch still held/);
    assert.equal((await replay.pass(await replay.detect())).outcome, "held");
    assert.equal(replay.resumeRows.length, 1);
    assert.match(replay.pages[0]!, /flapping/);
  });
});
