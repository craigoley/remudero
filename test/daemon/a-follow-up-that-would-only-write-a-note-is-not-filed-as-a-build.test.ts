/**
 * W1-T17998: a research follow-up whose draft would only write a note is declined by the fleet lane, with its question
 * in the row, instead of being handed to `rmd approve` and built. Its criteria 2 and 4, below, now hold for every draft
 * but a recon: one that owes no test is declined whatever its words, its kind or the files it lists.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import {
  fleetLaneDecisions, noteOnlyQuestion, readFleetLaneStore, startFleetLane, triageFleetLane, writeClassificationSnapshot, type FleetLaneDeps,
} from "#src/lib/fleet-lane.js";
import { machineTokens } from "#src/lib/inbox-plain.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const T0 = Date.parse("2026-12-23T12:00:00.000Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const QUESTION = "map which modules write the campaign shard rows";

type Row = Record<string, unknown>;
interface Finding { id: string; summary: string; files?: string[]; yaml?: string }

const followup = (n: number, text: string, files?: string[], type = "research"): Finding => ({
  id: `followup:W1-T${n}-1797000000000:2026-12-22T00:00:00.000Z:0`,
  summary: `follow-up harvest [${type}]: ${text} — from W1-T${n} (run W1-T${n}-1797000000000, https://github.com/o/r/pull/${n})`,
  ...(files ? { files } : {}),
});

const draftYaml = (files?: string[], type = "implement", proof = "grep: written") => [
  "- id: W1-T90001", "  title: a drafted follow-up", "  repo: remudero", "  depends_on: []", `  type: ${type}`, "  verify: auto", "  risk: low",
  "  status: queued", ...(files ? ["  files:", ...files.map((file) => `    - ${file}`)] : []),
  "  acceptance:", '    - claim: "it is written"', `      proof: "${proof}"`, "",
].join("\n");

function lane(t: TestContext, findings: Finding[], mergedLastDay = 50) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t17998-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const ledgerPath = join(stateDir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  writeFileSync(join(stateDir, "inbox-proposals.json"),
    JSON.stringify({ proposals: findings.map(({ id, summary }) => ({ id, summary, evidenceAnchors: [] })) }));
  writeFileSync(join(stateDir, "inbox-drafts.json"), JSON.stringify(Object.fromEntries(findings.map(({ id, files, yaml }) =>
    [id, { proposalId: id, fragmentYaml: yaml ?? draftYaml(files), stampLine: "", anchorFingerprint: "" }]))));
  writeClassificationSnapshot(stateDir, findings.map(({ id }) => ({ proposalId: id, state: "ready", displayOwner: "fleet" as const })), fixedClock(T0));
  const approved: string[] = [];
  const deps = (at = T0): FleetLaneDeps => ({ stateDir, ledgerPath, mergedLastDay: () => mergedLastDay, approve: (id) => void approved.push(id),
    handoffInFlight: () => false, isPidAlive: () => false, clock: fixedClock(at) });
  const rows = (step: string): Row[] => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as Row).filter((row) => row.step === step);
  const append = (step: string, id: string, at: number, extra: Row = {}) =>
    appendFileSync(ledgerPath, JSON.stringify({ ts: fixedClock(at).iso(), run_id: `PANEL-${at}`, task_id: id, step, ...extra }) + "\n");
  return { stateDir, approved, deps, rows, append, entry: (id: string) => readFleetLaneStore(stateDir)[id] };
}

test("W1-T17998 criterion 1: a research follow-up that only writes a note is declined with its question", (t) => {
  const first = followup(101, QUESTION, ["docs/recon/shard-rows.md", "MASTER-PLAN.md"]);
  const second = followup(102, "list who may write a sentinel", ["plan/notes/sentinel.md"]);
  const work = followup(103, "add a reader for the shard rows", ["src/lib/shards.ts"]);
  const l = lane(t, [first, second, work], 1);
  const pass = triageFleetLane(l.deps());
  assert.deepEqual(pass.notes, [first.id, second.id], "every note is declined in one pass");
  assert.deepEqual(pass.filed, [work.id], "and none of them takes the lane's one slot");
  assert.deepEqual(l.approved, [work.id], "no note is handed to approve");
  const decided = l.rows("fleet_lane.decided").find((row) => row.task_id === first.id)!;
  assert.equal(decided.decision, "note");
  assert.equal(decided.question, QUESTION);
  const declined = l.rows("panel.proposal_declined").find((row) => row.task_id === first.id)!;
  assert.match(String(declined.reason), new RegExp(`${QUESTION}$`), "the decline carries the question");
  const shown = fleetLaneDecisions(l.rows("fleet_lane.decided") as never, readFleetLaneStore(l.stateDir)).get(first.id)!;
  assert.equal(shown.decision, "note", "the inbox shows the decision");
  assert.deepEqual(machineTokens(shown.reason), [], "in plain words");
  const next = triageFleetLane(l.deps(T0 + DAY + MIN));
  assert.equal(next.notes, undefined, "a declined note is not decided twice");
  assert.equal(l.approved.includes(first.id), false);
});

test("W1-T17998 criterion 1: a pass that only declined notes still writes its row, with the count", async () => {
  const logged: Array<{ step: string; extra?: Row }> = [];
  const pump = startFleetLane(() => ({ filed: [], merged: [], notes: ["a", "b"], room: 3 }), 60_000, (step, extra) => logged.push({ step, extra }));
  pump.stop();
  assert.equal(logged[0]?.step, "fleet_lane.pass");
  assert.equal(logged[0]?.extra?.notes, 2);
});

test("W1-T17998 criterion 2: a follow-up that names a fault is still filed", (t) => {
  for (const [n, text] of ["trace why the shard test fails on a busy host", "find what leaks the worker folder", "read the stale record of the slot owner",
    "name the caller that hangs at shutdown", "check a timeout seen in the census", "look at a security risk in the token read",
    "trace why the census test throws TypeError at startup", "find which call ends in a TimeoutException", "count the RangeErrors the loop reports"].entries()) {
    const finding = followup(200 + n, text, ["docs/recon/note.md"]);
    const l = lane(t, [finding]);
    assert.deepEqual(triageFleetLane(l.deps()).filed, [finding.id], text);
    assert.deepEqual(l.rows("panel.proposal_declined"), []);
  }
});

test("W1-T17998 criterion 3: a restored follow-up is filed and stays filed", (t) => {
  const finding = followup(301, QUESTION, ["docs/recon/note.md"]);
  const l = lane(t, [finding]);
  assert.deepEqual(triageFleetLane(l.deps()).notes, [finding.id], "positive control: declined first");
  l.append("panel.proposal_restored", finding.id, T0 + MIN);
  assert.deepEqual(triageFleetLane(l.deps(T0 + 2 * MIN)).filed, [finding.id], "restored: filed on the next pass");
  // The approve step refuses it once; the retry after the hold is filed again, never declined as a note.
  l.append("ratify.approve_refused", finding.id, T0 + 3 * MIN);
  assert.equal(triageFleetLane(l.deps(T0 + 4 * MIN)).notes, undefined);
  assert.equal(l.entry(finding.id)?.restored, true, "the mark outlives a settled hand-off");
  assert.deepEqual(triageFleetLane(l.deps(T0 + DAY + 3 * MIN)).filed, [finding.id]);
  // This hand-off leaves no outcome row, and the mark outlives that too.
  l.append("ratify.cli_exited", finding.id, T0 + DAY + 4 * MIN, { verb: "approve", code: 1 });
  const retry = triageFleetLane(l.deps(T0 + DAY + 5 * MIN));
  assert.deepEqual([retry.filed, retry.notes], [[finding.id], undefined]);
  assert.equal(l.entry(finding.id)?.restored, true);
});

test("W1-T17998 criterion 4: every other finding is filed as before", (t) => {
  const note = ["docs/recon/note.md"];
  const others: Array<[string, Finding]> = [
    ["a task follow-up", followup(401, QUESTION, note, "task")],
    ["an action follow-up", followup(402, QUESTION, note, "action")],
    ["another kind of finding", { id: "proof-debt:W1-T2", summary: "follow-up harvest [research]: x — from W1-T2 (run r)", files: note }],
    ["a draft that lists a code file", followup(403, QUESTION, [...note, "src/lib/shards.ts"])],
    ["a draft that lists a test file", followup(404, QUESTION, [...note, "test/daemon/shards.test.ts"])],
    ["a draft with no file list", followup(405, QUESTION)],
    ["a draft that holds no task", { ...followup(410, QUESTION), yaml: "[]\n" }],
    ["a draft nobody can read", { ...followup(406, QUESTION), yaml: "- id: [" }],
    ["a summary in another shape", { ...followup(407, QUESTION, note), summary: QUESTION }],
    ["a nested Markdown file outside the note folders", followup(408, QUESTION, ["src/lib/README.md"])],
  ];
  for (const [name, finding] of others) {
    const l = lane(t, [finding]);
    const pass = triageFleetLane(l.deps());
    assert.deepEqual([pass.filed, pass.notes], [[finding.id], undefined], name);
  }
  assert.equal(noteOnlyQuestion(followup(409, QUESTION), draftYaml(note)), QUESTION, "positive control: only the draft's files differ");
});

test("a follow-up whose draft is only a recon is declined, whatever its words, its kind or the code it reads", (t) => {
  const note = ["docs/recon/note.md"];
  const recons: Array<[string, Finding]> = [
    ["a module's name reads as a fault word", { ...followup(501, "locate the conflict-gardener and the refused-edit code", note), yaml: draftYaml(note, "recon") }],
    ["a task follow-up", { ...followup(502, QUESTION, note, "task"), yaml: draftYaml(note, "recon") }],
    ["a draft that lists the code it reads", { ...followup(503, QUESTION), yaml: draftYaml([...note, "src/lib/shards.ts"], "recon") }],
    ["a draft with no file list", { ...followup(504, QUESTION), yaml: draftYaml(undefined, "recon") }],
  ];
  for (const [name, finding] of recons) {
    const l = lane(t, [finding]);
    const pass = triageFleetLane(l.deps());
    assert.deepEqual([pass.filed, pass.notes], [[], [finding.id]], name);
    l.append("panel.proposal_restored", finding.id, T0 + MIN);
    assert.deepEqual(triageFleetLane(l.deps(T0 + 2 * MIN)).filed, [finding.id], `${name}: a restore still files it`);
  }
});

test("a drafted recon is still filed when it writes a test, comes with other work, or is no follow-up", (t) => {
  const note = ["docs/recon/note.md"];
  const kept: Array<[string, Finding]> = [
    ["a recon that lists a test", { ...followup(601, QUESTION), yaml: draftYaml([...note, "test/daemon/shards.test.ts"], "recon") }],
    ["a recon that owes a test and lists only the code", { ...followup(605, QUESTION), yaml: draftYaml(["src/lib/shards.ts"], "recon", "unit test: the shard rows have one writer") }],
    ["a recon drafted with a build", { ...followup(602, QUESTION), yaml: draftYaml(note, "recon") + draftYaml(["src/lib/shards.ts"]).replace("W1-T90001", "W1-T90002") }],
    ["another kind of finding", { id: "proof-debt:W1-T2", summary: "follow-up harvest [research]: x — from W1-T2 (run r)", yaml: draftYaml(note, "recon") }],
    ["a summary in another shape", { ...followup(603, QUESTION), summary: QUESTION, yaml: draftYaml(note, "recon") }],
    ["a diagnosis of a fault", { ...followup(604, "trace why the shard test fails on a busy host"), yaml: draftYaml(note, "diagnose") }],
  ];
  for (const [name, finding] of kept) {
    const l = lane(t, [finding]);
    const pass = triageFleetLane(l.deps());
    assert.deepEqual([pass.filed, pass.notes], [[finding.id], undefined], name);
  }
});

test("work that a later recon restates is filed, and only the recon is declined", (t) => {
  const path = "src/lib/shards.ts";
  const from = (n: number, text: string) => ({ id: `followup:W1-T7-179700000000${n}:2026-12-22T00:00:00.000Z:0`,
    summary: `follow-up harvest [task]: ${text} — from W1-T7 (run W1-T7-179700000000${n}, https://github.com/o/r/pull/7)` });
  const build: Finding = { ...from(0, `fix the retry count in ${path}`), yaml: draftYaml([path]) };
  const recon: Finding = { ...from(1, `find why the retry count in ${path} drifts`), yaml: draftYaml(["docs/recon/note.md"], "recon") };
  const again: Finding = { ...from(2, `count retries once in ${path}`), yaml: draftYaml([path]) };
  const l = lane(t, [build, recon]);
  const pass = triageFleetLane(l.deps());
  assert.deepEqual([pass.filed, pass.notes, pass.merged], [[build.id], [recon.id], []]);
  assert.deepEqual(triageFleetLane(lane(t, [build, again]).deps()).merged, [build.id], "positive control: two builds on one path still merge");
});
