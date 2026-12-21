import assert from "node:assert/strict";
import type { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { daemonImprovementActionDeps } from "#src/cli/commands/daemon.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import type { AdmissionPorts } from "#src/lib/host-memory-admission.js";
import type { ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { buildApproveProposalRoute, ratifyCliGateway, type PanelGraphDeps } from "#src/lib/panel-graph.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SHA = "a".repeat(40);
const MIB = 1024 * 1024;
const QUEUE = "inbox-approval-jobs";

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "approval-queue").dir;
  const stateDir = join(root, "state");
  const ledgerPath = ledgerPathFor({ root });
  const freshPath = join(root, "fresh");
  mkdirSync(stateDir);
  const ids = ["P-first", "P-second"];
  writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: ids.map(id => ({ id, summary: id, evidenceAnchors: [] })) }));
  const plan = loadPlanFromYaml("[]", "approval-queue-fixture");
  const deps: Omit<PanelGraphDeps, "ratify"> = {
    root, inboxRoot: root, planPath: join(root, "tasks.yaml"), ledgerPath,
    readPlanSnapshot: () => plan, readPlanSource: () => ({ state: "loaded", identity: `ref:${SHA}`, generation: 1, observedAt: new Date().toISOString() }),
    github: { prView: () => null },
    statusGithub: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined,
      listOpenHeadBranches: () => [], listMergedHeadBranches: () => [] },
    inboxMainSha: () => SHA,
  };
  let serveTrees = 0;
  const serve = ratifyCliGateway(root, join(stateDir, "logs"), {
    ledgerPath,
    freshTree: async () => { serveTrees++; throw new Error("serve tried to prepare an approval child"); },
  });
  return { stateDir, ledgerPath, root, freshPath, serve, route: buildApproveProposalRoute({ ...deps, ratify: serve }),
    serveTrees: () => serveTrees, rows: () => readLedgerLines(ledgerPath) };
}

async function approve(route: ReturnType<typeof buildApproveProposalRoute>, proposalId: string) {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ proposalId }))]), { headers: {} });
  let status = 0;
  let body: unknown;
  const res = {
    writeHead(code: number) { status = code; },
    end(json: string) { body = JSON.parse(json); },
  };
  await route.handler(req as unknown as IncomingMessage, res as unknown as ServerResponse, { params: {} });
  return { status, body };
}

test("W1-T17679 criterion 1: an approve queues a job and spawns nothing in serve", async t => {
  const f = fixture(t);
  assert.equal((await approve(f.route, "P-first")).status, 200);
  assert.equal(f.serveTrees(), 0);
  assert.equal(f.rows().filter(row => row.step === "ratify.approval_queued" && row.task_id === "P-first").length, 1);
  const [job] = readdirSync(join(f.stateDir, QUEUE));
  assert.ok(job);
  assert.deepEqual(JSON.parse(readFileSync(join(f.stateDir, QUEUE, job), "utf8")), { proposalId: "P-first" });
});

function measuredMemory() {
  const headroom = { availableMib: 1000 };
  const entries: ReadingEntry[] = [];
  const bound: number[] = [];
  const memory: Partial<AdmissionPorts> = {
    enforceHere: () => true,
    instance: () => "test",
    daemonPid: () => 777,
    readTail: () => "",
    listStateDir: () => [],
    readHostServe: undefined,
    readReviewDemand: () => ({ state: "present", rows: [], unreadableRows: 0 }),
    survival: undefined,
    estimate: () => 1024,
    typical: () => 1024,
    withLock: apply => apply(),
    policy: () => ({
      mode: "shadow", classModes: { garden: "enforce" }, hostReserveMib: 2048, containerReserveMib: 1024,
      swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10, psiFullAvg10Max: 2, serveColdStartReserveMib: 0,
      uncertaintyMarginMib: 0, daemonGrowthUnmeasuredMib: 0, daemonGrowthMinSamples: 6, staleReadingMs: 600_000,
    }),
    readFile: path => {
      const readings: Record<string, string> = {
        "/proc/meminfo": `MemAvailable: ${headroom.availableMib * 1024} kB\n`,
        "/proc/vmstat": "pswpin 100\n",
        "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
        "/sys/fs/cgroup/memory.current": `${2048 * MIB}\n`,
        "/sys/fs/cgroup/memory.max": `${12288 * MIB}\n`,
        "/proc/777/status": "VmHWM: 1048576 kB\nVmRSS: 1048576 kB\n",
      };
      if (readings[path] === undefined) throw Object.assign(new Error(path), { code: "ENOENT" });
      return readings[path];
    },
    writeFile: () => undefined,
    write: () => undefined,
    readLedger: () => ({
      state: "present", scope: "host", dir: "/fixture", entries,
      counts: { live: entries.length, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 },
      reservedMib: entries.length * 1024,
    }),
    openReservation: ({ workerClass }) => {
      const id = `approval-${entries.length}`;
      const estimateSource = { kind: "measured", samples: 30 } as const;
      const entry: ReadingEntry = { id, owner: "test@daemon", workerClass, estimateMib: 1024, estimateSource,
        status: "owned", ageMs: 0, sinceVerifiedMs: 0, walkComplete: true, path: `/fixture/${id}.json` };
      entries.push(entry);
      return { id, published: true, workerClass, estimateMib: 1024, estimateSource,
        bindRoot: pid => { bound.push(pid); },
        releaseOccupancy: () => { entry.occupancyReleased = true; } };
    },
    sleep: async () => { await nextTurn(); },
  };
  return { memory, headroom, entries, bound };
}

function daemon(t: TestContext, f: ReturnType<typeof fixture>, measurement: ReturnType<typeof measuredMemory>, spawnChild?: typeof spawn) {
  let preparedTrees = 0;
  const gateway = ratifyCliGateway(f.root, join(f.stateDir, "logs"), {
    ledgerPath: f.ledgerPath,
    freshTree: action => { preparedTrees++; return action({ path: f.freshPath, sha: SHA }); },
    spawn: spawnChild,
  });
  const { inboxApprovals } = daemonImprovementActionDeps(f.stateDir, gateway, {
    held: () => false, memory: measurement.memory,
    log: (step, extra) => appendLedger(f.ledgerPath, { run_id: "fixture-daemon", task_id: "DAEMON", step, ...extra }),
  });
  assert.ok(inboxApprovals, "the daemon wires the durable Inbox approval queue");
  t.after(inboxApprovals.close);
  return { ...inboxApprovals, preparedTrees: () => preparedTrees };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(check(), "the approval child must settle");
}

test("W1-T17679 criterion 2: the daemon admits a queued approval on measured memory", async t => {
  const f = fixture(t);
  const measured = measuredMemory();
  const fleet = daemon(t, f, measured);
  mkdirSync(join(f.freshPath, "bin"), { recursive: true });
  writeFileSync(join(f.freshPath, "bin", "rmd"), '#!/bin/sh\nprintf "%s\\n" "$PWD" "$RMD_SELF_SYNC_DONE" "$@" > result\n', { mode: 0o755 });
  assert.equal((await approve(f.route, "P-first")).status, 200);

  await fleet.poll();
  assert.equal(fleet.preparedTrees(), 0);
  assert.match(String(f.rows().find(row => row.step === "ratify.approval_held")?.reason), /memory-available/);
  assert.equal(readdirSync(join(f.stateDir, QUEUE)).length, 1);
  measured.headroom.availableMib = 16_000;
  await fleet.poll();
  await until(() => readdirSync(join(f.stateDir, QUEUE)).length === 0);
  assert.equal(readFileSync(join(f.freshPath, "result"), "utf8"), `${f.freshPath}\n1\napprove\nP-first\n`);
  assert.ok(f.rows().some(row => row.step === "ratify.cli_started" && row.sha === SHA && row.task_id === "P-first"));
  assert.ok(f.rows().some(row => row.step === "ratify.cli_exited" && row.code === 0 && row.task_id === "P-first"));
  assert.equal(measured.bound.length, 1);
  assert.equal(measured.entries[0]?.occupancyReleased, true);
});

function controlledChildren(t: TestContext) {
  const children: EventEmitter[] = [];
  const ids: string[] = [];
  const spawnChild = ((_command: string, args: string[]) => {
    ids.push(args[1]!);
    const child = Object.assign(new EventEmitter(), { pid: 1000 + children.length, unref() {} });
    children.push(child);
    return child;
  }) as typeof spawn;
  t.after(() => { for (const child of children) child.emit("exit", 0, null); });
  return { children, ids, spawnChild };
}

test("W1-T17679 invariant: the approve receipt is unchanged and the approval runs once", async t => {
  const f = fixture(t);
  const measured = measuredMemory();
  measured.headroom.availableMib = 16_000;
  const children = controlledChildren(t);
  const one = daemon(t, f, measured, children.spawnChild);
  const two = daemon(t, f, measured, children.spawnChild);
  assert.deepEqual(await approve(f.route, "P-first"), { status: 200, body: { ok: true, proposalId: "P-first", started: true } });
  await Promise.all([one.poll(), two.poll()]);
  await two.poll();
  assert.deepEqual(children.ids, ["P-first"]);
  children.children[0]!.emit("exit", 0, null);
  await until(() => readdirSync(join(f.stateDir, QUEUE)).length === 0);
  await one.poll();
  assert.deepEqual(children.ids, ["P-first"]);
  assert.equal(f.rows().filter(row => row.step === "ratify.approval_admitted").length, 1);
});

test("W1-T17679 invariant: a second approval waits on memory, not a count", async t => {
  const f = fixture(t);
  const measured = measuredMemory();
  measured.headroom.availableMib = 16_000;
  const children = controlledChildren(t);
  const fleet = daemon(t, f, measured, children.spawnChild);
  assert.equal((await approve(f.route, "P-first")).status, 200);
  await fleet.poll();
  assert.deepEqual(children.ids, ["P-first"]);

  measured.headroom.availableMib = 1000;
  assert.equal((await approve(f.route, "P-second")).status, 200);
  await fleet.poll();
  assert.deepEqual(children.ids, ["P-first"]);
  assert.equal(f.rows().find(row => row.step === "ratify.approval_held")?.proposal_id, "P-second");

  measured.headroom.availableMib = 16_000;
  await fleet.poll();
  assert.deepEqual(children.ids, ["P-first", "P-second"]);
  assert.deepEqual(measured.bound, [1000, 1001]);
  assert.equal(measured.entries[0]?.occupancyReleased, undefined, "the first child still holds its reservation");
  for (const child of children.children) child.emit("exit", 0, null);
  await until(() => readdirSync(join(f.stateDir, QUEUE)).length === 0);
});

test("an unreadable approval entry remains on disk and the daemon still runs another entry", async t => {
  const f = fixture(t);
  const measured = measuredMemory();
  measured.headroom.availableMib = 16_000;
  const children = controlledChildren(t);
  const fleet = daemon(t, f, measured, children.spawnChild);
  assert.equal((await approve(f.route, "P-first")).status, 200);
  const dir = join(f.stateDir, QUEUE);
  const [damaged] = readdirSync(dir);
  assert.ok(damaged);
  writeFileSync(join(dir, damaged), "{");
  assert.equal((await approve(f.route, "P-second")).status, 200);
  await fleet.poll();
  assert.deepEqual(children.ids, ["P-second"]);
  assert.ok(f.rows().some(row => row.step === "ratify.approval_queue_unreadable" && row.job_id === damaged.slice(0, -5)));
  children.children[0]!.emit("exit", 0, null);
  await until(() => readdirSync(dir).length === 1);
  assert.deepEqual(readdirSync(dir), [damaged]);
});

test("an approval whose fresh-tree child could not start is recorded and never replayed", async t => {
  const f = fixture(t);
  const measured = measuredMemory();
  measured.headroom.availableMib = 16_000;
  const fleet = daemon(t, f, measured);
  assert.equal((await approve(f.route, "P-first")).status, 200);
  await fleet.poll();
  await until(() => readdirSync(join(f.stateDir, QUEUE)).length === 0);
  const rows = f.rows();
  assert.ok(rows.some(row => row.step === "ratify.handoff_failed" && row.task_id === "P-first"));
  assert.ok(rows.some(row => row.step === "ratify.approval_abandoned" && row.proposal_id === "P-first"));
  assert.equal(measured.entries[0]?.occupancyReleased, true);
  await fleet.poll();
  assert.equal(fleet.preparedTrees(), 1);
});
