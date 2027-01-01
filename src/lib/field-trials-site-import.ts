import { FIX_LINEAGE_SITE_SCHEMA, SITE_FIX_LINEAGE_FILE, type FixLineageDerivation } from "./field-trials-fix-lineage.js";
/**
 * lib/field-trials-site-import.ts — W1-T10832: THE DAILY FIELD NOTE REACHES THE SITE AS ONE OWNER-REVIEWED PR.
 *
 * After a good refresh with the owner's consent file, the `rmd field-trials` pass hands the W1-T10831
 * candidate to {@link syncFieldNoteSiteImport}. It checks out site main fresh and lets the SITE decide:
 * its own `scripts/import-model-field-note.mjs --daily-stage` (PORTAL-T41) validates, refuses overlap
 * and chains the history. Core acts only on that exit code:
 *   0 staged    → the data files the stage changed become ONE ready PR on a non-fleet branch, opened
 *                 with createPlanPrRest or, when probeExistingPlanPr finds it open, updated in place;
 *   3 unchanged → no PR, nothing written;
 *   1 refused   → the site's reason is recorded, no PR, no workaround.
 * Before any write, the App installation must PROVE it can push and open a PR on the site: a token
 * scoped to remudero-site alone must carry Contents and Pull requests write (plannerPrWriteToken).
 * Without it the outcome names the exact grant and nothing is written.
 * Core passes the exporter's unstamped note to the site's stage mode. The site owns publication and
 * review fields and the fleet reviews the PR (W1-T15768). Nothing here arms, enqueues, approves or merges; the branch is
 * outside every fleet shape and carries no Remudero-Task trailer.
 * WHO MERGES IS DECIDED BY THE FILES (owner's ruling, 2026-12-21). When every staged file is one the owner already
 * approved for publication ({@link SITE_CONSENTED_DATA_FILES}), the PR opens on {@link SITE_CONSENTED_DATA_BRANCH}, which
 * the fleet merges like any reviewed PR once its required checks and review pass. Any other file puts the whole PR on
 * {@link SITE_IMPORT_BRANCH}, whose `field-trials/` head the sweep and both review arms hold for the owner's merge.
 * W1-T20018: the per-model guidance (lib/field-trials-model-guidance.ts) goes out after the figures, in its own PR on
 * {@link SITE_GUIDANCE_BRANCH}. Its merge is the owner's review of the text, and the figures never wait for it.
 * Falsifier: test/routing/a-field-note-candidate-opens-one-reviewed-site-pr.test.ts.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { PreflightFastDeps } from "./ci-parity.js";
import { hostWorktreeGitAsync, hostWorktreeGitEnv } from "./worktree-git.js";
import { ghJson } from "./github-transport.js";
import { GH_APP_ID_ENV, GH_APP_INSTALLATION_ID_ENV, GH_APP_PRIVATE_KEY_PATH_ENV, mintScopedToken } from "./github-app.js";
import { plannerPrWriteToken } from "./secret-boundary.js";
import type { GhApiFetcher } from "./open-prs-rest.js";
import { createPlanPrRest, probeExistingPlanPr } from "./plan-pr-emitter.js";
import type { ModelFieldNoteBody } from "./field-trials-field-note.js";
import type { DecisionModelsDerivation } from "./field-trials-decision-models.js";
import type { CrossLabReviewDerivation } from "./field-trials-cross-lab-review.js";
import type { ModelTrialsDerivation } from "./field-trials-model-trials.js";
import { fixedClock } from "./clock.js";
import { namesWithheldModel } from "./withheld-models.js";
import type { GuidanceCopyOutcome, ModelGuidance, ModelGuidanceResult } from "./field-trials-model-guidance.js";

export const SITE_IMPORT_OWNER = "craigoley";
export const SITE_IMPORT_REPO = "remudero-site";
/** Outside run-*, plan-file-* and every task-id slug, and under the `field-trials/` prefix the sweep never arms. */
export const SITE_IMPORT_BRANCH = "field-trials/daily-field-note";
/** The branch of an import that changes only {@link SITE_CONSENTED_DATA_FILES}. Outside `field-trials/`, so the fleet merges it after review. */
export const SITE_CONSENTED_DATA_BRANCH = "consented-field-trials-data/daily";
/**
 * The data files whose kind the owner has approved for standing publication (2026-12-21). An exact list, never a pattern:
 * a new kind of public data starts on the owner-merge branch until the owner approves it and it is added here.
 */
export const SITE_CONSENTED_DATA_FILES: ReadonlySet<string> = new Set([
  "data/cross-lab-review.json", "data/decision-models.json", "data/model-field-note.json", "data/model-field-note-history.json",
  "data/model-verified-outcome.json",
  // Approved on its own card, the same day: the registered trials of one model against another (W1-T17712).
  "data/model-trials.json",
  // Approved on 2026-12-28: the replays of a failed review's first fix.
  SITE_FIX_LINEAGE_FILE,
]);
/** The branch these staged files publish on: the fleet's only when every one of them is approved. */
export function siteImportBranchFor(files: readonly string[]): string {
  return files.length > 0 && files.every((file) => SITE_CONSENTED_DATA_FILES.has(file)) ? SITE_CONSENTED_DATA_BRANCH : SITE_IMPORT_BRANCH;
}
export const SITE_IMPORT_BASE = "main";
/** The exact permission the operator adds when the App cannot write the site. */
export const SITE_IMPORT_GRANT = "GitHub App installation on craigoley/remudero-site with Contents: write and Pull requests: write";
export const SITE_STAGE_SCRIPT = "scripts/import-model-field-note.mjs";
export const SITE_STAGE_EXIT = { staged: 0, refused: 1, unchanged: 3 } as const;
export const SITE_GUIDANCE_FILE = "data/model-guidance.json";
/** The site's own importer of one guidance release (PORTAL-T48): `--daily-stage <candidate> <summary>`. */
export const SITE_GUIDANCE_STAGE_SCRIPT = "scripts/import-model-guidance.mjs";
/** W1-T20018: the guidance PR's one branch. Under `field-trials/`, so only the owner merges it. */
export const SITE_GUIDANCE_BRANCH = "field-trials/model-guidance";
/** bound kind: calibrated — newer figures under an unchanged text ask for the owner's review at most once a week. */
const GUIDANCE_FIGURES_MS = 7 * 86_400_000;
const OWNER_PUBLICATION_LINE = "- Review: the fleet reviews this PR; the owner merge of this PR is the only publication gate.";
const CONSENTED_PUBLICATION_LINE = "- Review: every file here is a kind of data the owner approved for standing publication on 2026-12-21; the fleet merges this PR once its checks and review pass.";
/** A summary's own `- Review:` line; a site-written one names the owner's merge whatever the branch. */
const REVIEW_LINE = /^- Review:.*\n?/gm;
/** The summary with one publication line, true for the branch it ships on; the first `- Review:` line's place is kept. */
export function withPublicationLine(summary: string, branch: string): string {
  const line = `${branch === SITE_CONSENTED_DATA_BRANCH ? CONSENTED_PUBLICATION_LINE : OWNER_PUBLICATION_LINE}\n`;
  let placed = false;
  const text = summary.replace(REVIEW_LINE, () => { if (placed) return ""; placed = true; return line; });
  return placed ? text : `${summary.replace(/\n*$/, "\n")}${line}`;
}

/** What the W1-T10831 exporter returns when the pass asks it for a candidate after the released windows. */
export type FieldNoteExport =
  | { state: "candidate"; note: ModelFieldNoteBody }
  | { state: "withheld" | "refused"; reason: string };

export interface SiteRelease { releaseId: string; windowStart: string; windowEnd: string; sourceRepos: string[] }

type FiguresOutcome =
  | { state: "withheld"; reason: string; verifiedOutcome?: VerifiedOutcomeWrite; decisionModels?: DecisionModelsWrite;
      crossLabReview?: DecisionModelsWrite; fixLineage?: DecisionModelsWrite; modelTrials?: DecisionModelsWrite }
  | { state: "refused"; by: "exporter" | "site" | "withheld-models"; reason: string; releaseId?: string }
  | { state: "site-checkout-failed"; reason: string }
  | { state: "site-stage-mode-unavailable"; releaseId: string }
  | { state: "unchanged"; releaseId: string; verifiedOutcome?: VerifiedOutcomeWrite; decisionModels?: DecisionModelsWrite;
      crossLabReview?: DecisionModelsWrite; fixLineage?: DecisionModelsWrite; modelTrials?: DecisionModelsWrite }
  | { state: "stage-failed"; releaseId: string; reason: string }
  | { state: "staged"; releaseId: string; pr: "opened" | "updated"; prUrl: string; prNumber: number; files: string[];
      verifiedOutcome?: VerifiedOutcomeWrite; decisionModels?: DecisionModelsWrite; crossLabReview?: DecisionModelsWrite;
      fixLineage?: DecisionModelsWrite; modelTrials?: DecisionModelsWrite }
  | { state: "site-grant-missing"; releaseId: string; reason: string; missing: string[]; grant: string }
  | { state: "publish-failed"; releaseId: string; reason: string; grant: string };

/** What a pass did: the figures' outcome, and beside it the guidance PR's own. */
export type SiteImportOutcome = FiguresOutcome & { modelGuidance?: ModelGuidanceWrite };

/** W1-T10878: whether this pass put the guidance on its PR, and what happened to each model's text either way. */
export type ModelGuidanceWrite = { state: "written"; releaseId: string; copy: GuidanceCopyOutcome[]; overLimit: number;
    pr: "opened" | "updated"; prUrl: string; prNumber: number }
  | { state: "not-written"; reason: string; releaseId?: string; copy?: GuidanceCopyOutcome[]; overLimit?: number };

export interface SiteImportRun { status: number | null; stdout: string; stderr: string }

export interface SiteImportInput {
  /** Private scratch parent; the pass's own directory under it is removed afterwards. */
  workRoot: string;
  nowIso: string;
  /** Runs the exporter with the site's released windows, so a replacement starts at the last RELEASED end. */
  exportCandidate: (released: readonly SiteRelease[]) => FieldNoteExport;
  /** W1-T14985: the cohort index and the owner's consent receipts the site's verified-outcome derivation reads. */
  verifiedOutcome?: SiteVerifiedOutcomeSource;
  /** W1-T15907: the Decision models input (lib/field-trials-decision-models.ts) and the receipts that authorise it. */
  decisionModels?: SiteDecisionModelsSource;
  /** W1-T16225: the Cross-lab review input (lib/field-trials-cross-lab-review.ts) and the receipts that authorise it. */
  crossLabReview?: SiteCrossLabReviewSource;
  /** W1-T17712: the registered model trials' input (lib/field-trials-model-trials.ts) and the receipts that authorise it. */
  modelTrials?: SiteModelTrialsSource;
  fixLineage?: SiteFixLineageSource;
  /** W1-T10878: builds the guidance candidate from the release whose text it carries: the open PR's, or the published one (null for none). */
  modelGuidance?: (published: unknown) => Promise<ModelGuidanceResult>;
}

/** The site's published guidance; a file that is absent or holds null is none published. Any other fault throws. */
function publishedGuidance(siteDir: string): unknown {
  try { return JSON.parse(readFileSync(join(siteDir, SITE_GUIDANCE_FILE), "utf8")) as unknown; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** The guidance on the open PR's branch. A read that fails throws: read as "none", it would redraft every text and replace the PR's. */
function waitingGuidance(fetch: GhApiFetcher): unknown {
  if (probeExistingPlanPr(fetch, SITE_IMPORT_OWNER, SITE_IMPORT_REPO, SITE_GUIDANCE_BRANCH) === undefined) return undefined;
  const file = fetch(["api", `repos/${SITE_IMPORT_OWNER}/${SITE_IMPORT_REPO}/contents/${SITE_GUIDANCE_FILE}?ref=${encodeURIComponent(SITE_GUIDANCE_BRANCH)}`]) as
    { content?: unknown } | null;
  if (typeof file?.content !== "string") throw new Error("the open guidance PR's file has no content");
  return JSON.parse(Buffer.from(file.content, "base64").toString("utf8")) as unknown;
}

type GuidanceRelease = Partial<Pick<ModelGuidance, "publishedAt" | "models">> | null;
const publishedMs = (release: unknown): number => Date.parse(String((release as GuidanceRelease)?.publishedAt));

/** Whether the owner would read the same cards again, less than a week after `before`. Its figures alone are no reason to ask. */
function guidanceStands(before: unknown, next: ModelGuidance): boolean {
  const cards = (release: unknown) => JSON.stringify((release as GuidanceRelease)?.models?.map(({ modelId, status, role, cautions, suitedCategories }) =>
    JSON.stringify([modelId, status, role, cautions, suitedCategories])).sort());
  return publishedMs(next) - publishedMs(before) < GUIDANCE_FIGURES_MS && cards(before) === cards(next);
}

/**
 * W1-T20018: the guidance on its own PR, after the figures have left. One PR at most is open: a later pass carries that
 * PR's text and updates it. Every fault is a reason, so guidance never changes what happened to the figures.
 */
async function shipGuidance(siteDir: string, workDir: string, build: NonNullable<SiteImportInput["modelGuidance"]>, deps: SiteImportDeps): Promise<ModelGuidanceWrite> {
  const withheld = deps.withheld ?? namesWithheldModel;
  try {
    if (!existsSync(join(siteDir, SITE_GUIDANCE_STAGE_SCRIPT))) return { state: "not-written", reason: "site-guidance-stage-unavailable" };
    // The figures of this pass are still in the checkout; the guidance PR carries none of them.
    for (const args of [["reset", "--quiet", "--hard", "HEAD"], ["clean", "--quiet", "-fd"]]) {
      const cleaned = await runGit(args, siteDir);
      if (cleaned.status !== 0) return { state: "not-written", reason: `git-${args[0]}-failed: ${cleaned.stderr.trim()}` };
    }
    // Proven before the build, so a pass that cannot write builds nothing.
    const proof = await (deps.writeProof ?? appWriteProof())(`${SITE_IMPORT_OWNER}/${SITE_IMPORT_REPO}`);
    if (!proof.ok) return { state: "not-written", reason: `site-grant-missing: ${proof.reason}` };
    const fetch = deps.fetch ?? siteTokenFetch(proof.token);
    const published = publishedGuidance(siteDir), waiting = waitingGuidance(fetch);
    const before = waiting === undefined || publishedMs(published) > publishedMs(waiting) ? published : waiting;
    const built = await build(before);
    if (built.state !== "candidate") return { state: "not-written", reason: built.reason, ...(built.copy ? { copy: built.copy } : {}) };
    const { releaseId } = built.guidance, told = { releaseId, copy: built.copy, overLimit: built.overLimit };
    const stands = (guidance: ModelGuidance) => guidanceStands(before, guidance)
      ? { state: "not-written" as const, reason: before === published ? "published-text-stands" : "open-pr-text-stands", ...told } : undefined;
    const same = stands(built.guidance);
    if (same) return same;
    const candidatePath = join(workDir, "model-guidance.json"), summaryPath = join(workDir, "model-guidance-summary.md");
    const stage = (guidance: ModelGuidance) => {
      rmSync(summaryPath, { force: true });
      writeFileSync(candidatePath, `${JSON.stringify(guidance, null, 2)}\n`, { mode: 0o600 });
      return (deps.spawn ?? defaultStageSpawn)(process.execPath,
        ["--experimental-strip-types", SITE_GUIDANCE_STAGE_SCRIPT, "--daily-stage", candidatePath, summaryPath], { cwd: siteDir });
    };
    let run = stage(built.guidance);
    if (run.status === SITE_STAGE_EXIT.refused) {
      const accepted = await siteAccepted(built.guidance, siteDir, (guidance) => stage(guidance).status);
      if (accepted !== undefined) {
        const kept = new Set(accepted.models.map(({ modelId }) => modelId));
        told.copy = built.copy.map((outcome) => { const card = built.guidance.models.find(({ modelId }) => modelId === outcome.modelId);
          return card === undefined || kept.has(card.modelId) ? outcome
            : { modelId: card.modelId, copy: "withheld", reason: `copy-lint: the site refuses this card: ${[card.role, ...card.cautions].join(" | ")}` }; });
        const left = stands(accepted);
        if (left) return left;
        run = stage(accepted);
      }
    }
    if (run.status !== SITE_STAGE_EXIT.staged) {
      const said = run.stdout.trim().split("\n").at(-1) || run.stderr.trim();
      return { state: "not-written", reason: run.status === SITE_STAGE_EXIT.unchanged ? "unchanged" : `site-stage-exit-${run.status}: ${said}`, ...told };
    }
    const files = await stagedFiles(siteDir);
    if (typeof files === "string") return { state: "not-written", reason: files, ...told };
    if (files.some((file) => file !== SITE_GUIDANCE_FILE)) return { state: "not-written", reason: `stage-wrote-more-than-guidance: ${files.join(", ")}`, ...told };
    const summary = `${withPublicationLine(readFileSync(summaryPath, "utf8"), SITE_GUIDANCE_BRANCH).replace(/\n*$/, "\n\n")}${modelGuidanceLines(told.copy)}`;
    if (withheld(readFileSync(join(siteDir, SITE_GUIDANCE_FILE), "utf8")) || withheld(summary)) {
      return { state: "not-written", reason: "names a model whose results may not be published yet", ...told };
    }
    const { pr, prUrl, prNumber } = await publish(fetch, siteDir, workDir, releaseId, files, summary, `feat(field-trials): stage ${releaseId} for the owner`, SITE_GUIDANCE_BRANCH);
    return { state: "written", ...told, pr, prUrl, prNumber };
  } catch (error) {
    return { state: "not-written", reason: `guidance-failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * The release without the cards that the site refuses, or undefined when leaving cards out does not help. The site refuses a
 * whole release for one card and does not say which, so each card is staged alone. Its own rules decide, so a word that the
 * site refuses and core's list does not know costs that card and never the release.
 */
async function siteAccepted(guidance: ModelGuidance, siteDir: string, stage: (guidance: ModelGuidance) => number | null): Promise<ModelGuidance | undefined> {
  const only = (ids: ReadonlySet<string>): ModelGuidance => ({ ...guidance, models: guidance.models.filter(({ modelId }) => ids.has(modelId)),
    changes: guidance.changes.filter(({ modelId }) => ids.has(modelId)) });
  const kept = new Set<string>();
  for (const { modelId } of guidance.models) {
    if (stage(only(new Set([modelId]))) !== SITE_STAGE_EXIT.staged) continue;
    kept.add(modelId);
    for (const args of [["reset", "--quiet", "--hard", "HEAD"], ["clean", "--quiet", "-fd"]]) await runGit(args, siteDir);
  }
  return kept.size === 0 || kept.size === guidance.models.length ? undefined : only(kept);
}

/** The PR body's account of the guidance: what moved, model by model, so the owner reviews exactly that. */
function modelGuidanceLines(outcomes: readonly GuidanceCopyOutcome[]): string {
  return `### Text by model\n${outcomes.map(({ modelId, copy, reason }) => `- ${modelId}: ${copy === "carried" ? "copy carried"
    : copy === "written" ? "copy written from the fixed sentences (new card, or its status or categories changed)"
    : reason?.startsWith("copy-lint") ? "card withheld (copy failed lint)" : "card withheld (no copy or public name)"}\n`).join("")}`;
}

export interface SiteFixLineageSource { derivation: FixLineageDerivation; receipts: readonly string[] }

function writeFixLineage(siteDir: string, source: SiteFixLineageSource, nowIso: string): DecisionModelsWrite {
  if (source.derivation.state !== "derived") return { state: "not-written", reason: source.derivation.reason };
  if (source.receipts.length === 0) return { state: "not-written", reason: "no-aggregate-consent" };
  const consent = consentAtFromReceipts(source.receipts, nowIso);
  if ("reason" in consent) return { state: "not-written", reason: consent.reason };
  writeFileSync(join(siteDir, SITE_FIX_LINEAGE_FILE), JSON.stringify({ schema: FIX_LINEAGE_SITE_SCHEMA,
    consent: { by: "owner", at: consent.at }, ...source.derivation.input }, null, 2) + "\n");
  return { state: "written", consentAt: consent.at, withheldRows: source.derivation.withheldRows };
}

/** W1-T17712: the site's own derivation of data/model-trials.json (PORTAL-T98). */
export const SITE_MODEL_TRIALS_SCRIPT = "scripts/derive-model-trials.mjs";
export const SITE_MODEL_TRIALS_FILE = "data/model-trials.json";

export interface SiteModelTrialsSource {
  derivation: ModelTrialsDerivation;
  /** Core's live aggregate receipts: a trial's result rows are core's own. */
  receipts: readonly string[];
}

/** W1-T16225: the site's own derivation of data/cross-lab-review.json (PORTAL-T73). */
export const SITE_CROSS_LAB_REVIEW_SCRIPT = "scripts/derive-cross-lab-review.mjs";
export const SITE_CROSS_LAB_REVIEW_FILE = "data/cross-lab-review.json";

export interface SiteCrossLabReviewSource {
  derivation: CrossLabReviewDerivation;
  /** The owner's live aggregate receipts of the repositories whose ledgers contributed. */
  receipts: readonly string[];
}

/** W1-T15907: the site's own derivation of data/decision-models.json (PORTAL-T71). */
export const SITE_DECISION_MODELS_SCRIPT = "scripts/derive-decision-models.mjs";
export const SITE_DECISION_MODELS_FILE = "data/decision-models.json";

export interface SiteDecisionModelsSource {
  derivation: DecisionModelsDerivation;
  /** The owner's live aggregate receipts of the repositories whose ledgers contributed. */
  receipts: readonly string[];
}

/** Whether this pass wrote the Decision models artifact, or the reason it wrote none. */
export type DecisionModelsWrite = { state: "written"; consentAt: string; withheldRows: number } | { state: "not-written"; reason: string };

/** W1-T14985: the site's own derivation of data/model-verified-outcome.json (PORTAL-T65). */
export const SITE_VERIFIED_OUTCOME_SCRIPT = "scripts/derive-model-verified-outcome.mjs";
export const SITE_VERIFIED_OUTCOME_FILE = "data/model-verified-outcome.json";

export interface SiteVerifiedOutcomeSource {
  /** state/benchmark-cohort-index.json. */
  cohortIndexPath: string;
  /** Core's live aggregate receipt in state/field-trials/field-trials-consent-v1.json ({@link coreVerifiedOutcomeReceipts}). */
  receipts: readonly string[];
}

/** The repository whose ledger the cohort index is built from: only its grant can authorise the verified outcome. */
export const VERIFIED_OUTCOME_SOURCE_REPO = "craigoley/remudero";

/**
 * W1-T14985: the receipt that authorises publishing core's cohort index — core's own live aggregate grant, never another
 * repository's. A revoked, private or absent core grant gives no receipt, so the derivation writes nothing.
 */
export function coreVerifiedOutcomeReceipts(repos: readonly { repo: string; rights: string; receipt: string; revoked?: boolean }[]):
  string[] {
  return repos.filter((entry) => entry.repo.toLowerCase() === VERIFIED_OUTCOME_SOURCE_REPO && entry.revoked !== true
    && entry.rights === "aggregate-opt-in").map((entry) => entry.receipt);
}

/** Whether this pass wrote the verified outcome, or the reason it wrote none. */
export type VerifiedOutcomeWrite = { state: "written"; consentAt: string } | { state: "not-written"; reason: string };

/**
 * W1-T14985: the consent instant the site's derivation records, from the owner's receipts (`owner-YYYY-MM-DD-<who>`),
 * which carry a date and no time. The instant is the END of that UTC day, and never later than now (the site refuses a
 * consent instant after its own clock): never earlier than the real consent, so no figure reads as consented before it
 * was. Receipts that name different dates, or none, give a reason and no instant.
 */
export function consentAtFromReceipts(receipts: readonly string[], nowIso: string): { at: string } | { reason: string } {
  if (receipts.length === 0) return { reason: "no-consent-receipt" };
  const dates = new Set<string>();
  for (const receipt of receipts) {
    const day = /^owner-(\d{4}-\d{2}-\d{2})-/.exec(receipt)?.[1];
    const end = day === undefined ? Number.NaN : Date.parse(`${day}T23:59:59.999Z`);
    if (day === undefined || !Number.isFinite(end) || fixedClock(end).iso().slice(0, 10) !== day) {
      return { reason: `consent-receipt-has-no-date: ${receipt}` };
    }
    // The site refuses a consent instant after its own clock, and a clamp to now would date the consent before the receipt does.
    if (day > nowIso.slice(0, 10)) return { reason: `consent-receipt-after-pass: ${receipt}` };
    dates.add(day);
  }
  if (dates.size !== 1) return { reason: `consent-receipts-disagree: ${[...dates].sort().join(", ")}` };
  const end = Date.parse(`${[...dates][0]}T23:59:59.999Z`);
  return { at: fixedClock(Math.min(end, Date.parse(nowIso))).iso() };
}

/**
 * The cohort index the site's script may read. The script publishes every model it finds, so an index that names a
 * withheld model is copied without that model's cohorts; any other index is passed as it is.
 */
function publishableCohortIndex(path: string, workDir: string, withheld: (text: string) => boolean): string {
  const index = JSON.parse(readFileSync(path, "utf8")) as { lastGood?: { cohorts?: { dimensions?: { model?: unknown } }[] } };
  const cohorts = index.lastGood?.cohorts;
  if (!Array.isArray(cohorts)) return path;
  const kept = cohorts.filter((cohort) => typeof cohort.dimensions?.model !== "string" || !withheld(cohort.dimensions.model));
  if (kept.length === cohorts.length) return path;
  const copy = join(workDir, "publishable-cohort-index.json");
  writeFileSync(copy, JSON.stringify({ ...index, lastGood: { ...index.lastGood, cohorts: kept } }), { mode: 0o600 });
  return copy;
}

/** Run the site's own derivation in the site checkout, so core and site can never disagree on the figures. */
function deriveVerifiedOutcome(spawn: NonNullable<PreflightFastDeps["spawn"]>, siteDir: string, workDir: string,
  withheld: (text: string) => boolean,
  source: SiteVerifiedOutcomeSource, nowIso: string): VerifiedOutcomeWrite {
  if (source.receipts.length === 0) return { state: "not-written", reason: "no-core-aggregate-consent" };
  const consent = consentAtFromReceipts(source.receipts, nowIso);
  if ("reason" in consent) return { state: "not-written", reason: consent.reason };
  try { readFileSync(join(siteDir, SITE_VERIFIED_OUTCOME_SCRIPT), "utf8"); }
  catch (error) {
    return { state: "not-written", reason: `site-derive-script-unreadable: ${(error as NodeJS.ErrnoException).code ?? String(error)}` };
  }
  let indexPath: string;
  try { indexPath = publishableCohortIndex(source.cohortIndexPath, workDir, withheld); }
  catch (error) { return { state: "not-written", reason: `cohort-index-unreadable: ${(error as NodeJS.ErrnoException).code ?? String(error)}` }; }
  const run = spawn(process.execPath, [SITE_VERIFIED_OUTCOME_SCRIPT, indexPath, consent.at, SITE_VERIFIED_OUTCOME_FILE],
    { cwd: siteDir });
  if (run.status !== 0) {
    // Node prints the throw site and a caret before the error itself; the reason is the error's own message.
    const lines = run.stderr.trim().split("\n");
    const said = lines.find((line) => /^(Uncaught )?\w*Error: /.test(line))?.replace(/^(Uncaught )?\w*Error: /, "")
      ?? lines.find((line) => /\S/.test(line)) ?? "";
    return { state: "not-written", reason: `site-derive-exit-${run.status}: ${said}` };
  }
  return { state: "written", consentAt: consent.at };
}

/**
 * W1-T15907: run one of the site's derivations over core's aggregate input, so core and site never disagree on the
 * figures. The site's script owns the file's shape and every small-count rule.
 */
function deriveFromInput(spawn: NonNullable<PreflightFastDeps["spawn"]>, siteDir: string, workDir: string,
  site: { script: string; file: string }, source: SiteDecisionModelsSource | SiteCrossLabReviewSource | SiteModelTrialsSource,
  nowIso: string): DecisionModelsWrite {
  if (source.derivation.state !== "derived") return { state: "not-written", reason: source.derivation.reason };
  if (source.receipts.length === 0) return { state: "not-written", reason: "no-aggregate-consent" };
  const consent = consentAtFromReceipts(source.receipts, nowIso);
  if ("reason" in consent) return { state: "not-written", reason: consent.reason };
  try { readFileSync(join(siteDir, site.script), "utf8"); }
  catch (error) {
    return { state: "not-written", reason: `site-derive-script-unreadable: ${(error as NodeJS.ErrnoException).code ?? String(error)}` };
  }
  const inputPath = join(workDir, `${basename(site.file, ".json")}-input.json`);
  writeFileSync(inputPath, JSON.stringify(source.derivation.input), { mode: 0o600 });
  const run = spawn(process.execPath, [site.script, inputPath, consent.at, site.file], { cwd: siteDir });
  if (run.status !== 0) {
    const lines = run.stderr.trim().split("\n");
    const said = lines.find((line) => /^(Uncaught )?\w*Error: /.test(line))?.replace(/^(Uncaught )?\w*Error: /, "")
      ?? lines.find((line) => /\S/.test(line)) ?? "";
    return { state: "not-written", reason: `site-derive-exit-${run.status}: ${said}` };
  }
  return { state: "written", consentAt: consent.at, withheldRows: source.derivation.withheldRows };
}

function modelTrialsLine(write: DecisionModelsWrite): string {
  return write.state === "written"
    ? `- Model trials: ${SITE_MODEL_TRIALS_FILE} derived by ${SITE_MODEL_TRIALS_SCRIPT} (consent at ${write.consentAt}).\n`
    : `- Model trials: not written (${write.reason}).\n`;
}

function crossLabReviewLine(write: DecisionModelsWrite): string {
  return write.state === "written"
    ? `- Cross-lab review: ${SITE_CROSS_LAB_REVIEW_FILE} derived by ${SITE_CROSS_LAB_REVIEW_SCRIPT} (consent at ${write.consentAt}; ${write.withheldRows} row(s) withheld under the first-review minimum).\n`
    : `- Cross-lab review: not written (${write.reason}).\n`;
}

function decisionModelsLine(write: DecisionModelsWrite): string {
  return write.state === "written"
    ? `- Decision models: ${SITE_DECISION_MODELS_FILE} derived by ${SITE_DECISION_MODELS_SCRIPT} (consent at ${write.consentAt}; ${write.withheldRows} row(s) withheld under the settled minimum).\n`
    : `- Decision models: not written (${write.reason}).\n`;
}

function verifiedOutcomeLine(write: VerifiedOutcomeWrite): string {
  return write.state === "written"
    ? `- Verified outcome: ${SITE_VERIFIED_OUTCOME_FILE} derived by ${SITE_VERIFIED_OUTCOME_SCRIPT} (consent at ${write.consentAt}).\n`
    : `- Verified outcome: not written (${write.reason}).\n`;
}

const defaultStageSpawn: NonNullable<PreflightFastDeps["spawn"]> = (file, args, opts) => {
  const result = spawnSync(file, args, { cwd: opts?.cwd, env: opts?.env, encoding: "utf8", timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.error ? String(result.error) : result.stderr ?? "" };
};

/** W1-T14779: a token for reading the private site, or why none could be minted. */
export type SiteCloneToken = (ownerRepo: string) => Promise<{ ok: true; token: string } | { ok: false; reason: string }>;

/** The production seam: the daemon's App identity (GH_APP_*), minted for remudero-site only. */
export function appCloneToken(env: NodeJS.ProcessEnv = process.env, mint: typeof mintScopedToken = mintScopedToken): SiteCloneToken {
  return async (ownerRepo) => {
    const minted = await mint(ownerRepo, 10 * 60_000, { env }).catch((error: unknown) => ({ ok: false, reason: String(error), token: undefined }));
    return minted.ok && minted.token ? { ok: true, token: minted.token } : { ok: false, reason: minted.reason ?? "no token returned" };
  };
}

/** Clone into fresh scratch: no repository exists to pin yet, so the leaf's config hardening is applied by hand.
 *  A token reaches git only as a child-env extraheader, never argv or `.git/config` (W1-T14779). */
function siteClone(spawn: NonNullable<PreflightFastDeps["spawn"]>, cwd: string, url: string, target: string, token?: string) {
  const { GIT_DIR: _gitDir, GIT_WORK_TREE: _workTree, ...env } = hostWorktreeGitEnv({
    worktree: cwd, gitDir: join(cwd, ".git"), source: "git-directory" });
  if (token !== undefined) {
    const index = Number(env.GIT_CONFIG_COUNT ?? 0);
    env[`GIT_CONFIG_KEY_${index}`] = "http.https://github.com/.extraheader";
    env[`GIT_CONFIG_VALUE_${index}`] = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`;
    env.GIT_CONFIG_COUNT = String(index + 1);
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return spawn("git", ["clone", "--quiet", "--single-branch", "--branch", SITE_IMPORT_BASE, url, target], { cwd, env });
}

/** The App installation's write capability on the site, proven by a token scoped to it alone. */
export type SiteWriteProof = (ownerRepo: string) => Promise<{ ok: true; token?: string } | { ok: false; reason: string; missing: string[] }>;

/** The production proof: the daemon's SERVICE App identity (GH_APP_*), minted for remudero-site only. */
export function appWriteProof(env: NodeJS.ProcessEnv = process.env, mint: typeof mintScopedToken = mintScopedToken): SiteWriteProof {
  return async (ownerRepo) => {
    const proof = await plannerPrWriteToken({ appId: env[GH_APP_ID_ENV] ?? "", installationId: env[GH_APP_INSTALLATION_ID_ENV] ?? "",
      keyPath: env[GH_APP_PRIVATE_KEY_PATH_ENV] ?? "" }, ownerRepo, { mint });
    return proof.ok ? { ok: true, token: proof.token } : { ok: false, reason: proof.reason, missing: proof.missing };
  };
}

/**
 * W1-T16015: the publish runs on the token the proof just minted, scoped to the site alone. The pass's
 * ambient GH_TOKEN was minted when its GitHub pass renewed it last; on 2026-12-04 the pass ran 04:17Z to
 * 06:05Z, its renewal stopped with the GitHub pass, and the push at 06:05Z failed "Bad credentials (HTTP 401)".
 */
export function siteTokenFetch(token: string | undefined, json: typeof ghJson = ghJson): GhApiFetcher {
  if (token === undefined) return json;
  return (args, onRateLimit) => json(args, onRateLimit, execFileSync, { ...process.env, GH_TOKEN: token });
}

async function runGit(args: string[], cwd: string): Promise<SiteImportRun> {
  try {
    return { status: 0, stdout: await hostWorktreeGitAsync(cwd, args, { timeout: 180_000, maxBuffer: 16 * 1024 * 1024 }), stderr: "" };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
    return { status: failed.status ?? null, stdout: String(failed.stdout ?? ""), stderr: String(failed.stderr ?? error) };
  }
}

function readReleases(siteDir: string): SiteRelease[] | string {
  try {
    const history = JSON.parse(readFileSync(join(siteDir, "data", "model-field-note-history.json"), "utf8")) as { releases?: unknown };
    if (!Array.isArray(history.releases)) return "site-history-malformed";
    return history.releases as SiteRelease[];
  } catch (error) {
    return `site-history-unreadable: ${(error as NodeJS.ErrnoException).code ?? String(error)}`;
  }
}

/** The changed paths of the staged checkout; anything outside data/ or any deletion is a refusal. */
async function stagedFiles(siteDir: string): Promise<string[] | string> {
  const status = await runGit(["status", "--porcelain=v1", "--untracked-files=all"], siteDir);
  if (status.status !== 0) return `git-status-failed: ${status.stderr.trim()}`;
  const files: string[] = [];
  for (const line of status.stdout.split("\n").filter(Boolean)) {
    const code = line.slice(0, 2), path = line.slice(3);
    if (!(code === " M" || code === "??") || !/^data\/[A-Za-z0-9._-]+\.json$/.test(path)) return `stage-wrote-outside-data: ${line}`;
    files.push(path);
  }
  return files.length > 0 ? files.sort() : "stage-reported-staged-but-changed-nothing";
}

/** Write the staged files onto ONE branch over REST and keep ONE ready PR open for it. */
async function publish(fetch: GhApiFetcher, siteDir: string, workDir: string,
  releaseId: string, files: string[], summary: string, title: string, branch: string): Promise<Extract<SiteImportOutcome, { state: "staged" }>> {
  const head = await runGit(["rev-parse", "HEAD", "HEAD^{tree}"], siteDir);
  const [baseSha, baseTree] = head.stdout.trim().split("\n");
  if (head.status !== 0 || !baseSha || !baseTree) throw new Error(`git-rev-parse-failed: ${head.stderr.trim()}`);
  const repo = `repos/${SITE_IMPORT_OWNER}/${SITE_IMPORT_REPO}`;
  const post = (path: string, body: unknown): Record<string, unknown> => {
    const input = join(workDir, `request-${path.replaceAll("/", "-")}.json`);
    writeFileSync(input, JSON.stringify(body), { mode: 0o600 });
    return fetch(["api", "--method", "POST", `${repo}/${path}`, "--input", input]) as Record<string, unknown>;
  };
  const tree = post("git/trees", { base_tree: baseTree, tree: files.map((path) => ({ path, mode: "100644", type: "blob",
    content: readFileSync(join(siteDir, path), "utf8") })) });
  if (typeof tree?.sha !== "string") throw new Error("git-tree-write-returned-no-sha");
  const commit = post("git/commits", { message: `${title}\n\nStaged by the core field-trials collector; the fleet reviews it${branch === SITE_CONSENTED_DATA_BRANCH
    ? " and merges it under the owner's standing approval of 2026-12-21" : " and only the owner merges it"}.`,
    tree: tree.sha, parents: [baseSha] });
  if (typeof commit?.sha !== "string") throw new Error("git-commit-write-returned-no-sha");
  try {
    fetch(["api", "--method", "PATCH", `${repo}/git/refs/heads/${branch}`, "-f", `sha=${commit.sha}`, "-F", "force=true"]);
  } catch (error) {
    // The branch does not exist yet (or was deleted after a merge): create it from the same commit.
    const reason = `ref-update-failed: ${String(error)}`;
    try { fetch(["api", "--method", "POST", `${repo}/git/refs`, "-f", `ref=refs/heads/${branch}`, "-f", `sha=${commit.sha}`]); }
    catch (createError) { throw new Error(`${reason}; ref-create-failed: ${String(createError)}`); }
  }
  const open = probeExistingPlanPr(fetch, SITE_IMPORT_OWNER, SITE_IMPORT_REPO, branch);
  if (open !== undefined) {
    fetch(["api", "--method", "PATCH", `${repo}/pulls/${open.prNumber}`, "-f", `title=${title}`, "-f", `body=${summary}`]);
    return { state: "staged", releaseId, pr: "updated", prUrl: open.prUrl, prNumber: open.prNumber, files };
  }
  const created = createPlanPrRest(fetch, SITE_IMPORT_OWNER, SITE_IMPORT_REPO,
    { title, body: summary, head: branch, base: SITE_IMPORT_BASE });
  return { state: "staged", releaseId, pr: "opened", prUrl: created.prUrl, prNumber: created.prNumber, files };
}

/** W1-T14984: who staged a field note, as the site's stage mode requires it (remudero-site lib/model-field-note.ts). */
export const FIELD_NOTE_STAGED_BY = "field-trials-collector";

/**
 * W1-T14984: the exporter's note with the collector stamps the site's `--daily-stage` parser demands. The site accepts
 * only its exact collector-staged key set (`stagedBy: "field-trials-collector"`, `stagedAt`, `publishedAt`, ordered
 * asOf <= stagedAt <= publishedAt <= now) and stamps nothing itself, so a bare note was refused on every pass
 * ("invalid schema, rights, coverage or disclosure cell"). Both stamps are this pass's own time; no review field is
 * ever written, because the owner's merge of the site PR is the review.
 */
export function collectorStagedNote<T extends { asOf: string }>(note: T, nowIso: string):
  T & { stagedBy: typeof FIELD_NOTE_STAGED_BY; stagedAt: string; publishedAt: string } {
  const at = fixedClock(Date.parse(nowIso)).iso();
  return { ...note, stagedBy: FIELD_NOTE_STAGED_BY, stagedAt: at, publishedAt: at };
}

/**
 * The acceptance block of a daily import PR whose summary carries none: one discriminating `grep:` proof per staged
 * JSON file that names this pass's `asOf`, so the site's review has a criterion that passes at the head and fails on
 * main. A site-written field note summary brings its own block and is left as it is.
 */
export function aggregateAcceptance(siteDir: string, files: readonly string[], summary: string): string {
  if (/^#{2,3} Acceptance\s*$/m.test(summary)) return summary;
  const criteria = files.flatMap((file) => {
    if (!file.endsWith(".json")) return [];
    let asOf: unknown;
    try { asOf = (JSON.parse(readFileSync(join(siteDir, file), "utf8")) as { asOf?: unknown })?.asOf; }
    catch {
      // Deliberate skip: an unreadable or non-JSON file yields no criterion, and absence and failure coincide here,
      // because the other staged files still prove the PR and the site's review judges whatever block remains.
      return [];
    }
    return typeof asOf === "string" && /^[0-9TZ:.-]+$/.test(asOf)
      ? [`- ${file} carries this pass's aggregate | grep: "asOf": "${asOf}" in ${file}`] : [];
  });
  return criteria.length === 0 ? summary : `${summary.replace(/\n*$/, "\n")}\n### Acceptance\n${criteria.join("\n")}\n`;
}

/** Clone site main into `siteDir`; the reason when it could not be. */
async function checkoutSite(spawn: NonNullable<PreflightFastDeps["spawn"]>, workDir: string, siteDir: string,
  deps: NonNullable<Parameters<typeof syncFieldNoteSiteImport>[1]>): Promise<string | undefined> {
  const url = deps.siteUrl ?? `https://github.com/${SITE_IMPORT_OWNER}/${SITE_IMPORT_REPO}.git`;
  // A local fixture URL needs no credential; the private site on github.com does.
  const tokenSource = deps.cloneToken ?? (deps.siteUrl === undefined ? appCloneToken() : undefined);
  const minted = tokenSource === undefined ? undefined : await tokenSource(`${SITE_IMPORT_OWNER}/${SITE_IMPORT_REPO}`);
  if (minted !== undefined && !minted.ok) return `site-clone-token-unavailable: ${minted.reason}`;
  const clone = siteClone(spawn, workDir, url, siteDir, minted?.token);
  const cloneError = minted?.token === undefined ? clone.stderr.trim() : clone.stderr.trim().split(minted.token).join("<token>");
  return clone.status === 0 ? undefined : `git-clone-exit-${clone.status}: ${cloneError}`;
}

/** W1-T10878: `--guidance` with no import. Build the candidate against the copy published on site main; the site is only read. */
export async function buildGuidanceFromSite(workRoot: string, build: NonNullable<SiteImportInput["modelGuidance"]>,
  deps: Parameters<typeof syncFieldNoteSiteImport>[1] = {}): Promise<ModelGuidanceResult> {
  mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  const workDir = mkdtempSync(join(workRoot, "site-guidance-"));
  try {
    const siteDir = join(workDir, "site");
    const reason = await checkoutSite(deps.spawn ?? defaultStageSpawn, workDir, siteDir, deps);
    return reason === undefined ? await build(publishedGuidance(siteDir)) : { state: "withheld", reason: `site-checkout-failed: ${reason}` };
  } catch (error) {
    return { state: "withheld", reason: `guidance-failed: ${error instanceof Error ? error.message : String(error)}` };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

type SiteImportDeps = Pick<PreflightFastDeps, "spawn"> & { fetch?: GhApiFetcher; siteUrl?: string; writeProof?: SiteWriteProof; cloneToken?: SiteCloneToken;
  withheld?: (text: string) => boolean };

/**
 * One pass of the daily site import: fresh site main, the figures on their PR, then the guidance on its own.
 * Every outcome is a value, never a throw.
 */
export async function syncFieldNoteSiteImport(input: SiteImportInput, deps: SiteImportDeps = {}): Promise<SiteImportOutcome> {
  mkdirSync(input.workRoot, { recursive: true, mode: 0o700 });
  const workDir = mkdtempSync(join(input.workRoot, "site-import-"));
  try {
    const siteDir = join(workDir, "site");
    const reason = await checkoutSite(deps.spawn ?? defaultStageSpawn, workDir, siteDir, deps);
    if (reason !== undefined) return { state: "site-checkout-failed", reason };
    const figures = await shipFigures(siteDir, workDir, input, deps);
    return input.modelGuidance === undefined ? figures : { ...figures, modelGuidance: await shipGuidance(siteDir, workDir, input.modelGuidance, deps) };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/** The exporter after its released windows, the site's own stage mode, and — only on `staged` — one open import PR. */
async function shipFigures(siteDir: string, workDir: string, input: SiteImportInput, deps: SiteImportDeps): Promise<FiguresOutcome> {
  const withheld = deps.withheld ?? namesWithheldModel;
  const spawn = deps.spawn ?? defaultStageSpawn;
  const released = readReleases(siteDir);
  if (typeof released === "string") return { state: "site-checkout-failed", reason: released };
  const exported = input.exportCandidate(released);
  // The daily aggregates the site's own scripts derive; each rides in the one reviewed PR.
  const deriveAggregates = async () => {
    // W1-T14985: the verified outcome, derived by the site's own script.
    const verifiedOutcome = input.verifiedOutcome === undefined ? undefined
      : deriveVerifiedOutcome(spawn, siteDir, workDir, withheld, input.verifiedOutcome, input.nowIso);
    // W1-T15907: the Decision models artifact, derived by the site's own script.
    const decisionModels = input.decisionModels === undefined ? undefined
      : deriveFromInput(spawn, siteDir, workDir, { script: SITE_DECISION_MODELS_SCRIPT, file: SITE_DECISION_MODELS_FILE }, input.decisionModels, input.nowIso);
    // W1-T16225: the Cross-lab review artifact, derived by the site's own script.
    const crossLabReview = input.crossLabReview === undefined ? undefined
      : deriveFromInput(spawn, siteDir, workDir, { script: SITE_CROSS_LAB_REVIEW_SCRIPT, file: SITE_CROSS_LAB_REVIEW_FILE }, input.crossLabReview, input.nowIso);
    // W1-T17712: the registered model trials, derived by the site's own script.
    const modelTrials = input.modelTrials === undefined ? undefined
      : deriveFromInput(spawn, siteDir, workDir, { script: SITE_MODEL_TRIALS_SCRIPT, file: SITE_MODEL_TRIALS_FILE }, input.modelTrials, input.nowIso);
    const fixLineage = input.fixLineage === undefined ? undefined : writeFixLineage(siteDir, input.fixLineage, input.nowIso);
    const written = [verifiedOutcome, decisionModels, crossLabReview, modelTrials, fixLineage].some((write) => write?.state === "written");
    return { written, verifiedOutcome, decisionModels, crossLabReview, modelTrials, fixLineage,
      fields: { ...(fixLineage === undefined ? {} : { fixLineage }), ...(verifiedOutcome === undefined ? {} : { verifiedOutcome }), ...(decisionModels === undefined ? {} : { decisionModels }),
        ...(crossLabReview === undefined ? {} : { crossLabReview }), ...(modelTrials === undefined ? {} : { modelTrials }) } };
  };
  const withAggregateLines = (head: string, aggregates: Awaited<ReturnType<typeof deriveAggregates>>): string => {
    const lines = [aggregates.fixLineage === undefined ? undefined : aggregates.fixLineage.state === "written"
      ? `- Fix lineage: ${SITE_FIX_LINEAGE_FILE} derived from consented core replays (consent at ${aggregates.fixLineage.consentAt}).\n`
      : `- Fix lineage: not written (${aggregates.fixLineage.reason}).\n`,
      aggregates.verifiedOutcome === undefined ? undefined : verifiedOutcomeLine(aggregates.verifiedOutcome),
      aggregates.decisionModels === undefined ? undefined : decisionModelsLine(aggregates.decisionModels),
      aggregates.crossLabReview === undefined ? undefined : crossLabReviewLine(aggregates.crossLabReview),
      aggregates.modelTrials === undefined ? undefined : modelTrialsLine(aggregates.modelTrials)];
    return lines.reduce<string>((text, line) => line === undefined ? text : `${text.replace(/\n*$/, "\n")}${line}`, head);
  };
  const ship = async (releaseId: string, files: string[], summary: string, fields: object, stagedNote: boolean): Promise<SiteImportOutcome> => {
    // The last check before anything leaves the host: the finished files and the PR text, whatever wrote them.
    const named = files.filter((file) => withheld(readFileSync(join(siteDir, file), "utf8")));
    if (withheld(summary)) named.push("the PR text");
    if (named.length > 0) {
      return { state: "refused", by: "withheld-models", releaseId, reason: `names a model whose results may not be published yet: ${named.join(", ")}` };
    }
    const proof = await (deps.writeProof ?? appWriteProof())(`${SITE_IMPORT_OWNER}/${SITE_IMPORT_REPO}`);
    if (!proof.ok) return { state: "site-grant-missing", releaseId, reason: proof.reason, missing: proof.missing, grant: SITE_IMPORT_GRANT };
    try {
      const branch = siteImportBranchFor(files);
      const title = stagedNote ? `feat(field-trials): stage daily field note ${releaseId}` : `feat(field-trials): refresh daily field-trials data ${releaseId}`;
      const body = aggregateAcceptance(siteDir, files, withPublicationLine(summary, branch));
      return { ...await publish(deps.fetch ?? siteTokenFetch(proof.token), siteDir, workDir, releaseId, files, body, title, branch), ...fields };
    }
    catch (error) {
      const reason = String(error instanceof Error ? error.message : error);
      return { state: "publish-failed", releaseId, reason, grant: SITE_IMPORT_GRANT };
    }
  };
  if (exported.state !== "candidate") {
    if (exported.state === "refused") return { state: "refused", by: "exporter", reason: exported.reason };
    // A day with no field note still refreshes the aggregates: they ship alone, and each says what it wrote or why not.
    const aggregates = await deriveAggregates();
    if (!aggregates.written) return { state: "withheld", reason: exported.reason, ...aggregates.fields };
    const files = await stagedFiles(siteDir);
    if (files === "stage-reported-staged-but-changed-nothing") return { state: "withheld", reason: exported.reason, ...aggregates.fields };
    const releaseId = `data-${input.nowIso.slice(0, 10)}`;
    if (typeof files === "string") return { state: "stage-failed", releaseId, reason: files };
    const summary = withAggregateLines(`## Daily field-trials data: ${releaseId}\n\n- No field note this pass (${exported.reason}).\n`
      + OWNER_PUBLICATION_LINE + "\n", aggregates);
    return await ship(releaseId, files, summary, aggregates.fields, false);
  }
  const releaseId = exported.note.releaseId;
  let script: string;
  try { script = readFileSync(join(siteDir, SITE_STAGE_SCRIPT), "utf8"); }
  catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? String(error);
    return reason === "ENOENT" ? { state: "site-stage-mode-unavailable", releaseId }
      : { state: "stage-failed", releaseId, reason: `stage-script-unreadable: ${reason}` };
  }
  if (!script.includes("--daily-stage")) return { state: "site-stage-mode-unavailable", releaseId };
  // The site stage mode owns every publication and review stamp.
  const candidatePath = join(workDir, "candidate.json"), summaryPath = join(workDir, "summary.md");
  writeFileSync(candidatePath, JSON.stringify(collectorStagedNote(exported.note, input.nowIso)), { mode: 0o600 });
  const stage = spawn(process.execPath, ["--experimental-strip-types", SITE_STAGE_SCRIPT, "--daily-stage", candidatePath, summaryPath], { cwd: siteDir });
  const line = stage.stdout.trim().split("\n").at(-1) ?? "";
  let reported: { outcome?: string; reason?: string } = {};
  try { reported = JSON.parse(line) as typeof reported; }
  catch (error) {
    const reason = `stage-output-not-json: ${String(error)}`;
    if (stage.status === SITE_STAGE_EXIT.staged) return { state: "stage-failed", releaseId, reason };
  }
  const unchanged = stage.status === SITE_STAGE_EXIT.unchanged;
  if (stage.status === SITE_STAGE_EXIT.refused) {
    return { state: "refused", by: "site", releaseId, reason: reported.reason ?? `stage-refused: ${stage.stderr.trim()}` };
  }
  if (!unchanged && (stage.status !== SITE_STAGE_EXIT.staged || reported.outcome !== "staged")) {
    return { state: "stage-failed", releaseId, reason: `stage-exit-${stage.status}: ${stage.stderr.trim() || line}` };
  }
  if (!unchanged) {
    const noted = await stagedFiles(siteDir);
    if (typeof noted === "string") return { state: "stage-failed", releaseId, reason: noted };
  }
  const aggregates = await deriveAggregates();
  const outcomeFields = aggregates.fields;
  if (unchanged && !aggregates.written) return { state: "unchanged", releaseId, ...outcomeFields };
  const files = await stagedFiles(siteDir);
  if (unchanged && files === "stage-reported-staged-but-changed-nothing") return { state: "unchanged", releaseId, ...outcomeFields };
  if (typeof files === "string") return { state: "stage-failed", releaseId, reason: files };
  const staged = unchanged ? `## Daily field-trials data: ${releaseId}\n\n- The field note is unchanged.\n`
    + OWNER_PUBLICATION_LINE + "\n" : readFileSync(summaryPath, "utf8");
  return await ship(releaseId, files, withAggregateLines(staged, aggregates), outcomeFields, !unchanged);
}
