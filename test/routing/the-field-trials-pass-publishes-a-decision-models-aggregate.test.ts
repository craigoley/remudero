/**
 * W1-T15907 — the daily field-trials pass publishes the Decision models aggregate.
 *
 * The judge family's settled cells (W1-T15908) and the review-triage scores are pooled into the input of the site's own
 * derivation (remudero-site scripts/derive-decision-models.mjs, PORTAL-T71), and the site import runs that script in its
 * fresh site checkout, so data/decision-models.json rides in the one owner-merged field-trials PR.
 *
 * The site here is a real local git repository. Its stage stub honours the stage contract (exit 0 staged / 3 unchanged),
 * and its derive stub keeps the site script's contract: argv `<input> <consent-at> <out>`, schema decision-models-v1,
 * rows under 10 settled answers withheld, a 95% Wilson interval. GitHub is an in-memory REST fake.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  DECISION_MODELS_MIN_SETTLED, decisionModelsTriageRequests, deriveDecisionModelsInput, type DecisionModelsDerivation,
} from "#src/lib/field-trials-decision-models.js";
import { decisionModelsSource, type FieldTrialsConsent } from "#src/lib/field-trials-flow.js";
import type { ModelFieldNoteBody } from "#src/lib/field-trials-field-note.js";
import { judgeSettlementEvidence, judgeTrialCells, judgeTrialRows, projectJudgeTrialRow,
  type JudgeSettledFigures, type JudgeTrialCell } from "#src/lib/field-trials-judges.js";
import { SITE_DECISION_MODELS_FILE, SITE_DECISION_MODELS_SCRIPT, SITE_CONSENTED_DATA_BRANCH, syncFieldNoteSiteImport } from "#src/lib/field-trials-site-import.js";
import { recordJudgePrimaryAnswer } from "#src/lib/judge-shadow.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import type { ReviewTriageScoreGroup } from "#src/lib/review-triage.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = "2026-12-03T15:00:00.000Z";
const RECEIPTS = ["owner-2026-10-27-craig-oley"];
const CONSENT_AT = "2026-10-27T23:59:59.999Z";

function figures(settled: number, correct: number, extra: Partial<JudgeSettledFigures> = {}): JudgeSettledFigures {
  return { outcomeSource: "pull-request-terminal", settled, correct, accuracy: settled === 0 ? null : correct / settled, wilson95: null,
    balancedAccuracy: null, byClass: { progress: { settled, correct } }, abstained: 0, settledUsdPerCorrect: null,
    primary: { settled, correct: 0, accuracy: 0 }, paired: { answers: settled, onlyModelRight: correct, onlyPrimaryRight: 0 },
    settledUsd: null, thin: true, ...extra };
}

function cell(role: string, model: string, period: string, settled: JudgeSettledFigures | undefined, extra: Partial<JudgeTrialCell> = {}): JudgeTrialCell {
  return { source: "core", period, basis: "live", corpusDigest: null, role, model, modelSurface: "decisions", decisions: 1, refused: 0,
    answers: 1, distributions: 0, singles: 1, abstained: 0, rejected: 0, abstentionRate: 0, rejectionRate: 0,
    agreement: { compared: 0, agreed: 0, rate: null }, outcomes: { scored: 0, unknown: 0, notDeclared: 0 }, brier: null, logLoss: null,
    latencyMs: { observed: 0, median: null, p90: null }, settledUsd: { observed: 0, median: null }, newestAt: `${period}T12:00:00.000Z`,
    questions: [], ...(settled ? { settled } : {}), ...extra };
}

const triageGroup = (candidate: string, question: string, right: number, wrong: number, brier: number | null = 0.05): ReviewTriageScoreGroup =>
  ({ candidate, question, right, wrong, abstained: 0, rejected: 0, unreadable: 0, brier, logLoss: null });

/** A week of fix-progress cells: a decision model on two weeks, the primary, and a thin model. */
function cells(): JudgeTrialCell[] {
  return [
    cell("fix-progress", "Decision-1", "2026-11-23", figures(8, 6, { byClass: { progress: { settled: 6, correct: 6 }, stop: { settled: 2, correct: 0 } },
      paired: { answers: 8, onlyModelRight: 3, onlyPrimaryRight: 1 }, abstained: 1, settledUsd: 0.008 }),
      { agreement: { compared: 8, agreed: 5, rate: 5 / 8 } }),
    cell("fix-progress", "Decision-1", "2026-11-30", figures(4, 2, { byClass: { progress: { settled: 2, correct: 2 }, stop: { settled: 2, correct: 0 } },
      paired: { answers: 4, onlyModelRight: 1, onlyPrimaryRight: 1 }, settledUsd: 0.004 }),
      { newestAt: "2026-12-02T09:30:00.000Z", agreement: { compared: 4, agreed: 1, rate: 1 / 4 } }),
    cell("fix-progress", "primary-judge", "2026-11-30", figures(12, 7, { byClass: { progress: { settled: 8, correct: 6 }, stop: { settled: 4, correct: 1 } },
      paired: { answers: 12, onlyModelRight: 0, onlyPrimaryRight: 0 } }), { side: "primary", modelSurface: "text" }),
    cell("fix-progress", "thin-model", "2026-11-30", figures(9, 9)),
    // A replay cell, a role the site does not publish and an unsettled role never contribute.
    cell("fix-progress", "Decision-1", "2026-11-30", figures(50, 50), { basis: "replay", corpusDigest: "d" }),
    cell("risk-judge", "Decision-1", "2026-11-30", figures(50, 50)),
    cell("refresh-value", "Decision-1", "2026-11-30", undefined),
  ];
}

const TRIAGE = [triageGroup("Decision-1", "docs_only", 30, 2), triageGroup("Decision-1", "size_band", 4, 1),
  triageGroup("Decision-1", "not_a_site_question", 40, 0), triageGroup("Decision-1", "test_only", 20, 0, null)];
const REQUESTS = [{ modelId: "Decision-1", settledUsd: 0.001, ts: "2026-11-25T08:00:00.000Z" }, { modelId: "Decision-1", settledUsd: 0.002, ts: "2026-12-01T10:00:00.000Z" },
  { modelId: "no-triage-row", settledUsd: 1, ts: "2026-12-03T14:00:00.000Z" }];

const derived = (input: Parameters<typeof deriveDecisionModelsInput>[0]) => {
  const result = deriveDecisionModelsInput(input);
  assert.equal(result.state, "derived", JSON.stringify(result));
  return (result as Extract<DecisionModelsDerivation, { state: "derived" }>);
};

/** The site's derive contract (remudero-site scripts/derive-decision-models.mjs, PORTAL-T71). */
const DERIVE_STUB = `import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const [inputPath, consentAt, out] = process.argv.slice(2);
if (!inputPath || !consentAt || !out) throw new Error("usage");
const text = readFileSync(inputPath, "utf8");
const input = JSON.parse(text);
const wilson = (k, n, z = 1.96) => { const p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d,
  h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d; return [Math.round(Math.max(0, c - h) * 1000) / 1000, Math.round(Math.min(1, c + h) * 1000) / 1000]; };
const judges = input.judges.filter((row) => row.settled >= 10).map(({ costUsd, ...row }) => { const [ciLow, ciHigh] = wilson(row.correct, row.settled);
  return { ...row, ciLow, ciHigh, usdPerCorrect: costUsd === null || row.correct === 0 ? null : costUsd / row.correct }; });
writeFileSync(out, JSON.stringify({ schema: "decision-models-v1", asOf: input.asOf, windowStart: input.windowStart,
  sourceSha256: createHash("sha256").update(text).digest("hex"), derivation: "stub", consent: { by: "owner", at: consentAt },
  judges, triage: input.triage.filter((row) => row.right + row.wrong >= 10), triageCost: input.triageCost }, null, 2) + "\\n");
`;

const stageStub = (mode: "staged" | "unchanged") => `import { readFileSync, writeFileSync } from "node:fs";
const [flag, candidatePath, summaryPath] = process.argv.slice(2);
if (flag !== "--daily-stage") process.exit(2);
const note = JSON.parse(readFileSync(candidatePath, "utf8"));
if (${JSON.stringify(mode)} === "unchanged") { console.log(JSON.stringify({ outcome: "unchanged", releaseId: note.releaseId })); process.exit(3); }
writeFileSync("data/model-field-note.json", JSON.stringify(note, null, 2));
writeFileSync(summaryPath, "## Daily field note candidate: " + note.releaseId + "\\n");
console.log(JSON.stringify({ outcome: "staged", releaseId: note.releaseId }));
`;

function siteFixture(t: TestContext, mode: "staged" | "unchanged", committed?: string) {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "w1-t15907-site" });
  mkdirSync(join(repo.dir, "data"), { recursive: true });
  mkdirSync(join(repo.dir, "scripts"));
  writeFileSync(join(repo.dir, "data", "model-field-note.json"), "null\n");
  writeFileSync(join(repo.dir, "data", "model-field-note-history.json"), JSON.stringify({ releases: [] }));
  writeFileSync(join(repo.dir, SITE_DECISION_MODELS_FILE), committed ?? "{}\n");
  writeFileSync(join(repo.dir, "scripts", "import-model-field-note.mjs"), stageStub(mode));
  writeFileSync(join(repo.dir, SITE_DECISION_MODELS_SCRIPT), DERIVE_STUB);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "site main");
  return { url: pathToFileURL(repo.dir).href, dir: repo.dir };
}

function siteRest() {
  const state = { trees: [] as { tree: { path: string; content: string }[] }[], prs: [] as { number: number; body: string }[] };
  const fetch: GhApiFetcher = (args) => {
    const method = args[1] === "--method" ? args[2]! : "GET";
    const path = method === "GET" ? args[1]! : args[3]!;
    const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    const input = args.includes("--input") ? JSON.parse(readFileSync(args[args.indexOf("--input") + 1]!, "utf8")) : undefined;
    if (method === "POST" && path.endsWith("/git/trees")) { state.trees.push(input); return { sha: `tree-${state.trees.length}` }; }
    if (method === "POST" && path.endsWith("/git/commits")) return { sha: "commit-1" };
    if (method === "PATCH" && path.endsWith(`/git/refs/heads/${SITE_CONSENTED_DATA_BRANCH}`)) throw new Error("gh: Reference does not exist (HTTP 422)");
    if (method === "POST" && path.endsWith("/git/refs")) return {};
    if (method === "GET" && path.includes("/pulls?head=")) return [];
    if (method === "POST" && path.endsWith("/pulls")) {
      const pr = { number: 500 + state.prs.length, html_url: `https://github.com/craigoley/remudero-site/pull/${500 + state.prs.length}`, body: field("body")! };
      state.prs.push(pr);
      return pr;
    }
    throw new Error(`unexpected GitHub call: ${args.join(" ")}`);
  };
  return { fetch, state };
}

const NOTE = { releaseId: "fn-2026-12-02-2026-12-03-abc", asOf: "2026-12-03T12:00:00.000Z" } as unknown as ModelFieldNoteBody;

async function importPass(t: TestContext, derivation: DecisionModelsDerivation, mode: "staged" | "unchanged" = "staged", committed?: string) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t15907-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const site = siteFixture(t, mode, committed);
  const rest = siteRest();
  const outcome = await syncFieldNoteSiteImport({ workRoot: join(root, "work"), nowIso: NOW,
    exportCandidate: () => ({ state: "candidate", note: NOTE }), decisionModels: { derivation, receipts: RECEIPTS } },
  { siteUrl: site.url, fetch: rest.fetch, writeProof: async () => ({ ok: true }) });
  const pushed = new Map((rest.state.trees.at(-1)?.tree ?? []).map((entry) => [entry.path, entry.content]));
  return { outcome, pushed, rest };
}

test("W1-T15907 criterion 1: the derivation writes decision-models-v1 with per role and model settled figures and per-question triage right and wrong", async (t) => {
  const { input, withheldRows } = derived({ asOf: NOW, cells: cells(), triage: TRIAGE, triageRequests: REQUESTS });
  // The decision model's two weeks pool; balanced accuracy comes from the pooled classes: progress 8/8, stop 0/4.
  assert.deepEqual(input.judges, [
    { role: "fix-progress", modelId: "primary-judge", surface: "text", primary: true, settled: 12, correct: 7, abstained: 0,
      pairedWithPrimary: 0, onlyModelRight: 0, onlyPrimaryRight: 0, compared: 0, agreed: 0, costUsd: null, balancedAccuracy: (6 / 8 + 1 / 4) / 2 },
    { role: "fix-progress", modelId: "Decision-1", surface: "decisions", primary: false, settled: 12, correct: 8, abstained: 1,
      pairedWithPrimary: 12, onlyModelRight: 4, onlyPrimaryRight: 2, compared: 12, agreed: 6, costUsd: 0.012, balancedAccuracy: 0.5 },
  ]);
  // Agreement is about the choice: 6 of 12 chose the primary's option, which the correctness tallies cannot recover.
  assert.equal(input.asOf, "2026-12-02T09:30:00.000Z", "as of the newest settled judgment, so a quiet day derives the same file");
  assert.equal(input.windowStart, "2026-11-23T00:00:00.000Z");
  assert.deepEqual(input.triage, [{ question: "docs_only", modelId: "Decision-1", right: 30, wrong: 2, brier: 0.05 }]);
  assert.deepEqual(input.triageCost, [{ modelId: "Decision-1", requests: 2, costUsd: 0.003 }]);
  assert.equal(withheldRows, 4, "the thin model, a thin triage question, an off-schema one and an unscored one");

  // The site import runs the site's script: the PR carries decision-models-v1 with intervals and the owner's consent.
  const { outcome, pushed, rest } = await importPass(t, { state: "derived", input, withheldRows });
  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  const artifact = JSON.parse(pushed.get(SITE_DECISION_MODELS_FILE)!);
  assert.deepEqual([artifact.schema, artifact.asOf, artifact.windowStart, artifact.consent], ["decision-models-v1", input.asOf, input.windowStart,
    { by: "owner", at: CONSENT_AT }]);
  const row = artifact.judges.find((entry: { modelId: string }) => entry.modelId === "Decision-1");
  assert.deepEqual([row.settled, row.correct, row.ciLow, row.ciHigh, row.balancedAccuracy, row.abstained, row.usdPerCorrect],
    [12, 8, 0.391, 0.862, 0.5, 1, 0.0015]);
  assert.deepEqual([row.compared, row.agreed], [12, 6], "the agreement counts reach the site's script");
  assert.deepEqual(artifact.triage, [{ question: "docs_only", modelId: "Decision-1", right: 30, wrong: 2, brier: 0.05 }]);
  assert.ok("decisionModels" in outcome && outcome.decisionModels?.state === "written");
  assert.match(rest.state.prs[0]!.body, /Decision models: data\/decision-models\.json derived by scripts\/derive-decision-models\.mjs \(consent at 2026-10-27T23:59:59\.999Z; 4 row\(s\) withheld/);
  // Triage requests come from the answered review-triage decision.answered rows only.
  assert.deepEqual(decisionModelsTriageRequests([
    { step: "decision.answered", role: "code-review-triage", outcome: "answered", candidate: "Decision-1", settled_usd: 0.002 },
    { step: "decision.answered", role: "code-review-triage", outcome: "answered", candidate: "Decision-1" },
    { step: "decision.answered", role: "code-review-triage", outcome: "refused", candidate: "Decision-1", settled_usd: 0 },
    { step: "decision.answered", role: "risk", outcome: "answered", candidate: "Decision-1", settled_usd: 1 },
    { step: "verdict", role: "code-review-triage", outcome: "answered", candidate: "Decision-1" },
  ], "code-review-triage"), [{ modelId: "Decision-1", settledUsd: 0.002, ts: null }, { modelId: "Decision-1", settledUsd: 0, ts: null }]);
  assert.deepEqual(decisionModelsTriageRequests([{ step: "decision.answered", ts: "2026-12-01T10:00:00.000Z", role: "code-review-triage",
    outcome: "answered", candidate: "Decision-1", settled_usd: 0.002 }], "code-review-triage"), [{ modelId: "Decision-1", settledUsd: 0.002, ts: "2026-12-01T10:00:00.000Z" }]);
});

test("W1-T15907 criterion 2: invariant:aggregates-only — no key, head, pull request, task id, digest or prompt enters the artifact, and thin rows are withheld", () => {
  const { input } = derived({ asOf: NOW, cells: cells(), triage: TRIAGE, triageRequests: REQUESTS });
  const text = JSON.stringify(input);
  for (const leak of ["PR", "@", "W1-T", "inputDigest", "decisionKey", "head", "prompt", "thin-model"]) assert.ok(!text.includes(leak), leak);
  assert.equal(DECISION_MODELS_MIN_SETTLED, 10);
  assert.ok(input.judges.every((row) => row.settled >= DECISION_MODELS_MIN_SETTLED));
  assert.ok(input.triage.every((row) => row.right + row.wrong >= DECISION_MODELS_MIN_SETTLED));
  // A model name the site's id shape refuses is published under its safe id: its safe characters and a digest.
  const odd = derived({ asOf: NOW, cells: [cell("fix-progress", "bad id/with@key", "2026-11-30", figures(40, 20))], triage: [], triageRequests: [] });
  assert.match(odd.input.judges[0]!.modelId, /^bad-id-with-key-[0-9a-f]{8}$/);
  assert.ok(!JSON.stringify(odd.input).includes("@"));
  // Nothing settled: withheld, and the site import writes nothing and says why.
  assert.deepEqual(deriveDecisionModelsInput({ asOf: NOW, cells: [], triage: [], triageRequests: [] }),
    { state: "withheld", reason: "no-row-reaches-the-settled-minimum" });
  // A triage-only artifact is as of its newest published model's request and starts on its oldest one's day, never the
  // pass's clock; with no request time at all it is withheld rather than dated by the clock.
  const triageOnly = derived({ asOf: NOW, cells: [], triage: TRIAGE, triageRequests: REQUESTS });
  assert.deepEqual([triageOnly.input.asOf, triageOnly.input.windowStart, triageOnly.input.judges],
    ["2026-12-01T10:00:00.000Z", "2026-11-25T00:00:00.000Z", []]);
  assert.deepEqual(deriveDecisionModelsInput({ asOf: NOW, cells: [], triage: TRIAGE, triageRequests: [] }), { state: "withheld", reason: "no-evidence-time" });
});

test("W1-T15907 criterion 2: only sources with a live aggregate consent contribute, and their receipts authorise the artifact", async () => {
  const snapshotCells = [cell("fix-progress", "Decision-1", "2026-11-30", figures(20, 10)),
    cell("fix-progress", "Decision-1", "2026-11-30", figures(30, 30), { source: "console" })];
  const snapshot = { asOf: NOW, families: { judges: Object.fromEntries(snapshotCells.map((entry, i) => [`k${i}`, { inputHash: "h", cells: entry }])) } } as never;
  const consent: FieldTrialsConsent = { version: "field-trials-consent-v1", repos: [
    { repo: "craigoley/remudero", rights: "aggregate-opt-in", receipt: "owner-2026-10-27-core" },
    { repo: "craigoley/remudero-console", rights: "aggregate-opt-in", receipt: "owner-2026-10-27-console", revoked: true }] };
  const read: string[] = [];
  const source = await decisionModelsSource({ snapshot, consent, sources: [{ label: "core", repo: "craigoley/remudero", dir: "/core" },
    { label: "console", repo: "craigoley/remudero-console", dir: "/console" }, { label: "site", repo: "craigoley/remudero-site", dir: undefined }],
  readTriageLines: async (dir) => { read.push(dir); return [{ step: "decision.answered", role: "code-review-triage", outcome: "answered", candidate: "Decision-1", settled_usd: 0.5 }]; } });
  assert.deepEqual(source.receipts, ["owner-2026-10-27-core"]);
  assert.deepEqual(read, ["/core"], "a revoked or absent grant reads nothing");
  assert.equal(source.derivation.state, "derived");
  assert.deepEqual((source.derivation as Extract<DecisionModelsDerivation, { state: "derived" }>).input.judges.map((row) => row.settled), [20]);
  const none = await decisionModelsSource({ snapshot, consent: { ...consent, repos: [] }, sources: [{ label: "core", repo: "craigoley/remudero", dir: undefined }] });
  assert.deepEqual([none.receipts, none.derivation.state], [[], "withheld"]);
});

test("W1-T15907 criterion 3: a model newly listed under decision_models appears in the next artifact with no hand step, once it has answered", () => {
  const before = derived({ asOf: NOW, cells: cells(), triage: [], triageRequests: [] }).input.judges.map((row) => row.modelId);
  assert.ok(!before.includes("Brand-New-Decision-2"));
  // The new deployment answered as a shadow: its live cell is in the judge family, and no list names it anywhere.
  const after = derived({ asOf: NOW, cells: [...cells(), cell("fix-progress", "Brand-New-Decision-2", "2026-11-30", figures(15, 12))],
    triage: [triageGroup("Brand-New-Decision-2", "needs_human", 11, 3)], triageRequests: [{ modelId: "Brand-New-Decision-2", settledUsd: 0.01 }] }).input;
  assert.ok(after.judges.some((row) => row.modelId === "Brand-New-Decision-2" && row.settled === 15));
  assert.deepEqual(after.triage.map((row) => row.modelId), ["Brand-New-Decision-2"]);
  assert.deepEqual(after.triageCost, [{ modelId: "Brand-New-Decision-2", requests: 1, costUsd: 0.01 }]);
  // A provider-qualified alias that decision_models accepts (`provider/deployment`) needs no rename either: it is published
  // under a stable safe id, and two names that sanitize alike never share one.
  const aliased = derived({ asOf: NOW, cells: [...cells(), cell("fix-progress", "systemone/eastus3", "2026-11-30", figures(10, 8)),
    cell("fix-progress", "systemone-eastus3", "2026-11-30", figures(10, 7))],
  triage: [triageGroup("systemone/eastus3", "needs_human", 10, 2)], triageRequests: [{ modelId: "systemone/eastus3", settledUsd: 0.02, ts: "2026-12-01T00:00:00.000Z" }] }).input;
  const aliasId = aliased.judges.find((row) => row.settled === 10 && row.correct === 8)!.modelId;
  assert.match(aliasId, /^systemone-eastus3-[0-9a-f]{8}$/);
  assert.ok(aliased.judges.some((row) => row.modelId === "systemone-eastus3" && row.correct === 7), "the native name keeps its own id");
  assert.deepEqual([aliased.triage.map((row) => row.modelId), aliased.triageCost.map((row) => row.modelId)], [[aliasId], [aliasId]]);
  assert.equal(derived({ asOf: "2027-01-01T00:00:00.000Z", cells: [cell("fix-progress", "systemone/eastus3", "2026-11-30", figures(10, 8))],
    triage: [], triageRequests: [] }).input.judges[0]!.modelId, aliasId, "the same name always maps to the same id");
});

test("W1-T16113 criterion 2: a cell with no recorded served model keeps its alias", async (t) => {
  const headSha = "a".repeat(40);
  const ledgerRows = Array.from({ length: 12 }, (_, index) => {
    let judge: ReturnType<typeof projectJudgeTrialRow>;
    recordJudgePrimaryAnswer((step, fields) => { judge = projectJudgeTrialRow({ step, ...fields }); },
      { role: "fix-progress", key: `PR1@${headSha}`, model: "haiku", provider: undefined,
        answer: "continue", costUsd: undefined, headSha });
    assert.ok(judge);
    return { fingerprint: String(index), ts: "2026-12-01T09:00:00.000Z", runId: null, judge };
  });
  const evidence = judgeSettlementEvidence(NOW, [{ number: 1, state: "closed", mergedAt: "2026-12-02T09:00:00.000Z",
    closedAt: null, mergeCommitSha: null }], []);
  const { rows } = judgeTrialRows("core", ledgerRows, evidence);
  const derivation = derived({ asOf: NOW, cells: judgeTrialCells(rows, () => "2026-11-30"), triage: [], triageRequests: [] });
  const { pushed } = await importPass(t, derivation);
  const artifact = JSON.parse(pushed.get(SITE_DECISION_MODELS_FILE)!);
  assert.deepEqual(artifact.judges.map(({ modelId, primary, settled }: { modelId: string; primary: boolean; settled: number }) =>
    [modelId, primary, settled]), [["haiku", true, 12]]);
});

test("W1-T15907 criterion 4: the site import stages data/decision-models.json beside the field note in one PR, and an unchanged artifact opens nothing", async (t) => {
  const derivation = deriveDecisionModelsInput({ asOf: NOW, cells: cells(), triage: TRIAGE, triageRequests: REQUESTS });
  const staged = await importPass(t, derivation);
  assert.equal(staged.outcome.state, "staged");
  assert.deepEqual([...staged.pushed.keys()].sort(), [SITE_DECISION_MODELS_FILE, "data/model-field-note.json"].sort(), "one PR carries both files");
  assert.equal(staged.rest.state.prs.length, 1);
  // The next pass, a day later over the same evidence, derives the same bytes: no date comes from the clock.
  const nextDay = deriveDecisionModelsInput({ asOf: "2026-12-04T15:00:00.000Z", cells: cells(), triage: TRIAGE, triageRequests: REQUESTS });
  assert.equal(JSON.stringify(nextDay), JSON.stringify(derivation), "two refreshes of the same evidence derive identical input");
  // The field note is unchanged and the site already holds the same artifact. No PR, nothing written.
  const same = await importPass(t, nextDay, "unchanged", staged.pushed.get(SITE_DECISION_MODELS_FILE));
  assert.equal(same.outcome.state, "unchanged", JSON.stringify(same.outcome));
  assert.equal(same.rest.state.prs.length, 0);
  // A changed artifact with an unchanged note still ships, alone.
  const changed = await importPass(t, derivation, "unchanged", "{}\n");
  assert.equal(changed.outcome.state, "staged");
  assert.deepEqual([...changed.pushed.keys()], [SITE_DECISION_MODELS_FILE]);
  // A withheld derivation or no consent writes nothing and names why.
  const withheld = await importPass(t, { state: "withheld", reason: "no-row-reaches-the-settled-minimum" }, "unchanged");
  assert.deepEqual([withheld.outcome.state, "decisionModels" in withheld.outcome ? withheld.outcome.decisionModels : null],
    ["unchanged", { state: "not-written", reason: "no-row-reaches-the-settled-minimum" }]);
});
