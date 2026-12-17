import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import * as recovery from "#src/lib/stale-fix-dispatch-recovery.js";
import {
  STALE_FIX_DISPATCH_RECEIPT_STEP,
  decideStaleFixDispatchRecovery,
  staleFixDispatchRecoveryReceipt,
  staleFixDispatchShadowInputs,
  withStaleFixDispatchShadow,
  type StaleFixDispatchExpected,
  type StaleFixDispatchFacts,
} from "#src/lib/stale-fix-dispatch-recovery.js";
import { readPrOwnerLedgerProjection } from "#src/lib/pr-owner-ledger.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HEAD = "a".repeat(40);
const HEAD_PLUS_ONE = "b".repeat(40);
const BASE = "c".repeat(40);
const PRIOR_CLAIM = "SWEEP-1:fix-claim:4851:1794000000000";
const INVOCATION = "RECOVER-1";
const meta = { actor: "operator", nowIso: "2026-11-11T00:00:00.000Z", reason: "worker gone" };

function expected(over: Partial<StaleFixDispatchExpected> = {}): StaleFixDispatchExpected {
  return {
    repo: "acme/remudero",
    prNumber: 4851,
    taskId: "W1-TSTALE",
    dispatchRunId: "FIX-1",
    dispatchRoundId: "round-1",
    headSha: HEAD,
    baseSha: BASE,
    branch: "run-W1-TSTALE-1",
    authorizationId: "AUTH-1",
    recoveryInvocationRunId: INVOCATION,
    ...over,
  };
}

function facts(over: Partial<StaleFixDispatchFacts> = {}): StaleFixDispatchFacts {
  const { recoveryInvocationRunId: _i, priorFixBranchClaimRunId: _p, ...observed } = expected();
  return {
    observed,
    latestDispatch: { runId: "FIX-1", roundId: "round-1", ts: "2026-11-10T00:00:00.000Z" },
    process: { state: "dead", pid: 4242, host: "host-a", startedAt: "2026-11-10T00:00:00.000Z" },
    descendants: { state: "none" },
    cwdCensus: { state: "clear" },
    fixBranchClaim: { state: "clear" },
    dispatchClaim: { state: "clear" },
    preservation: { state: "published", recoveryRef: "refs/rmd-recovery/W1-TSTALE/1", sha: "d".repeat(40) },
    ledgerRead: { ok: true },
    ...over,
  };
}

const reclaimedPrior = (over: Record<string, unknown> = {}) => ({
  run_id: PRIOR_CLAIM,
  dispatchRunId: "FIX-1",
  claimMs: 1794000000000,
  host: "host-a",
  pid: 4242,
  startedAt: "2026-11-10T00:00:00.000Z",
  rawSha256: "e".repeat(64),
  compareAndReclaim: "matched" as const,
  ...over,
});

const observedWith = (over: Record<string, unknown>) => ({ ...facts().observed, ...over });

test("W1-T12113 identity mismatch holds", () => {
  assert.deepEqual(decideStaleFixDispatchRecovery(expected(), facts()), { kind: "recover" });
  assert.deepEqual(
    decideStaleFixDispatchRecovery(expected(), facts({ preservation: { state: "nothing_to_preserve", headContained: true } })),
    { kind: "recover" },
  );
  // An exact new claim owned by this invocation recovers.
  assert.deepEqual(
    decideStaleFixDispatchRecovery(expected(), facts({ fixBranchClaim: { state: "held", holderRunId: INVOCATION } })),
    { kind: "recover" },
  );
  // A dead same-host claim for the exact prior dispatch, compare-and-reclaimed, recovers.
  const reclaiming = expected({ priorFixBranchClaimRunId: PRIOR_CLAIM });
  assert.deepEqual(
    decideStaleFixDispatchRecovery(reclaiming, facts({
      fixBranchClaim: { state: "held", holderRunId: INVOCATION, reclaimedPrior: reclaimedPrior() },
    })),
    { kind: "recover" },
  );

  const cases: Array<[string, StaleFixDispatchExpected, StaleFixDispatchFacts]> = [
    ["ledger_unreadable", expected(), facts({ ledgerRead: { ok: false, unread: ["ledger.x.ndjson.gz"] } })],
    ["ledger_unreadable", expected(), facts({ latestDispatch: undefined })],
    ["authorization_missing", expected({ authorizationId: undefined }), facts()],
    ["identity_mismatch:repo", expected(), facts({ observed: observedWith({ repo: "acme/other" }) })],
    ["identity_mismatch:pr", expected(), facts({ observed: observedWith({ prNumber: 4852 }) })],
    ["identity_mismatch:task", expected(), facts({ observed: observedWith({ taskId: "W1-TOTHER" }) })],
    ["identity_mismatch:run", expected(), facts({ observed: observedWith({ dispatchRunId: "FIX-2" }) })],
    ["identity_mismatch:round", expected(), facts({ observed: observedWith({ dispatchRoundId: "round-2" }) })],
    ["identity_mismatch:head", expected(), facts({ observed: observedWith({ headSha: HEAD_PLUS_ONE }) })],
    ["identity_mismatch:head", expected({ headSha: "abc123" }), facts({ observed: observedWith({ headSha: "abc123" }) })],
    ["identity_mismatch:base", expected(), facts({ observed: observedWith({ baseSha: "f".repeat(40) }) })],
    ["identity_mismatch:branch", expected(), facts({ observed: observedWith({ branch: "run-W1-TSTALE-2" }) })],
    ["identity_mismatch:authorization", expected(), facts({ observed: observedWith({ authorizationId: "AUTH-2" }) })],
    ["newer_dispatch", expected(), facts({ latestDispatch: { runId: "FIX-2", ts: "2026-11-10T01:00:00.000Z" } })],
    ["process_alive", expected(), facts({ process: { state: "alive", pid: 4242, host: "host-a" } })],
    ["process_reused", expected(), facts({ process: { state: "reused", pid: 4242, host: "host-a" } })],
    ["process_unknown", expected(), facts({ process: { state: "unknown", pid: 4242 } })],
    ["process_foreign_host", expected(), facts({ process: { state: "foreign_host", pid: 4242, host: "host-b" } })],
    ["liveness_unrecorded", expected(), facts({ process: { state: "unrecorded" } })],
    ["liveness_unrecorded", expected(), facts({ process: { state: "dead" } })],
    ["descendants_present", expected(), facts({ descendants: { state: "present", pids: [4243] } })],
    ["descendants_unknown", expected(), facts({ descendants: { state: "unknown" } })],
    ["cwd_occupied", expected(), facts({ cwdCensus: { state: "occupied" } })],
    ["cwd_unknown", expected(), facts({ cwdCensus: { state: "unknown" } })],
    ["competing_branch_claim_held", expected(), facts({ fixBranchClaim: { state: "held", holderRunId: "OTHER-RUN" } })],
    ["branch_claim_unknown", expected(), facts({ fixBranchClaim: { state: "unknown" } })],
    ["stale_claim_identity_mismatch", expected(), facts({
      fixBranchClaim: { state: "held", holderRunId: INVOCATION, reclaimedPrior: reclaimedPrior() },
    })],
    ["stale_claim_identity_mismatch", reclaiming, facts({
      fixBranchClaim: { state: "held", holderRunId: INVOCATION, reclaimedPrior: reclaimedPrior({ compareAndReclaim: "mismatch" }) },
    })],
    ["stale_claim_identity_mismatch", reclaiming, facts({
      fixBranchClaim: { state: "held", holderRunId: INVOCATION, reclaimedPrior: reclaimedPrior({ claimMs: 1 }) },
    })],
    ["stale_claim_identity_mismatch", reclaiming, facts({
      fixBranchClaim: { state: "held", holderRunId: INVOCATION, reclaimedPrior: reclaimedPrior({ dispatchRunId: "FIX-0" }) },
    })],
    ["stale_claim_liveness_unknown", reclaiming, facts({
      fixBranchClaim: { state: "held", holderRunId: INVOCATION, reclaimedPrior: reclaimedPrior({ host: "host-b" }) },
    })],
    ["stale_claim_liveness_unknown", reclaiming, facts({
      fixBranchClaim: { state: "held", holderRunId: INVOCATION, reclaimedPrior: reclaimedPrior({ pid: 9999 }) },
    })],
    ["stale_claim_liveness_unknown", reclaiming, facts({
      fixBranchClaim: { state: "held", holderRunId: INVOCATION, reclaimedPrior: reclaimedPrior({ startedAt: "2026-11-10T05:00:00.000Z" }) },
    })],
    ["dispatch_claim_held", expected(), facts({ dispatchClaim: { state: "held", holder: "refs/rmd-dispatch/W1-TSTALE" } })],
    ["dispatch_claim_unknown", expected(), facts({ dispatchClaim: { state: "unknown" } })],
    ["preservation_failed", expected(), facts({ preservation: { state: "failed", reason: "push refused" } })],
    ["preservation_unknown", expected(), facts({ preservation: { state: "unknown", reason: "not gathered" } })],
    ["preservation_unknown", expected(), facts({ preservation: { state: "published", recoveryRef: "refs/heads/x", sha: HEAD } })],
  ];
  for (const [reason, exp, fact] of cases) {
    assert.deepEqual(decideStaleFixDispatchRecovery(exp, fact), { kind: "hold", reason }, reason);
  }
});

test("W1-T12113 recovery receipt is stable", () => {
  const held = staleFixDispatchRecoveryReceipt(expected(), facts({ process: { state: "alive", pid: 4242, host: "host-a" } }), meta);
  const released = staleFixDispatchRecoveryReceipt(expected(), facts(), { ...meta, nowIso: "2026-11-11T01:00:00.000Z" });
  assert.equal(held.outcome, "held");
  assert.equal(held.hold_reason, "process_alive");
  assert.equal(released.outcome, "released");
  assert.equal(released.hold_reason, undefined);
  assert.match(released.recovery_id, /^[0-9a-f]{64}$/);
  assert.equal(held.recovery_id, released.recovery_id);
  assert.notEqual(
    staleFixDispatchRecoveryReceipt(expected({ authorizationId: "AUTH-2" }), facts(), meta).recovery_id,
    released.recovery_id,
  );
  assert.notEqual(
    staleFixDispatchRecoveryReceipt(expected({ dispatchRunId: "FIX-2" }), facts(), meta).recovery_id,
    released.recovery_id,
  );
  assert.deepEqual(
    { ...released, liveness: undefined, preservation: undefined },
    {
      step: STALE_FIX_DISPATCH_RECEIPT_STEP,
      recovery_id: released.recovery_id,
      repo: "acme/remudero",
      pr_number: 4851,
      task_id: "W1-TSTALE",
      prior_run_id: "FIX-1",
      prior_round_id: "round-1",
      prior_dispatch_ts: "2026-11-10T00:00:00.000Z",
      head_sha: HEAD,
      base_sha: BASE,
      branch: "run-W1-TSTALE-1",
      authorization_id: "AUTH-1",
      liveness: undefined,
      preservation: undefined,
      actor: "operator",
      ts: "2026-11-11T01:00:00.000Z",
      reason: "worker gone",
      outcome: "released",
    },
  );
  assert.equal(STALE_FIX_DISPATCH_RECEIPT_STEP, "pr_owner.recovery_receipt");
  assert.equal(released.liveness.process.state, "dead");
  assert.equal(released.liveness.cwd_census.state, "clear");
  assert.equal(released.preservation.state, "published");

  // A plan-only PR (changed paths only under plan/) decides and builds a receipt exactly like a code PR.
  const plan = { taskId: "W1-TPLANONLY", branch: "run-W1-TPLANONLY-1", changedPaths: ["plan/tasks.d/W1-TPLANONLY.yaml"] };
  const planOnly = expected({ taskId: plan.taskId, branch: plan.branch });
  const planFacts = facts({ observed: observedWith({ taskId: plan.taskId, branch: plan.branch }) });
  assert.ok(plan.changedPaths.every((path) => path.startsWith("plan/")));
  assert.deepEqual(decideStaleFixDispatchRecovery(planOnly, planFacts), { kind: "recover" });
  assert.deepEqual(
    decideStaleFixDispatchRecovery(planOnly, { ...planFacts, process: { state: "alive", pid: 4242, host: "host-a" } }),
    { kind: "hold", reason: "process_alive" },
  );
  const planReceipt = staleFixDispatchRecoveryReceipt(planOnly, planFacts, meta);
  assert.deepEqual(Object.keys(planReceipt).sort(), Object.keys(staleFixDispatchRecoveryReceipt(expected(), facts(), meta)).sort());
  assert.equal(planReceipt.outcome, "released");
  assert.equal(planReceipt.task_id, plan.taskId);
  for (const receipt of [held, released, planReceipt]) {
    for (const forbidden of ["credit", "credited", "merge", "merged", "fix.done", "fix_done", "status"]) {
      assert.equal(Object.hasOwn(receipt, forbidden), false, forbidden);
    }
  }
});

function recoveryReceiptWithProcess(t: TestContext, readCwd: () => string) {
  const { opendirSync, readlinkSync, readFileSync: readFile } = fs;
  const entries = [{ name: "4243" }];
  const denied = () => Object.assign(new Error("proc access denied"), { code: "EACCES" });
  t.mock.method(fs, "opendirSync", (...args: Parameters<typeof opendirSync>) => {
    if (args[0] !== "/proc") return opendirSync(...args);
    return { readSync: () => entries.shift() ?? null, closeSync() {} };
  });
  t.mock.method(fs, "readlinkSync", (...args: Parameters<typeof readlinkSync>) =>
    args[0] === join("/proc", "4243", "cwd") ? readCwd() : readlinkSync(...args));
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof readFile>) => {
    if (args[0] === join("/proc", "4243", "status")) throw denied();
    return Reflect.apply(readFile, fs, args);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const cwdCensus = recovery.readStaleFixDispatchCwdCensus("/owner");
  return staleFixDispatchRecoveryReceipt(expected(), facts({ cwdCensus }), meta);
}

test("an unreadable cwd census names its reason and the pid it could not read", (t) => {
  const receipt = recoveryReceiptWithProcess(t, () => {
    throw Object.assign(new Error("cwd denied"), { code: "EACCES" });
  });
  assert.equal(receipt.outcome, "held");
  assert.equal(receipt.hold_reason, "cwd_unknown");
  assert.deepEqual(receipt.liveness.cwd_census, {
    state: "unknown",
    reason: "cwd_unreadable",
    pid: 4243,
    detail: "cwd_unreadable pid=4243 errno=EACCES uid=unreadable",
  });
  assert.deepEqual(recovery.staleFixDispatchCwdCensus({ state: "unknown", scanned: 1, reason: "cwd_unreadable" }), {
    state: "unknown", reason: "cwd_unreadable", detail: "cwd_unreadable",
  });
  assert.deepEqual(recovery.staleFixDispatchCwdCensus({ state: "unknown", scanned: 0, reason: "proc_unavailable" }), {
    state: "unknown", reason: "proc_unavailable", detail: "proc_unavailable",
  });
});

test("an occupied cwd census names the blocking pid on its hold receipt", (t) => {
  const receipt = recoveryReceiptWithProcess(t, () => "/owner/src");
  assert.equal(receipt.outcome, "held");
  assert.equal(receipt.hold_reason, "cwd_occupied");
  assert.deepEqual(receipt.liveness.cwd_census, { state: "occupied", pid: 4243 });
  assert.deepEqual(recovery.staleFixDispatchCwdCensus({ state: "occupied", scanned: 1, pid: 4243, via: 4244 }), {
    state: "occupied", pid: 4243, via: 4244,
  });
});

/** The census that `rmd pr-owner-recover`'s own port returns for `/owner`, on a host whose only process has `cwd`. It runs
 *  in a child process, so this file does not load the whole CLI. */
function censusFromProductionPort(t: TestContext, cwd: "denied" | "inside"): StaleFixDispatchFacts["cwdCensus"] {
  const dir = mkdtempSync(join(tmpdir(), "rmd-cwd-port-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "port.mjs");
  writeFileSync(script, `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const denied = () => { throw Object.assign(new Error("proc access denied"), { code: "EACCES" }); };
const { opendirSync, readlinkSync, readFileSync } = fs;
const entries = [{ name: "4243" }];
fs.opendirSync = (...args) => args[0] === "/proc" ? { readSync: () => entries.shift() ?? null, closeSync() {} } : opendirSync(...args);
fs.readlinkSync = (...args) => args[0] !== "/proc/4243/cwd" ? readlinkSync(...args) : ${cwd === "inside" ? '"/owner/src"' : "denied()"};
fs.readFileSync = (...args) => args[0] === "/proc/4243/status" ? denied() : readFileSync(...args);
syncBuiltinESMExports();
const { prOwnerRecoverPorts } = await import(${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src", "run-task.ts")).href)});
const ports = prOwnerRecoverPorts("acme/widgets", { ledgerPath: ${JSON.stringify(join(dir, "state", "ledger.ndjson"))}, root: ${JSON.stringify(dir)} });
fs.writeFileSync(${JSON.stringify(join(dir, "census.json"))}, JSON.stringify(await ports.cwdCensus("/owner")));
`);
  execFileSync(process.execPath, ["--import", "tsx", script], { cwd: REPO_ROOT, stdio: "pipe" });
  return JSON.parse(readFileSync(join(dir, "census.json"), "utf8")) as StaleFixDispatchFacts["cwdCensus"];
}

test("an unreadable cwd census names its reason and the pid it could not read when the operator verb's own port reads it", (t) => {
  const cwdCensus = censusFromProductionPort(t, "denied");
  const receipt = staleFixDispatchRecoveryReceipt(expected(), facts({ cwdCensus }), meta);
  assert.equal(receipt.hold_reason, "cwd_unknown");
  assert.deepEqual(receipt.liveness.cwd_census, { state: "unknown", reason: "cwd_unreadable", pid: 4243,
    detail: "cwd_unreadable pid=4243 errno=EACCES uid=unreadable" });
});

test("an occupied cwd census names the blocking pid on its hold receipt when the operator verb's own port reads it", (t) => {
  const cwdCensus = censusFromProductionPort(t, "inside");
  const receipt = staleFixDispatchRecoveryReceipt(expected(), facts({ cwdCensus }), meta);
  assert.equal(receipt.hold_reason, "cwd_occupied");
  assert.deepEqual(receipt.liveness.cwd_census, { state: "occupied", pid: 4243 });
});

test("a detailed cwd census decides the same hold as its bare state", () => {
  const cases = [
    [recovery.staleFixDispatchCwdCensus({ state: "occupied", scanned: 1, pid: 4243 }), "cwd_occupied"],
    [recovery.staleFixDispatchCwdCensus({ state: "unknown", scanned: 1, reason: "entry_bound" }), "cwd_unknown"],
  ] as const;
  for (const [cwdCensus, reason] of cases) {
    const bare = decideStaleFixDispatchRecovery(expected(), facts({ cwdCensus: { state: cwdCensus.state } }));
    assert.deepEqual(bare, { kind: "hold", reason });
    assert.deepEqual(decideStaleFixDispatchRecovery(expected(), facts({ cwdCensus })), bare);
  }
});

test("a clear cwd census keeps the bare receipt shape", () => {
  const cwdCensus = recovery.staleFixDispatchCwdCensus({ state: "clear", scanned: 3, skippedForeign: 2 });
  const receipt = staleFixDispatchRecoveryReceipt(expected(), facts({ cwdCensus }), meta);
  assert.deepEqual(receipt.liveness.cwd_census, { state: "clear" });
  assert.deepEqual(receipt, staleFixDispatchRecoveryReceipt(expected(), facts(), meta));
});

test("W1-T12113 decision export exists", () => {
  assert.equal(typeof recovery.decideStaleFixDispatchRecovery, "function");
  assert.equal(typeof recovery.staleFixDispatchRecoveryReceipt, "function");
  assert.equal(recovery.STALE_FIX_DISPATCH_RECEIPT_STEP, "pr_owner.recovery_receipt");
});

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    try {
      out[name] = readFileSync(join(dir, name)).toString("base64");
    } catch (error) {
      out[name] = `unreadable:${(error as NodeJS.ErrnoException).code ?? "?"}`;
    }
  }
  return out;
}

test("W1-T12113 pr-owner shadow preserves owner and receipts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-stale-fix-recovery-"));
  try {
    mkdirSync(join(dir, "inflight"), { recursive: true });
    const dispatch = {
      ts: "2026-11-10T00:00:00.000Z", step: "fix.dispatch", task_id: "W1-TSTALE", run_id: "FIX-1",
      pr_number: 4851, strike: 1, strike_cap: 2, mode: "ci-log", head_sha: HEAD,
    };
    writeFileSync(join(dir, "ledger.2026-11-10T00-01-00-000Z.ndjson.gz"), gzipSync(Buffer.from(JSON.stringify(dispatch) + "\n")));
    writeFileSync(join(dir, "ledger.ndjson"), "");
    const before = snapshot(dir);

    // The pr-owner read path's own projection, then the same shadow composition run-task performs.
    const projection = await readPrOwnerLedgerProjection(dir, 4851, () => []);
    assert.equal(projection.ok, true);
    assert.ok(projection.latestFix !== undefined);
    const { expected: shadowExpected, facts: shadowFacts } = staleFixDispatchShadowInputs(4851, projection, projection.latestFix);
    assert.equal(shadowExpected.authorizationId, undefined, "the shadow never supplies an operator authorization");
    assert.equal(shadowFacts.process.state, "unknown");
    assert.equal(shadowFacts.preservation.state, "unknown");
    assert.equal(shadowFacts.observed.dispatchRunId, "FIX-1");
    const decision = decideStaleFixDispatchRecovery(shadowExpected, shadowFacts);
    assert.deepEqual(decision, { kind: "hold", reason: "authorization_missing" });

    const owner = {
      verdict: "OWNED", prNumber: 4851, reason: "fix.dispatch found for this pull request",
      fix: { ts: dispatch.ts, taskId: "W1-TSTALE", runId: "FIX-1", headSha: HEAD },
    };
    const frozen = structuredClone(owner);
    const shadowed = withStaleFixDispatchShadow(owner, decision);
    assert.deepEqual(shadowed.recoveryShadow, { outcome: "hold", reason: "authorization_missing" });
    const { recoveryShadow: _shadow, ...unchanged } = shadowed;
    assert.deepEqual(unchanged, frozen, "the owner verdict is unchanged");
    assert.deepEqual(owner, frozen, "the input verdict is not mutated");
    // A shadow can never say recover, even over a decision that would.
    assert.deepEqual(withStaleFixDispatchShadow(owner, { kind: "recover" }).recoveryShadow.outcome, "hold");

    // An unreadable ledger still holds, naming the unread rotation.
    const unread = staleFixDispatchShadowInputs(4851, { ok: false, unread: ["ledger.x.ndjson.gz"] }, projection.latestFix);
    assert.deepEqual(decideStaleFixDispatchRecovery(unread.expected, unread.facts), { kind: "hold", reason: "ledger_unreadable" });

    assert.deepEqual(snapshot(dir), before, "the shadow writes no receipt file and no ledger row");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
