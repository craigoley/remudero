/**
 * W1-T16791 — A CITED OPS PATH IS NOT CHECKABLE WHILE THE OPS CATALOG IS UNREADABLE.
 *
 * W1-T13390 split an ALREADY_DECIDED citation's task ids three ways: in a catalog, in neither, or not checkable because
 * the ops catalog could not be read. W1-T16785 resolves a cited ops record PATH from that same catalog read. While the
 * read is refused, the path's embedded id was reported not checkable, but the path itself went to unresolved, so
 * decideTriage raised the unresolved-citation grill: the one grill the escalation rule answers file-as-task.
 *
 * The refused read and the missing last good snapshot are the production readers' own answers
 * (readOpsCatalogSnapshotAsync over a git data API that refuses the branch ref, and readLastGoodOpsCatalogSnapshot over
 * a state dir that holds no record). The readable catalog is read by readOpsCatalogSnapshotAsync over an in-memory git
 * data API, so each ops record carries the label the reader gives it (`tasks.d/<file>`).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { triageEscalation } from "#src/lib/escalation-triage.js";
import type { FeedbackEntry } from "#src/lib/feedback.js";
import {
  readLastGoodOpsCatalogSnapshot, readOpsCatalogSnapshotAsync, type OpsCatalogApi, type OpsCatalogSnapshot,
} from "#src/lib/ops-catalog-source.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import * as triage from "#src/lib/triage.js";

const OPS_REPOSITORY = "zz-owner/zz-ops";
/** The real ops records the 2026-12-12 grills cited, under their shard file names (as W1-T16785's suite holds them). */
const COVERAGE_ID = "W1-T15525";
const COVERAGE_FILE = "W1-T15525-record-the-coverage-boundary-for-the-w1-t9519-stranded-task-incident.yaml";
const PRODUCERS_ID = "W1-T14647";
const PRODUCERS_FILE = "W1-T14647-incident-producers-write-catalog-records.yaml";
/** A public record the same grills cited beside the ops one. */
const PUBLIC_ID = "W1-T8240";
const PUBLIC_FILE = "W1-T8240-a-task-interrupted-only-by-the-harness-is-an-incident.yaml";
const NOWHERE_ID = "W1-T404";

/** The production citation strings, verbatim from the triage.grill_opened rows of 2026-12-12 (W1-T16785's suite). */
const PRODUCTION_CITATIONS = [
  `plan/tasks.d/${COVERAGE_FILE} (stranded-task detector class ${PUBLIC_ID})`,
  `plan/tasks.d/${COVERAGE_ID} (coverage note) / ${PUBLIC_ID} stranded-task detector`,
  `plan/tasks.d/${PRODUCERS_ID} (incident producers write catalog records)`,
];
/** The ops-record path each production citation names, and the id embedded in it. */
const PRODUCTION_PATHS = [
  { path: `plan/tasks.d/${COVERAGE_FILE}`, id: COVERAGE_ID },
  { path: `plan/tasks.d/${COVERAGE_ID}`, id: COVERAGE_ID },
  { path: `plan/tasks.d/${PRODUCERS_ID}`, id: PRODUCERS_ID },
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

/** A git data API that answers the catalog's identity and then refuses its branch ref, as a failed GET does. */
function refusingOpsApi(): { gets: string[]; api: OpsCatalogApi } {
  const gets: string[] = [];
  return {
    gets,
    api: async (path) => {
      gets.push(path);
      if (path === `repos/${OPS_REPOSITORY}`) return { id: 42, full_name: OPS_REPOSITORY, default_branch: "main" };
      throw new Error("fetch failed");
    },
  };
}

interface Fixture { worktree: string; stateDir: string }

/** A triage worktree whose public plan holds PUBLIC_ID in its real shard, and a state dir naming the ops catalog. */
function fixture(t: TestContext): Fixture {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t16791-`));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const worktree = join(home, "wt");
  mkdirSync(join(worktree, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(worktree, "docs"), { recursive: true });
  writeFileSync(join(worktree, "plan", "tasks.yaml"), recordYaml("W1-T4", "seed"));
  writeFileSync(join(worktree, "plan", "tasks.d", PUBLIC_FILE), recordYaml(PUBLIC_ID, "A task interrupted only by the harness is an incident"));
  writeFileSync(join(worktree, "docs", "written.md"), "a file the worktree holds\n");
  writeFileSync(join(home, COVERAGE_FILE), "an ops-named file outside the worktree\n");
  const stateDir = join(home, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(planDestinationPath(stateDir), JSON.stringify({ repository: OPS_REPOSITORY, kinds: ["task"] }));
  return { worktree, stateDir };
}

/** The ops catalog as the production reader refuses it, with no last good snapshot in the state dir. */
async function unreadableSources(f: Fixture): Promise<triage.CatalogCitationSources & { gets: string[] }> {
  const refusing = refusingOpsApi();
  const sources = {
    stateDir: f.stateDir,
    readOps: (target: { repository: string }) => readOpsCatalogSnapshotAsync(target, refusing.api),
    readLastGood: ((target: { repository: string }) => readLastGoodOpsCatalogSnapshot(target, refusing.api, { stateDir: f.stateDir })) as typeof readLastGoodOpsCatalogSnapshot,
    gets: refusing.gets,
  };
  const read = await sources.readOps({ repository: OPS_REPOSITORY });
  assert.equal(read.outcome, "unreadable", "the production reader refuses the catalog");
  assert.equal(read.plan, undefined);
  assert.equal((await sources.readLastGood({ repository: OPS_REPOSITORY })).outcome, "none", "the state dir holds no last good snapshot");
  return sources;
}

/** The ops catalog as the production reader loads it: the two cited records in their real shard files. */
async function readableSources(f: Fixture): Promise<triage.CatalogCitationSources> {
  const api = opsCatalogApi(recordYaml("W1-T16001", "an ops seed"), {
    [COVERAGE_FILE]: recordYaml(COVERAGE_ID, "Record the coverage boundary for the W1-T9519 stranded-task incident"),
    [PRODUCERS_FILE]: recordYaml(PRODUCERS_ID, "Incident producers write catalog records"),
  });
  const snapshot: OpsCatalogSnapshot = await readOpsCatalogSnapshotAsync({ repository: OPS_REPOSITORY }, api);
  assert.equal(snapshot.outcome, "ok", "the production reader accepted the in-memory ops catalog");
  assert.equal(snapshot.plan?.byId.get(COVERAGE_ID)?.sourcePath, `tasks.d/${COVERAGE_FILE}`);
  return {
    stateDir: f.stateDir,
    readOps: async () => snapshot,
    readLastGood: (async () => ({ outcome: "none", reason: "no_record" })) as typeof readLastGoodOpsCatalogSnapshot,
  };
}

async function referentsOf(f: Fixture, citation: string, sources: triage.CatalogCitationSources) {
  const evidence = await triage.catalogCitationEvidence(f.worktree, citation, sources);
  const referents = triage.unresolvedCitationReferents(citation, evidence);
  const decision = triage.decideTriage({ verdict: { kind: "already_decided", citation }, changedFiles: [], citation: referents });
  return { evidence, referents, decision };
}

/** A feedback entry as the inbox captures one. */
const ENTRY: FeedbackEntry = {
  id: "fb-1797100000000-c0ffee",
  ts: "2026-12-12T09:00:00.000Z",
  raw: "the stranded-task detector should record where its coverage stops",
  attachments: [],
  origin: "cli",
  status: "new",
  proposal_pr: null,
};

/** The escalation the triage lane files for a grill: buildGrillEscalation with the lane's own task and run ids. */
function laneEscalation(decision: triage.TriageDecision) {
  assert.equal(decision.action, "grill");
  const taskId = `TRIAGE-${ENTRY.id}`;
  return triage.buildGrillEscalation({
    entry: ENTRY, decision: decision as Extract<triage.TriageDecision, { action: "grill" }>, taskId, runId: `${taskId}-1797111239224`,
  });
}

test("W1-T16791 criterion 1: with the ops catalog unreadable, a cited ops shard path, stub or bare shard file name is not checkable and raises the uncheckable-citation grill", async (t) => {
  const f = fixture(t);
  const sources = await unreadableSources(f);

  // The three production citation strings of 2026-12-12, with the catalog read refused.
  for (const [i, citation] of PRODUCTION_CITATIONS.entries()) {
    const { path, id } = PRODUCTION_PATHS[i]!;
    const { evidence, referents, decision } = await referentsOf(f, citation, sources);
    assert.equal(evidence.planIds.has(id), false, `the public plan lacks ${id}`);
    assert.ok(evidence.uncheckableIds?.has(id), `${id} could not be checked`);
    assert.deepEqual(referents.unresolved, [], `nothing in "${citation}" is reported missing`);
    assert.ok(referents.uncheckable.includes(path), `the cited path ${path} is not checkable`);
    assert.ok(referents.uncheckable.includes(id));
    assert.equal(decision.action, "grill");
    if (decision.action !== "grill") continue;
    assert.equal(decision.cause, "uncheckable_citation", `"${citation}" raises the uncheckable-citation grill`);
    assert.ok(decision.uncheckable?.includes(path));
  }
  const first = await referentsOf(f, PRODUCTION_CITATIONS[0]!, sources);
  assert.deepEqual(first.referents, {
    resolved: [PUBLIC_ID], unresolved: [], advisoryPrs: [], uncheckable: [COVERAGE_ID, `plan/tasks.d/${COVERAGE_FILE}`],
  });

  // Each path shape on its own, with an anchor or a line where people write one.
  const shapes = [
    `plan/tasks.d/${COVERAGE_FILE}`,
    `plan/tasks.d/${COVERAGE_FILE}#L4`,
    `plan/tasks.d/${COVERAGE_FILE}:12`,
    `plan/tasks.d/${COVERAGE_ID}`,
    COVERAGE_FILE,
    `plan/tasks.d/${COVERAGE_ID}-a-slug-written-from-memory.yml`,
  ];
  for (const cited of shapes) {
    const citation = `${cited} already covers this request`;
    const { referents, decision } = await referentsOf(f, citation, sources);
    assert.deepEqual(referents, { resolved: [], unresolved: [], advisoryPrs: [], uncheckable: [COVERAGE_ID, cited] }, citation);
    assert.equal(decision.action === "grill" ? decision.cause : decision.action, "uncheckable_citation", citation);
  }
  // Beside a real miss, the ops path is still not checkable, and the miss alone raises the unresolved-citation grill.
  const mixed = await referentsOf(f, `plan/tasks.d/${COVERAGE_FILE} and docs/never-written.md cover it`, sources);
  assert.deepEqual(mixed.referents.uncheckable, [COVERAGE_ID, `plan/tasks.d/${COVERAGE_FILE}`]);
  assert.deepEqual(mixed.referents.unresolved, ["docs/never-written.md"]);
  assert.ok(sources.gets.some((p) => p.endsWith("/git/ref/heads/main")), "the refusal came from the branch ref read");
});

test("W1-T16791 criterion 2: that grill reaches the escalation triage as uncheckable_citation with confirm-closure, and the unresolved-citation rule does not answer it file-as-task", async (t) => {
  const f = fixture(t);
  const sources = await unreadableSources(f);

  for (const citation of PRODUCTION_CITATIONS) {
    const { decision } = await referentsOf(f, citation, sources);
    assert.equal(decision.action, "grill");
    if (decision.action !== "grill") continue;
    assert.equal(decision.cause, "uncheckable_citation");
    assert.equal(decision.recommendation, "confirm-closure");
    const escalation = laneEscalation(decision);
    assert.equal(escalation.class, "GRILL");
    assert.match(escalation.summary, new RegExp(`^feedback#${ENTRY.id} `), "the lane's own summary shape");
    assert.equal(escalation.recommendation, "confirm-closure");
    for (const evidence of [{}, { classTier: "issue" as const }]) {
      const outcome = triageEscalation(escalation, evidence);
      assert.notEqual(outcome.kind, "auto_resolve", `"${citation}" is never auto-answered`);
      assert.equal(outcome.kind, "deliver", "a not-checkable grill reaches a person");
    }
  }

  // The positive control: the same lane escalation for a cited path the readable catalog lacks IS answered by the rule,
  // so the assertion above is not vacuous for this subject shape.
  const missing = await referentsOf(f, `plan/tasks.d/${NOWHERE_ID}-nowhere.yaml covers it`, await readableSources(f));
  assert.equal(missing.decision.action === "grill" ? missing.decision.recommendation : missing.decision.action, "file-as-task");
  const answered = triageEscalation(laneEscalation(missing.decision), {});
  assert.equal(answered.kind, "auto_resolve");
  assert.equal(answered.kind === "auto_resolve" ? answered.action : undefined, "feedback_reply");
});

test("W1-T16791 criterion 3: a missing worktree path, a path naming a public id and an ops path a readable catalog lacks stay unresolved; a readable catalog resolves an ops path as before", async (t) => {
  const f = fixture(t);
  const unreadable = await unreadableSources(f);

  // With the catalog unreadable (an ops id cited beside, so the read is made and refused): a worktree path that does not
  // exist, paths whose embedded id the public plan holds, and paths that are not an ops record's shape.
  for (const miss of [
    "docs/never-written.md", "src/lib/not-here.ts", `plan/tasks.d/${PUBLIC_ID}-a-different-slug.yaml`, `${PUBLIC_ID}-a-different-slug.yaml`,
    `plan/tasks.d/../../../${COVERAGE_FILE}`, `plan/tasks.d/${COVERAGE_FILE}x`, `docs/${COVERAGE_FILE}`,
  ]) {
    const citation = `${COVERAGE_ID} and ${miss} cover it`;
    const { referents, decision } = await referentsOf(f, citation, unreadable);
    assert.deepEqual(referents.unresolved, [miss], `${miss} stays unresolved while the catalog is unreadable`);
    assert.deepEqual(referents.uncheckable, [COVERAGE_ID]);
    assert.equal(decision.action === "grill" ? decision.cause : decision.action, "unresolved_citation");
  }
  // Paths that do exist still resolve while the catalog is unreadable.
  const present = await referentsOf(f, `docs/written.md and plan/tasks.d/${PUBLIC_FILE} and plan/tasks.d/${PUBLIC_ID}`, unreadable);
  assert.deepEqual(present.referents, {
    resolved: [PUBLIC_ID, "docs/written.md", `plan/tasks.d/${PUBLIC_FILE}`, `plan/tasks.d/${PUBLIC_ID}`], unresolved: [], advisoryPrs: [], uncheckable: [],
  });
  assert.equal(present.decision.action, "no_task");

  // With the catalog readable and lacking the record: every ops path shape stays unresolved.
  const readable = await readableSources(f);
  for (const miss of [
    `plan/tasks.d/${NOWHERE_ID}-nowhere.yaml`, `plan/tasks.d/${NOWHERE_ID}`, `${NOWHERE_ID}-nowhere.yaml`,
    `plan/tasks.d/${COVERAGE_ID}-a-different-slug.yaml`, `${COVERAGE_ID}-a-different-slug.yaml`,
  ]) {
    const citation = `${miss} covers it`;
    const { referents, decision } = await referentsOf(f, citation, readable);
    assert.ok(referents.unresolved.includes(miss), `${miss} names no record the readable catalog holds`);
    assert.deepEqual(referents.uncheckable, [], "a readable catalog leaves nothing not checkable");
    assert.equal(decision.action === "grill" ? decision.cause : decision.action, "unresolved_citation");
  }

  // A readable catalog resolves an ops path, its stub and its bare file name exactly as W1-T16785 does.
  for (const citation of [
    ...PRODUCTION_CITATIONS,
    `plan/tasks.d/${COVERAGE_FILE}#L4 already covers this request`,
    `plan/tasks.d/${COVERAGE_FILE}:12 already covers this request`,
    `${COVERAGE_FILE} already covers this request`,
    `plan/tasks.d/${PRODUCERS_FILE} already covers this request`,
  ]) {
    const { referents, decision } = await referentsOf(f, citation, readable);
    assert.deepEqual(referents.unresolved, [], citation);
    assert.deepEqual(referents.uncheckable, [], citation);
    assert.ok(referents.resolved.some((r) => r.includes("tasks.d/") || r.endsWith(".yaml")), `the ops path in "${citation}" resolves`);
    assert.equal(decision.action, "no_task", citation);
  }
  assert.deepEqual((await referentsOf(f, PRODUCTION_CITATIONS[0]!, readable)).referents.resolved,
    [COVERAGE_ID, PUBLIC_ID, `plan/tasks.d/${COVERAGE_FILE}`], "the ops id, the public id and the ops record path all resolve");
});
