/**
 * W1-T16785 — THE TRIAGE CITATION CHECK RESOLVES A CITED OPS-CATALOG RECORD PATH.
 *
 * W1-T13390 taught the ALREADY_DECIDED check to resolve a cited task id only the ops catalog holds, but a cited PATH
 * was still resolved against the triage worktree alone. The worktree is a checkout of the public repository, so a
 * correct citation of an ops record's shard file, or of its id-only stub, became the unresolved-citation grill. The
 * core host ledger holds 52 such grills from 12-05 to 12-12, and every unresolved referent was an ops record.
 *
 * Each case builds a real triage worktree and state dir. The ops catalog is read by the production reader,
 * readOpsCatalogSnapshotAsync, over an in-memory git data API, so each ops record carries the label the reader gives
 * it (`tasks.d/<file>`), never one this suite writes by hand.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { readOpsCatalogSnapshotAsync, type OpsCatalogApi, type OpsCatalogLastGood, type OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import * as triage from "#src/lib/triage.js";

const OPS_REPOSITORY = "zz-owner/zz-ops";
/** The real ops records the 2026-12-12 grills cited, under their shard file names. */
const COVERAGE_ID = "W1-T15525";
const COVERAGE_FILE = "W1-T15525-record-the-coverage-boundary-for-the-w1-t9519-stranded-task-incident.yaml";
const PRODUCERS_ID = "W1-T14647";
const PRODUCERS_FILE = "W1-T14647-incident-producers-write-catalog-records.yaml";
/** A public record the same grills cited beside the ops one. */
const PUBLIC_ID = "W1-T8240";
const PUBLIC_FILE = "W1-T8240-a-task-interrupted-only-by-the-harness-is-an-incident.yaml";
const NOWHERE_ID = "W1-T404";

/** The production citation strings, verbatim from the triage.grill_opened rows of 2026-12-12. */
const PRODUCTION_CITATIONS = [
  `plan/tasks.d/${COVERAGE_FILE} (stranded-task detector class ${PUBLIC_ID})`,
  `plan/tasks.d/${COVERAGE_ID} (coverage note) / ${PUBLIC_ID} stranded-task detector`,
  `plan/tasks.d/${PRODUCERS_ID} (incident producers write catalog records)`,
];

/** One plan record as a shard file holds it. */
function recordYaml(id: string, title: string): string {
  return `- id: ${id}\n  title: "${title}"\n  repo: remudero\n  depends_on: []\n  priority: 0.5\n  type: implement\n`
    + `  verify: auto\n  risk: low\n  files:\n    - src/lib/x.ts\n  status: queued\n  attempts: 0\n  acceptance:\n`
    + `    - claim: "the record holds"\n      proof: "grep: holds in src/lib/x.ts"\n`;
}

const sha1 = (b: Buffer | string): string => createHash("sha1").update(b).digest("hex");
const blobSha = (text: string): string => sha1(Buffer.concat([Buffer.from(`blob ${Buffer.byteLength(text)}\0`), Buffer.from(text)]));

/** A GET-only in-memory git data API holding one ops catalog commit: plan/tasks.yaml and plan/tasks.d/<file>. */
function opsCatalogApi(monolith: string, shards: Record<string, string>): OpsCatalogApi {
  const blobs = new Map<string, string>();
  const put = (text: string): string => { const s = blobSha(text); blobs.set(s, text); return s; };
  const monolithSha = put(monolith);
  const shardShas = Object.entries(shards).map(([name, text]) => [name, put(text)] as const);
  const [rootTree, planTree, shardTree, commit] = [sha1("root"), sha1("plan"), sha1("tasks.d"), sha1("commit")];
  const prefix = `repos/${OPS_REPOSITORY}`;
  const entry = (path: string, type: string, mode: string, s: string) => ({ path, type, mode, sha: s });
  return async (path) => {
    if (path === prefix) return { id: 42, full_name: OPS_REPOSITORY, default_branch: "main" };
    if (path === `${prefix}/git/ref/heads/main`) return { object: { type: "commit", sha: commit } };
    if (path === `${prefix}/git/commits/${commit}`) return { sha: commit, tree: { sha: rootTree } };
    if (path === `${prefix}/git/trees/${rootTree}`) return { sha: rootTree, truncated: false, tree: [entry("plan", "tree", "040000", planTree)] };
    if (path === `${prefix}/git/trees/${planTree}`) {
      return { sha: planTree, truncated: false, tree: [
        entry("tasks.yaml", "blob", "100644", monolithSha), entry("tasks.d", "tree", "040000", shardTree),
      ] };
    }
    if (path === `${prefix}/git/trees/${shardTree}`) {
      return { sha: shardTree, truncated: false, tree: shardShas.map(([name, s]) => entry(name, "blob", "100644", s)) };
    }
    const m = /\/git\/blobs\/([a-f0-9]{40})$/.exec(path);
    const text = m ? blobs.get(m[1]!) : undefined;
    if (m && text !== undefined) return { sha: m[1], encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") };
    throw new Error(`unexpected GET ${path}`);
  };
}

/** The ops catalog as the production reader loads it: the two cited records in their real shard files. */
async function loadedOpsCatalog(): Promise<OpsCatalogSnapshot> {
  const snapshot = await readOpsCatalogSnapshotAsync({ repository: OPS_REPOSITORY }, opsCatalogApi(recordYaml("W1-T16001", "an ops seed"), {
    [COVERAGE_FILE]: recordYaml(COVERAGE_ID, "Record the coverage boundary for the W1-T9519 stranded-task incident"),
    [PRODUCERS_FILE]: recordYaml(PRODUCERS_ID, "Incident producers write catalog records"),
  }));
  assert.equal(snapshot.outcome, "ok", "the production reader accepted the in-memory ops catalog");
  return snapshot;
}

/** A counting ops read answering `snapshot`, so a case can assert how many reads a citation cost. */
function opsRead(snapshot: OpsCatalogSnapshot): { reads: string[]; read: (target: { repository: string }) => Promise<OpsCatalogSnapshot> } {
  const reads: string[] = [];
  return { reads, read: async (target) => { reads.push(target.repository); return snapshot; } };
}

const refused: OpsCatalogSnapshot = { outcome: "unreadable", refusalStage: "branch_ref", identityDigest: "d" } as OpsCatalogSnapshot;
const noLastGood = async (): Promise<OpsCatalogLastGood> => ({ outcome: "none", reason: "no_record" });

interface Fixture { worktree: string; stateDir: string; outside: string }

/** A triage worktree whose public plan holds PUBLIC_ID in its real shard, and a state dir naming the ops catalog. */
function fixture(t: TestContext): Fixture {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t16785-`));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const worktree = join(home, "wt");
  mkdirSync(join(worktree, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(worktree, "plan", "tasks.yaml"), recordYaml("W1-T4", "seed"));
  writeFileSync(join(worktree, "plan", "tasks.d", PUBLIC_FILE), recordYaml(PUBLIC_ID, "A task interrupted only by the harness is an incident"));
  writeFileSync(join(home, "outside.md"), "not in the worktree\n");
  writeFileSync(join(home, COVERAGE_FILE), "an ops-named file outside the worktree\n");
  const stateDir = join(home, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: OPS_REPOSITORY, kinds: ["task"] }));
  return { worktree, stateDir, outside: join(home, "outside.md") };
}

function decideWith(citation: string, evidence: triage.CitationEvidence) {
  return triage.decideTriage({
    verdict: { kind: "already_decided", citation }, changedFiles: [],
    citation: triage.unresolvedCitationReferents(citation, evidence),
  });
}

test("W1-T16785 criterion 1: a cited ops shard path, with or without an anchor or line, or its id-only stub resolves and the feedback closes", async (t) => {
  const f = fixture(t);
  const snapshot = await loadedOpsCatalog();
  const citations = [
    `plan/tasks.d/${COVERAGE_FILE} already covers this request`,
    `plan/tasks.d/${COVERAGE_FILE}#L4 already covers this request`,
    `plan/tasks.d/${COVERAGE_FILE}:12 already covers this request`,
    `\`plan/tasks.d/${COVERAGE_FILE}:12-20\`, as decided`,
    `plan/tasks.d/${COVERAGE_ID} already covers this request`,
    `${COVERAGE_FILE} already covers this request`,
  ];
  for (const citation of citations) {
    const ops = opsRead(snapshot);
    const evidence = await triage.catalogCitationEvidence(f.worktree, citation, { stateDir: f.stateDir, readOps: ops.read, readLastGood: noLastGood });
    const referents = triage.unresolvedCitationReferents(citation, evidence);
    assert.deepEqual(referents.unresolved, [], `nothing in "${citation}" is unresolved`);
    assert.deepEqual(referents.uncheckable, []);
    assert.equal(referents.resolved.length, 2, `the id and the path in "${citation}" both resolve`);
    const d = decideWith(citation, evidence);
    assert.equal(d.action, "no_task", `"${citation}" closes as already decided, never the unresolved-citation grill`);
    assert.deepEqual(ops.reads, [OPS_REPOSITORY]);
  }

  // A refused fresh read still resolves the path from the last good snapshot the same reader produced.
  const lastGood = async (): Promise<OpsCatalogLastGood> => ({ outcome: "ok", plan: snapshot.plan!, identityDigest: "d", acceptedAt: 0,
    ageMs: 1, counts: {} as never });
  const citation = `plan/tasks.d/${COVERAGE_FILE} already covers this request`;
  const viaLastGood = await triage.catalogCitationEvidence(f.worktree, citation, { stateDir: f.stateDir, readOps: opsRead(refused).read, readLastGood: lastGood });
  assert.equal(decideWith(citation, viaLastGood).action, "no_task");
});

test("W1-T16785 criterion 2: the production citation strings of the 2026-12-12 grills resolve with no unresolved referent", async (t) => {
  const f = fixture(t);
  const snapshot = await loadedOpsCatalog();
  assert.equal(snapshot.plan?.byId.get(COVERAGE_ID)?.sourcePath, `tasks.d/${COVERAGE_FILE}`, "the reader labels a shard record tasks.d/<file>");
  for (const citation of PRODUCTION_CITATIONS) {
    const ops = opsRead(snapshot);
    const evidence = await triage.catalogCitationEvidence(f.worktree, citation, { stateDir: f.stateDir, readOps: ops.read, readLastGood: noLastGood });
    const referents = triage.unresolvedCitationReferents(citation, evidence);
    assert.deepEqual(referents.unresolved, [], `no referent of "${citation}" is unresolved`);
    assert.deepEqual(referents.uncheckable, []);
    assert.ok(referents.resolved.some((r) => r.startsWith("plan/tasks.d/")), `the cited record path in "${citation}" resolves`);
    assert.equal(decideWith(citation, evidence).action, "no_task");
    assert.ok(ops.reads.length <= 1, "one citation, at most one ops read");
  }
  const first = await triage.catalogCitationEvidence(f.worktree, PRODUCTION_CITATIONS[0]!, { stateDir: f.stateDir, readOps: opsRead(snapshot).read, readLastGood: noLastGood });
  assert.deepEqual(triage.unresolvedCitationReferents(PRODUCTION_CITATIONS[0]!, first).resolved,
    [COVERAGE_ID, PUBLIC_ID, `plan/tasks.d/${COVERAGE_FILE}`], "the ops id, the public id and the ops record path all resolve");
});

test("W1-T16785 criterion 3: only real ops records resolve; an unreadable catalog leaves the id not checkable; one ops read per citation", async (t) => {
  const f = fixture(t);
  const snapshot = await loadedOpsCatalog();
  const evidenceFor = async (citation: string, read = opsRead(snapshot).read) =>
    triage.catalogCitationEvidence(f.worktree, citation, { stateDir: f.stateDir, readOps: read, readLastGood: noLastGood });

  // An id the ops catalog holds, cited under a file name it does not hold, is not that record.
  for (const wrong of [`plan/tasks.d/${COVERAGE_ID}-a-different-slug.yaml`, `${COVERAGE_ID}-a-different-slug.yaml`, `plan/tasks.d/${PRODUCERS_FILE}x`]) {
    const citation = `${wrong} covers it`;
    const referents = triage.unresolvedCitationReferents(citation, await evidenceFor(citation));
    assert.deepEqual(referents.unresolved, [wrong], `"${wrong}" names no record the ops catalog holds`);
    const d = decideWith(citation, await evidenceFor(citation));
    assert.equal(d.action, "grill");
    if (d.action === "grill") assert.equal(d.cause, "unresolved_citation");
  }

  // An id in neither catalog, as a shard path or a stub, stays unresolved.
  for (const missing of [`plan/tasks.d/${NOWHERE_ID}-nowhere.yaml`, `plan/tasks.d/${NOWHERE_ID}`]) {
    const citation = `${missing} covers it`;
    const referents = triage.unresolvedCitationReferents(citation, await evidenceFor(citation));
    assert.deepEqual(referents.unresolved.sort(), [NOWHERE_ID, missing].sort());
  }

  // A path outside the triage worktree stays unresolved, even where the file exists and its name is an ops record's.
  for (const outside of ["../outside.md", f.outside, `../${COVERAGE_FILE}`, `plan/tasks.d/../../../${COVERAGE_FILE}`]) {
    const citation = `${COVERAGE_ID}: see ${outside}`;
    const evidence = await evidenceFor(citation);
    assert.equal(evidence.pathExists(outside), false);
    assert.deepEqual(triage.unresolvedCitationReferents(citation, evidence).unresolved, [outside], `${outside} is outside the worktree`);
  }

  // An unreadable ops catalog with no last good snapshot: the id is not checkable and the path resolves from nothing.
  const unreadableCitation = `plan/tasks.d/${COVERAGE_FILE} covers it`;
  const unreadable = await evidenceFor(unreadableCitation, opsRead(refused).read);
  const unchecked = triage.unresolvedCitationReferents(unreadableCitation, unreadable);
  assert.deepEqual(unchecked.uncheckable, [COVERAGE_ID, `plan/tasks.d/${COVERAGE_FILE}`]);
  assert.deepEqual(unchecked.resolved, [], "an unread catalog resolves no path");

  // Two ops records, a stub and a public id in one citation cost one ops read; a public-only citation costs none.
  const ops = opsRead(snapshot);
  const many = `plan/tasks.d/${COVERAGE_FILE}, plan/tasks.d/${PRODUCERS_FILE} and plan/tasks.d/${COVERAGE_ID} with ${PUBLIC_ID}`;
  const manyEvidence = await evidenceFor(many, ops.read);
  assert.deepEqual(triage.unresolvedCitationReferents(many, manyEvidence).unresolved, []);
  assert.equal(ops.reads.length, 1, "three ops referents, one ops catalog read");
  ops.reads.length = 0;
  const publicOnly = `plan/tasks.d/${PUBLIC_FILE} covers it`;
  assert.equal(decideWith(publicOnly, await evidenceFor(publicOnly, ops.read)).action, "no_task");
  assert.equal(ops.reads.length, 0);
});
