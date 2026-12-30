/**
 * W1-T17697 — a model whose vendor has not released its results never reaches a public results file.
 *
 * ORIGINAL OBSERVATION for W1-T17697, 2026-12-21 at main 32d0c208d (historical baseline, not current proof):
 * every public Field Trials file adds a new model by itself once it has enough
 * rows, and no file had a way to leave one out. A model used under a vendor's preview terms would have been published.
 * Later, 2a48e221b3 added only a digest to withheld-models.ts; it did not change this test or the filtering behavior.
 * W1-T19954 provenance clarification: that digest-only update is distinct from the original observation above.
 *
 * INVARIANT withheld-results-stay-private: each derivation drops a withheld model's rows, and an update whose finished
 * files or PR text still name one is refused whole. The model here is invented; the real list holds only digests.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { deriveCrossLabReviewInput } from "#src/lib/field-trials-cross-lab-review.js";
import { deriveDecisionModelsInput } from "#src/lib/field-trials-decision-models.js";
import { buildModelFieldNoteCandidate, type ModelFieldNoteBody, type ModelFieldNoteInput } from "#src/lib/field-trials-field-note.js";
import type { JudgeTrialCell } from "#src/lib/field-trials-judges.js";
import { SITE_STAGE_SCRIPT, SITE_VERIFIED_OUTCOME_FILE, SITE_VERIFIED_OUTCOME_SCRIPT, syncFieldNoteSiteImport } from "#src/lib/field-trials-site-import.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { namesWithheldModel, WITHHELD_MODEL_DIGESTS, withheldModelDigest } from "#src/lib/withheld-models.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = "2026-12-22T06:00:00.000Z";
const SECRET = "Acme-Coder-7-Mini";
const OPEN = "claude-opus-5-6";
const DIGESTS = [withheldModelDigest("acme-coder-7")];
const withheld = (text: string) => namesWithheldModel(text, DIGESTS);

test("W1-T17697 criterion 1: a withheld name matches every variant of itself and no other model", () => {
  for (const name of ["acme-coder-7", SECRET, "azure/acme-coder-7-mini-2026-11-24", "ACME_CODER_7", "acmecoder7", "Acme Coder 7 (preview)",
    `{"rows":[{"modelId":"${SECRET}"}]}`]) assert.equal(withheld(name), true, name);
  for (const name of [OPEN, "acme-coder-6", "acme-coder-71", "acme-coder", "gpt-6.2-sol", "", "---"]) assert.equal(withheld(name), false, name);
  assert.throws(() => withheldModelDigest("--"), /1 to 8/);
  assert.throws(() => withheldModelDigest("a1b2c3d4e5"), /1 to 8/, "a name longer than the compared window could never match");
});

test("W1-T17697 criterion 6: the committed list holds digests only and withholds no model already published", () => {
  assert.ok(WITHHELD_MODEL_DIGESTS.length > 0);
  for (const digest of WITHHELD_MODEL_DIGESTS) assert.match(digest, /^[a-f0-9]{64}$/, "the public list holds digests, never a name");
  assert.equal(namesWithheldModel(OPEN), false, "the default list withholds no model already published");
});

test("W1-T17697 criterion 2: the decision models, cross-lab and field note derivations drop a withheld model", () => {
  const cell = (model: string) => ({ source: "core", period: "2026-12-14", basis: "live", role: "fix-progress", model, modelSurface: "text",
    side: "shadow", newestAt: "2026-12-15T12:00:00.000Z", agreement: { compared: 0, agreed: 0, rate: null },
    settled: { settled: 20, correct: 15, abstained: 0, settledUsd: 1, byClass: { progress: { settled: 20, correct: 15 } },
      paired: { answers: 0, onlyModelRight: 0, onlyPrimaryRight: 0 } } }) as unknown as JudgeTrialCell;
  const triage = (candidate: string) => ({ candidate, question: "docs_only", right: 30, wrong: 2, abstained: 0, rejected: 0, unreadable: 0,
    brier: 0.05, logLoss: null });
  const decision = deriveDecisionModelsInput({ asOf: NOW, cells: [cell(SECRET), cell(OPEN)], triage: [triage(SECRET), triage(OPEN)],
    triageRequests: [SECRET, OPEN].map((modelId) => ({ modelId, settledUsd: 0.1, ts: "2026-12-16T00:00:00.000Z" })), withheld });
  assert.equal(decision.state, "derived");
  assert.equal(withheld(JSON.stringify(decision)), false);
  assert.match(JSON.stringify(decision), new RegExp(`"judges":\\[\\{[^\\]]*${OPEN}[^\\]]*\\],"triage":\\[\\{[^\\]]*${OPEN}`));

  const reviews = (from: number, provenance: Record<string, unknown>) => Array.from({ length: 12 }, (_, i) => {
    const pr_url = `https://github.com/craigoley/remudero/pull/${from + i}`, head_sha = String(from + i).padStart(40, "a");
    const run_id = `review-PR${from + i}-1`;
    return [{ step: "review.cross_lab_reviewer", ts: "2026-12-10T00:00:00.000Z", run_id, pr_url, head_sha, author_labs: ["openai"],
      exclude_providers: ["codex"], reason: "openai wrote this pull request" },
    { step: "review.posted", ts: "2026-12-10T00:10:00.000Z", run_id, pr_url, head_sha, state: "success", evaluator_provenance: provenance }];
  }).flat();
  // The second set was routed to the withheld model and served under an alias that does not name it.
  const lines = [...reviews(100, { provider: "cash", servedModel: SECRET }), ...reviews(200, { provider: "cash", routedModel: SECRET, servedModel: "preview-alias" }),
    ...reviews(300, { provider: "claude", servedModel: OPEN })];
  const cross = deriveCrossLabReviewInput(lines, withheld);
  assert.equal(cross.state, "derived");
  assert.deepEqual(cross.state === "derived" && cross.input.rows.map((row) => [row.reviewerModel, row.firstReviews]), [[OPEN, 12]]);

  const counts = { assigned: 40, servedKnown: 40, callOutcomeKnown: 40, verifiedOutcomes: 0, verifiedSuccesses: 0 };
  const note = buildModelFieldNoteCandidate({ snapshot: { state: "ready", asOf: NOW, privateKeys: [],
    provenance: { sources: [{ label: "core", repo: "craigoley/remudero" }] },
    families: { adoption: { "core|w|2026-12-20|implement": { inputHash: "h", cells: { bySelected: { [SECRET]: counts, [OPEN]: counts } } } } } },
  consent: { version: "field-trials-consent-v1", repos: [{ repo: "craigoley/remudero", rights: "aggregate-opt-in", receipt: "owner-2026-10-27-x" }] },
  registry: { revision: "r", entries: [{ repository: "remudero", state: "active", scope: "aggregate-public" }] },
  windows: { version: "field-trials-field-note-windows-v1", windows: [] }, salt: "s", nowIso: NOW, withheldModel: withheld } as unknown as ModelFieldNoteInput);
  assert.equal(note.state, "candidate", JSON.stringify(note));
  assert.deepEqual(note.state === "candidate" && note.candidate.note.rows.map((row) => row.modelId), [OPEN]);
  assert.equal(withheld(JSON.stringify(note)), false);
});

/** A site whose stage script writes `staged`, and whose verified-outcome script publishes every cohort it is given. */
async function importStaging(t: TestContext, staged: string, summary: string) {
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "withheld-site" });
  for (const dir of ["data", "scripts"]) mkdirSync(join(repo.dir, dir));
  writeFileSync(join(repo.dir, "data/model-field-note-history.json"), '{"releases":[]}\n');
  writeFileSync(join(repo.dir, SITE_STAGE_SCRIPT), `import { writeFileSync } from "node:fs";
if (process.argv[2] !== "--daily-stage") process.exit(2);
writeFileSync("data/model-field-note.json", ${JSON.stringify(staged)});
writeFileSync(process.argv[4], ${JSON.stringify(summary)});
console.log(JSON.stringify({ outcome: "staged" }));
`);
  writeFileSync(join(repo.dir, SITE_VERIFIED_OUTCOME_SCRIPT), `import { readFileSync, writeFileSync } from "node:fs";
const index = JSON.parse(readFileSync(process.argv[2], "utf8"));
writeFileSync(process.argv[4], JSON.stringify({ asOf: index.lastGood.asOf, rows: index.lastGood.cohorts.map((c) => c.dimensions.model) }));
`);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "site main");
  const cohortIndexPath = join(repo.dir, "..", `${repo.dir.split("/").at(-1)}-index.json`);
  writeFileSync(cohortIndexPath, JSON.stringify({ lastGood: { asOf: NOW, cohorts: [SECRET, OPEN, null].map((model) => ({ dimensions: { model } })) } }));
  const writes: string[] = [];
  const trees: { tree: { path: string; content: string }[] }[] = [];
  const fetch: GhApiFetcher = (args) => {
    const path = args.find((arg) => arg.startsWith("repos/"))!;
    if (path.includes("/pulls?")) return [];
    writes.push(path);
    if (path.endsWith("/git/trees")) trees.push(JSON.parse(readFileSync(args[args.indexOf("--input") + 1]!, "utf8")));
    return path.endsWith("/pulls") ? { number: 1, html_url: "https://github.com/craigoley/remudero-site/pull/1" } : { sha: "s" };
  };
  const outcome = await syncFieldNoteSiteImport({ workRoot: join(repo.dir, "work"), nowIso: NOW,
    verifiedOutcome: { cohortIndexPath, receipts: ["owner-2026-10-27-x"] },
    exportCandidate: () => ({ state: "candidate", note: { releaseId: "fn-x", asOf: NOW } as ModelFieldNoteBody }) },
  { siteUrl: pathToFileURL(repo.dir).href, fetch, withheld, writeProof: async () => ({ ok: true }) });
  return { outcome, writes, trees };
}

test("W1-T17697 criterion 3: the verified outcome is derived from an index without the withheld model's cohorts", async (t) => {
  const { outcome, trees } = await importStaging(t, '{"new":true}\n', "## Daily field note\n");
  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  const file = trees[0]!.tree.find((entry) => entry.path === SITE_VERIFIED_OUTCOME_FILE)!;
  assert.deepEqual(JSON.parse(file.content).rows, [OPEN, null]);
});

test("W1-T17697 criterion 4: a finished file or PR text that names a withheld model refuses the whole daily update", async (t) => {
  for (const [staged, summary, where] of [[`{"modelId":"${SECRET}"}\n`, "## Daily field note\n", "data/model-field-note.json"],
    ['{"new":true}\n', `## Daily field note\n\n- ${SECRET}: 4 rows\n`, "the PR text"]] as const) {
    const { outcome, writes } = await importStaging(t, staged, summary);
    assert.deepEqual(outcome, { state: "refused", by: "withheld-models", releaseId: "fn-x",
      reason: `names a model whose results may not be published yet: ${where}` });
    assert.deepEqual(writes, [], "nothing leaves the host");
  }
});
