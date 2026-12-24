/**
 * W1-T18462: on 2026-12-23 a console image swap that host pressure had refused lost its turn to a code handoff at 14:10Z,
 * and again to one at 16:39Z, because each handoff counts as a restart and started the swap's 2 h wait again. The swap's own
 * age, read from the hold and replace rows the deploy tick writes, now bounds that wait.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import { buildDeployLogger, type ServeReplaceHold } from "#src/lib/deployer.js";
import { pauseFilePath } from "#src/lib/fleet-control.js";
import { appendLedger } from "#src/lib/ledger.js";
import { realLedgerFs } from "#src/lib/ledger-union.js";
import * as convergence from "#src/lib/serve-policy-convergence.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const { realServePolicyDeps, runServePolicyCycle } = convergence;

const MIN = 60_000;
const at = (hhmm: string) => Date.parse(`2026-12-23T${hhmm}:00.000Z`);
const RUNNING = "a".repeat(40), NEWEST = "b".repeat(40);
const PRESSURE: ServeReplaceHold = { held: "psi_some", detail: "host cpu pressure some avg10=41.20 over 25" };

/** A primary install whose ledger is written only through the real writers, each at its own time. */
function primary(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}serve-due-swap-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installPath = join(root, "install"), stateRoot = join(root, "primary-state"), stateDir = join(stateRoot, "state");
  mkdirSync(join(installPath, ".remudero"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(installPath, ".remudero", "daemon-instances.yaml"),
    `instances:\n  core:\n    primary: true\n    state_dir: ${stateRoot}\n    container_name: remudero-daemon\n`);
  const ledgerPath = join(stateDir, "ledger.ndjson");
  const serveRow = (ms: number, step: string) =>
    appendLedger(ledgerPath, { run_id: "SERVE", task_id: "SERVE", step, lane: "serve" }, { clock: fixedClock(ms) });
  return {
    ledgerPath, stateDir, stateRoot, seams: realServePolicyDeps({ installPath, stateRoot }), serveRow,
    /** A code reload: the supervisor's handoff, which counts as a restart. */
    reload: (ms: number) => { serveRow(ms - MIN, "serve.handoff_requested"); serveRow(ms, "serve.handoff_done"); },
  };
}

/** One watchdog tick at `nowMs`: serve runs RUNNING, NEWEST is published, and every ledger reading is the real one. */
function tick(p: ReturnType<typeof primary>, nowMs: number, over: { stop?: boolean; healthy?: boolean; pressure?: ServeReplaceHold } = {}) {
  let asked = 0, swapped = false;
  const deps = {
    ...p.seams,
    log: buildDeployLogger(p.ledgerPath, { out: () => {}, append: (path, line) => appendLedger(path, line, { clock: fixedClock(nowMs) }) }),
    now: () => nowMs,
    stopPresent: () => over.stop ?? false,
    serveHealthy: () => over.healthy ?? true,
    servePolicyDrift: () => [],
    serveMountPlanDrift: () => [],
    serveUnmountedInstances: () => [],
    serveImageInputs: () => ({ buildSha: swapped ? NEWEST : RUNNING, behind: swapped ? 0 : 1 }),
    newestBakedSha: () => NEWEST,
    imagePublished: () => true,
    replaceServe: () => {
      asked++;
      if (over.pressure) return over.pressure;
      swapped = true;
    },
    escalate: () => {},
  } as unknown as Parameters<typeof runServePolicyCycle>[0];
  const out = runServePolicyCycle(deps, { imageDriftOnly: true });
  return { asked, replaced: out.replaced, reason: out.reason };
}

/** Ticks every five minutes from `from` up to and not including `to`, none of which may replace serve. */
function heldTicks(p: ReturnType<typeof primary>, from: string, to: string) {
  for (let ms = at(from); ms < at(to); ms += 5 * MIN) {
    const held = tick(p, ms);
    assert.equal(held.asked, 0, `${new Date(ms).toISOString()}: ${held.reason}`);
  }
}

/** Move the live ledger into a gzipped rotation cut at `ms`, as the writer's rotation names it. */
function rotate(p: ReturnType<typeof primary>, ms: number) {
  writeFileSync(join(p.stateDir, `ledger.${new Date(ms).toISOString().replace(/[:.]/g, "-")}.ndjson.gz`), gzipSync(readFileSync(p.ledgerPath)));
  writeFileSync(p.ledgerPath, "");
}

/** Serve reloaded at 11:50Z and at 13:50Z; its swap was first held at 12:00Z, so it is due at 14:00Z. */
function dueSwap(t: TestContext) {
  const p = primary(t);
  p.reload(at("11:50"));
  heldTicks(p, "12:00", "13:50");
  p.reload(at("13:50"));
  return p;
}

test("W1-T18462 criterion 1: a code reload does not restart the wait of an image swap that is due", (t) => {
  const p = dueSwap(t);
  heldTicks(p, "13:55", "14:00");
  const due = tick(p, at("14:00"));
  assert.equal(due.replaced, true, due.reason);

  // The oldest rows sit two rotations back, the first cut more than the spacing before the newest.
  const rotated = primary(t);
  rotated.reload(at("11:50"));
  assert.equal(tick(rotated, at("12:00")).asked, 0);
  rotate(rotated, at("12:01"));
  rotated.reload(at("13:50"));
  rotate(rotated, at("14:05"));
  const afterRotation = tick(rotated, at("14:06"));
  assert.equal(afterRotation.replaced, true, afterRotation.reason);
});

test("W1-T18462 criterion 2: a due swap refused on pressure keeps its turn across a reload", (t) => {
  const p = dueSwap(t);
  const refused = tick(p, at("14:00"), { pressure: PRESSURE });
  assert.deepEqual([refused.asked, refused.replaced], [1, false]);
  assert.match(refused.reason, /fresh host pressure refused it \(psi_some/);
  p.reload(at("14:03"));
  const again = tick(p, at("14:05"), { pressure: PRESSURE });
  assert.deepEqual([again.asked, again.replaced], [1, false], again.reason);
  p.reload(at("14:08"));
  const clear = tick(p, at("14:10"));
  assert.equal(clear.replaced, true, clear.reason);
});

test("W1-T18462 criterion 3: a held swap names its age and its latest due time", (t) => {
  const p = primary(t);
  p.reload(at("11:50"));
  assert.match(tick(p, at("12:00")).reason, /this image swap has waited 0 min and is due at 2026-12-23T14:00:00\.000Z at the latest/);
  p.reload(at("13:20"));
  const held = tick(p, at("13:30"));
  assert.equal(held.asked, 0);
  assert.match(held.reason, /this image swap has waited 90 min and is due at 2026-12-23T14:00:00\.000Z at the latest, but serve restarted 10 min ago/);
  const lines = readFileSync(p.ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { step: string; reason?: string });
  assert.equal(lines.at(-1)!.step, "deploy.serve_policy_held");
  assert.equal(lines.at(-1)!.reason, held.reason, "the ledger row carries the same reason");
});

test("W1-T18462 criterion 4: invariant:first-swap-still-spaced — a new or unread swap waits out the restart spacing", (t) => {
  const fresh = primary(t);
  // An older build's swap, held long ago, lends its age to no other build.
  appendLedger(fresh.ledgerPath, { run_id: "DEPLOY-1", task_id: "DEPLOY", step: "deploy.serve_policy_held", reason: "held", drift: [],
    imageDrift: { expected: RUNNING, actual: "c".repeat(40), basis: "serve-inputs" } }, { clock: fixedClock(at("09:00")) });
  fresh.reload(at("11:50"));
  heldTicks(fresh, "12:00", "13:50");
  const spaced = tick(fresh, at("13:50"));
  assert.equal(spaced.replaced, true, `the restart spacing alone still releases it: ${spaced.reason}`);

  // The same ledger as a due swap, except that one rotation cannot be read: no due time, so the wait stands.
  const unread = dueSwap(t);
  mkdirSync(join(unread.stateDir, "ledger.2026-12-23T13-59-00-000Z.ndjson"));
  const seams = { ...unread.seams, serveLastRestartAtMs: () => at("13:50"), serveHandoffInProgress: () => false };
  const held = tick({ ...unread, seams }, at("14:00"));
  assert.equal(held.asked, 0);
  assert.match(held.reason, /serve restarted 10 min ago — an image-only replace waits out the 120 min restart spacing \(110 min left\)/);
  assert.doesNotMatch(held.reason, /at the latest/);
  assert.equal(tick(unread, at("14:00")).asked, 0, "with every reading real, the unread ledger holds it too");
});

test("W1-T18462: the swap's age is the oldest row for the running build, none is null, and an unread ledger is unknown", (t) => {
  const p = dueSwap(t);
  const seen = (actual: string) => p.seams.serveImageSwapFirstSeenAtMs!(actual);
  assert.equal(seen(RUNNING), at("12:00"));
  assert.equal(seen(NEWEST), null);
  const throwing = { ...realLedgerFs, existsSync: () => { throw new Error("EIO"); } };
  assert.equal(convergence.serveImageSwapFirstSeenMsFromLedger(p.stateDir, RUNNING, throwing), undefined, "a read that throws");
  mkdirSync(join(p.stateDir, "ledger.2026-12-23T13-59-00-000Z.ndjson"));
  assert.equal(seen(RUNNING), undefined, "a rotation that cannot be read");
});

test("W1-T18462 criterion 5: invariant:other-gates-stand — every other gate still holds a due swap", (t) => {
  const holds: Array<[string, RegExp, (p: ReturnType<typeof primary>) => Parameters<typeof tick>[2]]> = [
    ["STOP", /STOP is set/, () => ({ stop: true })],
    ["PAUSE", /PAUSE is set/, (p) => { writeFileSync(pauseFilePath(p.stateRoot), ""); return {}; }],
    ["a handoff in progress", /a serve handoff is in progress/, (p) => { p.serveRow(at("13:59"), "serve.handoff_requested"); return {}; }],
    ["an unhealthy serve", /serve is not healthy now/, () => ({ healthy: false })],
    ["the failure back-off", /backing off/, (p) => { p.seams.recordServePolicyFailure!("launcher failed", at("13:30")); return {}; }],
  ];
  for (const [name, reason, arrange] of holds) {
    const p = dueSwap(t);
    const held = tick(p, at("14:00"), arrange(p));
    assert.equal(held.asked, 0, name);
    assert.match(held.reason, reason, name);
  }
  assert.equal(tick(dueSwap(t), at("14:00")).asked, 1, "with no gate set the same swap goes ahead");
});
