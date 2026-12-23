/**
 * W1-T18376: the fleet lane handed one ready finding a pass to `rmd approve`, and each run opened its own pull request:
 * 88 of them in the night of 2026-12-23. Everything ready now goes to one run, and one bad finding never holds the rest.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { approveEach, type ApproveEachPorts } from "#src/lib/approve-each.js";
import { fixedClock } from "#src/lib/clock.js";
import { FILING_COMPANY_WAIT_MS, FILING_RUN_SIZE, readFleetLaneStore, startFleetLane, triageFleetLane, writeClassificationSnapshot, type FleetLaneDeps } from "#src/lib/fleet-lane.js";
import { ratifyCliGateway } from "#src/lib/panel-graph.js";
import { planPrPreflight, type PlanPrPreflightChecks, type ProofAnswers } from "#src/lib/plan-pr-emitter.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const T0 = Date.parse("2026-12-23T05:48:00.000Z");
const MIN = 60_000;
const FINDINGS = ["proof-debt:W1-T2", "proof-debt:W1-T3", "proof-debt:W1-T5", "proof-debt:W1-T6"];

const rowsOf = (path: string) => readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);

function lane(t: TestContext) {
  const stateDir = join(ownedFixtureDir(t, "w18376-lane").dir, "state");
  mkdirSync(stateDir, { recursive: true });
  const ledgerPath = join(stateDir, "ledger.ndjson");
  const runs: string[][] = [], singles: string[] = [];
  /** These findings are drafted and ready; an earlier one keeps its place in the registry. */
  const ready = (ids: string[]) => {
    writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: ids.map((id) => ({ id, summary: id, evidenceAnchors: [] })) }));
    writeFileSync(join(stateDir, "inbox-drafts.json"), JSON.stringify(Object.fromEntries(ids.map((id) => [id, { proposalId: id, fragmentYaml: "[]", stampLine: "", anchorFingerprint: "" }]))));
    writeClassificationSnapshot(stateDir, ids.map((proposalId) => ({ proposalId, state: "ready" })), fixedClock(T0));
  };
  const deps = (at: number, extra: Partial<FleetLaneDeps> = {}): FleetLaneDeps => ({ stateDir, ledgerPath, mergedLastDay: () => 50, clock: fixedClock(at),
    handoffInFlight: () => true, approve: (id) => void singles.push(id), approveEach: (ids) => void runs.push([...ids]), ...extra });
  return { stateDir, ledgerPath, runs, singles, ready, deps };
}

test("every ready finding goes to one approve run, and one that comes soon after waits for the next", (t) => {
  const f = lane(t);
  f.ready(FINDINGS.slice(0, 2));
  const first = triageFleetLane(f.deps(T0));
  assert.deepEqual(f.runs, [FINDINGS.slice(0, 2)], "the first after a quiet spell goes at once, all of it in one run");
  assert.deepEqual(first.filed, FINDINGS.slice(0, 2));
  assert.equal(first.waitingForCompany, undefined);

  f.ready(FINDINGS.slice(0, 3));
  const soon = triageFleetLane(f.deps(T0 + MIN));
  assert.deepEqual([soon.filed, soon.waitingForCompany], [[], 1], "a finding that comes a minute later waits, and the pass counts it");
  f.ready(FINDINGS);
  assert.equal(triageFleetLane(f.deps(T0 + FILING_COMPANY_WAIT_MS - 1)).waitingForCompany, 2);
  assert.equal(f.runs.length, 1);

  triageFleetLane(f.deps(T0 + FILING_COMPANY_WAIT_MS));
  assert.deepEqual(f.runs[1], FINDINGS.slice(2), "both go together ten minutes after the last hand-off");
  assert.deepEqual(f.singles, [], "no finding takes a run of its own");
  assert.deepEqual(Object.keys(readFleetLaneStore(f.stateDir)).sort(), [...FINDINGS].sort(), "each finding keeps its own decision");
  assert.equal(rowsOf(f.ledgerPath).filter((row) => row.step === "fleet_lane.decided").length, 4);
});

test("a run takes no more findings than the fleet's pace leaves room for", (t) => {
  const f = lane(t);
  f.ready(FINDINGS);
  const pass = triageFleetLane(f.deps(T0, { mergedLastDay: () => 3 }));
  assert.deepEqual([pass.filed.length, pass.room], [3, 0]);
  assert.deepEqual(triageFleetLane(f.deps(T0 + FILING_COMPANY_WAIT_MS, { mergedLastDay: () => 3 })).filed, []);
  assert.equal(f.runs.length, 1, "no room, no run");
});

test("a long backlog goes out ten at a time, so no finding waits behind a very long run", (t) => {
  const f = lane(t);
  const many = Array.from({ length: 23 }, (_, i) => `proof-debt:W1-T${100 + i}`);
  f.ready(many);
  for (const pass of [0, 1, 2]) triageFleetLane(f.deps(T0 + pass * FILING_COMPANY_WAIT_MS));
  assert.deepEqual(f.runs.map((ids) => ids.length), [FILING_RUN_SIZE, FILING_RUN_SIZE, 3]);
  assert.deepEqual(f.runs.flat().sort(), [...many].sort(), "nothing is left out");
});

test("a proof that was answered isn't run again when its group is tried again", () => {
  const asked: string[] = [];
  const answers: ProofAnswers = new Map();
  const reply: Record<string, ReturnType<NonNullable<PlanPrPreflightChecks["checkProof"]>>> = { "unit test: filed": 1, "unit test: slow": { timedOutMs: 5 } };
  const green = () => ({ status: 0, output: "" });
  const run = () => planPrPreflight({ cwd: REPO_ROOT, title: "chore(plan): ratify 2 proposals via rmd approve",
    body: "## Acceptance\n\n- one | unit test: filed\n- two | unit test: slow\n" },
  { lintPlan: green, taskIdExistence: green, shardCensus: green, proofAnswers: answers, budgetMs: () => 5, checkProof: (_cwd, proof) => { asked.push(proof); return reply[proof] ?? 0; } });
  const first = run();
  assert.deepEqual(run().failures, first.failures, "the kept answer gives the same verdict");
  assert.deepEqual(asked.filter((proof) => proof === "unit test: filed").length, 1);
  assert.equal(asked.filter((proof) => proof === "unit test: slow").length, 2, "one that timed out was not answered, so it is asked again");
});

test("the lane's row says how many findings wait", () => {
  const rows: Array<Record<string, unknown>> = [];
  startFleetLane(() => ({ filed: [], merged: ["a"], room: 5, waitingForCompany: 2 }), 60 * MIN, (step, extra) => rows.push({ step, ...extra })).stop();
  assert.equal(rows[0]?.waiting_for_company, 2);
});

test("one approve child serves every id it names, and each id gets its own start and exit rows", async (t) => {
  const dir = ownedFixtureDir(t, "w18376-gateway").dir;
  const ledgerPath = join(dir, "ledger.ndjson");
  const calls: string[][] = [];
  const children: EventEmitter[] = [];
  const gateway = ratifyCliGateway(dir, join(dir, "logs"), { ledgerPath, freshTree: (action) => action({ path: dir, sha: "a".repeat(40) }),
    spawn: ((_command: string, args: string[]) => {
      const child = Object.assign(new EventEmitter(), { pid: 77, unref: () => {} });
      calls.push(args); children.push(child);
      return child;
    }) as never });
  const both = gateway.approveEach!(["P-A", "P-B"]);
  assert.deepEqual(calls, [["approve", "--each", "P-A", "P-B"]]);
  assert.deepEqual(["P-A", "P-B"].map(gateway.inFlight), [true, true]);
  children[0]!.emit("exit", 0, null);
  await both;
  assert.deepEqual(["P-A", "P-B"].map(gateway.inFlight), [false, false]);
  assert.deepEqual(rowsOf(ledgerPath).map((row) => [row.step, row.task_id, row.verb]), [
    ["ratify.cli_started", "P-A", "approve"], ["ratify.cli_started", "P-B", "approve"],
    ["ratify.cli_exited", "P-A", "approve"], ["ratify.cli_exited", "P-B", "approve"],
  ]);
  const alone = gateway.approveEach!(["P-C"]);
  assert.deepEqual(calls[1], ["approve", "P-C"], "one id takes the ordinary approve, which can join an open pull request");
  children[1]!.emit("exit", 0, null);
  await alone;
  assert.equal(ratifyCliGateway(dir, join(dir, "logs")).approveEach, undefined, "only the owned runner has it");
});

/** A fake approve run: it files a group unless the group holds a bad id, and records an outcome for a bad id on its own. */
function ports(bad: ReadonlySet<string>, over: Partial<ApproveEachPorts> = {}) {
  const groups: string[][] = [], filed: string[][] = [], recorded = new Set<string>(), notes: string[] = [];
  const made: ApproveEachPorts = {
    approve: async (ids) => {
      groups.push([...ids]);
      if (!ids.some((id) => bad.has(id))) { filed.push([...ids]); return { code: 0, pushed: true }; }
      if (ids.length === 1) recorded.add(ids[0]!);
      return { code: 1, pushed: false };
    },
    settled: (ids) => new Set(ids.filter((id) => recorded.has(id))),
    note: (step) => void notes.push(step),
    ...over,
  };
  return { made, groups, filed, recorded, notes };
}
const IDS = Array.from({ length: 16 }, (_, i) => `P-${i}`);

test("one bad id is refused alone, and the others are filed in a few runs", async () => {
  const p = ports(new Set(["P-5"]));
  assert.equal(await approveEach(IDS, p.made), 1, "the exit code says that one was not filed");
  assert.deepEqual(p.filed.flat().sort(), IDS.filter((id) => id !== "P-5").sort());
  assert.deepEqual([...p.recorded], ["P-5"]);
  assert.equal(p.filed.length, 4, "15 good ids in 4 pull requests");
  const clean = ports(new Set());
  assert.equal(await approveEach([...IDS, "P-0"], clean.made), 0);
  assert.deepEqual(clean.groups, [IDS], "with nothing bad there is one run, and an id named twice counts once");
});

test("a run that failed after its push is never tried again", async () => {
  const p = ports(new Set(), { approve: async (ids) => { p.groups.push([...ids]); return { code: 1, pushed: true }; } });
  assert.equal(await approveEach(IDS, p.made), 1);
  assert.equal(p.groups.length, 1, "a second run could file an id twice");
});

test("ids that a failed run already refused are left out of the next one", async () => {
  const p = ports(new Set(["P-1"]));
  p.recorded.add("P-1");
  assert.equal(await approveEach(["P-0", "P-1", "P-2"], p.made), 1);
  assert.deepEqual(p.groups, [["P-0", "P-1", "P-2"], ["P-0", "P-2"]]);
});

test("a fault that is not in the drafts stops after three ids, and the rest wait for the next pass", async () => {
  const p = ports(new Set(IDS));
  assert.equal(await approveEach(IDS, p.made), 1);
  assert.equal(p.groups.filter((group) => group.length === 1).length, 3);
  assert.equal(p.notes.at(-1), "approve.each_stopped");
});
