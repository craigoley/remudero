import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Clock } from "#src/lib/clock.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { READ_MODEL_MAX_BACKOFF_MS, READ_MODEL_STALL_MS, createReadModelTicker, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { closeReadModelFixture, readModelFixtureDir, type ReadModelFixtureScope } from "#test/helpers/read-model-fixture.js";

const T0 = Date.parse("2026-12-26T20:00:00.000Z");
const STEP_MS = READ_MODEL_MAX_BACKOFF_MS + 1;
/** Enough tries that the clock passes twice the stall interval, the point where the episode escalates. */
const TRIES = Math.ceil((2 * READ_MODEL_STALL_MS) / STEP_MS) + 4;

/** Core is installed; `neondrift` is declared, as the registry declares an instance before the host installs it. */
function fleet(t: ReadModelFixtureScope) {
  const stateDir = readModelFixtureDir(t, "stall-escalated-state");
  const coreLedger = join(readModelFixtureDir(t, "stall-escalated-core"), "core", "state");
  const driftLedger = join(readModelFixtureDir(t, "stall-escalated-mounts"), "neondrift", "state");
  mkdirSync(coreLedger, { recursive: true });
  writeFileSync(join(coreLedger, "ledger.ndjson"), `${JSON.stringify({ ts: new Date(T0).toISOString(), step: "run.start", run_id: "core" })}\n`);
  let ms = T0;
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  const steps: string[] = [];
  const pages: string[] = [];
  const issues: IssueGateway = { create: (title) => (pages.push(title), "https://github.com/acme/ops/issues/1") };
  const ticker = createReadModelTicker({
    stateDir, instances: [{ name: "core", ledgerDir: coreLedger }, { name: "neondrift", ledgerDir: driftLedger }],
    clock, holder: "stall-escalated", oracle: "off", views: [],
    escalation: { issues, ledgerPath: join(stateDir, "ledger.ndjson"), runId: "read-model" },
    post: (m: ReadModelWorkerMessage) => { if (m.type === "log" && m.extra.instance === "neondrift") steps.push(m.step); },
  });
  closeReadModelFixture(t, () => ticker.release());
  ticker.start();
  for (let i = 0; i < TRIES; i++) {
    ticker.tick();
    ms += STEP_MS;
  }
  return { driftLedger, steps, pages };
}

test("W1-T19150: read_model.stall_escalated no longer recurs", (t) => {
  const f = fleet(t);
  assert.ok(f.steps.includes("read_model.not_installed"), "the declared instance waits as not installed");
  assert.ok(!f.steps.includes("read_model.stall_escalated"));
  assert.deepEqual(f.pages, []);
});

test("W1-T19150: the symptom is still recorded when its failure occurs", (t) => {
  // A mount present without its state folder is a real fault: it stalls and escalates.
  const again = fleetWithMount(t);
  assert.ok(again.steps.includes("read_model.stall_escalated"));
  assert.ok(again.pages.length >= 1);
});

function fleetWithMount(t: ReadModelFixtureScope) {
  const stateDir = readModelFixtureDir(t, "stall-escalated-fault-state");
  const coreLedger = join(readModelFixtureDir(t, "stall-escalated-fault-core"), "core", "state");
  const driftLedger = join(readModelFixtureDir(t, "stall-escalated-fault-mounts"), "neondrift", "state");
  mkdirSync(coreLedger, { recursive: true });
  mkdirSync(dirname(driftLedger), { recursive: true });
  writeFileSync(join(coreLedger, "ledger.ndjson"), `${JSON.stringify({ ts: new Date(T0).toISOString(), step: "run.start", run_id: "core" })}\n`);
  let ms = T0;
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  const steps: string[] = [];
  const pages: string[] = [];
  const issues: IssueGateway = { create: (title) => (pages.push(title), "https://github.com/acme/ops/issues/1") };
  const ticker = createReadModelTicker({
    stateDir, instances: [{ name: "core", ledgerDir: coreLedger }, { name: "neondrift", ledgerDir: driftLedger }],
    clock, holder: "stall-escalated-fault", oracle: "off", views: [],
    escalation: { issues, ledgerPath: join(stateDir, "ledger.ndjson"), runId: "read-model" },
    post: (m: ReadModelWorkerMessage) => { if (m.type === "log" && m.extra.instance === "neondrift") steps.push(m.step); },
  });
  closeReadModelFixture(t, () => ticker.release());
  ticker.start();
  for (let i = 0; i < TRIES; i++) {
    ticker.tick();
    ms += STEP_MS;
  }
  return { steps, pages };
}
