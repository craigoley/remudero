/**
 * W1-T10878 — core generates the site's per-model guidance from the routing table, the guardrail family and the ledger.
 *
 * The public page's router notes were an array an owner typed. Here a `model-guidance-v1` candidate is built from what the
 * router leads and what the consenting ledgers measured, and it goes to the site in a PR of its own that the owner reviews.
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
import { armIfVerdictPermitsAsync } from "#src/lib/arm-auto-merge.js";
import { buildFieldTrialsFlowSnapshot, fieldTrialsCommand, guidanceArms, guidanceRouting, modelGuidanceEvidence, projectFlowRow, unavailableLedger,
  type FieldTrialsConsent, type FieldTrialsLedgerRead } from "#src/lib/field-trials-flow.js";
import { buildModelGuidance, fixedGuidanceCopy, guidanceCell, GUIDANCE_SENTENCES, INTERNAL_LANE_NAMES, INTERNAL_RE, lintPublicCopy, publicModelId, refusedPublicWord,
  publicModelName, RANKING_RE, routingPositions, SITE_INTERNAL_WORDS, SITE_RANKING_WORDS, type GuidanceUnit, type ModelGuidance, type ModelGuidanceInput, type ModelGuidanceResult } from "#src/lib/field-trials-model-guidance.js";
import { emptyRepoStore, parseGithubStore, type GithubPull, type GithubRepoStore } from "#src/lib/field-trials-github.js";
import { buildGuidanceFromSite, SITE_CONSENTED_DATA_BRANCH, SITE_CONSENTED_DATA_FILES, SITE_GUIDANCE_BRANCH, SITE_GUIDANCE_FILE, SITE_GUIDANCE_STAGE_SCRIPT,
  SITE_IMPORT_BRANCH, SITE_STAGE_SCRIPT, siteImportBranchFor, syncFieldNoteSiteImport,
  type FieldNoteExport } from "#src/lib/field-trials-site-import.js";
import type { ModelFieldNoteBody } from "#src/lib/field-trials-field-note.js";
import { validateMounts } from "#src/lib/mounts.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { laneMappedExplicitly, PUBLIC_CATEGORIES, PUBLIC_GUARDRAIL_CLASSES } from "#src/lib/public-model-vocabulary.js";
import { deriveDisposition, type OpenPrView } from "#src/lib/sweep.js";
import { namesWithheldModel } from "#src/lib/withheld-models.js";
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
/** No text at all, so a card that is not carried is withheld. */
const noText = () => null;
const noBuild = async (): Promise<ModelGuidanceResult> => { throw new Error("no build expected"); };
const COPY = { role: "Takes everyday repository work.", cautions: ["Check that the reply is complete."] };
/** One pass's input over the fixture routing table, with nothing measured unless a case says so. */
const input = (over: Partial<ModelGuidanceInput> = {}): ModelGuidanceInput => ({ ...observed([]), releaseId: "model-guidance-2026-10-27", nowIso: NOW,
  routerRevision: "a".repeat(64), mounts: after, arms: [], history: [], published: null, writeCopy: () => COPY, ...over });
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
    writeCopy: ({ modelId }) => assert.fail(`carried copy is never written again: ${modelId}`) });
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

test("W1-T20544 criterion 1: a rate reads 100 or 0 only when every unit agrees, and its interval never shrinks to that end", () => {
  const shown = (good: number, bad: number) => { const cell = guidanceCell("code-review", [...units(good), ...units(bad, { success: false })])!;
    return [cell.attributableSuccessPct, cell.ciLowerPct, cell.ciUpperPct]; };
  assert.deepEqual(shown(5_000, 0), [100, 99, 100], "nothing failed, and the data still leaves room");
  assert.deepEqual(shown(4_999, 1), [99, 99, 100], "one failure is not 100%");
  assert.deepEqual(shown(0, 5_000), [0, 0, 1]);
  assert.deepEqual(shown(1, 4_999), [1, 0, 1]);
  assert.deepEqual(shown(960, 40), [96, 95, 97], "every other figure is rounded as before");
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
    const { guidance, copy } = await built({ writeCopy: ({ modelId }) => modelId === SOL ? bad : COPY });
    assert.equal(guidance.models.some(({ modelId }) => modelId === SOL), false, JSON.stringify(bad));
    assert.ok(guidance.models.some(({ modelId }) => modelId === "claude-sonnet-5.5"), "the other cards still go out");
    assert.match(copy.find(({ modelId }) => modelId === SOL)!.reason!, /^copy-lint: /);
  }
  // Carried copy is linted too, a missing text costs its own card alone, and a family with no public name is withheld.
  const carriedBad = await built({ published: { ...golden, models: golden.models.map((card) => card.modelId === SOL ? { ...card, role: "Ranks #1." } : card) }, writeCopy: noText });
  assert.deepEqual([carriedBad.guidance.models.map(({ modelId }) => modelId), carriedBad.copy.find(({ modelId }) => modelId === SOL)!.reason], [["claude-sonnet-5.5"], "copy-lint: digit"]);
  const failed = await built({ writeCopy: ({ modelId }) => modelId === SOL ? null : COPY });
  assert.deepEqual(failed.copy.filter(({ copy }) => copy === "withheld"), [{ modelId: SOL, copy: "withheld", reason: "copy-lint: copy-shape" },
    { modelId: DRAFTER, copy: "withheld", reason: "vendor-not-named" }]);
  const none = await buildModelGuidance(input({ writeCopy: noText }));
  assert.ok(none.state === "withheld" && none.reason === "no-publishable-card" && none.copy!.length > 0);

  // A model whose results may not be published leaves no trace, not even as a withheld card.
  const hushed = await built({ units: units(20, { modelId: SOL }), withheldModel: (text) => text.includes("sol"),
    history: [{ at: "2026-10-01T00:00:00.000Z", mounts: before }, { at: "2026-10-02T00:00:00.000Z", mounts: after }] });
  assert.doesNotMatch(JSON.stringify(hushed), /6\.1-sol/i);
});

test("W1-T10878: published copy is carried unless the routing moved", async (t) => {
  const drafts: string[] = [];
  const writeCopy = ({ modelId }: { modelId: string }) => { drafts.push(modelId); return COPY; };
  const published = (over: (card: ModelGuidance["models"][number]) => object) => ({ ...golden, models: golden.models.map((card) => ({ ...card, ...over(card) })) });
  const same = await built({ published: golden, writeCopy });
  assert.deepEqual(same.copy.filter(({ modelId }) => golden.models.some((card) => card.modelId === modelId)).map(({ copy }) => copy), ["carried", "carried"]);
  assert.deepEqual(drafts, [], "nothing moved, so nothing is written");
  await built({ published: { ...golden, models: golden.models.slice(0, 1) }, writeCopy });
  assert.deepEqual(drafts, ["claude-sonnet-5.5"], "a model the site has never shown is written once");
  assert.equal(same.guidance.models.find(({ modelId }) => modelId === SOL)!.role, golden.models[0]!.role);
  for (const [why, over] of [["status", { status: "fallback" }], ["categories", { suitedCategories: ["code-review"] }]] as const) {
    drafts.length = 0;
    const moved = await built({ writeCopy, published: published((card) => card.modelId === SOL ? over : {}) });
    assert.deepEqual([drafts.filter((id) => id === SOL).length, moved.guidance.models.find(({ modelId }) => modelId === SOL)!.role], [1, COPY.role], `${why}: one new text`);
    assert.equal(moved.copy.find(({ modelId }) => modelId === "claude-sonnet-5.5")!.copy, "carried");
  }
  assert.deepEqual(await buildModelGuidance(input({ published: { schema: "other" } })), { state: "withheld", reason: "published-guidance-invalid" });

  // The PR body says which of the three happened, model by model.
  const { bodies } = await importPass(t, { published: published((card) => card.modelId === SOL ? { status: "fallback" } : { role: "Ranks #1." }), writeCopy });
  assert.match(bodies[0]!, /^- gpt-6\.1-sol: copy written from the fixed sentences \(new card, or its status or categories changed\)$/m);
  assert.match(bodies[0]!, /^- claude-sonnet-5\.5: card withheld \(copy failed lint\)$/m);
  assert.match((await importPass(t, { published: weekOld })).bodies[0]!, /^- claude-sonnet-5\.5: copy carried$/m);
});

/** The published golden release, old enough that its figures alone ask for the owner again. */
const weekOld = { ...golden, publishedAt: "2026-10-20T06:00:00.000Z" };
const FIGURES = "data/model-field-note.json";
/** The site's importer of the figures: it copies what it is handed, and writes `also` beside it. */
const FIGURES_STAGE = (also: string[] = []) => `import { readFileSync, writeFileSync } from "node:fs";
const [flag, candidate, summary] = process.argv.slice(2);
if (flag !== "--daily-stage") process.exit(2);
for (const file of ${JSON.stringify([FIGURES, ...also])}) writeFileSync(file, readFileSync(candidate, "utf8"));
writeFileSync(summary, "## Daily field note\\n\\n- Review: the owner merge of this PR is the review.\\n");
console.log(JSON.stringify({ outcome: "staged" }));
`;
/** The site's importer of the guidance, by its real arguments: it copies what it is handed, or ends as `ends` says. */
const STAGE = (ends: number, also: string[] = []) => `import { readFileSync, writeFileSync } from "node:fs";
const [flag, candidate, summary] = process.argv.slice(2);
if (flag !== "--daily-stage") process.exit(2);
if (${ends} === 0) for (const file of ${JSON.stringify([SITE_GUIDANCE_FILE, ...also])}) writeFileSync(file, readFileSync(candidate, "utf8"));
if (${ends} === 0) writeFileSync(summary, "## Daily model guidance\\n\\n- Review: the site's own line.\\n\\n### Acceptance\\n- kept\\n");
console.log(JSON.stringify({ outcome: "ended", reason: "fixture" }));
process.exit(${ends});
`;
function siteMain(t: TestContext, published: unknown, script: string | null, figures = FIGURES_STAGE()) {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "guidance-site" });
  for (const dir of ["data", "scripts"]) mkdirSync(join(repo.dir, dir));
  writeFileSync(join(repo.dir, "data/model-field-note-history.json"), '{"releases":[]}\n');
  if (published !== undefined) writeFileSync(join(repo.dir, SITE_GUIDANCE_FILE), typeof published === "string" ? published : JSON.stringify(published));
  writeFileSync(join(repo.dir, SITE_STAGE_SCRIPT), figures);
  if (script !== null) writeFileSync(join(repo.dir, SITE_GUIDANCE_STAGE_SCRIPT), script);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "site main");
  return pathToFileURL(repo.dir).href;
}
interface SitePull { number: number; body: string; title: string; files: Map<string, string>; pushes: number }
/** GitHub as the import uses it: one open PR per branch, holding the files of the newest push to that branch. */
function recordedPublish() {
  const pulls = new Map<string, SitePull>(), bodies: string[] = [], branches = new Map<string, { files: Map<string, string>; pushes: number }>();
  let tree = new Map<string, string>();
  const fetch: GhApiFetcher = (args) => {
    const path = args.find((arg) => arg.startsWith("repos/"))!;
    const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    const push = (branch: string) => {
      branches.set(branch, { files: tree, pushes: (branches.get(branch)?.pushes ?? 0) + 1 });
      if (pulls.has(branch)) Object.assign(pulls.get(branch)!, branches.get(branch));
    };
    if (path.endsWith("/git/trees")) {
      tree = new Map((JSON.parse(readFileSync(args[args.indexOf("--input") + 1]!, "utf8")) as { tree: { path: string; content: string }[] }).tree.map((file) => [file.path, file.content]));
    }
    if (path.includes("/git/refs/heads/")) push(path.split("/git/refs/heads/")[1]!);
    const asked = /\/pulls\?head=craigoley:(.+)&state=open$/.exec(path)?.[1];
    if (asked !== undefined) return pulls.has(asked) ? [{ number: pulls.get(asked)!.number, html_url: "https://github.com/craigoley/remudero-site/pull/7" }] : [];
    const read = /\/contents\/(.+)\?ref=(.+)$/.exec(path);
    if (read) return { content: Buffer.from(pulls.get(decodeURIComponent(read[2]!))!.files.get(read[1]!)!).toString("base64") };
    if (path.endsWith("/pulls")) {
      const head = field("head")!, number = 7 + pulls.size;
      pulls.set(head, { number, body: field("body")!, title: field("title")!, ...branches.get(head)! });
      bodies.push(field("body")!);
      return { number, html_url: `https://github.com/craigoley/remudero-site/pull/${number}` };
    }
    return { sha: "s" };
  };
  return { pulls, bodies, fetch, filesOf: (branch: string) => [...pulls.get(branch)?.files.keys() ?? []], heads: () => [...pulls.keys()] };
}
type Remote = ReturnType<typeof recordedPublish>;
async function importPass(t: TestContext, opts: { published?: unknown; script?: string | null; figures?: string; note?: boolean; writeCopy?: ModelGuidanceInput["writeCopy"];
  build?: (published: unknown) => Promise<ModelGuidanceResult>; remote?: Remote; nowIso?: string; writes?: boolean; withheld?: (text: string) => boolean }) {
  const github = opts.remote ?? recordedPublish(), nowIso = opts.nowIso ?? NOW;
  const exported: FieldNoteExport = opts.note === true
    ? { state: "candidate", note: { releaseId: "fn-1", asOf: NOW } as ModelFieldNoteBody } : { state: "withheld", reason: "daily-field-note-dropped" };
  const outcome = await syncFieldNoteSiteImport({ workRoot: ownedFixtureDir(t, "guidance-work").dir, nowIso, exportCandidate: () => exported,
    modelGuidance: opts.build ?? ((published) => buildModelGuidance(input({ published, nowIso, releaseId: `model-guidance-${nowIso.slice(0, 10)}`,
      ...(opts.writeCopy ? { writeCopy: opts.writeCopy } : {}) }))) },
  { siteUrl: siteMain(t, opts.published, opts.script === undefined ? STAGE(0) : opts.script, opts.figures), fetch: github.fetch, withheld: opts.withheld,
    writeProof: async () => opts.writes === false ? { ok: false, reason: "no grant", missing: ["contents:write"] } : { ok: true } });
  return { outcome, guidance: outcome.modelGuidance, reason: (outcome.modelGuidance as { reason?: string } | undefined)?.reason, ...github };
}

test("W1-T20018 criterion 1: the figures and the guidance leave in two pull requests, and only the guidance waits for the owner", async (t) => {
  const both = await importPass(t, { published: null, note: true });
  assert.deepEqual(both.heads(), [SITE_CONSENTED_DATA_BRANCH, SITE_GUIDANCE_BRANCH], "the figures leave first");
  assert.deepEqual([both.filesOf(SITE_CONSENTED_DATA_BRANCH), both.filesOf(SITE_GUIDANCE_BRANCH)], [[FIGURES], [SITE_GUIDANCE_FILE]], "neither carries the other's file");
  assert.doesNotMatch(both.bodies[0]!, /guidance/i);
  const { body, title, files } = both.pulls.get(SITE_GUIDANCE_BRANCH)!;
  assert.match(body, /the owner merge of this PR is the only publication gate/);
  assert.doesNotMatch(body, /the site's own line/, "one publication line, core's");
  assert.match(body, /### Acceptance\n- kept\n\n### Text by model\n- /);
  assert.match(title, /model-guidance-2026-10-27 for the owner$/);
  const staged = JSON.parse(files.get(SITE_GUIDANCE_FILE)!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(staged).sort(), Object.keys(golden).sort(), "exactly the contract's envelope");
  assert.deepEqual([staged.stagedBy, staged.stagedAt, staged.publishedAt, staged.evidence], ["field-trials-collector", NOW, NOW, "operating-judgment"]);
  for (const field of ["reviewedBy", "reviewedAt"]) assert.equal(files.get(SITE_GUIDANCE_FILE)!.includes(field), false, field);
  assert.deepEqual([both.outcome.state, both.guidance?.state], ["staged", "written"]);
  assert.deepEqual((both.guidance as { prNumber: number }).prNumber, 8);

  const alone = await importPass(t, {});
  assert.deepEqual([alone.outcome.state, alone.heads()], ["withheld", [SITE_GUIDANCE_BRANCH]], "a day with no new figures still carries it");

  // Whatever happens to the guidance, the figures go out as they do without it.
  const faults: [Parameters<typeof importPass>[1], RegExp][] = [
    [{ script: null }, /^site-guidance-stage-unavailable$/],
    [{ script: STAGE(3) }, /^unchanged$/],
    [{ script: STAGE(1) }, /^site-stage-exit-1: \{"outcome":"ended","reason":"fixture"\}$/],
    [{ script: STAGE(0, ["data/extra.json"]) }, /^stage-wrote-more-than-guidance: data\/extra\.json, data\/model-guidance\.json$/],
    [{ script: STAGE(0, ["scripts/extra.mjs"]) }, /^stage-wrote-outside-data: /],
    [{ withheld: (text) => text.includes(golden.schema) }, /^names a model whose results may not be published yet$/],
    [{ published: "not json" }, /^guidance-failed: /],
    [{ build: async () => { throw new Error("no history"); } }, /^guidance-failed: no history$/],
    [{ build: async () => ({ state: "withheld", reason: "no evidence" }) }, /^no evidence$/],
    [{ writeCopy: noText }, /^no-publishable-card$/],
  ];
  for (const [opts, reason] of faults) {
    const { outcome, heads, filesOf, reason: said } = await importPass(t, { ...opts, note: true });
    assert.deepEqual([outcome.state, heads(), filesOf(SITE_CONSENTED_DATA_BRANCH)], ["staged", [SITE_CONSENTED_DATA_BRANCH], [FIGURES]], String(reason));
    assert.match(said!, reason);
  }
  const unwritable = await importPass(t, { writes: false, build: async () => assert.fail("no draft is asked for a PR that cannot be written") });
  assert.deepEqual([unwritable.heads(), unwritable.reason], [[], "site-grant-missing: no grant"]);
});

test("W1-T20018 criterion 2: a pull request that holds figures and guidance together is never merged by the fleet", async (t) => {
  // A site script that writes the guidance among the figures is the one way left to mix them.
  const mixed = await importPass(t, { note: true, figures: FIGURES_STAGE([SITE_GUIDANCE_FILE]), script: null });
  assert.deepEqual([mixed.heads(), mixed.filesOf(SITE_IMPORT_BRANCH).sort()], [[SITE_IMPORT_BRANCH], [FIGURES, SITE_GUIDANCE_FILE]]);
  for (const file of SITE_CONSENTED_DATA_FILES) assert.equal(siteImportBranchFor([file, SITE_GUIDANCE_FILE]), SITE_IMPORT_BRANCH, file);
  assert.equal(SITE_CONSENTED_DATA_FILES.has(SITE_GUIDANCE_FILE), false);

  const at = new Date().toISOString();
  const passed = (headRefName: string): OpenPrView => ({ prNumber: 7, headRefName, headSha: "b".repeat(40), prUrl: "https://github.com/craigoley/remudero-site/pull/7",
    autoMergeArmed: false, reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: at, createdAt: at, body: "" });
  const merges = async (headRefName: string) => {
    let arms = 0;
    const outcome = await armIfVerdictPermitsAsync({ state: "success", capped: false, planOnly: false }, { prUrl: passed(headRefName).prUrl, taskId: "PR-7",
      headSha: "b".repeat(40), ledgerPath: join(ownedFixtureDir(t, "guidance-arm").dir, "unused.ndjson"), headRefName, log: () => {}, repoMode: "live" },
    { arm: () => { arms += 1; return "armed"; }, ledgerLines: () => [] });
    return [outcome, arms, deriveDisposition(passed(headRefName)).blocker];
  };
  assert.deepEqual((await merges(SITE_CONSENTED_DATA_BRANCH)).slice(0, 2), ["armed", 1], "the control: green, reviewed figures do merge");
  for (const head of [...mixed.heads(), SITE_GUIDANCE_BRANCH]) assert.deepEqual(await merges(head), ["skipped", 0, "operator-hold"], head);
});

test("W1-T20018 criterion 3: at most one guidance pull request is open, and it asks the owner again only for new text or week-old figures", async (t) => {
  const remote = recordedPublish(), day = (n: number) => new Date(Date.parse(NOW) + n * 86_400_000).toISOString();
  const open = () => { const { number, pushes, files } = remote.pulls.get(SITE_GUIDANCE_BRANCH)!; return { number, pushes, role: (JSON.parse(files.get(SITE_GUIDANCE_FILE)!) as ModelGuidance).models[0]!.role }; };
  const first = await importPass(t, { published: null, remote });
  assert.deepEqual([(first.guidance as { pr: string }).pr, open().pushes], ["opened", 1]);

  // The next day the open PR's own text is carried: nothing is written and nothing is pushed.
  const next = await importPass(t, { published: null, remote, nowIso: day(1), writeCopy: noText });
  assert.deepEqual([next.reason, open()], ["open-pr-text-stands", { number: 7, pushes: 1, role: COPY.role }]);

  // A text the owner edits on the PR's branch survives the update that brings newer figures.
  const edited = remote.pulls.get(SITE_GUIDANCE_BRANCH)!;
  edited.files.set(SITE_GUIDANCE_FILE, edited.files.get(SITE_GUIDANCE_FILE)!.replaceAll(COPY.role, "Takes the work the owner names."));
  const later = await importPass(t, { published: null, remote, nowIso: day(7), writeCopy: noText });
  assert.deepEqual([(later.guidance as { pr: string }).pr, remote.heads(), open()], ["updated", [SITE_GUIDANCE_BRANCH], { number: 7, pushes: 2, role: "Takes the work the owner names." }]);

  // A card that changed is new text, so it does not wait for the week.
  const cards = JSON.parse(edited.files.get(SITE_GUIDANCE_FILE)!) as ModelGuidance;
  edited.files.set(SITE_GUIDANCE_FILE, JSON.stringify({ ...cards, models: cards.models.map((card) => ({ ...card, status: "retired" })) }));
  const moved = await importPass(t, { published: null, remote, nowIso: day(8) });
  assert.deepEqual([(moved.guidance as { pr: string }).pr, open().pushes], ["updated", 3]);

  // Merged: the published release counts the same way, so the owner does not get a new PR the day after.
  const merged = JSON.parse(edited.files.get(SITE_GUIDANCE_FILE)!) as ModelGuidance;
  const after = await importPass(t, { published: merged, nowIso: day(9), writeCopy: noText });
  assert.deepEqual([after.heads(), after.reason], [[], "published-text-stands"]);
  // Newer text on main wins over an older open PR.
  const newer = { ...merged, publishedAt: day(9), models: merged.models.map((card) => ({ ...card, role: "Takes what main says." })) };
  const won = await importPass(t, { published: newer, remote, nowIso: day(10), build: async (published) => ({ state: "withheld", reason: (published as ModelGuidance).models[0]!.role }) });
  assert.equal(won.reason, "Takes what main says.");

  // An open PR that cannot be read ends the step: read as "none" it would replace every text.
  for (const content of [undefined, "bm90IGpzb24="]) {
    const fetch: GhApiFetcher = (args) => args.some((arg) => arg.includes("/contents/")) ? { content } : remote.fetch(args);
    const blind = await importPass(t, { published: null, remote: { ...remote, fetch }, nowIso: day(20), build: async () => assert.fail("no text is drafted") });
    assert.match(blind.reason!, /^guidance-failed: /);
  }
  assert.equal(open().pushes, 3);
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
  const pass = async (args: string[], script: string | null = STAGE(0), build = buildFieldTrialsFlowSnapshot) => {
    const github = recordedPublish(), lines: string[] = [];
    const code = await fieldTrialsCommand(["--source", `core=${REPOS[0]}`, "--ledger", `core=${stateDir}`, "--out-dir", outDir, "--consent", join(root, "consent.json"), ...args],
      build, { nowIso, repoRoot: checkout.dir, print: (line) => lines.push(line), printError: () => {}, resolveConfig: () => ({ root }),
        fetch: async () => ({ ok: true, items: [] }), startTokenRefresh: () => ({ armed: false }) as never, writeGuidanceCopy: () => COPY,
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
  const shipped = JSON.parse(daily.pulls.get(SITE_GUIDANCE_BRANCH)!.files.get(SITE_GUIDANCE_FILE)!) as ModelGuidance;
  assert.equal(shipped.routerRevision, createHash("sha256").update(checkout.bytes).digest("hex"), "the digest of the routing table's own bytes");
  assert.equal(shipped.releaseId, `model-guidance-${nowIso.slice(0, 10)}`);
  assert.deepEqual(shipped.changes.filter(({ category }) => category === "code-review"), [{ date: shipped.changes[0]!.date, modelId: SOL, category: "code-review", change: "now-leads" }],
    "the unreadable version between the two is skipped");
  assert.equal(shipped.models.find(({ modelId }) => modelId === SOL)!.suppressedCells, 1, "the ledger's one review was measured and is too few to show");
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, "model-guidance-candidate-latest.json"), "utf8")), shipped);

  await pass(refresh, null);
  assert.equal(rows().at(-1).siteImport.modelGuidance.reason, "site-guidance-stage-unavailable");
  const built = await pass(["--guidance"]);
  assert.match(built.lines.join("\n"), /model guidance: \d+ cards; written to/);
  assert.deepEqual(built.heads(), [], "--guidance opens no PR");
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
  const result = await buildGuidanceFromSite(ownedFixtureDir(t, "guidance-nosite").dir, noBuild, { siteUrl: pathToFileURL("/nonexistent/site").href });
  assert.ok(result.state === "withheld" && result.reason.startsWith("site-checkout-failed: git-clone-exit-"), JSON.stringify(result));
  assert.deepEqual(await buildGuidanceFromSite(ownedFixtureDir(t, "guidance-throws").dir, noBuild, { siteUrl: siteMain(t, null, STAGE(0)) }),
    { state: "withheld", reason: "guidance-failed: no build expected" });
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

const EVERY_MOVE = (["routed", "measuring", "fallback", "retired"] as const).flatMap((status) =>
  [...PUBLIC_CATEGORIES.map((category) => [category]), [...PUBLIC_CATEGORIES]].flatMap((work) =>
    [...PUBLIC_GUARDRAIL_CLASSES.map((cls) => [cls]), [...PUBLIC_GUARDRAIL_CLASSES]].map((guardrails) => ({ modelId: SOL, status, work, guardrails }))));

test("W1-T20543 criterion 1: a card's text is made of fixed sentences that fit every status, kind of work and check", async () => {
  for (const request of EVERY_MOVE) {
    const { role, cautions, leftOut } = fixedGuidanceCopy(request);
    assert.deepEqual(leftOut, [], JSON.stringify(request));
    assert.ok(role !== undefined && role.length <= 140 && cautions.length >= 1 && cautions.length <= 3, JSON.stringify([role, cautions]));
    for (const text of [role, ...cautions]) {
      assert.deepEqual([lintPublicCopy(text), namesWithheldModel(text)], [null, false], text);
      assert.doesNotMatch(text, /\b(?:model|it) (?:routes|measures|ensures|runs)\b/i, "the status is never the model's own deed");
    }
  }
  const roles = (["routed", "measuring", "fallback", "retired"] as const).map((status) => fixedGuidanceCopy({ modelId: SOL, status, work: ["repository-change", "code-review", "diagnosis-triage"], guardrails: [] }).role);
  assert.deepEqual(roles, ["Our router can give it repository changes, code reviews and problem diagnosis.",
    "We are comparing it with other models on repository changes, code reviews and problem diagnosis.",
    "It stands by as a backup for repository changes, code reviews and problem diagnosis.",
    "Our router no longer uses it. It took repository changes, code reviews and problem diagnosis."]);

  // A build asks nobody for text: every card of the live routing table and its trials gets these sentences.
  const live = await guidanceRouting(REPO_ROOT, new Date(Date.now() - 86_400_000).toISOString());
  const { guidance, copy } = await built({ mounts: live.mounts, arms: guidanceArms(REPO_ROOT, "/nonexistent-state", "2026-12-28"), writeCopy: undefined });
  assert.ok(guidance.models.length >= 10, `${guidance.models.length} cards`);
  const fixed = new Set<string>(Object.values(GUIDANCE_SENTENCES.checks));
  for (const { role, cautions } of guidance.models) {
    assert.match(role, /^(?:Our router can give it|We are comparing it with other models on|It stands by as a backup for|Our router no longer uses it\. It took) /);
    assert.ok(cautions.every((text) => fixed.has(text)), cautions.join(" "));
  }
  assert.ok(copy.every((outcome) => outcome.copy !== "carried" && outcome.leftOut === undefined && !outcome.reason?.startsWith("copy-lint")), JSON.stringify(copy));

  // A model held for one kind of work and tried out on another is described by its trial alone.
  const trial = await built({ mounts: before, writeCopy: undefined, arms: [{ modelId: "gpt-5-nano", category: "summarization", provider: "cash" }] });
  assert.equal(trial.guidance.models.find(({ modelId }) => modelId === "gpt-5-nano")!.role, "We are comparing it with other models on summaries.");
});

test("W1-T20543 criterion 2: a status, kind of work or check without a fixed sentence is left out and named in the private row", async () => {
  const { "code-review": _review, ...work } = GUIDANCE_SENTENCES.work;
  const { "output-cap-truncation-check": _cap, ...checks } = GUIDANCE_SENTENCES.checks;
  const { fallback: _fallback, ...role } = GUIDANCE_SENTENCES.role;
  const request = { modelId: SOL, status: "routed" as const, work: ["repository-change", "code-review"] as const, guardrails: ["independent-model-review", "output-cap-truncation-check"] as const };
  assert.deepEqual(fixedGuidanceCopy(request, { role, work, checks }), { role: "Our router can give it repository changes.",
    cautions: [GUIDANCE_SENTENCES.checks["independent-model-review"]], leftOut: ["code-review", "output-cap-truncation-check"] });
  assert.deepEqual(fixedGuidanceCopy({ ...request, status: "fallback", work: ["code-review"], guardrails: [] }, { role, work, checks }), { role: undefined, cautions: [], leftOut: ["fallback", "code-review"] });
  const { guidance, copy } = await built({ writeCopy: (asked) => fixedGuidanceCopy(asked, { role: {}, work, checks: GUIDANCE_SENTENCES.checks }), published: { ...golden, models: golden.models.slice(0, 1) } });
  assert.deepEqual(guidance.models.map(({ modelId }) => modelId), [SOL], "a card without a role is withheld, and nothing else fills the gap");
  assert.deepEqual(copy.find(({ modelId }) => modelId === "claude-sonnet-5.5"), { modelId: "claude-sonnet-5.5", copy: "withheld", reason: "copy-lint: copy-shape", leftOut: ["routed", "code-review"] });
});

test("W1-T20543 criterion 3: a text the owner published stays word for word", async () => {
  const own = { role: "The owner's own words for this model.", cautions: ["The owner's own caution."] };
  const { guidance, copy } = await built({ writeCopy: undefined, published: { ...golden, models: golden.models.map((card) => ({ ...card, ...own })) } });
  for (const { modelId } of golden.models) {
    const { role, cautions } = guidance.models.find((card) => card.modelId === modelId)!;
    assert.deepEqual([{ role, cautions }, copy.find((outcome) => outcome.modelId === modelId)], [own, { modelId, copy: "carried" }]);
  }
});

/** A site stage that refuses every release with a card that holds `word`, as the site's own importer does. */
const REFUSING = (word: string) => `import { readFileSync, writeFileSync } from "node:fs";
const [, , , candidate, summary] = process.argv;
const release = readFileSync(candidate, "utf8");
if (release.includes(${JSON.stringify(word)})) { console.log(JSON.stringify({ outcome: "refused", reason: "public copy" })); process.exit(1); }
writeFileSync("data/model-guidance.json", release);
writeFileSync(summary, "### Acceptance\\n- kept\\n");
console.log(JSON.stringify({ outcome: "staged" }));
`;

test("W1-T20333 criterion 1: a text with a word that the site refuses costs only its own card, and the refresh row names the word", async () => {
  for (const word of [...SITE_RANKING_WORDS, ...SITE_INTERNAL_WORDS]) assert.notEqual(lintPublicCopy(`Check it ${word}y first.`), null, word);
  assert.deepEqual(refusedPublicWord("Check the result after an Escalation."), { reason: "internal-token", word: "escalation" });
  assert.equal(refusedPublicWord("Check the result."), undefined);
  const { guidance, copy } = await built({ writeCopy: ({ modelId }) => modelId === SOL ? { ...COPY, role: "Takes work after an escalation." } : COPY });
  assert.equal(guidance.models.some(({ modelId }) => modelId === SOL), false);
  assert.ok(guidance.models.length > 0);
  assert.deepEqual(copy.find(({ modelId }) => modelId === SOL), { modelId: SOL, copy: "withheld", reason: "copy-lint: internal-token (escalation)" });
});

test("W1-T20333 criterion 2: a card that only the site refuses is left out, and the other cards still go to the owner", async (t) => {
  const odd = "Takes work with a newword.";
  const writeCopy = ({ modelId }: { modelId: string }) => modelId === SOL ? { ...COPY, role: odd } : COPY;
  const remote = recordedPublish();
  const pass = await importPass(t, { published: null, note: true, script: REFUSING("newword"), writeCopy, remote });
  assert.deepEqual(pass.heads(), [SITE_CONSENTED_DATA_BRANCH, SITE_GUIDANCE_BRANCH], "the figures leave as before");
  const { files, body } = pass.pulls.get(SITE_GUIDANCE_BRANCH)!;
  const release = JSON.parse(files.get(SITE_GUIDANCE_FILE)!) as ModelGuidance;
  assert.ok(release.models.length > 0);
  assert.equal(release.models.some(({ modelId }) => modelId === SOL), false);
  assert.equal(release.changes.some(({ modelId }) => modelId === SOL), false, "a change names only a model with a card");
  assert.ok(body.includes(`${SOL}: card withheld (copy failed lint)`));
  assert.equal(body.includes("newword"), false, "the refused text stays out of the pull request");
  const said = (pass.guidance as { copy: { modelId: string; copy: string; reason?: string }[] }).copy.find(({ modelId }) => modelId === SOL)!;
  assert.deepEqual([said.copy, said.reason!.includes(odd)], ["withheld", true], "the private refresh row holds the text");

  // The next day the open pull request already holds every card that the site takes, so nothing is pushed.
  const next = await importPass(t, { published: null, script: REFUSING("newword"), writeCopy, remote, nowIso: new Date(Date.parse(NOW) + 86_400_000).toISOString() });
  assert.deepEqual([next.reason, remote.pulls.get(SITE_GUIDANCE_BRANCH)!.pushes], ["open-pr-text-stands", 1]);

  const none = await importPass(t, { published: null, script: REFUSING("newword"), writeCopy: () => ({ ...COPY, role: odd }) });
  assert.deepEqual([none.heads(), none.reason], [[], 'site-stage-exit-1: {"outcome":"refused","reason":"public copy"}'], "no card is left to send");
});
