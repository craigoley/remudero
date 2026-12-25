// W1-T18827: builds run in processes of their own since W1-T9085, so each one proved its sandbox again: about 45 s a build on
// 2026-12-24, with 10 of 23 builds behind an equal pass. The daemon now serves its passes to its builds on a pipe.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair, type Duplex } from "node:stream";
import { test, type TestContext } from "node:test";
import type { LearnedReservation } from "#src/lib/host-memory-learning.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import {
  createProbeVerdictCache, readSharedProbeVerdicts, serveProbeVerdicts, SHARED_PROBE_PASS_MAX_AGE_MS, type ProbeProof, type ProbeVerdictCache,
} from "#src/lib/probe-verdicts.js";
import { spawnRunChild } from "#src/lib/run-child.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { runTask } from "#src/run-task.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const KEY = "a".repeat(64), OTHER = "b".repeat(64);
const proof = (runId: string, provedAtMs = Date.now()): ProbeProof =>
  ({ runId, provedAtMs, provedAt: new Date(provedAtMs).toISOString(), containmentReason: `contained by ${runId}`, isolationReason: "isolated" });

function scratch(t: TestContext, label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}shared-proof-${label}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** One build's read of `daemon`'s passes over a pipe of its own. */
function attach(t: TestContext, daemon: ProbeVerdictCache, now: () => number = Date.now): { pipe: Duplex; read: Promise<ProbeVerdictCache> } {
  const [ours, theirs] = duplexPair();
  t.after(() => { ours.destroy(); theirs.destroy(); });
  serveProbeVerdicts(theirs, daemon, now);
  return { pipe: ours, read: readSharedProbeVerdicts(ours) };
}
const delivered = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 20); });

// ── real build processes on the real pipe ─────────────────────────────────────────────────────────────────

const DRIVER = `
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { runChildMain } from "file://${REPO_ROOT}/src/run-child-main.ts";
const dir = process.argv[process.argv.indexOf("--run-dir") + 1];
const runTask = async (taskId, options) => {
  const mode = process.env.DRIVER_MODE;
  const cache = await options.sharedProbeVerdicts();
  const seen = cache.lookup("${KEY}")?.runId ?? null;
  const ticket = cache.open();
  // What a worker started by this build finds on the pipe's descriptor.
  const worker = spawnSync("/bin/sh", ["-c", "echo forged >&4"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (mode === "pass") cache.recordPass("${KEY}", { runId: "proving-build", provedAtMs: Date.now(), provedAt: "t", containmentReason: "secret-proof-text", isolationReason: "i" }, ticket);
  if (mode === "fail") cache.hold("containment: dropped sandbox");
  writeFileSync(join(dir, "seen.json"), JSON.stringify({ seen, held: cache.heldReason ?? null, unshared: cache.unshared ?? null, forged: worker.status === 0 }));
  return { taskId, runId: "r1", merged: false, costUsd: 0, verdict: "no_pr" };
};
process.exit(await runChildMain(process.argv.slice(2), { loadRunPath: async () => ({}), runTask, env: {} }));
`;

/** Starts a real build process of `daemon` and returns what it read. */
async function build(root: string, daemon: ProbeVerdictCache, mode: "pass" | "fail" | "look"): Promise<Record<string, unknown>> {
  const state = join(root, "state"), hash = "c".repeat(64), sha = "d".repeat(40);
  mkdirSync(join(state, "engines", hash), { recursive: true });
  writeFileSync(join(state, "engines", hash, "engine.json"), JSON.stringify({ sha, sourceHash: hash, builtAt: Date.now() }));
  const driver = join(root, "driver.mjs");
  writeFileSync(driver, DRIVER);
  const env: NodeJS.ProcessEnv = { ...process.env, DRIVER_MODE: mode, NODE_V8_COVERAGE: undefined };
  delete env.NODE_TEST_CONTEXT;
  const launched = await spawnRunChild({
    taskId: "T-1", stateRoot: state, repoDir: root, root, options: {},
    plan: async () => ({ plan: { tasks: [{ id: "T-1", title: "t", repo: "remudero", depends_on: [], type: "implement", verify: "auto", status: "queued" }] } }),
    log: () => {},
  }, {
    env, probeVerdicts: daemon, mainSha: async () => sha, engine: { isCurrent: () => true }, pollMs: 20,
    reserve: async () => ({ id: "r", bindRoot: () => {}, releaseOccupancy: () => {} }) as unknown as LearnedReservation,
    launch: (engine, args) => ({ kind: "tsx", reason: "test driver", argv: ["--import", "tsx", driver, ...args], cwd: REPO_ROOT, engineRoot: engine.root }),
  });
  assert.ok(launched.started, JSON.stringify(launched));
  await launched.settled;
  return JSON.parse(readFileSync(join(launched.dir, "seen.json"), "utf8")) as Record<string, unknown>;
}

const filesUnder = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));

test("W1-T18827 criterion 1: a pass that one build process proves is read by the next build process of the same daemon", { timeout: 120_000 }, async (t) => {
  const root = scratch(t, "builds"), daemon = createProbeVerdictCache();
  assert.deepEqual(await build(root, daemon, "pass"), { seen: null, held: null, unshared: null, forged: false }, "nothing is proven yet");
  assert.equal(daemon.lookup(KEY)?.runId, "proving-build");
  assert.equal((await build(root, daemon, "look")).seen, "proving-build");
  // Neither the state folder nor a worker's descriptors hold a proof or a way to forge one.
  const holding = filesUnder(join(root, "state")).filter((file) => readFileSync(file, "utf8").includes("secret-proof-text"));
  assert.deepEqual(holding, []);
});

test("W1-T18827 criterion 2: a failed probe in one build process makes every later build of the daemon probe for itself", { timeout: 120_000 }, async (t) => {
  const root = scratch(t, "failure"), daemon = createProbeVerdictCache();
  daemon.recordPass(KEY, proof("earlier"), daemon.open());
  assert.equal((await build(root, daemon, "fail")).seen, "earlier");
  assert.equal(daemon.lookup(KEY), undefined);
  const next = await build(root, daemon, "look");
  assert.deepEqual([next.seen, next.held], [null, "containment: dropped sandbox"]);
});

// ── the real build path ───────────────────────────────────────────────────────────────────────────────────

test("W1-T18827 criterion 1: a real build spawns no probe when the daemon holds a pass with its key, and names the build that proved it", async (t) => {
  const root = scratch(t, "run"), daemon = createProbeVerdictCache(), counts = { containment: 0, isolation: 0 };
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, ["- id: T-SHARED", "  title: shared proof", "  repo: remudero", "  type: implement", "  verify: auto", "  risk: high",
    "  files: [src/lib/daemon.ts]", "  origin: test", "  status: queued", ""].join("\n"));
  mkdirSync(join(root, "repos", "remudero"), { recursive: true });
  const run = (settings: string) => withLiveWritesAllowed(() => runTask("T-SHARED", {
    skipGitSync: true, planPath, config: { claudeBin: "/bin/true", root, installRoot: process.cwd() },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    spawn: async () => assert.fail("no worker starts in this test"),
    containmentExec: async (token: string) => {
      counts.containment += 1;
      return { transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 };
    },
    isolationExec: async () => {
      counts.isolation += 1;
      return { transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 };
    },
    claimReserver: { mintAnchor: () => "anchor", attempt: () => "unreachable" as const, holder: () => undefined, drop: () => true },
    probeKeySources: { imageBuildShaPath: join(root, "absent"), harnessRevision: settings },
    sharedProbeVerdicts: () => attach(t, daemon).read,
  }));
  const first = await run("harness-a");
  await delivered();
  await run("harness-a");
  assert.deepEqual(counts, { containment: 1, isolation: 1 });
  await run("harness-b");
  assert.deepEqual(counts, { containment: 2, isolation: 2 }, "another setup is proven for itself");
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  const reused = rows.filter((row) => row.cached === true);
  assert.deepEqual(reused.map((row) => [row.step, row.proved_by_run]), [["containment.probe", first.runId], ["isolation.probe", first.runId]]);
});

// ── the limits of what is shared ──────────────────────────────────────────────────────────────────────────

test("W1-T18827 criterion 2: a pass is refused when any build failed while it was being proven", async (t) => {
  const daemon = createProbeVerdictCache();
  const slow = await attach(t, daemon).read, failing = await attach(t, daemon).read;
  failing.hold("isolation: 3 functions");
  await delivered();
  assert.equal(slow.recordPass(KEY, proof("slow"), slow.open()), true, "the build itself goes on: its own probe passed");
  await delivered();
  assert.equal(daemon.lookup(KEY), undefined);
  assert.equal(daemon.heldReason, "isolation: 3 functions");
  const later = await attach(t, daemon).read;
  later.recordPass(KEY, proof("later"), later.open());
  await delivered();
  assert.equal(daemon.lookup(KEY)?.runId, "later", "a probe begun after the failure lifts the hold");
});

test("W1-T18827 criterion 3: a pass older than the limit, or for another key, is not shared", async (t) => {
  const daemon = createProbeVerdictCache(), now = Date.now();
  daemon.recordPass(KEY, proof("old", now - SHARED_PROBE_PASS_MAX_AGE_MS), daemon.open());
  daemon.recordPass(OTHER, proof("fresh", now - SHARED_PROBE_PASS_MAX_AGE_MS + 1_000), daemon.open());
  const seen = await attach(t, daemon, () => now).read;
  assert.equal(seen.lookup(KEY), undefined);
  assert.equal(seen.lookup(OTHER)?.runId, "fresh");
});

test("W1-T18827 criterion 3: a build that cannot read the passes probes for itself, says why, and still reports a failure", async (t) => {
  const [ours, theirs] = duplexPair();
  t.after(() => { ours.destroy(); theirs.destroy(); });
  const silent = await readSharedProbeVerdicts(ours, 20);
  assert.equal(silent.lookup(KEY), undefined);
  assert.equal(silent.unshared, "no answer in 20 ms");
  silent.recordPass(KEY, proof("alone"), silent.open());
  silent.hold("containment: dropped sandbox");
  assert.equal(silent.heldReason, "containment: dropped sandbox");
  const daemon = createProbeVerdictCache();
  daemon.recordPass(KEY, proof("earlier"), daemon.open());
  serveProbeVerdicts(theirs, daemon, Date.now);
  await delivered();
  assert.equal(daemon.heldReason, "containment: dropped sandbox");
  assert.equal(daemon.lookup(KEY), undefined);

  const [gone, other] = duplexPair();
  other.destroy();
  gone.destroy();
  assert.match(String((await readSharedProbeVerdicts(gone, 5_000)).unshared), /pipe/);
});

test("W1-T18827 criterion 3: neither end relies on a message it cannot read in full", async (t) => {
  const good = proof("x");
  for (const line of ["not json", JSON.stringify({ op: "state", ticket: 0, passes: [[KEY, { ...good, provedAtMs: "soon" }]] }),
    JSON.stringify({ op: "state", ticket: 0, passes: [["short", good]] }), JSON.stringify({ op: "state", passes: [] }), "x".repeat(1_048_577)]) {
    const [ours, theirs] = duplexPair();
    t.after(() => { ours.destroy(); theirs.destroy(); });
    theirs.write(line.length > 1_000_000 ? line : `${line}\n`);
    const cache = await readSharedProbeVerdicts(ours, 5_000);
    assert.equal(cache.lookup(KEY), undefined, line.slice(0, 80));
    assert.match(String(cache.unshared), /could not be read|too long/, line.slice(0, 80));
  }
  for (const message of [{ op: "pass", key: "short", proof: good, ticket: 0 }, { op: "pass", key: KEY, proof: {}, ticket: 0 }, { op: "pass", key: KEY, proof: good }]) {
    const daemon = createProbeVerdictCache();
    const { pipe, read } = attach(t, daemon);
    await read;
    pipe.write(`${JSON.stringify(message)}\n`);
    await delivered();
    assert.deepEqual(daemon.entries(), [], JSON.stringify(message).slice(0, 60));
  }
  const daemon = createProbeVerdictCache();
  const { pipe, read } = attach(t, daemon);
  const seen = await read;
  pipe.write(`${JSON.stringify({ op: "a-newer-builds-message" })}\n`);
  seen.recordPass(KEY, good, seen.open());
  await delivered();
  assert.equal(daemon.lookup(KEY)?.runId, "x", "a message this daemon does not know ends nothing");
});
