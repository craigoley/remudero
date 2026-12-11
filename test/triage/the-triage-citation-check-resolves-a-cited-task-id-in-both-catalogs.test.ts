/**
 * W1-T13390 — THE TRIAGE CITATION CHECK RESOLVES A CITED TASK ID IN BOTH CATALOGS.
 *
 * Since 11-17 new tasks are filed only in the private ops catalog, but an ALREADY_DECIDED citation was resolved
 * against the triage worktree's public plan alone. A correct citation of an ops task became the unresolved-citation
 * grill, which the escalation rule answers "file-as-task" — a duplicate of the task the citation named. The host
 * ledger holds 39 such grills from 12-01 to 12-11, and every cited id was an ops-catalog task.
 *
 * Each case builds a real triage worktree and state dir and injects only the ops catalog read.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { triageEscalation } from "#src/lib/escalation-triage.js";
import type { OpsCatalogLastGood, OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { parseTasksFromYaml, type Plan } from "#src/lib/plan.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import * as triage from "#src/lib/triage.js";

const PUBLIC_ID = "W1-T4";
const OPS_ID = "W1-T15525";
const NOWHERE_ID = "W1-T404";

function planOf(...ids: string[]): Plan {
  const tasks = parseTasksFromYaml(ids.map((id) =>
    `- id: ${id}\n  title: "fixture ${id}"\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n` +
    `  risk: low\n  status: queued\n  files: [src/x.ts]\n`).join(""), "fixture.yaml");
  return { tasks, byId: new Map(tasks.map((task) => [task.id, task])) };
}

interface Fixture { worktree: string; stateDir: string; outside: string }

/** A triage worktree whose public plan holds PUBLIC_ID, and a state dir naming a private ops catalog. */
function fixture(t: TestContext, { destination = true } = {}): Fixture {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t13390-`));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const worktree = join(home, "wt");
  mkdirSync(join(worktree, "plan"), { recursive: true });
  writeFileSync(join(worktree, "plan", "tasks.yaml"),
    `- id: ${PUBLIC_ID}\n  title: "seed"\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n` +
    `  status: queued\n  attempts: 0\n`);
  writeFileSync(join(worktree, "DECISIONS.md"), "decided\n");
  writeFileSync(join(home, "outside.md"), "not in the worktree\n");
  const stateDir = join(home, "state");
  mkdirSync(stateDir, { recursive: true });
  if (destination) writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: "zz-owner/zz-ops", kinds: ["task"] }));
  return { worktree, stateDir, outside: join(home, "outside.md") };
}

const okSnapshot = (plan: Plan): OpsCatalogSnapshot => ({ outcome: "ok", plan, identityDigest: "d" } as OpsCatalogSnapshot);
const refused: OpsCatalogSnapshot = { outcome: "unreadable", refusalStage: "branch_ref", identityDigest: "d" } as OpsCatalogSnapshot;
const noLastGood = async (): Promise<OpsCatalogLastGood> => ({ outcome: "none", reason: "no_record" });

/** A counting ops read that answers `snapshot`, so a case can assert how many reads a citation cost. */
function opsRead(snapshot: OpsCatalogSnapshot): { reads: string[]; read: (target: { repository: string }) => Promise<OpsCatalogSnapshot> } {
  const reads: string[] = [];
  return { reads, read: async (target) => { reads.push(target.repository); return snapshot; } };
}

function decideWith(citation: string, evidence: triage.CitationEvidence) {
  return triage.decideTriage({
    verdict: { kind: "already_decided", citation }, changedFiles: [],
    citation: triage.unresolvedCitationReferents(citation, evidence),
  });
}

/** The escalation the triage lane files for a grill, as the escalation triage sees it. */
function grillSubject(d: Extract<triage.TriageDecision, { action: "grill" }>) {
  return { class: "GRILL" as const, taskId: "feedback-f1", summary: "feedback#f1: triage needs a decision", detail: d.detail,
    recommendation: d.recommendation };
}

test("W1-T13390 criterion 1: an ALREADY_DECIDED citation naming a task only the ops catalog holds resolves and the feedback closes", async (t) => {
  const f = fixture(t);
  const ops = opsRead(okSnapshot(planOf(OPS_ID)));
  const citation = `${OPS_ID} already covers this request`;
  const evidence = await triage.catalogCitationEvidence(f.worktree, citation, { stateDir: f.stateDir, readOps: ops.read, readLastGood: noLastGood });

  const referents = triage.unresolvedCitationReferents(citation, evidence);
  assert.deepEqual(referents.resolved, [OPS_ID]);
  assert.deepEqual(referents.unresolved, []);
  assert.deepEqual(referents.uncheckable, []);
  const d = decideWith(citation, evidence);
  assert.equal(d.action, "no_task", "a correct citation of an ops task closes as already decided, never the grill");
  assert.deepEqual(ops.reads, ["zz-owner/zz-ops"], "the ops catalog named by the state dir's destination was read");

  // A refused fresh read still resolves an id the last good snapshot holds.
  const lastGood = async (): Promise<OpsCatalogLastGood> => ({ outcome: "ok", plan: planOf(OPS_ID), identityDigest: "d", acceptedAt: 0,
    ageMs: 1, counts: {} as never });
  const viaLastGood = await triage.catalogCitationEvidence(f.worktree, citation, { stateDir: f.stateDir, readOps: opsRead(refused).read, readLastGood: lastGood });
  assert.equal(decideWith(citation, viaLastGood).action, "no_task");
});

test("W1-T13390 criterion 2: an unreadable ops catalog makes a cited id not checkable, and its grill is not auto-answered file-as-task", async (t) => {
  const f = fixture(t);
  const citation = `${OPS_ID} already covers this, as does ${PUBLIC_ID}`;
  const evidence = await triage.catalogCitationEvidence(f.worktree, citation, { stateDir: f.stateDir, readOps: opsRead(refused).read, readLastGood: noLastGood });

  const referents = triage.unresolvedCitationReferents(citation, evidence);
  assert.deepEqual(referents.uncheckable, [OPS_ID], "an id the catalog could not be read for is its own outcome");
  assert.deepEqual(referents.unresolved, [], "an unreadable catalog is never reported as a missing task");
  assert.deepEqual(referents.resolved, [PUBLIC_ID]);
  const d = decideWith(citation, evidence);
  assert.equal(d.action, "grill");
  if (d.action !== "grill") return;
  assert.equal(d.cause, "uncheckable_citation");
  assert.deepEqual(d.uncheckable, [OPS_ID]);
  assert.match(d.detail, /ops catalog could not be read/);
  assert.ok(d.options.some((o) => o.label === d.recommendation));
  assert.notEqual(triageEscalation(grillSubject(d)).kind, "auto_resolve", "a not-checkable grill reaches a person");

  // An unreadable plan-destination record is not checkable either, and costs no ops read.
  writeFileSync(planDestinationPath(f.stateDir), "{not json");
  const ops = opsRead(refused);
  const unreadableDestination = await triage.catalogCitationEvidence(f.worktree, citation, { stateDir: f.stateDir, readOps: ops.read, readLastGood: noLastGood });
  assert.deepEqual(triage.unresolvedCitationReferents(citation, unreadableDestination).uncheckable, [OPS_ID]);
  assert.deepEqual(ops.reads, []);
});

test("W1-T13390 criterion 3: an id in neither catalog still grills file-as-task, paths stay in the worktree, and one citation costs one ops read", async (t) => {
  const f = fixture(t);
  const ops = opsRead(okSnapshot(planOf(OPS_ID, "W1-T15818", "W1-T11313")));
  const citation = `${NOWHERE_ID} covers it`;
  const evidence = await triage.catalogCitationEvidence(f.worktree, citation, { stateDir: f.stateDir, readOps: ops.read, readLastGood: noLastGood });
  const d = decideWith(citation, evidence);
  assert.equal(d.action, "grill");
  if (d.action !== "grill") return;
  assert.equal(d.cause, "unresolved_citation");
  assert.deepEqual(d.unresolved, [NOWHERE_ID]);
  assert.equal(d.recommendation, "file-as-task");
  const answered = triageEscalation(grillSubject(d));
  assert.equal(answered.kind, "auto_resolve", "an id in neither catalog is still answered by the rule");

  // A cited path outside the worktree is unresolved even though the file exists; one inside resolves.
  const paths = await triage.catalogCitationEvidence(f.worktree, "x", { stateDir: f.stateDir, readOps: ops.read, readLastGood: noLastGood });
  assert.equal(paths.pathExists("../outside.md"), false);
  assert.equal(paths.pathExists(f.outside), false);
  assert.equal(paths.pathExists("DECISIONS.md"), true);

  // Several ops ids cost one read of the catalog; a citation the public plan answers alone costs none.
  ops.reads.length = 0;
  const many = `${OPS_ID}, W1-T15818 and W1-T11313 cover it`;
  const manyEvidence = await triage.catalogCitationEvidence(f.worktree, many, { stateDir: f.stateDir, readOps: ops.read, readLastGood: noLastGood });
  assert.equal(decideWith(many, manyEvidence).action, "no_task");
  assert.equal(ops.reads.length, 1, "three ops ids, one ops catalog read");
  ops.reads.length = 0;
  await triage.catalogCitationEvidence(f.worktree, `${PUBLIC_ID} covers it`, { stateDir: f.stateDir, readOps: ops.read, readLastGood: noLastGood });
  assert.equal(ops.reads.length, 0);

  // With no ops catalog configured, a non-public id is absent and still grills, as before.
  const g = fixture(t, { destination: false });
  const off = await triage.catalogCitationEvidence(g.worktree, `${OPS_ID} covers it`, { stateDir: g.stateDir, readOps: ops.read, readLastGood: noLastGood });
  assert.deepEqual(triage.unresolvedCitationReferents(`${OPS_ID} covers it`, off).unresolved, [OPS_ID]);
  assert.equal(ops.reads.length, 0);
});
