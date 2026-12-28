// W1-T8950: on 2026-10-13 the operator decided 47 inbox items from a recommendations page built outside the console.
// Each operator inbox item now carries the recommended decision itself: what to choose, the exact text to post, why,
// the evidence on main and whether the item is already obsolete. The route is attached at serve time from W1-T8826's
// mapping; a recommendation whose source changed is not served; the writer's answers pass a checker that resolves every
// evidence entry on main; the operator session's recommendations are imported once as a seed.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { InboxClassification, InboxState } from "../src/lib/inbox.js";
import {
  backfillRecommendations,
  buildRecommendationPrompt,
  checkRecommendation,
  gitRecommendationEvidence,
  readRecommendationStore,
  realRecommendationWriter,
  recommendationSourcePath,
  recommendationFingerprint,
  recommendationStorePath,
  startRecommendationBackfill,
  type EvidenceKind,
  type RecommendationEvidence,
  type StoredRecommendation,
} from "../src/lib/inbox-recommendation.js";
import { writeClassificationSnapshot } from "../src/lib/fleet-lane.js";
import { inboxLanes } from "../src/lib/panel-graph.js";
import { makeTempDir } from "../src/lib/tmp.js";
import { gitRepo } from "./helpers/git-repo.js";
import { SPEC, violations } from "./helpers/openapi-strict.js";

const READY_ID = "machine-judge:W1-T5418";
const READY_SUMMARY = "A parked fix is waiting for a ruling on whether to land it.";
const OBSOLETE_ID = "machine-judge:W1-T6088";
const OBSOLETE_SUMMARY = "A merge-queue guard is parked for a risk decision.";
const FLEET_ID = "adoption:src/lib/unused.ts";

function stateRoot(t: { after: (fn: () => void) => void }): { root: string; stateDir: string } {
  const root = makeTempDir("rmd-inbox-recommendation");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

function stored(proposal: { id: string; summary: string }, lane: Parameters<typeof recommendationFingerprint>[1], fields: Partial<StoredRecommendation>, shardBlob?: string): StoredRecommendation {
  return {
    action: "approve", why: "The fix is small and its proof passed on main.", evidence: ["#11199"], obsolete: false,
    generatedAt: "2026-10-14T00:00:00.000Z", source: "writer", ...fields,
    sourceFingerprint: recommendationFingerprint(proposal, lane, shardBlob), ...(shardBlob ? { shardBlob } : {}),
  };
}

/** The independently captured current source the writer's pinned pass leaves beside the store. */
function writeSource(stateDir: string, fields: { tasks?: Record<string, string>; monolith?: string[]; repository?: string } = {}): void {
  writeFileSync(recommendationSourcePath(stateDir), JSON.stringify({
    repository: fields.repository ?? "acme/target", commit: "a".repeat(40), tasks: fields.tasks ?? {}, monolith: fields.monolith ?? [],
  }));
}

function lanesOf(root: string, items: Array<{ id: string; summary: string; state: InboxState }>) {
  const classifications: InboxClassification[] = items.map((i) => ({ proposalId: i.id, state: i.state, reasons: [] }));
  return inboxLanes(
    { proposals: items.map((i) => ({ id: i.id, summary: i.summary, evidenceAnchors: [] })), classifications, ledgerLines: Object.assign([], { torn: 0, present: true }) },
    root,
  );
}

/** Evidence on a pretend main: the PRs, shas, tasks and paths that resolve, and every task record's blob. */
function mainEvidence(resolves: Record<string, EvidenceKind>, shards: Record<string, string> = {}): RecommendationEvidence & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    shards: async () => new Map(Object.entries(shards).map(([id, blob]) => [id, { path: `plan/tasks.d/${id}-x.yaml`, blob }])),
    shardText: async (path) => `- id: from ${path}`,
    taskHistory: async (id) => [`abc1234 feat: something (${id}) (#11199)`],
    resolve: async (entry) => {
      asked.push(entry);
      return resolves[entry];
    },
  };
}

test("W1-T8950: a ready item serves its recommendation with its route", (t) => {
  const { root, stateDir } = stateRoot(t);
  const ready = { id: READY_ID, summary: READY_SUMMARY };
  const obsolete = { id: OBSOLETE_ID, summary: OBSOLETE_SUMMARY };
  writeFileSync(recommendationStorePath(stateDir), JSON.stringify({
    [READY_ID]: stored(ready, "ready", { repository: "acme/target", sourceCommit: "a".repeat(40) }),
    [OBSOLETE_ID]: stored(obsolete, "notReady", { repository: "acme/target", sourceCommit: "a".repeat(40), action: "decline", text: "Moot while the merge queue is off.", obsolete: true, source: "operator-session-seed", evidence: ["W1-T6088"] }),
    [FLEET_ID]: stored({ id: FLEET_ID, summary: "unused" }, "ready", {}),
  }));
  writeSource(stateDir, { monolith: ["W1-T5418", "W1-T6088"] });
  const lanes = lanesOf(root, [
    { ...ready, state: "ready" }, { ...obsolete, state: "not_ready" }, { id: FLEET_ID, summary: "unused", state: "ready" },
  ]);

  const item = lanes.needsYou.ready.find((i) => i.proposalId === READY_ID)!;
  assert.deepEqual(item.recommendation?.route, { method: "POST", path: "/v1/inbox/approve", fields: { proposalId: READY_ID } });
  assert.equal(item.recommendation?.action, "approve");
  assert.equal(Object.hasOwn(item.recommendation!, "sourceFingerprint"), false, "the fingerprint is the store's, never served");
  assert.deepEqual(violations(JSON.parse(JSON.stringify(item)), SPEC.components.schemas.InboxReadyItem!), [], "the served item matches the contract");

  const parked = lanes.needsYou.notReady.find((i) => i.proposalId === OBSOLETE_ID)!;
  assert.equal(parked.recommendation?.action, "decline");
  assert.equal(parked.recommendation?.obsolete, true);
  assert.equal(parked.recommendation?.source, "operator-session-seed");
  assert.deepEqual(parked.recommendation?.route, { method: "POST", path: "/v1/inbox/decline", fields: { proposalId: OBSOLETE_ID }, input: "reason" });
  assert.deepEqual(violations(JSON.parse(JSON.stringify(parked)), SPEC.components.schemas.InboxNotReadyItem!), []);

  assert.equal(lanes.ready.find((i) => i.proposalId === FLEET_ID)?.recommendation, undefined, "a fleet item never carries one");
  assert.equal(Object.hasOwn(lanes.fleet.find((i) => i.proposalId === FLEET_ID)!, "recommendation"), false);

  // A stale one is omitted: the summary changed, or the item moved lane.
  const changed = lanesOf(root, [{ ...ready, summary: `${READY_SUMMARY} It was re-filed.`, state: "ready" }, { ...obsolete, state: "ready" }]);
  assert.equal(Object.hasOwn(changed.needsYou.ready.find((i) => i.proposalId === READY_ID)!, "recommendation"), false, "changed summary");
  assert.equal(Object.hasOwn(changed.needsYou.ready.find((i) => i.proposalId === OBSOLETE_ID)!, "recommendation"), false, "changed lane");

  // approve is never routed off a ready item; keep records a decision in this lane too.
  writeFileSync(recommendationStorePath(stateDir), JSON.stringify({
    [READY_ID]: stored(ready, "declined", { repository: "acme/target", sourceCommit: "a".repeat(40) }),
    [OBSOLETE_ID]: stored(obsolete, "notReady", { repository: "acme/target", sourceCommit: "a".repeat(40), action: "keep" }),
  }));
  const unrouted = lanesOf(root, [{ ...ready, state: "declined" }, { ...obsolete, state: "not_ready" }]);
  const declined = unrouted.needsYou.declined[0]!.recommendation!;
  assert.equal(declined.action, "approve");
  assert.equal(Object.hasOwn(declined, "route"), false);
  assert.deepEqual(unrouted.needsYou.notReady[0]!.recommendation!.route, {
    method: "POST", path: "/v1/inbox/keep", fields: { proposalId: OBSOLETE_ID }, input: "reason",
  });
});

test("W1-T8950: the checker refuses unproven obsolete claims and unroutable actions", async () => {
  const evidence = mainEvidence({ "#11199": "pr", "1bbec7c94": "sha", "W1-T8918": "task", "src/lib/inbox.ts:1655": "path" });
  const item = { id: OBSOLETE_ID, lane: "notReady" as const, ifNothingHappens: "The task stays parked." };
  const good = { action: "decline", text: "Already fixed on main.", why: "The guard it adds merged in another change.", evidence: ["#11199", "W1-T8918"], obsolete: true };
  assert.deepEqual(await checkRecommendation(good, item, evidence), { ok: true, problems: [] }, "control: a proven obsolete decline passes");

  const taskOnly = await checkRecommendation({ ...good, evidence: ["W1-T8918"] }, item, evidence);
  assert.equal(taskOnly.ok, false);
  assert.match(taskOnly.problems.join("; "), /obsolete needs a merged PR or a commit on main/);
  assert.equal((await checkRecommendation({ ...good, evidence: ["1bbec7c94"] }, item, evidence)).ok, true, "a sha on main proves it too");

  const approve = await checkRecommendation({ ...good, action: "approve", obsolete: false }, item, evidence);
  assert.match(approve.problems.join("; "), /cannot be routed to approve/, "approve is routable only on a ready item");
  assert.equal((await checkRecommendation({ ...good, action: "approve", obsolete: false }, { ...item, lane: "ready" }, evidence)).ok, true);
  assert.match((await checkRecommendation({ ...good, action: "execute" }, item, evidence)).problems.join("; "), /action must be one of/);

  assert.match((await checkRecommendation({ ...good, text: undefined }, item, evidence)).problems.join("; "), /decline posts a reason/);
  assert.match((await checkRecommendation({ ...good, why: "  " }, item, evidence)).problems.join("; "), /why is missing its whatHappened/);
  const unresolved = await checkRecommendation({ ...good, evidence: ["#11199", "#99999"] }, item, evidence);
  assert.match(unresolved.problems.join("; "), /evidence "#99999" does not resolve on main/);

  // A writer refused twice stores nothing, and its second ask names the first refusal's problems.
  const t0 = makeTempDir("rmd-inbox-recommendation-check");
  try {
    const stateDir = join(t0, "state");
    mkdirSync(stateDir, { recursive: true });
    const prompts: string[] = [];
    const deps = {
      stateDir, evidence,
      readProposals: () => [{ id: OBSOLETE_ID, summary: OBSOLETE_SUMMARY }],
      readLanes: () => ({ [OBSOLETE_ID]: "notReady" as const }),
      summarize: async ({ context: prompt }: { context: string }) => {
        prompts.push(prompt);
        return { ...good, evidence: ["W1-T8918"] };
      },
    };
    const first = await backfillRecommendations(deps, 1);
    assert.deepEqual({ written: first.written, refused: first.refused }, { written: 0, refused: 1 });
    assert.equal(prompts.length, 2, "retried once");
    assert.match(prompts[1]!, /refused for: obsolete needs a merged PR/);
    assert.equal(readRecommendationStore(recommendationStorePath(stateDir))[OBSOLETE_ID], undefined);
    assert.equal((await backfillRecommendations(deps, 1)).refused, 0, "a refused item is not re-asked until its source changes");

    // control: an answer that passes is stored, with this item's fingerprint, and served.
    const ok = await backfillRecommendations({ ...deps, readProposals: () => [{ id: READY_ID, summary: READY_SUMMARY }], readLanes: () => ({ [READY_ID]: "ready" as const }), summarize: async () => ({ ...good, action: "approve", obsolete: false }) }, 1);
    assert.equal(ok.written, 1);
    const row = readRecommendationStore(recommendationStorePath(stateDir))[READY_ID]!;
    assert.equal(row.source, "writer");
    assert.equal(row.sourceFingerprint, recommendationFingerprint({ id: READY_ID, summary: READY_SUMMARY }, "ready"));
  } finally {
    rmSync(t0, { recursive: true, force: true });
  }
});

test("W1-T8950: the seed is imported once for items still in the inbox", async (t) => {
  const { root, stateDir } = stateRoot(t);
  const seed = JSON.stringify({
    version: 1,
    recommendations: {
      [OBSOLETE_ID]: { action: "decline", why: "Moot while the merge queue is off.", evidence: ["gh api rulesets: disabled"], obsolete: true, generatedAt: "2026-10-13T01:34:03+00:00", source: "operator-session-seed" },
      [READY_ID]: { action: "reframe", text: "Re-measure after the census fixes land.", why: "Its cause is being fixed elsewhere.", evidence: ["W1-T8918"], obsolete: false, group: "census refusals", generatedAt: "2026-10-13T01:34:03+00:00", source: "operator-session-seed" },
      "machine-judge:W1-T1": { action: "keep", why: "Gone from the inbox.", evidence: [], obsolete: false, generatedAt: "2026-10-13T01:34:03+00:00", source: "operator-session-seed" },
    },
  });
  const proposals = [{ id: OBSOLETE_ID, summary: OBSOLETE_SUMMARY }, { id: READY_ID, summary: READY_SUMMARY }];
  const lanes = { [OBSOLETE_ID]: "notReady" as const, [READY_ID]: "ready" as const };
  const baseEvidence = mainEvidence({}, { "W1-T6088": "blob6088" });
  const evidence: RecommendationEvidence = { ...baseEvidence, pin: async () => ({ ...baseEvidence, repository: "acme/target", commit: "a".repeat(40),
    qualification: async () => ({ repository: "acme/target", commit: "a".repeat(40), tasks: { "W1-T6088": "blob6088" }, monolith: ["W1-T5418"] }), assertUnchanged: async () => undefined }) };
  const deps = { stateDir, evidence, readProposals: () => proposals, readLanes: () => lanes, readSeed: () => seed };
  writeFileSync(recommendationStorePath(stateDir), JSON.stringify({ [READY_ID]: stored(proposals[1]!, "ready", { why: "Already written by the writer." }) }));

  const first = await backfillRecommendations(deps, 1);
  assert.equal(first.seeded, 1, "only the present item with no stored recommendation");
  const store = readRecommendationStore(recommendationStorePath(stateDir));
  assert.equal(store[READY_ID]!.why, "Already written by the writer.", "a stored recommendation is never overwritten by the seed");
  assert.equal(store["machine-judge:W1-T1"], undefined, "an item no longer in the inbox is not imported");
  assert.equal(store[OBSOLETE_ID]!.source, "operator-session-seed");
  assert.equal(store[OBSOLETE_ID]!.sourceFingerprint, recommendationFingerprint(proposals[0]!, "notReady", "blob6088"));

  writeSource(stateDir, { tasks: { "W1-T6088": "blob6088" } });
  // The falsifier: the seeded item serves its decline with the decline route, and a changed summary hides it.
  const served = lanesOf(root, [{ ...proposals[0]!, state: "not_ready" }]).needsYou.notReady[0]!.recommendation;
  assert.deepEqual({ action: served?.action, obsolete: served?.obsolete, source: served?.source, route: served?.route }, {
    action: "decline", obsolete: true, source: "operator-session-seed", route: { method: "POST", path: "/v1/inbox/decline", fields: { proposalId: OBSOLETE_ID }, input: "reason" },
  });
  assert.equal(lanesOf(root, [{ ...proposals[0]!, summary: "Re-filed.", state: "not_ready" }]).needsYou.notReady[0]!.recommendation, undefined);

  // Once: a later tick imports nothing, even after the seeded entry is gone.
  writeFileSync(recommendationStorePath(stateDir), "{}\n");
  assert.equal((await backfillRecommendations(deps, 1)).seeded, 0);
  assert.deepEqual(readRecommendationStore(recommendationStorePath(stateDir)), {});
});

test("W1-T8950: a changed task record on main drops the recommendation and the writer rewrites it", async (t) => {
  const { stateDir } = stateRoot(t);
  const proposal = { id: OBSOLETE_ID, summary: OBSOLETE_SUMMARY };
  writeFileSync(recommendationStorePath(stateDir), JSON.stringify({ [OBSOLETE_ID]: stored(proposal, "notReady", { action: "keep" }, "old-blob") }));
  const asked: string[] = [];
  const deps = {
    stateDir, evidence: mainEvidence({ "W1-T6088": "task" }, { "W1-T6088": "new-blob" }), readProposals: () => [proposal], readLanes: () => ({ [OBSOLETE_ID]: "notReady" as const }),
    summarize: async ({ context: prompt }: { context: string }) => {
      asked.push(prompt);
      return { action: "reframe", text: "Restate it against the new record.", why: "The task record changed on main.", evidence: ["W1-T6088"], obsolete: false };
    },
  };
  const tick = await backfillRecommendations(deps, 1);
  assert.deepEqual({ dropped: tick.dropped, written: tick.written }, { dropped: 1, written: 1 });
  const row = readRecommendationStore(recommendationStorePath(stateDir))[OBSOLETE_ID]!;
  assert.equal(row.action, "reframe");
  assert.equal(row.shardBlob, "new-blob");
  assert.match(asked[0]!, /The task record on main:\n- id: from plan\/tasks\.d\/W1-T6088-x\.yaml/, "the writer reads the task record");
  assert.match(asked[0]!, /Commits on main that name the task/, "and main's history for it");
  assert.match(buildRecommendationPrompt({ proposal, lane: "notReady", history: [] }), /"action" is one of: decline, reframe, reply, keep\./, "approve is not offered off a ready item");
});

test("W1-T8950: the evidence resolves against origin/main", async () => {
  const repo = gitRepo({ kind: "inbox-recommendation" });
  try {
    mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
    writeFileSync(join(repo.dir, "plan", "tasks.d", "W1-T6088-a-guard.yaml"), "- id: W1-T6088\n  title: a guard\n");
    writeFileSync(join(repo.dir, "plan", "tasks.yaml"), "- id: W1-T204\n  title: legacy\n");
    repo.git("add", "plan");
    repo.git("commit", "--quiet", "-m", "feat: a guard (W1-T6088) (#11199)");
    const merged = repo.git("rev-parse", "HEAD");
    repo.git("update-ref", "refs/remotes/origin/main", merged);
    repo.git("commit", "--quiet", "--allow-empty", "-m", "local only (#11200)");
    const local = repo.git("rev-parse", "HEAD");
    const evidence = gitRecommendationEvidence(async (args) => repo.git(...args), { planDir: "plan", planMonolith: "plan/tasks.yaml" });

    const shards = await evidence.shards();
    assert.deepEqual([...shards.keys()], ["W1-T6088"]);
    assert.equal(shards.get("W1-T6088")!.blob, repo.git("rev-parse", "origin/main:plan/tasks.d/W1-T6088-a-guard.yaml"));
    assert.match((await evidence.taskHistory("W1-T6088"))[0]!, /a guard \(W1-T6088\)/);
    assert.equal(await evidence.resolve("#11199"), "pr");
    assert.equal(await evidence.resolve("#11200"), undefined, "a PR that is not on main");
    assert.equal(await evidence.resolve(merged.slice(0, 9)), "sha");
    assert.equal(await evidence.resolve(local.slice(0, 9)), undefined, "a commit that is not on main");
    assert.equal(await evidence.resolve("W1-T6088"), "task");
    assert.equal(await evidence.resolve("W1-T204"), "task", "a task in the legacy plan file");
    assert.equal(await evidence.resolve("W1-T9999999"), undefined);
    assert.equal(await evidence.resolve("plan/tasks.yaml:1"), "path");
    assert.equal(await evidence.resolve("src/missing.ts"), undefined);
    assert.equal(await evidence.resolve("gh api rulesets: disabled"), undefined);
  } finally {
    repo.cleanup();
  }
});

test("W1-T8950: the backfill runs on its own timer and logs what it wrote", async (t) => {
  const { stateDir } = stateRoot(t);
  const rows: string[] = [];
  const pump = startRecommendationBackfill({
    stateDir, evidence: mainEvidence({ "#11199": "pr" }), readProposals: () => [{ id: READY_ID, summary: READY_SUMMARY }], readLanes: () => ({ [READY_ID]: "ready" as const }),
    summarize: async () => ({ action: "approve", why: "Its proof passed.", evidence: ["#11199"], obsolete: false }),
  }, 60_000, (step) => rows.push(step));
  await pump.settled();
  pump.stop();
  assert.deepEqual(rows, ["inbox.recommendation_written"]);
  assert.ok(existsSync(recommendationStorePath(stateDir)));
  assert.equal(JSON.parse(readFileSync(recommendationStorePath(stateDir), "utf8"))[READY_ID].action, "approve");
});

test("W1-T8950: unreadable stores, seeds, records and logs read as nothing, and the real writer parses one answer", async (t) => {
  const { stateDir } = stateRoot(t);
  writeFileSync(recommendationStorePath(stateDir), "{not json");
  assert.deepEqual(readRecommendationStore(recommendationStorePath(stateDir)), {}, "a torn store reads as empty");

  const failing = gitRecommendationEvidence(async (args) => {
    if (args[0] === "ls-tree") return "";
    throw new Error(`git ${args[0]} failed`);
  }, { planDir: "plan", planMonolith: "plan/tasks.yaml" });
  assert.equal(await failing.shardText("plan/tasks.d/W1-T1-x.yaml"), undefined, "a record gone from main is no context");
  assert.equal(await failing.resolve("#11199"), undefined, "an unreadable log resolves nothing");
  assert.equal(await failing.resolve("../outside/file.ts"), undefined, "a path leaving the tree resolves nothing");

  // The default lanes come from serve's classification snapshot; an unreadable seed seeds nothing.
  writeClassificationSnapshot(stateDir, [{ proposalId: READY_ID, state: "ready" }, { proposalId: OBSOLETE_ID, state: "retired" }]);
  const tick = await backfillRecommendations({
    stateDir, evidence: mainEvidence({ "#11199": "pr" }), readProposals: () => [{ id: READY_ID, summary: READY_SUMMARY }, { id: OBSOLETE_ID, summary: OBSOLETE_SUMMARY }],
    readSeed: () => "{not json",
    summarize: async () => ({ action: "approve", why: "Its proof passed.", evidence: ["#11199"], obsolete: false }),
  }, 5);
  assert.deepEqual({ seeded: tick.seeded, written: tick.written }, { seeded: 0, written: 1 }, "only the item the snapshot places in a lane");
  assert.deepEqual(Object.keys(readRecommendationStore(recommendationStorePath(stateDir))), [READY_ID]);

  const answers = ['Here it is: {"action": "keep", "why": "x", "evidence": [], "obsolete": false}', "no json at all", "{not: json}"];
  const prompts: string[] = [];
  const writer = realRecommendationWriter({
    mount: { model: "m", effort: "low", maxTurns: 1 } as never, cwd: stateDir, settingsFile: "settings.json",
    spawn: (async (args: { prompt: string }) => {
      prompts.push(args.prompt);
      return { text: answers.shift() };
    }) as never,
  });
  assert.deepEqual(await writer({ context: "the recommendation prompt" }), { action: "keep", why: "x", evidence: [], obsolete: false });
  assert.equal(prompts[0], "the recommendation prompt", "the prompt is sent whole");
  assert.equal(await writer({ context: "p" }), null, "no object in the answer");
  assert.equal(await writer({ context: "p" }), null, "an unparseable object");
});

test("inbox advice requires independently captured current repository evidence", (t) => {
  const { root, stateDir } = stateRoot(t);
  const task = { id: "verify-human:W1-T1015", summary: "A task awaits a human check." };
  const same = { id: "machine-judge:W1-T5418", summary: READY_SUMMARY };
  const mono = { id: "machine-judge:W1-T204", summary: "A legacy-plan task is parked." };
  const ruling = { id: "ruling:budget", summary: "A budget ruling is open." };
  const lanesFor = () => lanesOf(root, [task, same, mono, ruling].map((p) => ({ ...p, state: "ready" as const })));
  const servedIds = () => lanesFor().needsYou.ready.filter((i) => i.recommendation !== undefined).map((i) => i.proposalId).sort();
  const rows = {
    [task.id]: stored(task, "ready", { repository: "acme/core", evidence: ["#6377"] }, "core-blob"),
    [same.id]: stored(same, "ready", { repository: "acme/target" }, "blob-new-a"),
    [mono.id]: stored(mono, "ready", { repository: "acme/target", sourceCommit: "a".repeat(40) }),
    [ruling.id]: stored(ruling, "ready", { repository: "acme/target" }),
  };
  writeFileSync(recommendationStorePath(stateDir), JSON.stringify(rows));
  const raw = readFileSync(recommendationStorePath(stateDir), "utf8");
  const target = { repository: "acme/target", tasks: { "W1-T5418": "blob-new-a" }, monolith: ["W1-T204"] };

  assert.deepEqual(servedIds(), [], "no captured source: nothing cached is current");
  writeFileSync(recommendationSourcePath(stateDir), "{ torn");
  assert.deepEqual(servedIds(), [], "an unreadable source is no evidence");

  writeSource(stateDir, target);
  assert.deepEqual(servedIds(), [mono.id, same.id, ruling.id], "valid task, monolith and non-task advice stays; the foreign Core task is omitted");

  // The same fingerprint over a task record that moved on main: the summary is unchanged, the blob is not.
  writeSource(stateDir, { ...target, tasks: { "W1-T5418": "blob-moved" } });
  assert.deepEqual(servedIds(), [mono.id, ruling.id], "a moved task blob omits advice even though its stored fingerprint still self-checks");

  writeSource(stateDir, { ...target, tasks: { "W1-T5418": "blob-new-a", "W1-T1015": "core-blob" }, repository: "acme/core" });
  assert.deepEqual(servedIds(), [task.id], "advice stamped for another repository is not served; a Core source qualifies only Core's own");

  writeSource(stateDir, { ...target, monolith: [] });
  assert.deepEqual(servedIds(), [same.id, ruling.id], "a monolith task absent from the current plan is omitted");

  const legacy = { ...rows, [ruling.id]: { ...rows[ruling.id]!, repository: undefined } };
  writeFileSync(recommendationStorePath(stateDir), JSON.stringify(legacy));
  writeSource(stateDir, target);
  assert.deepEqual(servedIds(), [mono.id, same.id], "a legacy non-task entry proves no repository and does not acquire the selected one");

  writeFileSync(recommendationStorePath(stateDir), JSON.stringify({ ...rows, [same.id]: { ...rows[same.id], repository: undefined }, [mono.id]: { ...rows[mono.id], repository: undefined } }));
  assert.deepEqual(servedIds(), [ruling.id], "legacy task and monolith advice must prove their repository too");

  writeFileSync(recommendationStorePath(stateDir), raw);
  assert.equal(readFileSync(recommendationStorePath(stateDir), "utf8"), raw, "reading never rewrites the stored history");
});

test("a fixed recommendation source refuses repository and revision drift", async (t) => {
  const target = gitRepo({ kind: "inbox-recommendation" });
  const foreign = gitRepo({ kind: "inbox-recommendation" });
  const commitTask = (repo: ReturnType<typeof gitRepo>, id: string, title: string) => {
    mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
    writeFileSync(join(repo.dir, "plan", "tasks.d", `${id}-x.yaml`), `- id: ${id}\n  title: ${title}\n`);
    repo.git("add", "plan");
    repo.git("commit", "--quiet", "-m", `feat: ${title} (${id})`);
    repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD"));
  };
  try {
    target.git("config", "remote.origin.url", "https://github.com/acme/target.git");
    foreign.git("config", "remote.origin.url", "https://github.com/acme/foreign.git");
    commitTask(target, "W1-T5418", "a console task");
    commitTask(foreign, "W1-T1015", "a core task");
    const plan = { planDir: "plan", planMonolith: "plan/tasks.yaml" };
    const evidenceIn = (git: (...a: string[]) => string, selected: string) =>
      gitRecommendationEvidence(async (args) => git(...args), plan, { repository: "acme/target", checkoutRoot: selected });

    const pinned = await evidenceIn(target.git, target.dir).pin!();
    const first = target.git("rev-parse", "origin/main");
    assert.equal(pinned.commit, first, "the pass fixes a verified commit");
    assert.deepEqual((await pinned.qualification()).tasks, { "W1-T5418": target.git("rev-parse", "origin/main:plan/tasks.d/W1-T5418-x.yaml") });
    assert.equal((await pinned.qualification()).repository, "acme/target");

    // Cross-repository: a git runner that lands in Core while Console is selected is refused, not read.
    await assert.rejects(evidenceIn(foreign.git, target.dir).pin!(), /is not the selected checkout/);

    await assert.rejects(evidenceIn(foreign.git, foreign.dir).pin!(), /does not match the selected repository/, "a correct checkout path cannot relabel a foreign origin");

    target.git("config", "remote.origin.url", "https://github.com/acme/foreign.git");
    await assert.rejects(pinned.assertUnchanged(), /does not match the selected repository/, "origin drift is refused even when the commit is unchanged");
    target.git("config", "--unset", "remote.origin.url");
    await assert.rejects(evidenceIn(target.git, target.dir).pin!(), /repository identity is unreadable/);
    target.git("config", "remote.origin.url", "https://github.com/acme/target.git");
    await pinned.assertUnchanged();

    // Mid-pass drift: main moves after the pin; the pinned reads keep the old tree and the pass refuses to publish.
    commitTask(target, "W1-T6000", "a task landed mid pass");
    assert.deepEqual([...(await pinned.shards()).keys()], ["W1-T5418"], "every read stays on the pinned commit");
    await assert.rejects(pinned.assertUnchanged(), /moved from .* during the pass/);

    // End to end: a task record that changes while the writer is answering stores nothing as current advice. A main that
    // only gained other work is accepted (W1-T18725, test/inbox/scout-inbox-recommendation-failed.test.ts).
    const { root, stateDir } = stateRoot(t);
    const proposal = { id: "machine-judge:W1-T5418", summary: READY_SUMMARY };
    const evidence = evidenceIn(target.git, target.dir);
    let moves = 0;
    const deps = { stateDir, evidence, readProposals: () => [proposal], readLanes: () => ({ [proposal.id]: "ready" as const }),
      summarize: async () => {
        if (moves++ === 0) commitTask(target, "W1-T5418", "the task changed while answering");
        return { action: "approve", why: "Its proof passed.", evidence: ["W1-T5418"], obsolete: false };
      } };
    await assert.rejects(backfillRecommendations(deps, 1), /moved from/);
    assert.equal(existsSync(recommendationStorePath(stateDir)), false, "the drifted answer is not stored as current advice");
    assert.deepEqual(lanesOf(root, [{ ...proposal, state: "ready" }]).needsYou.ready[0]!.recommendation, undefined);
    assert.equal((await backfillRecommendations(deps, 1)).written, 1, "control: a steady main stores the advice");
    const row = readRecommendationStore(recommendationStorePath(stateDir))[proposal.id]!;
    assert.deepEqual({ repository: row.repository, sourceCommit: row.sourceCommit }, { repository: "acme/target", sourceCommit: target.git("rev-parse", "origin/main") });

    // An unchanged task fingerprint cannot lend a legacy row the repository it never proved.
    writeFileSync(recommendationStorePath(stateDir), JSON.stringify({ [proposal.id]: { ...row, repository: undefined } }));
    assert.equal((await backfillRecommendations(deps, 1)).written, 1, "the normal bounded writer can replace unproven legacy advice");
    assert.equal(readRecommendationStore(recommendationStorePath(stateDir))[proposal.id]!.repository, "acme/target");

    const mono = { id: "machine-judge:W1-T204", summary: "A legacy-plan task is parked." };
    const commitMonolith = (text: string) => {
      writeFileSync(join(target.dir, plan.planMonolith), text);
      target.git("add", plan.planMonolith); target.git("commit", "--quiet", "-m", "test: update monolith evidence");
      target.git("update-ref", "refs/remotes/origin/main", target.git("rev-parse", "HEAD"));
    };
    commitMonolith("- id: W1-T204\n  title: Original record\n");
    const monoDeps = { ...deps, readProposals: () => [mono], readLanes: () => ({ [mono.id]: "ready" as const }),
      summarize: async () => ({ action: "keep", text: "Keep the task parked for its existing ruling.", why: "The task record changed on main.", evidence: ["W1-T204"], obsolete: false }) };
    const monoTick = await backfillRecommendations(monoDeps, 1);
    assert.equal(monoTick.written, 1, JSON.stringify(monoTick));
    const monoBlob = target.git("rev-parse", "origin/main:" + plan.planMonolith);
    const monoIdentity = createHash("sha256").update(JSON.stringify({ id: "W1-T204", title: "Original record" })).digest("hex");
    assert.equal(readRecommendationStore(recommendationStorePath(stateDir))[mono.id]!.shardBlob, monoBlob);
    assert.equal(readRecommendationStore(recommendationStorePath(stateDir))[mono.id]!.recordIdentity, monoIdentity);
    assert.notEqual(monoIdentity, monoBlob);
    assert.equal(lanesOf(root, [{ ...mono, state: "ready" }]).needsYou.ready[0]!.recommendation?.action, "keep");
    const history = readFileSync(recommendationStorePath(stateDir), "utf8");
    commitMonolith("- id: W1-T204\n  title: Changed record, same ID\n");
    await backfillRecommendations(monoDeps, 0);
    assert.equal(lanesOf(root, [{ ...mono, state: "ready" }]).needsYou.ready[0]!.recommendation, undefined, "changed monolith text refuses advice even with the same task ID");
    assert.equal(readFileSync(recommendationStorePath(stateDir), "utf8"), history, "a source-only refresh preserves historical advice bytes");
    commitMonolith("not: [valid");
    await assert.rejects(backfillRecommendations(monoDeps, 0));
    assert.equal(lanesOf(root, [{ ...mono, state: "ready" }]).needsYou.ready[0]!.recommendation, undefined, "a malformed current monolith cannot reuse the previous qualification");
  } finally {
    target.cleanup();
    foreign.cleanup();
  }
});
