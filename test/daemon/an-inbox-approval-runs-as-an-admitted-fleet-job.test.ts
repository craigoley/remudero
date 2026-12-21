/**
 * W1-T17679 — AN INBOX APPROVAL'S PLAN-PR RUN IS A FLEET JOB ADMITTED ON MEASURED MEMORY, NEVER A CHILD INSIDE SERVE.
 *
 * On 2026-12-21 two Console approvals each ran a ~1 GB plan-PR preflight as a child of the serve container, which
 * reached 7.3 of 7.5 GiB while every view timed out. The approve route now records a queued job through the REAL owned
 * gateway (only its child spawn is a recorder), and the daemon's pump starts the job when the measured-memory gate
 * admits it. The fixtures drive the real route over HTTP, the real gateway, the real job store and the daemon's pump.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { daemonApprovalJobPump } from "#src/cli/commands/daemon.js";
import { APPROVAL_JOBS_DIR, buildPanelGraphRoutes, ratifyCliGateway, type ApprovalJobAdmission, type PanelGraphDeps, type RatifyCliTree } from "#src/lib/panel-graph.js";
import { createService } from "#src/lib/service.js";
import type { GitHub } from "#src/lib/status.js";

const READ_TOKEN = "approval-job-read";
const WRITE_TOKEN = "approval-job-write";

const READY_FRAGMENT = `
- id: W1-T900
  title: "drafted task one"
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  risk: medium
  status: queued
  attempts: 0
  origin: architect
  files: [src/lib/plan.ts]
  design: |
    NO-INVARIANTS: the fixture drafts one new task only; no prior behavior changes.
  acceptance:
    - claim: "the candidate does the thing"
      proof: "unit test: fixture X -> observable Y"
`;

/** A control root that is a git repo with one READY proposal committed, as the approve route reads it. */
function readyRoot(proposalIds: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-w17679-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "--quiet", "-b", "main");
  git("config", "user.email", "test@example.invalid");
  git("config", "user.name", "Test");
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "state", "inbox-proposals.json"), JSON.stringify({ proposals: proposalIds.map((id) => ({ id, summary: "a ready proposal", evidenceAnchors: [] })) }));
  writeFileSync(join(root, "state", "inbox-drafts.json"), JSON.stringify(Object.fromEntries(proposalIds.map((id) => [id,
    { proposalId: id, fragmentYaml: READY_FRAGMENT, stampLine: `- ${id} (plan) — RATIFIED 2026-07-21 -> W1-T900.`, anchorFingerprint: "" }]))));
  git("add", "-A");
  git("commit", "--quiet", "-m", "fixture");
  return root;
}

/** The owned gateway as serve and the daemon build it, with the child spawn recorded instead of run. */
function ownedGateway(root: string, exitCode: number | "never" = 0) {
  const spawned: Array<{ bin: string; args: string[]; cwd: string }> = [];
  const spawn = ((bin: string, args: string[], options: { cwd: string }) => {
    spawned.push({ bin, args, cwd: options.cwd });
    const child = Object.assign(new EventEmitter(), { pid: 40_000 + spawned.length, unref() {} });
    if (exitCode !== "never") setImmediate(() => child.emit("exit", exitCode, null));
    return child;
  }) as unknown as RatifyCliTree["spawn"];
  const tree = join(root, "fresh-tree");
  const gateway = ratifyCliGateway(root, join(root, "state", "logs"), {
    ledgerPath: join(root, "state", "ledger.ndjson"),
    freshTree: (action) => action({ path: tree, sha: "a".repeat(40) }),
    spawn,
  });
  return { gateway, spawned, tree };
}

const statusGithub: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };

async function approveOverHttp(root: string, gateway: PanelGraphDeps["ratify"], proposalId: string) {
  const deps: PanelGraphDeps = { root, inboxRoot: root, planPath: join(root, "plan", "tasks.yaml"), ledgerPath: join(root, "state", "ledger.ndjson"),
    github: { prView: () => null }, statusGithub, ratify: gateway };
  const server = createService({ tokens: { read: READ_TOKEN, write: WRITE_TOKEN }, routes: buildPanelGraphRoutes(deps) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/inbox/approve`, {
      method: "POST", headers: { authorization: `Bearer ${WRITE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ proposalId }),
    });
    return { status: res.status, body: await res.json() as unknown };
  } finally {
    server.close();
  }
}

const ledgerSteps = (root: string) => existsSync(join(root, "state", "ledger.ndjson"))
  ? readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
  : [];
const jobFiles = (root: string) => existsSync(join(root, "state", APPROVAL_JOBS_DIR)) ? readdirSync(join(root, "state", APPROVAL_JOBS_DIR)).sort() : [];

const fits: ApprovalJobAdmission = () => undefined;
const short: ApprovalJobAdmission = () => ({ deferred: true, observedAvailableMib: 900, floorMib: 1536, tier: "container-short" });

/** One daemon pump tick: started on a long interval so the test alone decides when the next reading is taken. */
function pumpOnce(root: string, gateway: ReturnType<typeof ownedGateway>["gateway"], admit: ApprovalJobAdmission) {
  const logged: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const pump = daemonApprovalJobPump({ stateDir: join(root, "state"), gateway, admit, held: () => false, intervalMs: 3_600_000,
    log: (step, extra) => { logged.push({ step, extra }); } });
  pump.stop();
  return { pump, logged };
}

test("W1-T17679 criterion 1: an approve queues a job and spawns nothing in serve", async () => {
  const root = readyRoot(["P-17679"]);
  const { gateway, spawned } = ownedGateway(root);

  const res = await approveOverHttp(root, gateway, "P-17679");

  assert.equal(res.status, 200);
  assert.equal(spawned.length, 0, "the serving process must not spawn bin/rmd for an approval");
  const files = jobFiles(root);
  assert.equal(files.length, 1, `one queued job file, got ${files.join(", ")}`);
  assert.match(files[0]!, /^[a-f0-9]{64}\.json$/);
  const job = JSON.parse(readFileSync(join(root, "state", APPROVAL_JOBS_DIR, files[0]!), "utf8")) as Record<string, unknown>;
  assert.equal(job.proposalId, "P-17679");
  const queued = ledgerSteps(root).filter((row) => row.step === "ratify.approval_queued");
  assert.equal(queued.length, 1);
  assert.equal(queued[0]!.task_id, "P-17679");
  assert.equal(ledgerSteps(root).some((row) => row.step === "ratify.cli_started"), false);
  assert.equal(gateway.inFlight("P-17679"), true, "a queued approval is in flight, so the fleet lane does not approve it again");
});

test("W1-T17679 criterion 2: the daemon admits a queued approval on measured memory", async () => {
  const root = readyRoot(["P-17679"]);
  const { gateway, spawned, tree } = ownedGateway(root);
  await approveOverHttp(root, gateway, "P-17679");

  const held = pumpOnce(root, gateway, short);
  await held.pump.settled();
  assert.equal(spawned.length, 0, "memory below the floor holds the job");
  assert.deepEqual(held.logged.map((l) => l.step), ["ratify.approval_held"]);
  assert.equal(held.logged[0]!.extra?.observed_available_mib, 900);
  assert.equal(jobFiles(root).length, 1, "a held job stays queued");

  const admitted = pumpOnce(root, gateway, fits);
  await admitted.pump.settled();
  assert.deepEqual(admitted.logged.map((l) => l.step), ["ratify.approval_admitted"]);
  assert.deepEqual(spawned.map((s) => ({ bin: s.bin, args: s.args, cwd: s.cwd })),
    [{ bin: join(tree, "bin", "rmd"), args: ["approve", "P-17679"], cwd: tree }], "the job runs bin/rmd approve from the fresh origin/main tree");
  assert.ok(ledgerSteps(root).some((row) => row.step === "ratify.cli_exited" && row.task_id === "P-17679"), "its fate is the ratify.cli_* rows the Console reads");
  assert.deepEqual(jobFiles(root), [], "a settled job leaves no claim behind");
});

test("W1-T17679 invariant: the approve receipt is unchanged and the approval runs once", async () => {
  const root = readyRoot(["P-17679"]);
  const { gateway, spawned } = ownedGateway(root);

  const first = await approveOverHttp(root, gateway, "P-17679");
  const second = await approveOverHttp(root, gateway, "P-17679");

  assert.equal(first.status, 200);
  assert.deepEqual(first.body, { ok: true, proposalId: "P-17679", started: true });
  assert.deepEqual(second.body, first.body);
  assert.equal(jobFiles(root).length, 1, "a second click does not queue a second job");
  assert.equal(ledgerSteps(root).filter((row) => row.step === "ratify.approval_queued").length, 1);

  await pumpOnce(root, gateway, fits).pump.settled();
  const again = pumpOnce(root, gateway, fits);
  await again.pump.settled();
  assert.deepEqual(again.logged, [], "nothing is left to run");
  assert.equal(spawned.length, 1, "the approval runs exactly once");
});

test("W1-T17679 invariant: a second approval waits on memory, not a count", async () => {
  const root = readyRoot(["P-A", "P-B"]);
  const { gateway, spawned } = ownedGateway(root, "never");
  await approveOverHttp(root, gateway, "P-A");
  await approveOverHttp(root, gateway, "P-B");

  pumpOnce(root, gateway, fits);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(spawned.map((s) => s.args[1]), ["P-A"], "one start per reading, so the next reading sees the first child");

  const heldOnMemory = pumpOnce(root, gateway, short);
  assert.deepEqual(heldOnMemory.logged.map((l) => [l.step, l.extra?.task_id]), [["ratify.approval_held", "P-B"]]);
  assert.equal(spawned.length, 1);

  pumpOnce(root, gateway, fits);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(spawned.map((s) => s.args[1]), ["P-A", "P-B"], "with memory to spare the second starts while the first still runs");
});
