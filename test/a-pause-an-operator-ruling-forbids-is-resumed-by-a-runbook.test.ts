import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { systemClock } from "#src/lib/clock.js";
import { isPaused, requestPause, resumeFleet } from "#src/lib/fleet-control.js";
import { evaluateForeignPauseDetectors, foreignPauseDetector } from "#src/lib/foreign-pause-detector.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import {
  daemonSreRunbookHost, daemonSreRunbookPass, readRunbookReceipts, runMatchingRunbook, sreRunbookCatalog,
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
  let beforeAct: (() => void) | undefined;
  let afterResume: (() => void) | undefined;
  const pages: string[] = [];
  const resumeRows: { actor: string; reason: string }[] = [];
  const receipts = () => readRunbookReceipts(path);
  const observer = { ...diskHost, controlHold: async () => control };
  // Keep the real daemon host's resume callback: only replace the shared-hold read so
  // this fixture stays offline. The named proofs must exercise the production writer.
  const productionCatalog = sreRunbookCatalog({
    ...daemonHost,
    forbiddenHold: { ...daemonHost.forbiddenHold!, controlHold: async () => control },
  }, receipts);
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
    root, pause, detect, receipts, pages, resumeRows, diskHost,
    shadowPass: daemonSreRunbookPass(
      sreRunbookCatalog({ ...daemonHost, forbiddenHold: observer }, receipts), path, "test", "test", log,
    ),
    setControl: (value: string) => { control = value; },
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
    replay.pause(RESTORATION);
    const incident = await replay.detect();
    const result = await replay.productionPass(incident);
    assert.equal(result.outcome, "cleared", JSON.stringify(replay.receipts()));
    assert.equal(isPaused(replay.root), false);
    const resume = replay.diskHost.ledger().find((row) => row.step === "fleet.resume");
    assert.equal(resume?.actor, `sre-runbook:${ID}`);
    assert.match(String(resume?.reason), /2026-10-11: serve work never pauses core/);
    assert.equal(typeof replay.receipts()[0]!.resume_started_ms, "number");
    assert.match(replay.receipts()[0]!.after!, /dispatch released/);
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
