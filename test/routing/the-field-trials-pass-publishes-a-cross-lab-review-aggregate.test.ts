/**
 * W1-T16225 — the daily field-trials pass publishes the Cross-lab review aggregate.
 *
 * The consenting ledgers' review rows (`review.posted`, `review.reviewer`, `review.cross_lab_reviewer`) are pooled into
 * the input of the site's own derivation (remudero-site scripts/derive-cross-lab-review.mjs, PORTAL-T73), and the site
 * import runs that script in its fresh site checkout, so data/cross-lab-review.json rides in the one owner-merged
 * field-trials PR.
 *
 * The site here is a real local git repository. Its stage stub honours the stage contract (exit 0 staged / 3 unchanged),
 * and its derive stub keeps the site script's contract: argv `<input> <consent-at> <out>`, schema cross-lab-review-v1,
 * rows under 10 first reviews withheld, a 95% Wilson interval. GitHub is an in-memory REST fake.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  CROSS_LAB_PREFERENCE_LIVE_AT, CROSS_LAB_REVIEW_MIN_FIRST_REVIEWS, deriveCrossLabReviewInput, readCrossLabReviewLines,
  type CrossLabReviewDerivation,
} from "#src/lib/field-trials-cross-lab-review.js";
import { crossLabReviewSource, type FieldTrialsConsent } from "#src/lib/field-trials-flow.js";
import type { ModelFieldNoteBody } from "#src/lib/field-trials-field-note.js";
import { aggregateAcceptance, SITE_CROSS_LAB_REVIEW_FILE, SITE_CROSS_LAB_REVIEW_SCRIPT, SITE_IMPORT_BRANCH, syncFieldNoteSiteImport, type SiteImportInput } from "#src/lib/field-trials-site-import.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const NOW = "2026-12-06T22:00:00.000Z";
const RECEIPTS = ["owner-2026-10-27-craig-oley"];
const CONSENT_AT = "2026-10-27T23:59:59.999Z";
const SOL = "gpt-6.2-sol";
const SONNET = "claude-sonnet-5-5";

type Row = Record<string, unknown>;
const pr = (n: number) => `https://github.com/craigoley/remudero/pull/${n}`;
const head = (n: number) => n.toString(16).padStart(40, "a");
const at = (minute: number) => new Date(Date.parse("2026-12-04T00:00:00.000Z") + minute * 60_000).toISOString();

function posted(n: number, ts: string, state: string, provider: string, model: string, extra: Row = {}): Row {
  return { step: "review.posted", ts, run_id: `review-PR${n}-1`, task_id: "W1-T1", pr_url: pr(n), head_sha: head(n), state,
    evaluator_provenance: { provider, requestedModel: "alias", servedModel: model, effort: "high", sessionId: `s-${n}-${ts}` }, ...extra };
}
function reviewer(n: number, ts: string, provider: string, cost: { total?: number; notional?: number }, extra: Row = {}): Row {
  return { step: "review.reviewer", ts, run_id: `review-PR${n}-1`, pr_url: pr(n), session_id: `s-${n}-${ts}`, provider, total_cost_usd: cost.total ?? 0,
    ...(cost.notional === undefined ? {} : { notional_cost_usd: cost.notional }), ...extra };
}
function preference(n: number, ts: string, labs: string[], exclude: string[], reason: string, run = `review-PR${n}-1`): Row {
  return { step: "review.cross_lab_reviewer", ts, run_id: run, pr_url: pr(n), head_sha: head(n), author_labs: labs, sources: ["co-author"],
    exclude_providers: exclude, reviewer_exclude_providers: exclude, reason };
}

/** A week of reviews: 12 Claude-written PRs, 11 steered to Sol (9 pass) and 1 that fell back to Sonnet; 3 Codex-written
 *  PRs reviewed by Sonnet (thin); a PR first reviewed before the window; a reused verdict; an unknown and a caller row. */
function ledger(): Row[] {
  const rows: Row[] = [];
  for (let n = 1; n <= 12; n += 1) {
    const ts = at(n * 10);
    rows.push(preference(n, at(n * 10 - 1), ["anthropic"], ["claude"], "anthropic wrote this pull request (co-author); prefers a reviewer that is not claude"));
    const fellBack = n === 12;
    rows.push(posted(n, ts, n <= 9 ? "success" : "failure", fellBack ? "claude" : "codex", fellBack ? SONNET : SOL));
    rows.push(reviewer(n, ts, fellBack ? "claude" : "codex", { total: 0, notional: 0.5 }, fellBack ? { exclusion_unhonoured: { reason: "no-eligible-alternative", excludedProviders: ["claude"] } } : {}));
    // A second, later review of the same PR is never its first review.
    rows.push(posted(n, at(n * 10 + 5), "success", "codex", SOL, { run_id: `review-PR${n}-2` }));
  }
  for (let n = 20; n <= 22; n += 1) {
    rows.push(preference(n, at(n * 10 - 1), ["openai"], ["codex"], "openai wrote this pull request (exact-head); prefers a reviewer that is not codex"));
    rows.push(posted(n, at(n * 10), "success", "claude", SONNET));
    rows.push(reviewer(n, at(n * 10), "claude", { total: 0.25 }));
  }
  // First reviewed before the window: its in-window review is not a first review.
  rows.push(posted(30, "2026-12-01T10:00:00.000Z", "failure", "claude", SONNET));
  rows.push(preference(30, at(300), ["anthropic"], [], "keeps the caller's exclusion (claude)"));
  rows.push(posted(30, at(301), "success", "codex", SOL));
  // A reused verdict judged nothing new; an unknown writer and a mixed one form no row.
  rows.push(posted(31, at(310), "success", "codex", SOL, { review_reused: true }));
  rows.push(preference(32, at(319), [], [], "no writer of this pull request is known"));
  rows.push(posted(32, at(320), "success", "codex", SOL));
  rows.push(preference(33, at(329), ["anthropic", "openai"], [], "writers from anthropic and openai both wrote this pull request"));
  rows.push(posted(33, at(330), "failure", "claude", SONNET));
  return rows;
}

const derived = (lines: Row[]) => {
  const result = deriveCrossLabReviewInput(lines);
  assert.equal(result.state, "derived", JSON.stringify(result));
  return result as Extract<CrossLabReviewDerivation, { state: "derived" }>;
};

/** The site's derive contract (remudero-site scripts/derive-cross-lab-review.mjs, PORTAL-T73). */
const DERIVE_STUB = `import { readFileSync, writeFileSync } from "node:fs";
const [inputPath, consentAt, out] = process.argv.slice(2);
if (!inputPath || !consentAt || !out) throw new Error("usage");
const input = JSON.parse(readFileSync(inputPath, "utf8"));
const wilson = (k, n, z = 1.96) => { const p = k / n, d = 1 + z * z / n, c = (p + z * z / (2 * n)) / d,
  h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d; return [Math.max(0, c - h), Math.min(1, c + h)]; };
const rows = input.rows.filter((row) => row.firstReviews >= 10).map(({ costUsd, ...row }) => { const [ciLow, ciHigh] = wilson(row.firstPasses, row.firstReviews);
  return { ...row, ciLow, ciHigh, usdPerFirstReview: costUsd === null || costUsd === 0 ? null : costUsd / row.firstReviews }; });
writeFileSync(out, JSON.stringify(rows.length === 0 ? { schema: "cross-lab-review-v1", unpublished: true }
  : { schema: "cross-lab-review-v1", windowStart: "2026-12-03T00:00:00.000Z", asOf: input.asOf, consent: { by: "owner", at: consentAt },
    steering: input.steering, rows }, null, 2) + "\\n");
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
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "w1-t16225-site" });
  mkdirSync(join(repo.dir, "data"), { recursive: true });
  mkdirSync(join(repo.dir, "scripts"));
  writeFileSync(join(repo.dir, "data", "model-field-note.json"), "null\n");
  writeFileSync(join(repo.dir, "data", "model-field-note-history.json"), JSON.stringify({ releases: [] }));
  writeFileSync(join(repo.dir, SITE_CROSS_LAB_REVIEW_FILE), committed ?? "{}\n");
  writeFileSync(join(repo.dir, "scripts", "import-model-field-note.mjs"), stageStub(mode));
  writeFileSync(join(repo.dir, SITE_CROSS_LAB_REVIEW_SCRIPT), DERIVE_STUB);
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
    if (method === "PATCH" && path.endsWith(`/git/refs/heads/${SITE_IMPORT_BRANCH}`)) throw new Error("gh: Reference does not exist (HTTP 422)");
    if (method === "POST" && path.endsWith("/git/refs")) return {};
    if (method === "GET" && path.includes("/pulls?head=")) return [];
    if (method === "POST" && path.endsWith("/pulls")) {
      const opened = { number: 600 + state.prs.length, html_url: `https://github.com/craigoley/remudero-site/pull/${600 + state.prs.length}`, body: field("body")! };
      state.prs.push(opened);
      return opened;
    }
    throw new Error(`unexpected GitHub call: ${args.join(" ")}`);
  };
  return { fetch, state };
}

const NOTE = { releaseId: "fn-2026-12-05-2026-12-06-abc", asOf: "2026-12-06T12:00:00.000Z" } as unknown as ModelFieldNoteBody;

async function importPass(t: TestContext, derivation: CrossLabReviewDerivation, mode: "staged" | "unchanged" = "staged", committed?: string,
  exported: ReturnType<SiteImportInput["exportCandidate"]> = { state: "candidate", note: NOTE }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16225-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const site = siteFixture(t, mode, committed);
  const rest = siteRest();
  const outcome = await syncFieldNoteSiteImport({ workRoot: join(root, "work"), nowIso: NOW,
    exportCandidate: () => exported, crossLabReview: { derivation, receipts: RECEIPTS } },
  { siteUrl: site.url, fetch: rest.fetch, writeProof: async () => ({ ok: true }) });
  const pushed = new Map((rest.state.trees.at(-1)?.tree ?? []).map((entry) => [entry.path, entry.content]));
  return { outcome, pushed, rest };
}

test("W1-T16225 criterion 1: the derivation writes the site's input with per writer lab and reviewer model first reviews, passes and dollars, and steering by reason", async (t) => {
  const { input, withheldRows } = derived(ledger());
  // The window the input reports is the instant the evidence filter starts at, as a literal.
  assert.equal(input.windowStart, "2026-12-03T18:04:46.000Z");
  assert.match(JSON.stringify(input), /"windowStart":"2026-12-03T18:04:46\.000Z"/);
  assert.equal(input.asOf, at(330), "as of the newest counted first review (PR 33), never the clock");
  // Eleven Claude-written PRs reached Sol first; nine passed. Subscription work is priced at its notional cost.
  assert.deepEqual(input.rows, [{ writerLab: "anthropic", reviewerLab: "openai", reviewerModel: SOL, firstReviews: 11, firstPasses: 9, costUsd: 5.5 }]);
  assert.equal(withheldRows, 4, "the thin fallback row, the thin Codex-written row, and the thin unknown and mixed cohorts");
  assert.deepEqual(input.cohorts, [], "a mixed or unknown cohort under the minimum is withheld like any row");
  assert.deepEqual(input.steering, { preferred: 15, crossLab: 14, sameLabFallback: 1 });
  assert.deepEqual(input.steeringByReason, { steered: 15, callerExclusion: 1, mixedWriters: 1, unknownWriter: 1, fallback: 1 });

  // The site import runs the site's script: the PR carries cross-lab-review-v1 with an interval and the owner's consent.
  const { outcome, pushed, rest } = await importPass(t, { state: "derived", input, withheldRows });
  assert.equal(outcome.state, "staged", JSON.stringify(outcome));
  const artifact = JSON.parse(pushed.get(SITE_CROSS_LAB_REVIEW_FILE)!);
  assert.deepEqual([artifact.schema, artifact.asOf, artifact.consent, artifact.steering],
    ["cross-lab-review-v1", input.asOf, { by: "owner", at: CONSENT_AT }, input.steering]);
  const row = artifact.rows[0];
  assert.deepEqual([row.firstReviews, row.firstPasses, row.usdPerFirstReview], [11, 9, 0.5]);
  assert.ok(row.ciLow < 9 / 11 && row.ciHigh > 9 / 11);
  assert.ok("crossLabReview" in outcome && outcome.crossLabReview?.state === "written");
  assert.match(rest.state.prs[0]!.body, /Cross-lab review: data\/cross-lab-review\.json derived by scripts\/derive-cross-lab-review\.mjs \(consent at 2026-10-27T23:59:59\.999Z; 4 row\(s\) withheld/);
});

test("W1-T16225 criterion 2: invariant:aggregates-only — no pull request, head, task id, branch, reason or prompt enters the input, and thin rows are withheld", async () => {
  const { input } = derived(ledger());
  const text = JSON.stringify(input);
  for (const leak of ["/pull/", "github.com", head(1), "W1-T", "review-PR", "s-1-", "wrote this", "caller's", "alias"]) assert.ok(!text.includes(leak), leak);
  assert.equal(CROSS_LAB_REVIEW_MIN_FIRST_REVIEWS, 10);
  assert.ok(input.rows.every((row) => row.firstReviews >= CROSS_LAB_REVIEW_MIN_FIRST_REVIEWS));
  // A served model name the site's id shape refuses is published under its safe id.
  const odd = ledger().map((row) => row.step === "review.posted" && (row.evaluator_provenance as Row).servedModel === SOL
    ? { ...row, evaluator_provenance: { ...(row.evaluator_provenance as Row), servedModel: "codex/gpt 6.2@sol" } } : row);
  assert.match(derived(odd).input.rows[0]!.reviewerModel, /^codex-gpt-6\.2-sol-[0-9a-f]{8}$/);
  // Nothing reaches the minimum: withheld, and the site import writes nothing and says why.
  assert.deepEqual(deriveCrossLabReviewInput(ledger().filter((row) => row.pr_url !== pr(1) && row.pr_url !== pr(2))),
    { state: "withheld", reason: "no-row-reaches-the-first-review-minimum" });
  // Only sources with a live aggregate consent contribute, and their receipts authorise the artifact.
  const consent: FieldTrialsConsent = { version: "field-trials-consent-v1", repos: [
    { repo: "craigoley/remudero", rights: "aggregate-opt-in", receipt: "owner-2026-10-27-core" },
    { repo: "craigoley/remudero-console", rights: "aggregate-opt-in", receipt: "owner-2026-10-27-console", revoked: true },
    { repo: "craigoley/remudero-site", rights: "aggregate-opt-in", receipt: "owner-2026-12-05-site" }] };
  const read: string[] = [];
  const source = await crossLabReviewSource({ consent, sources: [{ label: "core", repo: "craigoley/remudero", dir: "/core" },
    { label: "console", repo: "craigoley/remudero-console", dir: "/console" }, { label: "site", repo: "craigoley/remudero-site", dir: "/site" }],
  readLines: async (dir) => { read.push(dir); return ledger(); } });
  // Core's ledger under core's own receipt only: a satellite's live, later-dated grant neither adds rows nor moves the date.
  assert.deepEqual([source.receipts, read, source.derivation.state], [["owner-2026-10-27-core"], ["/core"], "derived"]);
  // Without core's own grant nothing is read, whatever a satellite granted.
  read.length = 0;
  const satelliteOnly = await crossLabReviewSource({ consent: { ...consent, repos: consent.repos.slice(1) },
    sources: [{ label: "core", repo: "craigoley/remudero", dir: "/core" }, { label: "site", repo: "craigoley/remudero-site", dir: "/site" }],
    readLines: async (dir) => { read.push(dir); return ledger(); } });
  assert.deepEqual([satelliteOnly.receipts, read, satelliteOnly.derivation.state], [[], [], "withheld"]);
});

test("W1-T16225 criterion 1: the window, writer, fallback, cohort and cutoff rules hold on their own evidence", () => {
  // The preference went live when the core daemon booted onto #21630 at 18:04:46Z on 12-03.
  assert.equal(CROSS_LAB_PREFERENCE_LIVE_AT, "2026-12-03T18:04:46.000Z");
  const early: Row[] = [];
  for (let n = 200; n < 210; n += 1) {
    early.push(preference(n, "2026-12-03T18:04:45.000Z", ["anthropic"], ["claude"], "anthropic wrote this pull request (co-author); prefers a reviewer that is not claude"));
    early.push(posted(n, "2026-12-03T18:04:45.500Z", "success", "codex", "early-reviewer"));
  }
  assert.ok(!derived([...ledger(), ...early]).input.rows.some((row) => row.reviewerModel === "early-reviewer"), "before the live instant counts nothing");

  // The writer is the one named for the first review's head: a later head another lab wrote never moves the PR.
  const reheaded = ledger().flatMap((row) => row.pr_url === pr(1) && row.step === "review.posted" && row.ts !== at(10)
    ? [{ ...row, head_sha: "f".repeat(40) }, preference(1, at(14), ["openai"], ["codex"], "openai wrote this pull request (exact-head)") as Row]
    : [row]).map((row) => row.step === "review.cross_lab_reviewer" && row.ts === at(14) ? { ...row, head_sha: "f".repeat(40) } : row);
  assert.deepEqual(derived(reheaded).input.rows.map((row) => [row.writerLab, row.firstReviews]), [["anthropic", 11]]);

  // A fallback is the answering reviewer's exclusion_unhonoured, on a steered row or the caller's own exclusion,
  // even when the reviewer that answered happens to be from another lab.
  const unhonoured = { exclusion_unhonoured: { reason: "no-eligible-alternative", excludedProviders: ["claude"] } };
  const marked = ledger().map((row) => row.step === "review.reviewer" && row.pr_url === pr(1) ? { ...row, ...unhonoured } : row);
  marked.push(preference(40, at(340), ["openai"], [], "keeps the caller's exclusion (claude)"));
  marked.push(posted(40, at(341), "success", "codex", SONNET.replace("claude", "gpt")));
  marked.push(reviewer(40, at(341), "codex", { total: 0.1 }, unhonoured));
  const fell = derived(marked).input;
  assert.deepEqual(fell.steering, { preferred: 15, crossLab: 13, sameLabFallback: 2 });
  assert.deepEqual(fell.steeringByReason, { steered: 15, callerExclusion: 2, mixedWriters: 1, unknownWriter: 1, fallback: 3 });

  // A same-head re-review logs its own decision: it is counted, and its fallback joins by its own run, while the
  // first-review row is untouched.
  const rereviewed = [...ledger(), preference(2, at(25), ["anthropic"], [], "keeps the caller's exclusion (claude)", "review-PR2-2"),
    reviewer(2, at(25), "claude", { total: 0.1 }, { run_id: "review-PR2-2", ...unhonoured })];
  const again = derived(rereviewed).input;
  assert.deepEqual(again.steeringByReason, { steered: 15, callerExclusion: 2, mixedWriters: 1, unknownWriter: 1, fallback: 2 });
  assert.deepEqual(again.rows, derived(ledger()).input.rows);

  // One cutoff: a preference row after the newest counted first review is not yet evidence.
  const late = [...ledger(), preference(50, at(900), ["anthropic"], ["claude"], "anthropic wrote this pull request (co-author); prefers a reviewer that is not claude")];
  assert.deepEqual([derived(late).input.asOf, derived(late).input.steering.preferred], [at(330), 15]);

  // Mixed and unknown writers keep their own cohorts under the same minimum, never published as a lab.
  const mixed: Row[] = [];
  for (let n = 60; n < 70; n += 1) {
    mixed.push(preference(n, at(n * 10 - 1), ["anthropic", "openai"], [], "writers from anthropic and openai both wrote this pull request"));
    mixed.push(posted(n, at(n * 10), n < 65 ? "success" : "failure", "codex", SOL));
    mixed.push(reviewer(n, at(n * 10), "codex", { total: 0.2 }));
  }
  const withMixed = derived([...ledger(), ...mixed]).input;
  assert.deepEqual(withMixed.cohorts.map((row) => [row.writerLab, row.reviewerModel, row.firstReviews, row.firstPasses]), [["mixed", SOL, 10, 5]]);
  assert.ok(withMixed.rows.every((row) => row.writerLab === "anthropic" || row.writerLab === "openai"));
});

test("W1-T16225 criterion 3: a reviewer model newly serving reviews appears in the next artifact with no hand step", () => {
  const before = derived(ledger()).input.rows.map((row) => row.reviewerModel);
  assert.ok(!before.includes("brand-new-reviewer-7"));
  const more: Row[] = [];
  for (let n = 100; n < 110; n += 1) {
    more.push(preference(n, at(n * 10 - 1), ["openai"], ["codex"], "openai wrote this pull request (head-claim); prefers a reviewer that is not codex"));
    more.push(posted(n, at(n * 10), n < 108 ? "success" : "failure", "cash", "brand-new-reviewer-7"));
    more.push(reviewer(n, at(n * 10), "cash", { total: 0.1 }));
  }
  const after = derived([...ledger(), ...more]).input.rows;
  const fresh = after.find((row) => row.reviewerModel === "brand-new-reviewer-7");
  assert.deepEqual(fresh && { ...fresh, costUsd: Math.round(fresh.costUsd! * 100) / 100 },
    { writerLab: "openai", reviewerLab: "other", reviewerModel: "brand-new-reviewer-7", firstReviews: 10, firstPasses: 8, costUsd: 1 });
});

test("W1-T16225 criterion 4: the site import stages data/cross-lab-review.json beside the field note in one PR, and an unchanged artifact opens nothing", async (t) => {
  const derivation = deriveCrossLabReviewInput(ledger());
  const staged = await importPass(t, derivation);
  assert.equal(staged.outcome.state, "staged");
  assert.deepEqual([...staged.pushed.keys()].sort(), [SITE_CROSS_LAB_REVIEW_FILE, "data/model-field-note.json"].sort(), "one PR carries both files");
  assert.equal(staged.rest.state.prs.length, 1);
  // The same evidence a day later derives the same bytes, so the site already holds the artifact: no PR.
  assert.equal(JSON.stringify(deriveCrossLabReviewInput(ledger())), JSON.stringify(derivation));
  const same = await importPass(t, derivation, "unchanged", staged.pushed.get(SITE_CROSS_LAB_REVIEW_FILE));
  assert.equal(same.outcome.state, "unchanged", JSON.stringify(same.outcome));
  assert.equal(same.rest.state.prs.length, 0);
  // A changed artifact with an unchanged note still ships, alone.
  const changed = await importPass(t, derivation, "unchanged", "{}\n");
  assert.equal(changed.outcome.state, "staged");
  assert.deepEqual([...changed.pushed.keys()], [SITE_CROSS_LAB_REVIEW_FILE]);
  // A withheld derivation writes nothing and names why.
  const withheld = await importPass(t, { state: "withheld", reason: "no-row-reaches-the-first-review-minimum" }, "unchanged");
  assert.deepEqual([withheld.outcome.state, "crossLabReview" in withheld.outcome ? withheld.outcome.crossLabReview : null],
    ["unchanged", { state: "not-written", reason: "no-row-reaches-the-first-review-minimum" }]);
});

test("W1-T16225: the default reader reads only the review steps from a real ledger", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16225-ledger-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines = [...ledger(), { step: "review.started", ts: at(1), pr_url: pr(1) }];
  writeFileSync(join(dir, "ledger.ndjson"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const read = await readCrossLabReviewLines(dir);
  assert.ok(read.length > 0 && read.every((line) => ["review.posted", "review.reviewer", "review.cross_lab_reviewer"].includes(String(line.step))));
  assert.deepEqual(deriveCrossLabReviewInput(read), deriveCrossLabReviewInput(ledger()));
});

test("W1-T16360 criterion 1: a day with no field note still ships a changed aggregate, alone, in the one import PR", async (t) => {
  const derivation = deriveCrossLabReviewInput(ledger());
  const noNote = { state: "withheld", reason: "no-publishable-row" } as const;
  const shipped = await importPass(t, derivation, "unchanged", "{}\n", noNote);
  assert.equal(shipped.outcome.state, "staged", JSON.stringify(shipped.outcome));
  assert.deepEqual([...shipped.pushed.keys()], [SITE_CROSS_LAB_REVIEW_FILE], "the aggregate rides alone; no field note is written");
  assert.equal(shipped.rest.state.prs.length, 1);
  assert.match(shipped.rest.state.prs[0]!.body, /No field note this pass \(no-publishable-row\)/);
  assert.match(shipped.rest.state.prs[0]!.body, /Cross-lab review: data\/cross-lab-review\.json derived/);
  assert.ok("releaseId" in shipped.outcome && shipped.outcome.releaseId === `data-${NOW.slice(0, 10)}`);
});

test("W1-T16360 criterion 2: a day with no field note records each aggregate's outcome, and an unchanged or withheld aggregate opens nothing", async (t) => {
  const derivation = deriveCrossLabReviewInput(ledger());
  const noNote = { state: "withheld", reason: "no-publishable-row" } as const;
  const first = await importPass(t, derivation, "unchanged", "{}\n", noNote);
  // The site already holds the same bytes: nothing to ship, the pass stays withheld and says the aggregate was written.
  const same = await importPass(t, derivation, "unchanged", first.pushed.get(SITE_CROSS_LAB_REVIEW_FILE), noNote);
  assert.equal(same.outcome.state, "withheld", JSON.stringify(same.outcome));
  assert.equal(same.rest.state.prs.length, 0);
  assert.ok("crossLabReview" in same.outcome && same.outcome.crossLabReview?.state === "written");
  // Below the minimum: withheld, with the reason recorded instead of an absent key.
  const thin = await importPass(t, { state: "withheld", reason: "no-row-reaches-the-first-review-minimum" }, "unchanged", undefined, noNote);
  assert.deepEqual(thin.outcome, { state: "withheld", reason: "no-publishable-row",
    crossLabReview: { state: "not-written", reason: "no-row-reaches-the-first-review-minimum" } });
  assert.equal(thin.rest.state.prs.length, 0);
});

test("W1-T16513 criterion 1: a data-only import PR carries an Acceptance block whose grep proof names each staged file's asOf", async (t) => {
  const derivation = deriveCrossLabReviewInput(ledger());
  const shipped = await importPass(t, derivation, "unchanged", "{}\n", { state: "withheld", reason: "no-publishable-row" });
  const body = shipped.rest.state.prs[0]!.body;
  const asOf = (JSON.parse(shipped.pushed.get(SITE_CROSS_LAB_REVIEW_FILE)!) as { asOf: string }).asOf;
  assert.match(body, /^### Acceptance$/m);
  assert.ok(body.includes(`| grep: "asOf": "${asOf}" in ${SITE_CROSS_LAB_REVIEW_FILE}`), body);
});

test("W1-T16513 criterion 2: a summary with its own Acceptance block is kept, and a file without an asOf adds no criterion", (t) => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16513-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "data"));
  writeFileSync(join(dir, "data", "a.json"), JSON.stringify({ asOf: "2026-12-10T05:53:01.127Z" }));
  writeFileSync(join(dir, "data", "b.json"), JSON.stringify({ schema: "x-v1", unpublished: true }));
  const own = "## Daily field note candidate\n\n### Acceptance\n- a | unit test: x\n";
  assert.equal(aggregateAcceptance(dir, ["data/a.json"], own), own);
  assert.equal(aggregateAcceptance(dir, ["data/b.json"], "## Daily\n"), "## Daily\n");
  assert.equal(aggregateAcceptance(dir, ["data/a.json", "data/b.json", "data/missing.json"], "## Daily\n"),
    "## Daily\n\n### Acceptance\n- data/a.json carries this pass's aggregate | grep: \"asOf\": \"2026-12-10T05:53:01.127Z\" in data/a.json\n");
});
