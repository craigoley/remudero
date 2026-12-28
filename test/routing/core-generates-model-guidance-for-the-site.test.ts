/**
 * W1-T10878 — core generates the site's per-model guidance from the routing table, the guardrail family and the ledger.
 *
 * The public page's router notes were an array an owner typed. Here a `model-guidance-v1` candidate is built from what the
 * router leads and what the consenting ledgers measured, and it rides in the one owner-reviewed site import PR.
 *
 * The site is a real local git repository whose stage script stands in for remudero-site's importer; GitHub is a fake.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { stringify } from "yaml";
import { buildFieldTrialsFlowSnapshot, fieldTrialsCommand, guidanceArms, guidanceDrafterOf, guidanceRouting, modelGuidanceEvidence, projectFlowRow, unavailableLedger,
  type FieldTrialsConsent, type FieldTrialsLedgerRead } from "#src/lib/field-trials-flow.js";
import { buildModelGuidance, guidanceCell, guidanceCopyDrafter, INTERNAL_LANE_NAMES, INTERNAL_RE, lintPublicCopy, publicModelId,
  publicModelName, RANKING_RE, routingPositions, type GuidanceUnit, type ModelGuidance, type ModelGuidanceInput } from "#src/lib/field-trials-model-guidance.js";
import { emptyRepoStore, parseGithubStore, type GithubPull, type GithubRepoStore } from "#src/lib/field-trials-github.js";
import { buildGuidanceFromSite, SITE_GUIDANCE_FILE, SITE_GUIDANCE_STAGE_FLAG, SITE_IMPORT_BRANCH, SITE_STAGE_SCRIPT, syncFieldNoteSiteImport,
  type FieldNoteExport, type SiteImportOutcome } from "#src/lib/field-trials-site-import.js";
import type { ModelFieldNoteBody } from "#src/lib/field-trials-field-note.js";
import { validateMounts } from "#src/lib/mounts.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { laneMappedExplicitly } from "#src/lib/public-model-vocabulary.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const GOLDEN_SHA256 = "c4647c828f7843f5567c70a1fcdb27f2a96228cd7de64998d05a91fde438bd65";
const goldenText = readFileSync(join(REPO_ROOT, "test/fixtures/field-trials/model-guidance-v1.golden.json"), "utf8");
const golden = JSON.parse(goldenText) as ModelGuidance;
const NOW = "2026-10-27T06:00:00.000Z";
const IN_WINDOW = "2026-10-20T08:00:00.000Z";
const SOL = "gpt-6.1-sol", SONNET = "claude-sonnet-5-5", DRAFTER = "inhouse-drafter";

/** A valid routing table: Sol and Sonnet share balanced work by headroom, and `reviewer` may prefer Claude. */
function routingTable(reviewerPrefersClaude: boolean) {
  const mount = (model: string, effort: string, provider?: string) => ({ model, effort, max_turns: 40, context_budget: 1000, ...(provider ? { provider } : {}) });
  const row = (models: string[]) => ({ low: models, medium: models, high: models });
  const src = { src: mount("sonnet", "high") };
  return { tiers: { haiku: 1, sonnet: 2, opus: 3 }, efforts: { low: 1, medium: 2, high: 3 },
    capabilities: { ladder: { economy: 1, balanced: 2, frontier: 3 },
      claude: { haiku: "economy", sonnet: "balanced", opus: "frontier", "claude-haiku-5-5": "economy", [SONNET]: "balanced", "claude-opus-5-5": "frontier" },
      claude_candidates: { economy: ["claude-haiku-5-5"], balanced: [SONNET], frontier: ["claude-opus-5-5"] },
      codex: { economy: row(["gpt-6-luna"]), balanced: row([SOL]), frontier: row([SOL]) },
      cash: { economy: row([DRAFTER]), balanced: row([DRAFTER]), frontier: row([DRAFTER]) },
      ...(reviewerPrefersClaude ? { role_preference: { reviewer: "claude" } } : {}) },
    architect: mount("opus", "high"), judge: mount("opus", "high"),
    synthesis: { retro: mount("opus", "high"), triage: mount("sonnet", "low", "claude"), inbox_draft: mount("haiku", "high", "cash") },
    routes: { implement: { low: src }, reviewer: { low: src } } };
}
const before = validateMounts(routingTable(true)), after = validateMounts(routingTable(false));

const call = (over: Record<string, unknown>) => ({ ts: IN_WINDOW, step: "worker.attempt", success: true, tokens: { input: 10, output: 2 }, ...over });
/** `n` run-task handoffs, the first `merged` of which merged by their trailer. */
function tasks(prefix: string, model: string, n: number, merged: number, over: Record<string, unknown>) {
  const rows = Array.from({ length: n }, (_, i) => call({ lane: "run-task", task_id: `${prefix}-${i}`, served_model: model, billing_mode: "api", total_cost_usd: 0.4, ...over }));
  const pulls = Array.from({ length: merged }, (_, i) => pull(`${prefix}-${i}`));
  return { rows, pulls };
}
const pull = (task: string, over: Partial<GithubPull> = {}): GithubPull => ({ nodeId: `node-${task}`, number: 1, state: "closed", createdAt: IN_WINDOW, updatedAt: IN_WINDOW,
  mergedAt: IN_WINDOW, closedAt: IN_WINDOW, headRef: null, headSha: null, mergeCommitSha: `sha-${task}`, trailerTaskIds: [task], revertsPr: null, authorClass: "bot",
  detail: { state: "pending" }, ...over });
function store(pulls: GithubPull[], state: "complete" | "partial" = "complete"): GithubRepoStore {
  const empty = emptyRepoStore();
  return { ...empty, pulls: Object.fromEntries(pulls.map((entry) => [entry.nodeId, entry])),
    commits: Object.fromEntries(pulls.flatMap((entry) => entry.mergeCommitSha === null || entry.mergedAt === null ? [] : [[entry.mergeCommitSha, IN_WINDOW]])),
    cursors: { ...empty.cursors, pulls: { ...empty.cursors.pulls, state, asOf: NOW }, commits: { ...empty.cursors.commits, state, asOf: NOW } } };
}
const readOf = (rows: Record<string, unknown>[]): FieldTrialsLedgerRead => ({ ...unavailableLedger("x"), state: "observed", reason: null, newestTs: NOW,
  rows: rows.map((row, i) => projectFlowRow(row, `f-${i}`)) });
const REPOS = ["craigoley/remudero", "craigoley/remudero-site", "craigoley/remudero-console"];
const consent = (repos = REPOS): FieldTrialsConsent => ({ version: "field-trials-consent-v1",
  repos: repos.map((repo) => ({ repo, rights: "aggregate-opt-in", receipt: "owner-2026-09-25-test" })) });

function evidenceOf(rows: Record<string, unknown>[], github: GithubRepoStore = store([]), granted: FieldTrialsConsent | string | null = consent()) {
  return modelGuidanceEvidence({ nowIso: NOW, salt: "salt", consent: granted, github: { ...parseGithubStore(undefined), repos: { [REPOS[0]!]: github } },
    sources: REPOS.map((repo, i) => ({ label: `s${i}`, repo, ledger: readOf(i === 0 ? rows : []) })) });
}
function observed(rows: Record<string, unknown>[], github?: GithubRepoStore) {
  const evidence = evidenceOf(rows, github);
  assert.ok(evidence.state === "observed", JSON.stringify(evidence));
  const { state: _state, ...rest } = evidence;
  return rest;
}
const noDraft = async () => { throw new Error("no draft expected"); };
const COPY = { role: "Takes everyday repository work.", cautions: ["Check that the reply is complete."] };
/** One pass's input over the fixture routing table, with nothing measured unless a case says so. */
const input = (over: Partial<ModelGuidanceInput> = {}): ModelGuidanceInput => ({ ...observed([]), releaseId: "model-guidance-2026-10-27", nowIso: NOW,
  routerRevision: "a".repeat(64), mounts: after, arms: [], history: [], published: null, draftCopy: async () => COPY, ...over });
async function built(over: Partial<ModelGuidanceInput> = {}) {
  const result = await buildModelGuidance(input(over));
  assert.ok(result.state === "candidate", JSON.stringify(result));
  return result;
}
const unit = (over: Partial<GuidanceUnit> = {}): GuidanceUnit => ({ modelId: SONNET, category: "code-review", success: true, latencyMs: 5_000, costUsd: null, ...over });
const units = (n: number, over: Partial<GuidanceUnit> = {}) => Array.from({ length: n }, () => unit(over));

test("W1-T10878: the generator reproduces the golden model-guidance fixture", async () => {
  assert.equal(createHash("sha256").update(goldenText).digest("hex"), GOLDEN_SHA256, "the fixture is the contract's bytes");
  const sol = tasks("sol", SOL, 212, 202, { worker_duration_ms: 120_000 });
  const sonnet = tasks("son", SONNET, 252, 233, { worker_duration_ms: 30_000, output_retention: { stdout: { state: "complete" } } });
  const reviews = Array.from({ length: 1000 }, (_, i) => call({ lane: "review", selection_assignment_id: `r-${i}`, success: i >= 40, worker_duration_ms: 90_000,
    // A subscription call's cost is notional, so this cell shows none; one in twenty-five replies names no served model.
    billing_mode: "subscription", total_cost_usd: 1, ...(i % 25 === 0 ? {} : { served_model: SOL }) }));
  const assigned = reviews.map((_, i) => ({ ts: IN_WINDOW, step: "worker.assignment", worker_assignment: { id: `r-${i}`, requested: { model: "sonnet" }, selected: { provider: "codex", model: SOL } } }));
  const small = Array.from({ length: 4 }, () => call({ lane: "triage", served_model: SOL, worker_duration_ms: 1_000 }));
  const evidence = observed([...sol.rows, ...sonnet.rows, ...assigned, ...reviews, ...small], store([...sol.pulls, ...sonnet.pulls]));
  const result = await buildModelGuidance({ ...evidence, releaseId: golden.releaseId, nowIso: NOW, mounts: after, arms: [],
    // The two digests name bytes the contract does not publish; every other field is derived.
    routerRevision: golden.routerRevision, sourceDigest: golden.sourceDigest,
    history: [{ at: "2026-09-20T00:00:00.000Z", mounts: before }, { at: "2026-10-27T03:00:00.000Z", mounts: after }], published: golden,
    draftCopy: async ({ modelId }) => { assert.fail(`carried copy is never redrafted: ${modelId}`); } });
  assert.ok(result.state === "candidate", JSON.stringify(result));
  assert.equal(`${JSON.stringify(result.guidance, null, 2)}\n`, goldenText);
  assert.match(evidence.sourceDigest, /^[0-9a-f]{64}$/);
});

test("W1-T10878: a small cell is suppressed and only buckets leave core", async () => {
  const { guidance } = await built({ units: [...units(9), ...units(37, { category: "repository-change", success: false }), ...units(13, { category: "diagnosis-triage", latencyMs: null })] });
  const card = guidance.models.find(({ modelId }) => modelId === "claude-sonnet-5.5")!;
  assert.deepEqual(card.cells.map(({ category }) => category), ["repository-change"], "nine reviews are too few, and thirteen calls with no duration cannot fill a cell");
  assert.equal(card.suppressedCells, 2);
  assert.deepEqual(card.cells[0], { category: "repository-change", nBucket: "10-49", attributableSuccessPct: 0, ciLowerPct: 0, ciUpperPct: 9, interval: "wilson-95",
    latencyP50Bucket: "<10s", costPerAcceptedBucket: null });
  assert.doesNotMatch(JSON.stringify(guidance), /\b(?:37|13)\b/, "no exact count leaves");
  assert.equal(guidanceCell("code-review", units(9)), null);
  assert.equal(guidanceCell("code-review", units(10))?.nBucket, "10-49", "ten is the first count shown");

  const bucket = (over: Partial<GuidanceUnit>, n = 10) => guidanceCell("code-review", units(n, over))!;
  assert.deepEqual([49, 50, 199, 200, 999, 1000].map((n) => bucket({}, n).nBucket), ["10-49", "50-199", "50-199", "200-999", "200-999", "1000+"]);
  assert.deepEqual([9_999, 10_000, 60_000, 300_000, 1_200_001].map((latencyMs) => bucket({ latencyMs }).latencyP50Bucket), ["<10s", "10-60s", "1-5m", "5-20m", ">20m"]);
  assert.deepEqual([0.001, 0.05, 0.5, 5, 6].map((costUsd) => bucket({ costUsd }).costPerAcceptedBucket), ["<$0.01", "$0.01-0.10", "$0.10-1", "$1-5", ">$5"]);
  assert.equal(guidanceCell("code-review", [...units(10, { costUsd: 1 }), unit()])!.costPerAcceptedBucket, null, "one cost that was not observed hides the figure");
  for (const { attributableSuccessPct: rate, ciLowerPct, ciUpperPct } of [1, 5, 9].map((good) => guidanceCell("code-review", [...units(good), ...units(10 - good, { success: false })])!)) {
    assert.ok(ciLowerPct <= rate && rate <= ciUpperPct);
  }

  // A fire rate leaves as a bucket, and only from ten opportunities on.
  const family = (opportunities: number, fires: number) => ({ a: { cells: { modelId: SONNET, category: "code-review" as const, guardrailClass: "output-cap-truncation-check" as const, opportunities, fires } } });
  const firing = async (opportunities: number, fires: number) => (await built({ guardrails: family(opportunities, fires) })).guidance.models
    .find(({ modelId }) => modelId === "claude-sonnet-5.5")!.guardrailFires.map(({ rateBucket }) => rateBucket);
  assert.deepEqual([await firing(9, 9), await firing(1000, 9), await firing(100, 1), await firing(100, 5), await firing(100, 6)], [[], ["rare"], ["occasional"], ["occasional"], ["frequent"]]);
});

test("W1-T10878 a unit is counted only when the model decided it", () => {
  const at = (hour: number) => `2026-10-20T0${hour}:00:00.000Z`;
  const run = (task: string, hour: number, over: Record<string, unknown> = {}) => call({ ts: at(hour), lane: "run-task", task_id: task, served_model: SONNET, billing_mode: "api", total_cost_usd: 1, ...over });
  const rows = [
    run("retried", 1, { served_model: SOL }), run("retried", 2, { total_cost_usd: 2 }), run("open", 1), run("closed", 1), run("killed", 1, { success: false, worker_exit: "signal" }),
    run("fixed", 1), run("fixed", 5, { served_model: SOL, worker_rung: "fix" }), run("early", 1, { ts: "2026-08-01T00:00:00.000Z" }), run("today", 1, { ts: NOW }),
    call({ lane: "containment", served_model: SONNET }), call({ lane: "review", served_model: null, tokens: {} }),
  ];
  const pulls = [pull("retried"), pull("fixed"), pull("open", { state: "open", mergedAt: null, mergeCommitSha: null }), pull("closed", { mergedAt: null, mergeCommitSha: null })];
  const seen = observed(rows, store(pulls)).units;
  assert.deepEqual(seen.map(({ modelId, success, costUsd }) => [modelId, success, costUsd]), [[SONNET, true, 3], [SONNET, false, 1], [SONNET, true, 1]],
    "retried is Sonnet's by its last handoff, closed is a failure, fixed ignores the fix round; the open, killed, early and unpublished ones are no units");
  assert.deepEqual(observed(rows, store(pulls, "partial")).units, [], "an unfinished GitHub sweep cannot rule out a merge");
});

test("W1-T10878 the guidance passes the field note's consent rules", () => {
  assert.deepEqual(evidenceOf([], undefined, null), { state: "withheld", reason: "no-consent-receipt" });
  assert.deepEqual(evidenceOf([], undefined, "consent-invalid"), { state: "withheld", reason: "consent-invalid" });
  const revoked = { ...consent(), repos: consent().repos.map((entry) => ({ ...entry, revoked: true })) };
  assert.deepEqual(evidenceOf([], undefined, revoked), { state: "withheld", reason: "no-aggregate-consent" });
  const review = call({ lane: "review", served_model: SONNET });
  const siteOnly = evidenceOf([review], undefined, consent(["craigoley/remudero-site"]));
  assert.ok(siteOnly.state === "observed");
  assert.deepEqual([siteOnly.sourceRepos, siteOnly.units], [["remudero-site"], []], "a repository without a grant is neither named nor measured");
  const partial = modelGuidanceEvidence({ nowIso: NOW, salt: "s", consent: consent(), github: parseGithubStore(undefined),
    sources: [{ label: "core", repo: REPOS[0]!, ledger: { ...readOf([review]), state: "observed-partial", unreadSources: 1, newestTs: "2026-10-01T00:00:00.000Z" } }] });
  assert.deepEqual(partial, { state: "withheld", reason: "source-incomplete-in-window" });
});

test("W1-T10878: copy that fails the public lint withholds only its card", async () => {
  for (const [text, reason] of [["Handles 3 kinds of work.", "digit"], ["The best reviewer.", "ranking-word"], ["Faster  than others.", "ranking-word"], ["A top choice.", "ranking-word"],
    ["Reads RMD_ settings.", "internal-token"], ["See the .YAML file.", "internal-token"], ["Wins the auction.", "internal-token"], ["Runs the inbox draft lane.", "internal-token"],
    ["Follows W1-T rules.", "digit"], [" ", "empty-or-control-character"]] as const) assert.equal(lintPublicCopy(text), reason, text);
  assert.equal(lintPublicCopy("Stops early when the topic changes."), null, "a ranking word inside another word is no ranking");
  for (const { role, cautions } of golden.models) assert.deepEqual([role, ...cautions].map((text) => lintPublicCopy(text)), [role, ...cautions].map(() => null));
  assert.deepEqual(["GPT-6.1 Sol", "GPT 50%", "The Best One", "W1-T5"].map((name) => lintPublicCopy(name, "display-name")), [null, "percent", "ranking-word", "internal-token"]);
  assert.equal(RANKING_RE.test("Cheaper than the rest."), true);
  assert.equal(RANKING_RE.test("Stops at the output cap."), false);
  assert.equal(INTERNAL_RE.test("Kept in mounts."), true);
  assert.equal(INTERNAL_RE.test("Kept in review."), false);
  for (const lane of INTERNAL_LANE_NAMES) assert.ok(laneMappedExplicitly(lane), `${lane} is a lane the vocabulary knows`);

  for (const bad of [{ ...COPY, role: "Takes 2 kinds of work." }, { ...COPY, cautions: ["Outperforms the others."] }, { ...COPY, role: "x".repeat(141) }, { ...COPY, cautions: [] }, null]) {
    const { guidance, copy } = await built({ draftCopy: async ({ modelId }) => modelId === SOL ? bad : COPY });
    assert.equal(guidance.models.some(({ modelId }) => modelId === SOL), false, JSON.stringify(bad));
    assert.ok(guidance.models.some(({ modelId }) => modelId === "claude-sonnet-5.5"), "the other cards still go out");
    assert.match(copy.find(({ modelId }) => modelId === SOL)!.reason!, /^copy-lint: /);
  }
  // Carried copy is linted too, a failed draft costs its own card alone, and a family with no public name is withheld.
  const carriedBad = await built({ published: { ...golden, models: golden.models.map((card) => card.modelId === SOL ? { ...card, role: "Ranks #1." } : card) }, draftCopy: noDraft });
  assert.deepEqual([carriedBad.guidance.models.map(({ modelId }) => modelId), carriedBad.copy.find(({ modelId }) => modelId === SOL)!.reason], [["claude-sonnet-5.5"], "copy-lint: digit"]);
  const failed = await built({ draftCopy: async ({ modelId }) => { if (modelId === SOL) throw new Error("budget refused"); return COPY; } });
  assert.deepEqual(failed.copy.filter(({ copy }) => copy === "withheld"), [{ modelId: SOL, copy: "withheld", reason: "draft-failed: budget refused" },
    { modelId: DRAFTER, copy: "withheld", reason: "vendor-not-named" }]);
  const none = await buildModelGuidance(input({ draftCopy: noDraft }));
  assert.ok(none.state === "withheld" && none.reason === "no-publishable-card" && none.copy!.length > 0);

  // A model whose results may not be published leaves no trace, not even as a withheld card.
  const hushed = await built({ units: units(20, { modelId: SOL }), withheldModel: (text) => text.includes("sol"),
    history: [{ at: "2026-10-01T00:00:00.000Z", mounts: before }, { at: "2026-10-02T00:00:00.000Z", mounts: after }] });
  assert.doesNotMatch(JSON.stringify(hushed), /6\.1-sol/i);
});

test("W1-T10878: published copy is carried unless the routing moved", async (t) => {
  const drafts: string[] = [];
  const draftCopy = async ({ modelId }: { modelId: string }) => { drafts.push(modelId); return COPY; };
  const published = (over: (card: ModelGuidance["models"][number]) => object) => ({ ...golden, models: golden.models.map((card) => ({ ...card, ...over(card) })) });
  const same = await built({ published: golden, draftCopy });
  assert.deepEqual(same.copy.filter(({ modelId }) => golden.models.some((card) => card.modelId === modelId)).map(({ copy }) => copy), ["carried", "carried"]);
  assert.deepEqual(drafts, [], "nothing moved, so nothing is drafted");
  await built({ published: { ...golden, models: golden.models.slice(0, 1) }, draftCopy });
  assert.deepEqual(drafts, ["claude-sonnet-5.5"], "a model the site has never shown is drafted once");
  assert.equal(same.guidance.models.find(({ modelId }) => modelId === SOL)!.role, golden.models[0]!.role);
  for (const [why, over] of [["status", { status: "fallback" }], ["categories", { suitedCategories: ["code-review"] }]] as const) {
    drafts.length = 0;
    const moved = await built({ draftCopy, published: published((card) => card.modelId === SOL ? over : {}) });
    assert.deepEqual([drafts.filter((id) => id === SOL).length, moved.guidance.models.find(({ modelId }) => modelId === SOL)!.role], [1, COPY.role], `${why}: one draft`);
    assert.equal(moved.copy.find(({ modelId }) => modelId === "claude-sonnet-5.5")!.copy, "carried");
  }
  assert.deepEqual(await buildModelGuidance(input({ published: { schema: "other" } })), { state: "withheld", reason: "published-guidance-invalid" });

  // The PR body says which of the three happened, model by model.
  const { bodies } = await importPass(t, { published: published((card) => card.modelId === SOL ? { status: "fallback" } : { role: "Ranks #1." }), draftCopy });
  assert.match(bodies[0]!, /^ {2}- gpt-6\.1-sol: copy redrafted \(status or categories changed\)$/m);
  assert.match(bodies[0]!, /^ {2}- claude-sonnet-5\.5: card withheld \(copy failed lint\)$/m);
  assert.match((await importPass(t, { published: golden })).bodies[0]!, /^ {2}- claude-sonnet-5\.5: copy carried$/m);
});

/** The site's importer with both modes: it copies what it is handed, or ends as `ends` says. */
const STAGE = (ends: number) => `import { readFileSync, writeFileSync } from "node:fs";
const [flag, candidate, summary] = process.argv.slice(2);
const text = readFileSync(candidate, "utf8");
if (flag === ${JSON.stringify(SITE_GUIDANCE_STAGE_FLAG)}) {
  if (${ends} === 0) writeFileSync(${JSON.stringify(SITE_GUIDANCE_FILE)}, text);
  console.log(JSON.stringify({ outcome: "ended", reason: "fixture" }));
  process.exit(${ends});
}
if (flag !== "--daily-stage") process.exit(2);
writeFileSync("data/model-field-note.json", text);
writeFileSync(summary, "## Daily field note\\n\\n- Review: the owner merge of this PR is the review.\\n");
console.log(JSON.stringify({ outcome: "staged" }));
`;
function siteMain(t: TestContext, published: unknown, script: string) {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "guidance-site" });
  for (const dir of ["data", "scripts"]) mkdirSync(join(repo.dir, dir));
  writeFileSync(join(repo.dir, "data/model-field-note-history.json"), '{"releases":[]}\n');
  if (published !== undefined) writeFileSync(join(repo.dir, SITE_GUIDANCE_FILE), typeof published === "string" ? published : JSON.stringify(published));
  writeFileSync(join(repo.dir, SITE_STAGE_SCRIPT), script);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "site main");
  return pathToFileURL(repo.dir).href;
}
function recordedPublish() {
  const seen = { files: new Map<string, string>(), bodies: [] as string[], heads: [] as string[] };
  const fetch: GhApiFetcher = (args) => {
    const path = args.find((arg) => arg.startsWith("repos/"))!;
    const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    if (path.endsWith("/git/trees")) {
      for (const file of (JSON.parse(readFileSync(args[args.indexOf("--input") + 1]!, "utf8")) as { tree: { path: string; content: string }[] }).tree) seen.files.set(file.path, file.content);
    }
    if (path.includes("/pulls?head=")) return [];
    if (path.endsWith("/pulls")) { seen.bodies.push(field("body")!); seen.heads.push(field("head")!); return { number: 7, html_url: "https://github.com/craigoley/remudero-site/pull/7" }; }
    return { sha: "s" };
  };
  return { ...seen, fetch };
}
async function importPass(t: TestContext, opts: { published?: unknown; script?: string; note?: boolean; draftCopy?: ModelGuidanceInput["draftCopy"]; build?: () => Promise<never> }) {
  const github = recordedPublish();
  const exported: FieldNoteExport = opts.note === true
    ? { state: "candidate", note: { releaseId: "fn-1", asOf: NOW } as ModelFieldNoteBody } : { state: "withheld", reason: "daily-field-note-dropped" };
  const outcome = await syncFieldNoteSiteImport({ workRoot: ownedFixtureDir(t, "guidance-work").dir, nowIso: NOW, exportCandidate: () => exported,
    modelGuidance: opts.build ?? ((published) => buildModelGuidance(input({ published, ...(opts.draftCopy ? { draftCopy: opts.draftCopy } : {}) }))) },
  { siteUrl: siteMain(t, opts.published, opts.script ?? STAGE(0)), fetch: github.fetch, writeProof: async () => ({ ok: true }) });
  return { outcome, ...github };
}
const guidanceOf = (outcome: SiteImportOutcome) => "modelGuidance" in outcome ? outcome.modelGuidance : undefined;

test("W1-T10878: guidance rides in the one import PR and core stamps no review", async (t) => {
  const both = await importPass(t, { published: null, note: true });
  assert.equal(both.outcome.state, "staged", JSON.stringify(both.outcome));
  assert.deepEqual([both.bodies.length, both.heads], [1, [SITE_IMPORT_BRANCH]], "one PR, on the branch only the owner merges");
  assert.deepEqual([...both.files.keys()], ["data/model-field-note.json", SITE_GUIDANCE_FILE], "beside the field note");
  const staged = JSON.parse(both.files.get(SITE_GUIDANCE_FILE)!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(staged).sort(), Object.keys(golden).sort(), "exactly the contract's envelope");
  assert.deepEqual([staged.stagedBy, staged.stagedAt, staged.publishedAt, staged.evidence], ["field-trials-collector", NOW, NOW, "operating-judgment"]);
  for (const field of ["reviewedBy", "reviewedAt"]) assert.equal(both.files.get(SITE_GUIDANCE_FILE)!.includes(field), false, field);
  assert.equal(guidanceOf(both.outcome)?.state, "written");
  assert.match(both.bodies[0]!, /the owner merge of this PR is the only publication gate/);

  const alone = await importPass(t, {});
  assert.deepEqual([alone.outcome.state, alone.bodies.length, [...alone.files.keys()]], ["staged", 1, [SITE_GUIDANCE_FILE]], "a day with no note still carries it");

  // Until the site can stage guidance, the candidate is built, the row says why it stayed, and the note goes alone.
  const early = await importPass(t, { note: true, script: STAGE(0).replaceAll(SITE_GUIDANCE_STAGE_FLAG, "--other") });
  assert.deepEqual([...early.files.keys()], ["data/model-field-note.json"]);
  const waiting = guidanceOf(early.outcome);
  assert.ok(waiting?.state === "not-written" && waiting.reason === "site-guidance-stage-unavailable" && waiting.copy!.length > 0, JSON.stringify(waiting));
  for (const [ends, reason] of [[3, "unchanged"], [1, 'site-stage-exit-1: {"outcome":"ended","reason":"fixture"}']] as const) {
    const held = await importPass(t, { script: STAGE(ends) });
    assert.deepEqual([held.outcome.state, held.bodies.length, (guidanceOf(held.outcome) as { reason: string }).reason], ["withheld", 0, reason]);
  }
  for (const opts of [{ published: "not json" }, { build: async () => { throw new Error("no history"); } }]) {
    const broken = await importPass(t, { ...opts, note: true });
    assert.deepEqual([broken.outcome.state, [...broken.files.keys()]], ["staged", ["data/model-field-note.json"]], "a guidance fault never stops the note");
    assert.match((guidanceOf(broken.outcome) as { reason: string }).reason, /^guidance-failed: /);
  }
  const withheld = await importPass(t, { draftCopy: noDraft });
  assert.deepEqual((guidanceOf(withheld.outcome) as { reason: string }).reason, "no-publishable-card");
});

/** A checkout whose routing table moved once, for the command to read as its own. */
function routedTree(t: TestContext) {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "guidance-routing" });
  mkdirSync(join(repo.dir, ".remudero"));
  const path = join(repo.dir, ".remudero", "mounts.yaml");
  const commit = (text: string, subject: string) => {
    writeFileSync(path, text);
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", subject);
  };
  commit(stringify(routingTable(true)), "reviews prefer Claude");
  commit("tiers: not a table\n", "a version the reader refuses");
  commit(stringify(routingTable(false)), "reviews go by headroom");
  // Git stamps commits from the host's clock, whatever this process reads, so the pass is timed from the commit itself.
  return { dir: repo.dir, bytes: readFileSync(path), nowIso: new Date(repo.git("log", "-1", "--format=%cI")).toISOString() };
}

test("W1-T10878 the refresh pass builds the guidance from this checkout's routing table and records it", async (t) => {
  const root = ownedFixtureDir(t, "guidance-pass").dir, stateDir = join(root, "state"), outDir = join(stateDir, "field-trials");
  mkdirSync(outDir, { recursive: true });
  const checkout = routedTree(t), { nowIso } = checkout;
  writeFileSync(join(root, "consent.json"), JSON.stringify(consent()));
  const pass = async (args: string[], script = STAGE(0), build = buildFieldTrialsFlowSnapshot) => {
    const github = recordedPublish(), lines: string[] = [];
    const code = await fieldTrialsCommand(["--source", `core=${REPOS[0]}`, "--ledger", `core=${stateDir}`, "--out-dir", outDir, "--consent", join(root, "consent.json"), ...args],
      build, { nowIso, repoRoot: checkout.dir, print: (line) => lines.push(line), printError: () => {}, resolveConfig: () => ({ root }),
        fetch: async () => ({ ok: true, items: [] }), startTokenRefresh: () => ({ armed: false }) as never, draftGuidanceCopy: async () => COPY,
        refreshIssues: { create: () => { throw new Error("no alert expected"); }, listOpen: () => [] },
        readLedger: async () => readOf([call({ ts: new Date(Date.parse(nowIso) - 2 * 86_400_000).toISOString(), lane: "review", task_id: "W1-T555", served_model: SOL })]),
        siteImport: { siteUrl: siteMain(t, undefined, script), fetch: github.fetch, writeProof: async () => ({ ok: true }) } });
    return { code, lines, ...github };
  };
  const refresh = ["--refresh-step", "routing-review=0", "--refresh-step", "case-files=0", "--refresh-script-blob", "b".repeat(40)];
  const daily = await pass(refresh);
  assert.equal(daily.code, 0, daily.lines.join("\n"));
  const rows = () => readFileSync(join(stateDir, "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((row) => row.step === "field-trials.refresh");
  assert.equal(rows().at(-1).siteImport.modelGuidance.state, "written", JSON.stringify(rows().at(-1).siteImport));
  const shipped = JSON.parse(daily.files.get(SITE_GUIDANCE_FILE)!) as ModelGuidance;
  assert.equal(shipped.routerRevision, createHash("sha256").update(checkout.bytes).digest("hex"), "the digest of the routing table's own bytes");
  assert.equal(shipped.releaseId, `model-guidance-${nowIso.slice(0, 10)}`);
  assert.deepEqual(shipped.changes.filter(({ category }) => category === "code-review"), [{ date: shipped.changes[0]!.date, modelId: SOL, category: "code-review", change: "now-leads" }],
    "the unreadable version between the two is skipped");
  assert.equal(shipped.models.find(({ modelId }) => modelId === SOL)!.suppressedCells, 1, "the ledger's one review was measured and is too few to show");
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, "model-guidance-candidate-latest.json"), "utf8")), shipped);

  await pass(refresh, "// --daily-stage only\n");
  assert.equal(rows().at(-1).siteImport.modelGuidance.reason, "site-guidance-stage-unavailable");
  const built = await pass(["--guidance"]);
  assert.match(built.lines.join("\n"), /model guidance: \d+ cards; written to/);
  assert.deepEqual([built.files.size, built.bodies.length], [0, 0], "--guidance opens no PR");
  assert.match((await pass(["--guidance", "--offline"])).lines.join("\n"), /model guidance: withheld \(no-online-snapshot\)/);
  writeFileSync(join(root, "consent.json"), JSON.stringify({ version: "field-trials-consent-v1", repos: [{ repo: REPOS[0], rights: "aggregate-opt-in", receipt: "r" }] }));
  const faulty = await pass(["--guidance"], undefined, (given) => {
    const snapshot = buildFieldTrialsFlowSnapshot(given);
    given.sources[0]!.ledger.rows = [null as never];
    return snapshot;
  });
  assert.match(faulty.lines.join("\n"), /model guidance: withheld \(guidance-evidence-failed: /, "a fault in the evidence costs the pass nothing else");
  writeFileSync(join(root, "consent.json"), "{}");
  assert.match((await pass(["--guidance"])).lines.join("\n"), /model guidance: withheld \(consent-invalid\)/);
});

test("W1-T10878 a site that cannot be read withholds the guidance", async (t) => {
  const result = await buildGuidanceFromSite(ownedFixtureDir(t, "guidance-nosite").dir, noDraft, { siteUrl: pathToFileURL("/nonexistent/site").href });
  assert.ok(result.state === "withheld" && result.reason.startsWith("site-checkout-failed: git-clone-exit-"), JSON.stringify(result));
  assert.deepEqual(await buildGuidanceFromSite(ownedFixtureDir(t, "guidance-throws").dir, noDraft, { siteUrl: siteMain(t, null, STAGE(0)) }),
    { state: "withheld", reason: "guidance-failed: no draft expected" });
});

test("W1-T10878 status, arms and names come from the live routing table and trial registrations", async () => {
  const live = await guidanceRouting(REPO_ROOT, new Date(Date.now() - 86_400_000).toISOString());
  const positions = routingPositions(live.mounts);
  assert.ok(positions.some(({ category, lead }) => category === "code-review" && lead), "the reviewer row leads a model");
  const arms = guidanceArms(REPO_ROOT, "/nonexistent-state", "2026-12-28");
  assert.ok(arms.some(({ category }) => category === "long-context-drafting"));
  for (const { modelId } of positions) {
    const name = publicModelName(modelId);
    if (name !== undefined) assert.equal(lintPublicCopy(name.displayName, "display-name"), null, modelId);
  }
  assert.deepEqual([publicModelId(SONNET), publicModelId("claude-sonnet-5"), publicModelId("claude-haiku-4-5-20251001"), publicModelId(SOL)],
    ["claude-sonnet-5.5", "claude-sonnet-5", "claude-haiku-4.5-20251001", SOL]);
  assert.deepEqual([SOL, "gpt-oss-120b", "DeepSeek-V4-Flash", "Kimi-K2.6"].map((id) => publicModelName(id)?.displayName), ["GPT-6.1 Sol", "GPT-OSS 120b", "DeepSeek V4 Flash", "Kimi K2.6"]);

  const { guidance } = await built({ units: [...units(12, { modelId: "gpt-5.5" }), ...units(12, { modelId: "gpt-5.4" })],
    guardrails: { a: { cells: { modelId: "gpt-5.5", category: "code-review", guardrailClass: "served-model-verification", opportunities: 12, fires: 0 } } },
    arms: [{ modelId: "gpt-5-nano", category: "long-context-drafting", provider: "cash" }, { modelId: SOL, category: "long-context-drafting", provider: "cash" }] });
  const status = Object.fromEntries(guidance.models.map((card) => [card.modelId, card.status]));
  assert.deepEqual([status[SOL], status["gpt-5-nano"], status["gpt-5.5"], status["gpt-5.4"]], ["routed", "measuring", "retired", undefined]);
  assert.equal(guidance.models.find(({ modelId }) => modelId === SOL)!.suitedCategories.includes("long-context-drafting"), false, "a trial's work is not work the router gives");
  assert.deepEqual(guidance.models.find(({ modelId }) => modelId === "gpt-5.5")!.guardrails, ["served-model-verification"]);
  const preferred = await built({ mounts: before });
  assert.ok(preferred.guidance.models.find(({ modelId }) => modelId === SOL)!.suitedCategories.includes("code-review"), "a backup position is work the router trusts it with");
});

test("W1-T10878 the drafter asks a cheap mount once, with no tools and no internal words", async (t) => {
  const seen: SpawnWorkerArgs[] = [];
  const reply = (over: Partial<WorkerResult>) => async (args: SpawnWorkerArgs) => { seen.push(args); return { text: `Here: ${JSON.stringify(COPY)}`, ...over } as WorkerResult; };
  const drafter = (over: Partial<WorkerResult>, cashReady = true) => guidanceCopyDrafter({ cwd: ownedFixtureDir(t, "guidance-draft").dir, settingsFile: () => "settings.json",
    mount: after.synthesis.inbox_draft, runId: "guidance-copy-x", cashReady, spawn: reply(over) });
  const request = { modelId: SOL, displayName: "GPT-6.1 Sol", vendor: "OpenAI", status: "routed" as const, suitedCategories: ["code-review" as const], guardrails: ["served-model-verification" as const] };
  assert.deepEqual(await drafter({})(request), COPY);
  await drafter({}, false)(request);
  assert.deepEqual(seen.map(({ mountProvider, model, tools }) => [mountProvider, model, tools]), [["cash", "haiku", []], [undefined, "haiku", []]], "without a cash key the same mount is routed");
  assert.match(seen[0]!.prompt, /Work: code-review\n- Checks in force: served-model-verification$/);
  assert.doesNotMatch(seen[0]!.prompt, /sol|openai/i);
  await assert.rejects(drafter({ isError: true, subtype: "openweight_error" })(request), /draft ended openweight_error/);
  await assert.rejects(drafter({ notStarted: "fleet-hold" })(request), /worker not started/);

  // The pass's own wiring renders this checkout's worker settings, and its run id never repeats the release id.
  const outDir = ownedFixtureDir(t, "guidance-settings").dir;
  assert.deepEqual(await guidanceDrafterOf({ repoRoot: REPO_ROOT, root: outDir, outDir, day: "2026-10-27", mount: after.synthesis.inbox_draft, spawn: reply({}) })(request), COPY);
  assert.deepEqual([seen.at(-1)!.runId, seen.at(-1)!.settingsFile], ["guidance-copy-2026-10-27", join(outDir, "model-guidance-worker-settings.json")]);
  assert.match(readFileSync(seen.at(-1)!.settingsFile, "utf8"), new RegExp(`${REPO_ROOT.replace(/\/$/, "")}/hooks`));
});
