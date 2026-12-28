import assert from "node:assert/strict";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { test } from "node:test";
import { acquireInflightLock } from "#src/lib/inflight-lock.js";
import * as recovery from "#src/lib/stale-fix-dispatch-recovery-apply.js";
import type { StaleFixDispatchReceipt } from "#src/lib/stale-fix-dispatch-recovery.js";
import { acquireFixRoundClaim, fixRoundClaimId } from "#src/lib/sweep.js";
import { withTempDir } from "#src/lib/tmp.js";

const LOCAL_NS = "pid:[4026531836]";
const FOREIGN_NS = "pid:[4026533000]";
const CLAIM_MS = Date.parse("2026-12-01T00:00:00Z");
const tuple = {
  repo: "owner/repo",
  prNumber: 42,
  taskId: "W1-T16726",
  runId: "SWEEP-1",
  roundId: `SWEEP-1:1:${CLAIM_MS + 1000}`,
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  branch: "run-W1-T16726-1",
};
const claimKey = `fix-branch--owner--repo--${tuple.branch}`;
const holder = {
  run_id: fixRoundClaimId(tuple.runId, tuple.prNumber, CLAIM_MS),
  host: "test-host",
  pid: 12345,
  startedAt: new Date(CLAIM_MS).toISOString(),
};
const linuxProbe = {
  hostname: () => holder.host,
  platform: "linux" as const,
  pidNamespace: () => LOCAL_NS,
  isPidAlive: () => false,
};
const failProbe = () => assert.fail("must not probe a PID without local namespace evidence");

function setupRecovery(dir: string, pidNs: string | undefined, probe: typeof linuxProbe = linuxProbe) {
  const claim = acquireInflightLock(dir, claimKey, {
    run_id: holder.run_id,
    info: holder,
    extra: { pidNs },
  });
  const rows: Record<string, unknown>[] = [{
    step: "fix.dispatch",
    repo: tuple.repo,
    pr_number: tuple.prNumber,
    task_id: tuple.taskId,
    run_id: tuple.runId,
    round_id: tuple.roundId,
    ts: new Date(CLAIM_MS + 1000).toISOString(),
  }];
  const ports: recovery.RecoveryPorts = {
    stateDir: dir,
    inflightDir: dir,
    repoDir: dir,
    readLedger: async () => ({ ok: true, unread: [], rows }),
    appendLedger: (step, row) => { rows.push({ ...row, step }); },
    readPr: async () => tuple,
    currentLogin: async () => "operator",
    permission: async () => "admin",
    processActor: () => "operator_human",
    probeProcess: (lock) => recovery.defaultProbeProcess(lock, probe),
    descendants: () => ({ state: "none" }),
    cwdCensus: () => ({ state: "clear" }),
    git: async ([command]) => ({ status: command === "rev-parse" ? 1 : 0, stdout: "", stderr: "" }),
    nowIso: () => new Date(CLAIM_MS + 2000).toISOString(),
    nonce: () => "0123456789abcdef",
    hostname: linuxProbe.hostname,
    pid: process.pid,
  };
  const wiring = { claimKeyOf: () => claimKey, fixRoundClaimId };
  return {
    claim,
    authorize: () => recovery.authorizeStaleFixDispatchRecovery({ ...tuple, reason: "stalled" }, { ports, ...wiring }),
    apply: (authorizationId: string) => recovery.applyStaleFixDispatchRecovery(
      { authorizationId },
      { ...wiring, readLedger: ports.readLedger, portsForRepo: async () => ports },
    ),
  };
}

test("a fix-branch claim holder recorded in a foreign pid namespace reads foreign_host, never dead", async () => {
  await withTempDir("fix-claim-namespace", async (dir) => {
    const world = setupRecovery(dir, FOREIGN_NS, { ...linuxProbe, isPidAlive: failProbe });
    assert.deepEqual(await world.authorize(), { outcome: "refused", reason: "process_foreign_host" });
    assert.equal(existsSync(world.claim.path), true);
  });
});

test("a fix-branch claim holder naming no pid namespace on linux holds instead of reading dead", async () => {
  await withTempDir("fix-claim-namespace", async (dir) => {
    const world = setupRecovery(dir, undefined, { ...linuxProbe, isPidAlive: failProbe });
    assert.deepEqual(await world.authorize(), { outcome: "refused", reason: "process_unknown" });
    assert.equal(existsSync(world.claim.path), true);
  });
  assert.equal(recovery.defaultProbeProcess({ ...holder, pidNs: LOCAL_NS }, {
    ...linuxProbe,
    pidNamespace: () => undefined,
    isPidAlive: failProbe,
  }), "unknown");
});

test("parseLockHolder carries the recorded pid namespace", () => {
  const recorded = { ...holder, pidNs: FOREIGN_NS };
  assert.deepEqual(recovery.parseLockHolder(JSON.stringify(recorded)), recorded);
  assert.deepEqual(recovery.parseLockHolder(JSON.stringify({ ...holder, pidNs: "pid:[oops]" })), holder);
});

test("the fix-claim identity stamps the writer's own pid namespace", async () => {
  const ownNamespace = process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : undefined;
  assert.deepEqual(recovery.fixClaimIdentityExtra(), { pidNs: ownNamespace });
  await withTempDir("fix-claim-namespace", (dir) => {
    const { handle } = acquireFixRoundClaim(dir, claimKey, holder.run_id, () => false);
    try {
      const stored = recovery.parseLockHolder(readFileSync(handle.path, "utf8"));
      assert.ok(stored);
      assert.equal(stored.pidNs, ownNamespace);
      assert.equal(recovery.defaultProbeProcess(stored, { hostname: () => stored.host }), "alive");
    } finally {
      handle.release();
    }
  });
});

test("a same-namespace dead fix-branch claim holder still reads dead", async () => {
  await withTempDir("fix-claim-namespace", async (dir) => {
    const world = setupRecovery(dir, LOCAL_NS);
    const auth = await world.authorize();
    assert.equal(auth.outcome, "authorized");
    assert.equal(existsSync(world.claim.path), false);
    const result = await world.apply(auth.authorizationId);
    assert.equal(result.outcome, "released");
    const liveness = result.receipt.liveness as StaleFixDispatchReceipt["liveness"];
    assert.deepEqual(liveness.process, {
      state: "dead",
      pid: holder.pid,
      host: holder.host,
      startedAt: holder.startedAt,
    });
    assert.deepEqual(liveness.fix_branch_claim.reclaimedPrior, auth.row.prior_claim);
    assert.equal((auth.row.prior_claim as { pidNs: string }).pidNs, LOCAL_NS);
  });
});

test("a fix-branch claim holder on another host still reads foreign_host", () => {
  const parsed = recovery.parseLockHolder(JSON.stringify({ ...holder, host: "other-host", pidNs: LOCAL_NS }));
  assert.ok(parsed);
  assert.equal(parsed.pidNs, LOCAL_NS);
  assert.equal(recovery.defaultProbeProcess(parsed, {
    ...linuxProbe,
    pidNamespace: failProbe,
    isPidAlive: failProbe,
  }), "foreign_host");
});

test("off Linux a fix-branch claim holder can still be probed without a pid namespace", () => {
  assert.equal(recovery.defaultProbeProcess(holder, {
    ...linuxProbe,
    platform: "darwin",
    pidNamespace: failProbe,
  }), "dead");
});
