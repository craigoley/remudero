import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadProposalRegistry } from "#src/lib/inbox.js";
import { stringify } from "yaml";
import { buildGather, mineFollowups, publishFollowupHarvestAsync, resolveFollowupEvidence } from "#src/lib/retro.js";
import { findTaskInCatalogs, type TaskLookupResult } from "#src/lib/task-lookup.js";
import type { Task } from "#src/lib/plan.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const retryRun = "run-W1-T17172-1";
const retryRow = { ts: "2026-12-27T00:00:00.000Z", run_id: retryRun, task_id: "W1-T17172", step: "report.followups" };
const otherRow = { ts: "2026-12-27T00:00:01.000Z", run_id: "run-other", task_id: "W1-T1", step: "dispatch" };
const opsTask = { id: "W1-T17172", title: "ops task", sourcePath: "tasks.d/x" } as unknown as Task;
const found = (catalog: "public" | "ops"): TaskLookupResult => ({ outcome: "found", task: { ...opsTask, catalog }, catalog });

test("W1-T17172 criterion 1: an ops task and its retry rows resolve independently with the catalog identified", (t) => {
  const { dir } = writeLedger([retryRow, otherRow], { scope: t });
  return resolveFollowupEvidence({ taskId: "W1-T17172", retryRunId: retryRun, stateDir: dir },
    { lookup: async () => found("ops") }).then((evidence) => {
    assert.equal(evidence.catalog, "ops");
    assert.equal(evidence.record.outcome, "found");
    assert.deepEqual(evidence.rows, { outcome: "found", rows: [retryRow] });
  });
});

test("W1-T17172 criterion 2: an unavailable task record does not blank readable retry rows", async (t) => {
  const { dir } = writeLedger([retryRow, otherRow], { scope: t });
  const evidence = await resolveFollowupEvidence({ taskId: "W1-T17172", retryRunId: retryRun, stateDir: dir },
    { lookup: async () => ({ outcome: "unreadable", reason: "ops-refused" }) });
  assert.deepEqual(evidence.record, { outcome: "unreadable", reason: "ops-refused" });
  assert.equal(evidence.catalog, undefined);
  assert.deepEqual(evidence.rows, { outcome: "found", rows: [retryRow] });
  const thrown = await resolveFollowupEvidence({ taskId: "W1-T17172", retryRunId: retryRun, stateDir: dir },
    { lookup: async () => { throw new Error("boom"); } });
  assert.deepEqual(thrown.record, { outcome: "unreadable", reason: "task-lookup-error" });
  assert.equal(thrown.rows.outcome, "found");
});

test("W1-T17172 criterion 3: a retry with no rows is found-empty and distinct from an unreadable ledger", async (t) => {
  const { dir } = writeLedger([otherRow], { scope: t });
  const input = { taskId: "W1-T17172", retryRunId: retryRun, stateDir: dir };
  const empty = await resolveFollowupEvidence(input, { lookup: async () => found("ops") });
  assert.deepEqual(empty.rows, { outcome: "found", rows: [] });
  const refused = await resolveFollowupEvidence(input, { lookup: async () => found("ops"),
    readRows: () => ({ rows: [], archivesOpened: [], archivesSkipped: 0, unindexed: [], manifestsBuilt: 0, unread: ["x"], ok: false, torn: 0 }) });
  assert.deepEqual(refused.rows, { outcome: "unreadable", reason: "ledger-unread" });
  assert.equal(refused.record.outcome, "found");
  const thrown = await resolveFollowupEvidence(input, { lookup: async () => found("ops"),
    readRows: () => { throw new Error("EIO"); } });
  assert.deepEqual(thrown.rows, { outcome: "unreadable", reason: "ledger-read-error" });
  assert.notDeepEqual(empty.rows, refused.rows);
});

test("W1-T17172 criterion 4: resolving follow-up evidence leaves the ledger and plan unchanged", async (t) => {
  const { dir, path } = writeLedger([retryRow, otherRow], { scope: t });
  mkdirSync(join(dir, "plan"), { recursive: true });
  const before = readFileSync(path, "utf8");
  const entries = readdirSync(dir).filter((name) => !name.includes("manifest")).sort();
  await resolveFollowupEvidence({ taskId: "W1-T17172", retryRunId: retryRun, stateDir: dir }, { lookup: async () => found("ops") });
  assert.equal(readFileSync(path, "utf8"), before);
  assert.deepEqual(readdirSync(dir).filter((name) => !name.includes("manifest")).sort(), entries);
  assert.deepEqual(readdirSync(join(dir, "plan")), []);
});

test("W1-T17172 criterion 5: the record result preserves findTaskInCatalogs' answer", async (t) => {
  const { dir } = writeLedger([retryRow], { scope: t });
  const publicTask = { id: "W1-T9", title: "public", sourcePath: "plan/tasks.yaml" } as unknown as Task;
  const byId = new Map([[publicTask.id, publicTask]]);
  for (const taskId of ["W1-T9", "W1-T404"]) {
    const direct = await findTaskInCatalogs(taskId, { stateDir: dir, byId });
    const evidence = await resolveFollowupEvidence({ taskId, retryRunId: retryRun, stateDir: dir, byId });
    assert.deepEqual(evidence.record, direct);
    assert.equal(evidence.catalog, direct.catalog);
  }
  assert.equal((await resolveFollowupEvidence({ taskId: "W1-T9", retryRunId: retryRun, stateDir: dir, byId })).catalog, "public");
});

test("W1-T17172: the production publication supplies each candidate's own task and retry run to the resolver", async (t) => {
  const report = { ts: "2026-12-27T00:00:00.000Z", step: "report.followups", run_id: retryRun, task_id: "W1-T17172",
    entries: [{ type: "task", text: "repair the notification retry contract" }] };
  const { dir } = writeLedger([report, otherRow], { scope: t });
  const registryPath = join(dir, "inbox-proposals.json");
  const asked: string[] = [];
  const harvest = mineFollowups([report]);
  await publishFollowupHarvestAsync(harvest, { registryPath, ledgerPath: join(dir, "ledger.ndjson") }, { maxWaitMs: 1000 }, {
    lookup: async (taskId) => { asked.push(taskId); return { outcome: "unreadable", reason: "ops-refused" }; },
  });
  assert.deepEqual(asked, ["W1-T17172"]);
  const entryId = harvest.candidates[0]!.entryId;
  const evidence = harvest.evidence?.[entryId];
  assert.deepEqual(evidence?.record, { outcome: "unreadable", reason: "ops-refused" });
  assert.deepEqual(evidence?.rows, { outcome: "found", rows: [report] });
  assert.match(loadProposalRegistry(registryPath)[0]!.summary,
    /\[record: unreadable \(ops-refused\); retry rows: 1 row\(s\)\]$/);
});

test("W1-T17172 criterion 5: a public task's follow-up published by the harvest keeps the public plan's answer", async (t) => {
  const publicTask = { id: "W1-T9", title: "public task", repo: "remudero", type: "implement" };
  const report = { ts: "2026-12-27T00:00:00.000Z", step: "report.followups", run_id: "run-W1-T9-1", task_id: "W1-T9",
    entries: [{ type: "task", text: "repair the notification retry contract" }] };
  const { dir } = writeLedger([report], { scope: t });
  const gather = buildGather({ ledgerNdjson: JSON.stringify(report), learningsMd: "",
    planCoherence: { monolith: { path: "plan/tasks.yaml", text: stringify([publicTask]) }, shards: { ok: true, entries: [] } } });
  await publishFollowupHarvestAsync(gather.followups, { registryPath: join(dir, "inbox-proposals.json"),
    ledgerPath: join(dir, "ledger.ndjson") }, { maxWaitMs: 1000 });
  const evidence = gather.followups.evidence?.[gather.followups.candidates[0]!.entryId];
  assert.equal(evidence?.record.outcome, "found");
  assert.equal(evidence?.catalog, "public");
  assert.equal(evidence?.rows.outcome, "found");
});
