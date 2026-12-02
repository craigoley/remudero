import assert from "node:assert/strict";
import { test } from "node:test";
import { runCheckProofAdmitted } from "#src/lib/check-proof-admission.js";
import type { ValidationAdmissionOutcome } from "#src/lib/host-memory-admission.js";
import type { LearnedReservation } from "#src/lib/host-memory-learning.js";

/** A reservation that logs what is done to it, so the test reads the order of events. */
function fakeReservation(events: string[]): LearnedReservation {
  return {
    id: "check-proof-fixture", estimateMib: 290, estimateSource: { kind: "measured", samples: 4 },
    bindRoot: (pid: number) => { events.push(`bind:${pid}`); },
    releaseOccupancy: () => { events.push("release"); },
  } as unknown as LearnedReservation;
}

const ready = (reservation: LearnedReservation): ValidationAdmissionOutcome => ({
  kind: "ready", tier: "fits", reservation, waitedMs: 29_100, attempts: 3, basis: "legacy-compatible-tree-peaks", samples: 4,
  psiMark: { kind: "recorded" } as Extract<ValidationAdmissionOutcome, { kind: "ready" }>["psiMark"],
});

test("W1-T15792 criterion 1: an enforced proof check waits for admission, then runs on the admitted reservation", async () => {
  const events: string[] = [];
  const code = await runCheckProofAdmitted(() => { events.push("run"); return 3; },
    async () => { events.push("admit"); return ready(fakeReservation(events)); },
    () => assert.fail("a ready admission never takes today's path, which would open a second reservation"));
  assert.equal(code, 3, "the proof check's own exit code");
  assert.deepEqual(events, ["admit", `bind:${process.pid}`, "run", "release"], "admission comes before any reservation work");

  const thrown: string[] = [];
  await assert.rejects(runCheckProofAdmitted(() => { thrown.push("run"); throw Error("proof check crashed"); },
    async () => ready(fakeReservation(thrown))), /proof check crashed/);
  assert.deepEqual(thrown, [`bind:${process.pid}`, "run", "release"], "the admitted reservation is released whatever the run does");
});

test("W1-T15792 criterion 2: shadow mode and every not-started outcome run the proof check on today's path", async () => {
  const outcomes: ValidationAdmissionOutcome[] = [
    { kind: "not-enforced", why: "mode shadow" },
    ...(["budget-unavailable", "unsafe-without-live-work", "admission-error", "abandoned"] as const).map((reason) => ({
      kind: "not-started" as const, reason, details: [reason], waitedMs: 0, attempts: 1, cleanup: "none" as const,
      psiMark: { kind: "not-attempted" as const } })),
  ];
  for (const outcome of outcomes) {
    let fallbackRan = 0;
    const code = await runCheckProofAdmitted(() => 5, async () => outcome, (run) => { fallbackRan += 1; return run(); });
    assert.equal(code, 5, `${outcome.kind} still runs the proof check`);
    assert.equal(fallbackRan, 1, `${outcome.kind} takes today's reserve-then-run path`);
  }
  // The real defaults: outside a daemon-owned process the real admission does not enforce and today's real path opens no
  // reservation, so the proof check simply runs.
  const saved = process.env.REMUDERO_DAEMON_PROCESS;
  delete process.env.REMUDERO_DAEMON_PROCESS;
  try {
    assert.equal(await runCheckProofAdmitted(() => 7), 7);
  } finally {
    if (saved !== undefined) process.env.REMUDERO_DAEMON_PROCESS = saved;
  }
});
