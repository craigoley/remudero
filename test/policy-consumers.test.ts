// W1-T253 (P37 CONSUMERS): every operating constant the W1-T252 substrate collected into
// plan/policy.yaml (proof timeout, prune grace, poll interval, headroom curve, sweep
// staleDays/strikeCap/wipLimit, drain max, launchd ThrottleInterval) now reads from the
// LOADED policy at its consumer site — never a source literal. The invariant is ONE property
// across all six sites (review.ts/worker.ts/daemon.ts/sweep.ts/drain.ts/launchd.ts): no
// collected constant resolves from a literal. It is UNSATISFIABLE PIECEWISE — this file is
// the guard that enumerates every site and fails if any one still does.
//
// Two mechanisms, per VERIFY-FROM-SOURCE findings (daemon.ts's own file header: "this pure
// module never touches the filesystem", Rule 16's headless/live split):
//   - review.ts, worker.ts, sweep.ts, launchd.ts self-load the policy (policy.ts's
//     loadDefaultPolicy — a self-locating, memoized readFileSync) as their default's source,
//     because none of them is documented fs-free and none is imported at the VALUE level by
//     daemon.ts (whose own fs-free promise a transitive fs read would silently break).
//   - daemon.ts and drain.ts (drain.ts IS imported at the value level by daemon.ts) keep their
//     internal DEFAULT_* as the fs-free safety net for a direct/test caller, and the REAL `rmd
//     daemon`/`rmd drain` CLI entries (run-task.ts's daemonCommand/drainCommand) load the
//     policy and thread the resolved value in EXPLICITLY on every real invocation — proven
//     here by SOURCE assertions, the same technique test/mounts-wiring.test.ts already uses
//     for an identical "used to be a literal, now reads a table" proof.
import assert from "node:assert/strict";
import fs, { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { decideAlertPoll, runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import { validatePolicy } from "#src/lib/policy.js";
import { loadPlan } from "#src/lib/plan.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { daemonCommand, headroomPolicyFromCurve } from "#src/run-task.js";
import { loadPolicy, policyPath } from "../src/lib/policy.js";
import { execWhitelistedProof, type ProofSpawner, type WhitelistedProof } from "../src/lib/review.js";
import { DEFAULT_PRUNE_GRACE_MS } from "../src/lib/worker.js";
import { DEFAULT_POLL_INTERVAL_MS, buildDefaultHeadroomPolicy, resolveHeadroomLimitPct } from "../src/lib/daemon.js";
import { DEFAULT_SWEEP_POLICY } from "../src/lib/sweep.js";
import { DEFAULT_MAX } from "../src/lib/drain.js";
import { generateLaunchdPlist } from "../src/lib/launchd.js";
// @source-text-subject: this file pins WHERE the daemon verb's wiring lives in source; the verb moved from src/run-task.ts to src/cli/commands/daemon.ts (W1-T9333), so it reads both.

const SHIPPED = loadPolicy(policyPath(REPO_ROOT));
const runTaskSrc = readFileSync(fileURLToPath(new URL("../src/cli/commands/daemon.ts", import.meta.url)), "utf8") + "\n" + readFileSync(fileURLToPath(new URL("../src/run-task.ts", import.meta.url)), "utf8");

async function alertPollTicks(t: TestContext, extra: Partial<DaemonDeps>) {
  const { dir } = ownedFixtureDir(t, "policy-alert-poll");
  const planPath = join(dir, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const rows: Array<Record<string, unknown>> = [];
  const calls: number[] = [];
  let sleeps = 0;
  await runDaemon(loadPlan(planPath), {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => () => false,
    checkStop: () => sleeps >= 3 ? "test done" : undefined,
    runOne: async () => { throw new Error("empty plan"); },
    sleep: async () => { sleeps++; },
    log: (step, fields) => { rows.push({ step, ...fields }); },
    inboxResponder: { scope: { repository: "acme/widget" }, ledgerPath: join(dir, "ledger.ndjson"),
      threadStorePath: join(dir, "inbox-threads.jsonl"), readItems: () => [], reframe: () => {} },
    alertPoll: async () => {
      calls.push(sleeps);
      return { state: "ok", visibility: "public", counts: {}, unreadable: [], sources_read: 3,
        escalated: 0, captured: 0, inbox_added: 0 };
    },
    ...extra,
  }, { laneCount: 1 });
  return { rows, calls, sleeps };
}

test("alertPoll.enabled: daemonCommand reads the switch FROM the loaded policy", async (t) => {
  const policyFile = policyPath(REPO_ROOT);
  const committedPolicy = readFileSync(policyFile, "utf8");
  for (const enabled of [false, true, undefined]) {
    await t.test(`enabled=${enabled ?? "absent"}`, async (t) => {
      const { dir } = ownedFixtureDir(t, "policy-alert-poll-command");
      mkdirSync(join(dir, "state"));
      const planPath = join(dir, "tasks.yaml");
      writeFileSync(planPath, "[]\n");
      const raw = parseYaml(committedPolicy);
      if (enabled === undefined) delete raw.alertPoll;
      else raw.alertPoll.enabled.value = enabled;
      const policyText = stringifyYaml(raw);
      const originalRead = fs.readFileSync as (...args: unknown[]) => unknown;
      // Supply operator-edited policy bytes at the filesystem boundary; the command still loads and validates them.
      const read = t.mock.method(fs, "readFileSync", ((...args: unknown[]) =>
        args[0] === policyFile ? policyText : originalRead(...args)) as typeof fs.readFileSync);
      syncBuiltinESMExports();
      let reached = false;
      try {
        const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
          config: { root: dir, claudeBin: "/bin/true" },
          repoRoot: REPO_ROOT,
          startGithubAppRefresh: () => ({ armed: false }),
          applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
          checkStop: () => "test holds boot work",
          checkPause: () => undefined,
          readRunChildMode: () => "off",
          buildSweepHook: () => async () => {},
          buildSweepLightHook: () => async () => {},
          runDaemon: async (_plan, deps) => {
            reached = true;
            assert.equal(deps.alertPollEnabled, enabled ?? true);
            const { calls, rows } = await alertPollTicks(t, { alertPollEnabled: deps.alertPollEnabled });
            assert.deepEqual(calls, enabled === false ? [] : [0]);
            assert.equal(rows.filter((row) => row.step === "ops.alert_poll").length, enabled === false ? 0 : 1);
            return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
          },
        });
        assert.equal(code, 0);
        assert.equal(reached, true, "the command must reach the daemon dependency consumer");
      } finally {
        read.mock.restore();
        syncBuiltinESMExports();
      }
    });
  }
});

test("an enabled alert poll fires on the first idle tick as before", async (t) => {
  for (const extra of [{ alertPollEnabled: SHIPPED.values.alertPoll.enabled }, {}]) {
    const { rows, calls, sleeps } = await alertPollTicks(t, extra);
    assert.equal(sleeps, 3);
    assert.deepEqual(calls, [0], "first tick polls; later ticks inside the interval do not");
    assert.equal(rows.filter((row) => row.step === "ops.alert_poll").length, 1);
    assert.ok(rows.some((row) => row.step === "daemon.idle"));
  }
});

test("decideAlertPoll with enabled true or absent matches the pre-switch decision", () => {
  const raw = parseYaml(readFileSync(policyPath(REPO_ROOT), "utf8"));
  const enabled = validatePolicy(raw).values.alertPoll.enabled;
  delete raw.alertPoll;
  const absent = validatePolicy(raw).values.alertPoll.enabled;
  const now = new Date("2026-01-01T12:00:00.000Z");
  const cases = [
    { idle: false, lastPollIso: undefined, expected: { fire: false, reason: "daemon is not idle" } },
    { idle: true, lastPollIso: undefined, expected: { fire: true, reason: "no prior poll recorded — first run" } },
    { idle: true, lastPollIso: "unreadable", expected: { fire: false, reason: "last poll timestamp unreadable — failing closed" } },
    { idle: true, lastPollIso: "2026-01-01T11:30:00.000Z", expected: { fire: false, reason: "polled 30.0m ago — under the 60m interval" } },
    { idle: true, lastPollIso: "2026-01-01T13:00:00.000Z", expected: { fire: false, reason: "polled -60.0m ago — under the 60m interval" } },
    { idle: true, lastPollIso: "2026-01-01T11:00:00.000Z", expected: { fire: true, reason: "last poll 60.0m ago — interval elapsed" } },
  ];
  assert.equal(enabled, true);
  assert.equal(absent, true);
  for (const policyEnabled of [enabled, absent]) {
    for (const { expected, ...input } of cases) {
      assert.deepEqual(decideAlertPoll({ ...input, now, minIntervalMinutes: 60, enabled: policyEnabled }), expected);
    }
  }
});

test("a disabled alert poll neither calls the poll nor writes an ops.alert_poll row", async (t) => {
  const raw = parseYaml(readFileSync(policyPath(REPO_ROOT), "utf8"));
  raw.alertPoll = { enabled: { value: false, origin: "lifted:src/lib/daemon.ts:5362" } };
  const alertPollEnabled = validatePolicy(raw).values.alertPoll.enabled;
  assert.equal(alertPollEnabled, false);
  for (const readLedgerLines of [() => [], () => ["{torn", JSON.stringify({ step: "ops.alert_poll", repo: "acme/widget", ts: "unreadable", sources_read: 3 })]]) {
    const { rows, calls, sleeps } = await alertPollTicks(t, { alertPollEnabled, readLedgerLines });
    assert.equal(sleeps, 3, "disabled polling leaves the daemon's idle loop running");
    assert.deepEqual(calls, []);
    assert.deepEqual(rows.filter((row) => row.step === "ops.alert_poll"), []);
  }
});

// ── review.ts: proof timeout ────────────────────────────────────────────────────────────

test("W1-T253: execWhitelistedProof's DEFAULT timeout reads plan/policy.yaml's proofTimeoutMs — an explicit override still wins, and it is never the stale 30000 literal", () => {
  const wp: WhitelistedProof = { kind: "grep", command: "grep", args: ["-n", "x", "f.txt"], label: "x in f.txt" };
  let observed: number | undefined;
  const capturingSpawner: ProofSpawner = (_cmd, _args, _cwd, timeoutMs) => {
    observed = timeoutMs;
    return "f.txt:1:x\n";
  };

  execWhitelistedProof(wp, "/tmp", undefined, capturingSpawner);
  // W1-T374: the INVARIANT (the default equals the LOADED policy's proofTimeoutMs) is what this
  // test exists for and holds at any legitimately retuned value — the standing literal pin this
  // line used to also carry (asserting the shipped figure directly) is gone, on purpose.
  assert.equal(observed, SHIPPED.values.proofTimeoutMs, "the default must equal the LOADED policy's proofTimeoutMs");
  assert.notEqual(observed, 30_000, "the pre-existing 30000/DEFAULT_PROOF_TIMEOUT_MS literal must never gate this");

  execWhitelistedProof(wp, "/tmp", 12_345, capturingSpawner);
  assert.equal(observed, 12_345, "an explicit override still wins over the policy default");
});

// ── worker.ts: prune grace ──────────────────────────────────────────────────────────────

test("W1-T253: worker.ts's DEFAULT_PRUNE_GRACE_MS reads plan/policy.yaml's pruneGraceMs, not a source literal", () => {
  assert.equal(DEFAULT_PRUNE_GRACE_MS, SHIPPED.values.pruneGraceMs);
});

// ── sweep.ts: staleDays / strikeCap / wipLimit / dispatchLanes / dailyCostCeilingUsd ────

test("W1-T253: sweep.ts's DEFAULT_SWEEP_POLICY.staleDays/strikeCap/wipLimit read plan/policy.yaml's sweep row, not source literals", () => {
  assert.equal(DEFAULT_SWEEP_POLICY.staleDays, SHIPPED.values.sweep.staleDays);
  assert.equal(DEFAULT_SWEEP_POLICY.strikeCap, SHIPPED.values.sweep.strikeCap);
  assert.equal(DEFAULT_SWEEP_POLICY.wipLimit, SHIPPED.values.sweep.wipLimit);
});

// W1-T325 relocated dispatchLanes out of DEFAULT_SWEEP_POLICY (a relocation, not a retune, at the
// time it moved) — see plan/policy.yaml's own sweep.dispatchLanes row for the retune history
// since (W1-T344, and the operator-directed N=3 experiment and revert). W1-T374 removed the
// standing literal pin this test used to also carry: the assertion below is the INVARIANT — the
// consumer equals SHIPPED.values, i.e. the value is LIFTED rather than a source literal — and it
// holds at ANY value, so it is untouched by every future retune. The row's current figure lives
// in plan/policy.yaml and its own history comment, never here.
test("W1-T325/W1-T344: sweep.ts's DEFAULT_SWEEP_POLICY.dispatchLanes reads plan/policy.yaml's sweep.dispatchLanes row, not a source literal", () => {
  assert.equal(DEFAULT_SWEEP_POLICY.dispatchLanes, SHIPPED.values.sweep.dispatchLanes);
});

// W1-T330: dailyCostCeilingUsd joins its siblings above — a relocation of the pre-existing
// source literal, not a retune at the time it moved (the figure was raised from 150 to 500 on
// 2026-08-04, the day the cost governor first fired in production — see plan/policy.yaml's own
// row for that history). W1-T374 removed the standing literal pin this test used to also carry:
// the assertion below is the INVARIANT and holds at any value, so a later plan-data retune of
// this row no longer requires a test edit.
test("W1-T330: sweep.ts's DEFAULT_SWEEP_POLICY.dailyCostCeilingUsd reads plan/policy.yaml's sweep.dailyCostCeilingUsd row, not a source literal", () => {
  assert.equal(DEFAULT_SWEEP_POLICY.dailyCostCeilingUsd, SHIPPED.values.sweep.dailyCostCeilingUsd);
});

// ── launchd.ts: ThrottleInterval (net-new — emission-from-policy, not literal-removal) ──

test("W1-T253: generateLaunchdPlist's ThrottleInterval reads plan/policy.yaml's launchd.throttleIntervalS by default, and a caller-supplied value overrides it", () => {
  const VALID = {
    rmdBin: "/Users/op/Remudero/daemon-install/bin/rmd",
    installRoot: "/Users/op/Remudero/daemon-install",
    installRootExists: true,
    root: "/Users/op/Remudero",
  };
  const defaulted = generateLaunchdPlist(VALID);
  assert.match(
    defaulted,
    new RegExp(`<key>ThrottleInterval</key>\\s*<integer>${SHIPPED.values.launchd.throttleIntervalS}</integer>`),
  );
  const overridden = generateLaunchdPlist({ ...VALID, throttleIntervalS: SHIPPED.values.launchd.throttleIntervalS + 1 });
  assert.match(
    overridden,
    new RegExp(`<key>ThrottleInterval</key>\\s*<integer>${SHIPPED.values.launchd.throttleIntervalS + 1}</integer>`),
  );
});

// ── daemon.ts + drain.ts: fs-free by design (see file header) — the CLI entries thread the
// loaded policy in explicitly. daemon.ts's/drain.ts's own DEFAULT_* stays the fs-free
// fallback for a direct/test caller (proven equal to the shipped policy below); the REAL
// wiring is proven at the run-task.ts source level, the same technique
// test/mounts-wiring.test.ts already uses for an identical literal-to-table rewiring. ────

test("W1-T253: daemon.ts's DEFAULT_POLL_INTERVAL_MS (its fs-free fallback) still matches the shipped policy's pollIntervalMs", () => {
  assert.equal(DEFAULT_POLL_INTERVAL_MS, SHIPPED.values.pollIntervalMs);
});

test("W1-T253: drain.ts's DEFAULT_MAX (its fs-free fallback) still matches the shipped policy's drain.max", () => {
  assert.equal(DEFAULT_MAX, SHIPPED.values.drain.max);
});

test("W1-T253: daemonCommand reads pollIntervalMs + the headroom curve FROM the loaded policy, never daemon.ts's fs-free literal defaults", () => {
  assert.match(
    runTaskSrc,
    /const policy = loadPolicy\(policyPath\(repoRoot\)\);/,
    "daemonCommand must load plan/policy.yaml",
  );
  assert.match(
    runTaskSrc,
    /pollIntervalMs:\s*pollIdx >= 0 \? Number\(rest\[pollIdx \+ 1\]\) : policy\.values\.pollIntervalMs,/,
    "pollIntervalMs must default from the loaded policy, not DEFAULT_POLL_INTERVAL_MS",
  );
  assert.doesNotMatch(
    runTaskSrc,
    /pollIntervalMs:\s*pollIdx >= 0 \? Number\(rest\[pollIdx \+ 1\]\) : DEFAULT_POLL_INTERVAL_MS,/,
    "the old DEFAULT_POLL_INTERVAL_MS-literal fallback must be gone",
  );
  assert.match(
    runTaskSrc,
    /headroomPolicy:\s*headroomPolicyFromCurve\(policy\.values\.headroom\.curve\),/,
    "headroomPolicy must be built from the loaded policy's curve",
  );
});

test("W1-T253: drainCommand and daemonCommand's --dry-run preview read drain.max FROM the loaded policy, never drain.ts's fs-free literal default", () => {
  assert.match(
    runTaskSrc,
    /const drainMax = loadPolicy\(policyPath\(repoRoot\)\)\.values\.drain\.max;/,
    "drainCommand must load plan/policy.yaml's drain.max",
  );
  assert.match(
    runTaskSrc,
    /max:\s*maxIdx >= 0 \? Number\(rest\[maxIdx \+ 1\]\) : drainMax,/,
    "drainCommand's max must default from the loaded policy, not DRAIN_DEFAULT_MAX",
  );
  assert.doesNotMatch(runTaskSrc, /: DRAIN_DEFAULT_MAX/, "the old DRAIN_DEFAULT_MAX-literal fallback must be gone");
  assert.match(
    runTaskSrc,
    /max:\s*opts\.max \?\? policy\.values\.drain\.max\s*\}/,
    "daemonCommand's --dry-run preview must also default from the loaded policy",
  );
});

test("W1-T253: headroomPolicyFromCurve converts the SHIPPED policy's curve (null catch-all) into daemon.ts's HeadroomPolicy shape (Infinity catch-all) at the SAME values buildDefaultHeadroomPolicy's fs-free fallback carries", () => {
  const converted = headroomPolicyFromCurve(SHIPPED.values.headroom.curve);
  const fallback = buildDefaultHeadroomPolicy();
  assert.deepEqual(converted, fallback, "today's shipped policy and daemon.ts's fs-free fallback must agree");
  assert.equal(converted[converted.length - 1].maxHoursToReset, Infinity, "the catch-all rung maps null -> Infinity");
  assert.equal(resolveHeadroomLimitPct(1, converted), 100, "inside the final day the ceiling relaxes to 100%");
  assert.equal(resolveHeadroomLimitPct(48, converted), SHIPPED.values.headroom.reservePct, "otherwise it holds at the reserve");
});

// ── The atomic-coupling guard: enumerate EVERY collected-constant site in one place — a
// wiring only a SUBSET of the six files leaves this red, which is the point (W1-T253's
// design note: "unsatisfiable piecewise"). ─────────────────────────────────────────────

test("W1-T253 GUARD: no collected operating constant resolves from a source literal — every site above reads the loaded policy", () => {
  // review.ts's proofTimeoutMs is deliberately ABSENT from this table: W1-T253 removed its
  // source-level DEFAULT_PROOF_TIMEOUT_MS literal entirely in favour of a read of the policy
  // itself, so there is no independent consumer constant left to enumerate here — the real
  // "reads the policy, not a literal" proof for that site is the capturing-spawner test above,
  // which observes the EXECUTOR's effective timeout directly rather than a second copy of it.
  const sites: Array<{ site: string; actual: unknown; expected: unknown }> = [
    { site: "worker.ts pruneGraceMs", actual: DEFAULT_PRUNE_GRACE_MS, expected: SHIPPED.values.pruneGraceMs },
    { site: "daemon.ts pollIntervalMs (fs-free fallback)", actual: DEFAULT_POLL_INTERVAL_MS, expected: SHIPPED.values.pollIntervalMs },
    { site: "sweep.ts staleDays", actual: DEFAULT_SWEEP_POLICY.staleDays, expected: SHIPPED.values.sweep.staleDays },
    { site: "sweep.ts strikeCap", actual: DEFAULT_SWEEP_POLICY.strikeCap, expected: SHIPPED.values.sweep.strikeCap },
    { site: "sweep.ts wipLimit", actual: DEFAULT_SWEEP_POLICY.wipLimit, expected: SHIPPED.values.sweep.wipLimit },
    { site: "sweep.ts dispatchLanes", actual: DEFAULT_SWEEP_POLICY.dispatchLanes, expected: SHIPPED.values.sweep.dispatchLanes },
    { site: "sweep.ts dailyCostCeilingUsd", actual: DEFAULT_SWEEP_POLICY.dailyCostCeilingUsd, expected: SHIPPED.values.sweep.dailyCostCeilingUsd },
    { site: "drain.ts max (fs-free fallback)", actual: DEFAULT_MAX, expected: SHIPPED.values.drain.max },
  ];
  for (const { site, actual, expected } of sites) {
    assert.equal(actual, expected, `${site} must equal the LOADED policy's value, not a stale literal`);
  }
  // daemon.ts's/drain.ts's REAL (fs-free) wiring is threaded at the CLI entry — proven above
  // by the daemonCommand/drainCommand source assertions; launchd.ts's net-new ThrottleInterval
  // is proven above by generateLaunchdPlist's own default+override assertions.
  assert.match(runTaskSrc, /const policy = loadPolicy\(policyPath\(repoRoot\)\);/);
  assert.match(runTaskSrc, /const drainMax = loadPolicy\(policyPath\(repoRoot\)\)\.values\.drain\.max;/);
});
