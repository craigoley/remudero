/**
 * lib/field-trials-field-note.ts — W1-T10831: CORE'S PRODUCER FOR THE SITE'S model-field-note-v1.
 *
 * The site (craigoley/remudero-site, lib/model-field-note.ts parseModelFieldNote, imported by
 * scripts/import-model-field-note.mjs) publishes observational per-model x task-class coverage. This
 * module turns the private field-trials-flow-v1 snapshot's adoption cells into a CANDIDATE for it:
 * an envelope whose state is `candidate-unreviewed`, holding a note body that leaves reviewedBy,
 * reviewedAt and publishedAt (or the site stage mode's stagedBy/stagedAt) to the site. Core never
 * stamps a review; the owner's merge of the site's import PR is the review.
 *
 * DISCLOSURE is the SITE's rule, pinned here, not core's SMALL_CELL_MIN: a row needs at least twice
 * the site's minimum cell of assignments, and each count it shows, like that count's complement, is 0
 * or at least that cell. A row short of assignments is withheld and counted. A figure that fails is
 * hidden and its row stays (W1-T19181); see `suppressModel` for the figures hidden to protect another.
 * More rows than the site admits keep a deterministic subset. CONSENT needs both a live core receipt and an active aggregate-public entry in the pinned
 * site registry revision. No host, instance, task, assignment, account, path or prompt enters the
 * note; source labels in the envelope are salted pseudonyms. Falsifier:
 * test/routing/the-field-note-exporter-writes-a-site-candidate.test.ts.
 */
import { createHash, createHmac } from "node:crypto";
import { fixedClock } from "./clock.js";
import { rotationStampIso } from "./ledger-union.js";
import { namesWithheldModel } from "./withheld-models.js";

/** Counts per selected model; outcome availability is independent of failure attribution. */
export interface AdoptionSelectedCell { assigned: number; servedKnown: number; callOutcomeKnown: number;
  verifiedOutcomes: number; verifiedSuccesses: number }

/** Why a read is partial when it met more used lines than one JavaScript Set can hold (16,777,216). */
export const LEDGER_LINES_FULL_REASON = "ledger-source-line-limit";
/** Why a source has no ledger here at all: it was never read, so nothing is claimed for it. */
export const LEDGER_NOT_PROVIDED_REASON = "ledger-not-provided-on-this-host";

/** What a source's ledger read says about its own completeness. */
export interface SourceLedgerCoverage { state: "observed" | "observed-partial" | "unavailable"; reason: string | null; unreadSources: number;
  unreadArchives?: readonly string[]; newestTs: string | null }

/**
 * W1-T18886: the instant from which a source's rows are not all there, or null when every row since `fromMs` was read.
 * A quiet source is complete however old its newest row is: only an unread file, a full Set or a failed read ends one.
 * An unread archive cut before `fromMs` holds nothing newer, so it does not count.
 */
export function sourceEndsAt(ledger: SourceLedgerCoverage | undefined, fromMs: number): number | null {
  if (ledger === undefined) return null;
  if (ledger.state === "unavailable") return fromMs;
  const cuts = (ledger.unreadArchives ?? []).map((name) => Date.parse(rotationStampIso(name) ?? "")).filter((at) => !(at < fromMs));
  const unnamed = ledger.unreadSources > (ledger.unreadArchives?.length ?? 0);
  if (cuts.length === 0 && !unnamed && ledger.reason !== LEDGER_LINES_FULL_REASON) return null;
  return Math.max(fromMs, Math.min(ledger.newestTs === null ? fromMs : Date.parse(ledger.newestTs), ...cuts.filter(Number.isFinite)));
}

/** Snapshot projection consumed by the exporter; the snapshot producer depends on this contract. */
export interface FieldNoteSnapshot {
  asOf: string;
  state: "observed" | "observed-partial" | "unavailable";
  provenance: { sources: { label: string; repo: string; ledger?: SourceLedgerCoverage }[] };
  families: { adoption: Record<string, { inputHash: string; cells: { bySelected: Record<string, AdoptionSelectedCell> } }> };
  privateKeys: string[];
}

export const MODEL_FIELD_NOTE_SCHEMA = "model-field-note-v1" as const;
export const FIELD_NOTE_CANDIDATE_VERSION = "model-field-note-candidate-v1" as const;
export const FIELD_NOTE_WINDOWS_VERSION = "field-note-windows-v1" as const;
/** PRIMARY CONTROL (a pinned contract): the site validator's `minCell` (lib/model-field-note.ts). */
export const SITE_MIN_CELL = 10;
/** PRIMARY CONTROL (a pinned contract): the site validator's row ceiling; rows past it are withheld and counted. */
export const SITE_ROW_LIMIT = 24;
/** PINNED CONTRACT: the site validator's `safeId`, which every modelId, taskClass, repo and releaseId must match. */
export const SITE_SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/** The site's consent registry shape (lib/field-trials-consent.ts). */
export interface SiteConsentRegistry {
  revision: string;
  entries: readonly { repository: string; state: "active" | "revoked"; scope: "aggregate-public"; approvedOn: string;
    approvedBy: "owner" }[];
}

/** The registry revision core pins by default, copied from the site; `--site-registry` names a newer one. */
export const PINNED_SITE_CONSENT_REGISTRY: SiteConsentRegistry = {
  revision: "owner-2026-09-25-v1",
  entries: [
    { repository: "remudero", state: "active", scope: "aggregate-public", approvedOn: "2026-09-25", approvedBy: "owner" },
    { repository: "remudero-console", state: "active", scope: "aggregate-public", approvedOn: "2026-09-25", approvedBy: "owner" },
    { repository: "remudero-site", state: "active", scope: "aggregate-public", approvedOn: "2026-09-25", approvedBy: "owner" },
  ],
};

export interface ModelFieldNoteRow {
  modelId: string;
  taskClass: string;
  assigned: number;
  /** Null when the figure is hidden, for its own small count or to protect another row's. */
  servedObserved: number | null;
  callOutcomeObserved: number | null;
  verified: { state: "unavailable"; reason: "no-verified-outcome-join" }
    | { state: "hidden" }
    | { state: "observed"; outcomes: number; successes: number };
}

/** The note body without the review fields the site stamps. */
export interface ModelFieldNoteBody {
  schema: typeof MODEL_FIELD_NOTE_SCHEMA;
  releaseId: string;
  status: "published";
  publicationScope: "public-opt-in";
  evidence: "observational";
  windowStart: string;
  windowEnd: string;
  asOf: string;
  sourceDigest: string;
  sourceRepos: string[];
  consentRegistryRevision: string;
  rows: ModelFieldNoteRow[];
}

export interface ModelFieldNoteCandidate {
  version: typeof FIELD_NOTE_CANDIDATE_VERSION;
  state: "candidate-unreviewed";
  createdAt: string;
  snapshotAsOf: string;
  disclosure: { minCell: number; minAssigned: number; rowLimit: number };
  sources: { source: string; receiptHash: string }[];
  withheld: { cells: number; reasons: Record<string, number>; sources: { source: string; reason: string }[] };
  servedModelGap: { assigned: number; servedObserved: number;
    rows: { modelId: string; taskClass: string; assigned: number; servedObserved: number; servedUnknown: number }[] };
  note: ModelFieldNoteBody;
}

export interface FieldNoteWindow {
  releaseId: string;
  windowStart: string;
  windowEnd: string;
  sourceRepos: string[];
  sourceDigest: string;
  consentReceipts: string[];
  createdAt: string;
}

/** Private: every window core exported, so the next one starts where the last ended. */
export interface FieldNoteWindows {
  version: typeof FIELD_NOTE_WINDOWS_VERSION;
  windows: FieldNoteWindow[];
}

export type ModelFieldNoteResult =
  | { state: "candidate"; candidate: ModelFieldNoteCandidate; window: FieldNoteWindow }
  | { state: "withheld" | "refused"; reason: string; withheld?: ModelFieldNoteCandidate["withheld"] };

export interface ModelFieldNoteInput {
  snapshot: FieldNoteSnapshot;
  consent: { version: "field-trials-consent-v1"; repos: { repo: string; rights: "private" | "aggregate-opt-in" | "public-benchmark";
    receipt: string; revoked?: boolean; publicSourceUrl?: string }[] } | string | null;
  registry: SiteConsentRegistry | string;
  windows: FieldNoteWindows;
  salt: string;
  nowIso: string;
  /** A model whose vendor has not released its results never becomes a row (lib/withheld-models.ts). */
  withheldModel?: (model: string) => boolean;
}

const DAY_MS = 86_400_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function msIso(ms: number): string {
  return fixedClock(ms).iso();
}

type ModelCell = { modelId: string; taskClass: string } & AdoptionSelectedCell;

/** The three figures of a row, each as the counts it splits the row's assignments into. */
const FIGURES = {
  served: (cell: AdoptionSelectedCell) => [cell.servedKnown, cell.assigned - cell.servedKnown],
  callOutcome: (cell: AdoptionSelectedCell) => [cell.callOutcomeKnown, cell.assigned - cell.callOutcomeKnown],
  verified: (cell: AdoptionSelectedCell) => [cell.verifiedSuccesses, cell.verifiedOutcomes - cell.verifiedSuccesses,
    cell.assigned - cell.verifiedOutcomes],
} as const;
type Figure = keyof typeof FIGURES;
/** One harmless figure in this many is hidden too, so that a hidden figure doesn't prove a small count. */
const DECOY_ONE_IN = 5;
const small = (value: number) => value > 0 && value < SITE_MIN_CELL;
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

/**
 * Whether a reader who knows the model's exact totals still can't narrow a hidden count down. Taking the shown
 * rows from those totals leaves `left`, the sums over the hidden rows and the rows the note leaves out. Each
 * hidden count then lies between what the other rows can't hold and what its own row can (the Frechet bounds,
 * exact for a table with known margins), and that range must span at least the site's minimum cell. A sum of
 * zero says nothing small. The rows left out are one more row; with no row hidden, the totals give their sum away,
 * so it must not be small. Every input here is one the reader could have too, so the answer tells them nothing.
 */
function hiddenCountsStayUnknown(hidden: readonly ModelCell[], leftOut: readonly ModelCell[], figure: Figure): boolean {
  const counts = FIGURES[figure];
  const sums = (cells: readonly ModelCell[]) => cells.map(counts).reduce<number[]>((total, parts) =>
    parts.map((value, i) => value + (total[i] ?? 0)), []);
  const left = sums([...hidden, ...leftOut]);
  const assignedLeft = sum([...hidden, ...leftOut].map((cell) => cell.assigned));
  const wideEnough = (assigned: number, i: number) =>
    Math.min(assigned, left[i]!) - Math.max(0, left[i]! - (assignedLeft - assigned)) >= SITE_MIN_CELL;
  if (hidden.length === 0) return !left.some(small);
  const margins = [...hidden.map((cell) => cell.assigned), sum(leftOut.map((cell) => cell.assigned))].filter((margin) => margin > 0);
  return left.every((total, i) => total === 0 || margins.every((margin) => wideEnough(margin, i)));
}

/**
 * Choose what one model's rows show (W1-T19181). First the rows: when the assignments the note leaves out would
 * themselves be a small count, the smallest row joins them. Then each figure: hide it where one of its counts is
 * small and in a keyed one in five of the others, then go on in the next smallest row until no hidden count can be
 * worked out. The keyed ones matter because this rule is public: without them a hidden figure would prove a small
 * count, and two that add up to 18 would both be 9. With them, any set of hidden rows can come from any counts that
 * fit the totals. When a figure is hidden in every row, the note says nothing about it, so nothing is left to hide.
 */
function suppressModel(candidates: readonly ModelCell[], leftOut: readonly ModelCell[],
  decoy: (figure: Figure, taskClass: string) => boolean): { rows: ModelFieldNoteRow[]; dropped: number } {
  const bySize = [...candidates].sort((a, b) => a.assigned - b.assigned || a.taskClass.localeCompare(b.taskClass));
  const out = [...leftOut];
  while (bySize.length > 0 && small(sum(out.map((cell) => cell.assigned)))) out.push(bySize.shift()!);
  const hiddenIn = (figure: Figure): Set<ModelCell> => {
    const hidden = new Set(bySize.filter((cell) => FIGURES[figure](cell).some(small) || decoy(figure, cell.taskClass)));
    for (const next of bySize) {
      if (hiddenCountsStayUnknown([...hidden], out, figure)) break;
      hidden.add(next);
    }
    return hidden;
  };
  const [served, callOutcome, verified] = [hiddenIn("served"), hiddenIn("callOutcome"), hiddenIn("verified")];
  const rows = bySize.map((cell): ModelFieldNoteRow => ({ modelId: cell.modelId, taskClass: cell.taskClass, assigned: cell.assigned,
    servedObserved: served.has(cell) ? null : cell.servedKnown,
    callOutcomeObserved: callOutcome.has(cell) ? null : cell.callOutcomeKnown,
    verified: verified.has(cell) ? { state: "hidden" } : cell.verifiedOutcomes > 0
      ? { state: "observed", outcomes: cell.verifiedOutcomes, successes: cell.verifiedSuccesses }
      : { state: "unavailable", reason: "no-verified-outcome-join" } }));
  return { rows, dropped: candidates.length - bySize.length };
}

export function parseSiteConsentRegistry(value: unknown): SiteConsentRegistry | string {
  const registry = record(value);
  if (typeof registry?.revision !== "string" || registry.revision.length === 0 || !Array.isArray(registry.entries)) return "site-registry-invalid";
  const valid = registry.entries.every((entry) => {
    const item = record(entry);
    return typeof item?.repository === "string" && SITE_SAFE_ID_RE.test(item.repository)
      && (item.state === "active" || item.state === "revoked") && item.scope === "aggregate-public";
  });
  return valid ? registry as unknown as SiteConsentRegistry : "site-registry-invalid";
}

/** Only a validated record can establish prior windows; the reader handles a missing file. */
export function parseFieldNoteWindows(value: unknown): FieldNoteWindows | string {
  const windows = record(value);
  if (windows?.version !== FIELD_NOTE_WINDOWS_VERSION || !Array.isArray(windows.windows)
    || !windows.windows.every((entry) => typeof record(entry)?.windowEnd === "string"
      && Number.isFinite(Date.parse(String(record(entry)!.windowEnd))))) return "field-note-windows-invalid";
  return windows as unknown as FieldNoteWindows;
}

/** The site names repositories bare; core names them owner/repo. */
function siteRepoOf(repo: string): string {
  return repo.split("/").at(-1)!.toLowerCase();
}

/** Every string the candidate carries, keys included, for the private-key scan. */
function candidateStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) candidateStrings(item, out);
  else if (record(value)) for (const [key, item] of Object.entries(value as Record<string, unknown>)) { out.push(key); candidateStrings(item, out); }
  return out;
}

/**
 * Build the site candidate from one snapshot. Rows are selected model x task class over whole UTC days
 * from the end of the last exported window (or the first observed day) to the start of the snapshot's
 * own, still-partial, UTC day. Pure: the caller reads and writes every file.
 */
export function buildModelFieldNoteCandidate(input: ModelFieldNoteInput): ModelFieldNoteResult {
  const { snapshot, consent, registry, windows, salt, nowIso } = input;
  if (consent === null) return { state: "withheld", reason: "no-consent-receipt" };
  if (typeof consent === "string") return { state: "withheld", reason: consent };
  if (typeof registry === "string") return { state: "withheld", reason: registry };
  if (snapshot.state === "unavailable") return { state: "refused", reason: "snapshot-unavailable" };
  const pseudonym = (value: string) => `src-${createHmac("sha256", salt).update(value).digest("hex").slice(0, 12)}`;
  const siteEntries = new Map(registry.entries.map((entry) => [entry.repository, entry]));
  const included = new Map<string, string>();
  const sources: ModelFieldNoteCandidate["sources"] = [];
  const receipts: string[] = [];
  const withheldSources: ModelFieldNoteCandidate["withheld"]["sources"] = [];
  for (const source of snapshot.provenance.sources) {
    const grant = consent.repos.find((entry) => entry.repo.toLowerCase() === source.repo.toLowerCase() && entry.revoked !== true
      && entry.rights === "aggregate-opt-in");
    const siteRepo = siteRepoOf(source.repo);
    const site = siteEntries.get(siteRepo);
    const reason = grant === undefined ? "no-aggregate-consent"
      : site?.state !== "active" || site.scope !== "aggregate-public" ? "not-active-in-site-registry"
      : source.ledger?.reason === LEDGER_NOT_PROVIDED_REASON ? LEDGER_NOT_PROVIDED_REASON : null;
    if (reason !== null) { withheldSources.push({ source: pseudonym(source.label), reason }); continue; }
    included.set(source.label, siteRepo);
    const receiptHash = sha256(grant!.receipt);
    receipts.push(receiptHash);
    sources.push({ source: pseudonym(source.label), receiptHash });
  }
  if (included.size === 0) return { state: "withheld", reason: "no-aggregate-consent" };
  const partitions = Object.entries(snapshot.families.adoption).flatMap(([key, partition]) => {
    const [label, , day, taskClass] = key.split("|");
    return included.has(label!) && /^\d{4}-\d\d-\d\d$/.test(day!) ? [{ key, label: label!, dayMs: Date.parse(`${day}T00:00:00.000Z`),
      taskClass: taskClass!, partition }] : [];
  });
  if (partitions.some(({ partition }) => record(partition.cells.bySelected) === undefined)) {
    return { state: "refused", reason: "snapshot-predates-selected-model-cross-tab" };
  }
  const windowEndMs = Math.floor(Date.parse(snapshot.asOf) / DAY_MS) * DAY_MS;
  const priorEnd = windows.windows.map((entry) => Date.parse(entry.windowEnd)).sort((a, b) => b - a)[0];
  const firstDay = partitions.map((entry) => entry.dayMs).sort((a, b) => a - b)[0];
  const windowStartMs = priorEnd ?? firstDay;
  if (windowStartMs === undefined) return { state: "withheld", reason: "no-observed-assignment-day" };
  if (windowStartMs >= windowEndMs) return { state: "withheld", reason: "no-new-whole-utc-day" };
  // W1-T18886: a window is published once and never reopened, so it waits until every source it names was read to its end.
  if (snapshot.provenance.sources.some((source) => included.has(source.label)
    && (sourceEndsAt(source.ledger, windowStartMs) ?? windowEndMs) < windowEndMs)) {
    return { state: "withheld", reason: "source-incomplete-in-window" };
  }
  const inWindow = partitions.filter((entry) => entry.dayMs >= windowStartMs && entry.dayMs < windowEndMs);
  if (inWindow.some(({ partition }) => Object.values(partition.cells.bySelected)
    .some((cell) => cell.verifiedOutcomes === undefined || cell.verifiedSuccesses === undefined))) {
    return { state: "refused", reason: "snapshot-predates-verified-outcome-cross-tab" };
  }
  const totals = new Map<string, ModelCell>();
  const reasons: Record<string, number> = {};
  const withhold = (reason: string) => { reasons[reason] = (reasons[reason] ?? 0) + 1; };
  for (const { taskClass, partition } of inWindow) {
    for (const [modelId, cell] of Object.entries(partition.cells.bySelected)) {
      if ((input.withheldModel ?? namesWithheldModel)(modelId)) continue;
      const id = JSON.stringify([modelId, taskClass]);
      const total = totals.get(id) ?? { modelId, taskClass, assigned: 0, servedKnown: 0, callOutcomeKnown: 0,
        verifiedOutcomes: 0, verifiedSuccesses: 0 };
      total.assigned += cell.assigned;
      total.servedKnown += cell.servedKnown;
      total.callOutcomeKnown += cell.callOutcomeKnown;
      total.verifiedOutcomes += cell.verifiedOutcomes;
      total.verifiedSuccesses += cell.verifiedSuccesses;
      totals.set(id, total);
    }
  }
  // Deterministic: the largest cells first, ties by model then task class.
  const largestFirst = (a: Pick<ModelCell, "assigned" | "modelId" | "taskClass">, b: typeof a) =>
    b.assigned - a.assigned || a.modelId.localeCompare(b.modelId) || a.taskClass.localeCompare(b.taskClass);
  const eligible: ModelCell[] = [];
  for (const total of [...totals.values()].sort(largestFirst)) {
    if (!SITE_SAFE_ID_RE.test(total.modelId)) withhold("model-id-not-site-safe");
    else if (total.taskClass === "unknown" || !SITE_SAFE_ID_RE.test(total.taskClass)) withhold("task-class-unknown-or-unsafe");
    else if (total.assigned < SITE_MIN_CELL * 2) withhold("assigned-below-twice-min-cell");
    else if (eligible.length === SITE_ROW_LIMIT) withhold("row-limit");
    else eligible.push(total);
  }
  const kept = new Set(eligible);
  const publishable: ModelFieldNoteRow[] = [];
  // Keyed by the window's first day, so exporting the same window again hides the same figures.
  const decoyFor = (modelId: string) => (figure: Figure, taskClass: string) => createHmac("sha256", salt)
    .update(JSON.stringify(["decoy", windowStartMs, modelId, taskClass, figure])).digest().readUInt32BE(0) % DECOY_ONE_IN === 0;
  for (const modelId of new Set(eligible.map((cell) => cell.modelId))) {
    const { rows, dropped } = suppressModel(eligible.filter((cell) => cell.modelId === modelId),
      [...totals.values()].filter((cell) => cell.modelId === modelId && !kept.has(cell)), decoyFor(modelId));
    publishable.push(...rows);
    for (let i = 0; i < dropped; i++) withhold("left-out-assignments-small");
  }
  publishable.sort(largestFirst);
  const withheld = { cells: Object.values(reasons).reduce((sum, n) => sum + n, 0), reasons, sources: withheldSources };
  if (publishable.length === 0) return { state: "withheld", reason: "no-publishable-row", withheld };
  const gapRows = publishable.flatMap(({ modelId, taskClass, assigned, servedObserved }) => servedObserved === null ? []
    : [{ modelId, taskClass, assigned, servedObserved, servedUnknown: assigned - servedObserved }]);
  const windowStart = msIso(windowStartMs);
  const windowEnd = msIso(windowEndMs);
  // Keyed: the digest covers the hidden counts too, and an open hash would let a reader test guesses against it.
  const sourceDigest = createHmac("sha256", salt).update(inWindow.map((entry) => `${entry.key}\n${entry.partition.inputHash}`).sort().join("\n")).digest("hex");
  const sourceRepos = [...new Set(included.values())].sort();
  const body: ModelFieldNoteBody = { schema: MODEL_FIELD_NOTE_SCHEMA, releaseId: "", status: "published",
    publicationScope: "public-opt-in", evidence: "observational", windowStart, windowEnd, asOf: msIso(Date.parse(snapshot.asOf)),
    sourceDigest, sourceRepos, consentRegistryRevision: registry.revision, rows: publishable };
  body.releaseId = `fn-${windowStart.slice(0, 10)}-${windowEnd.slice(0, 10)}-${sha256(JSON.stringify(body)).slice(0, 12)}`;
  const candidate: ModelFieldNoteCandidate = { version: FIELD_NOTE_CANDIDATE_VERSION, state: "candidate-unreviewed",
    createdAt: msIso(Date.parse(nowIso)), snapshotAsOf: body.asOf,
    disclosure: { minCell: SITE_MIN_CELL, minAssigned: SITE_MIN_CELL * 2, rowLimit: SITE_ROW_LIMIT }, sources, withheld,
    servedModelGap: { assigned: sum(gapRows.map((row) => row.assigned)),
      servedObserved: sum(gapRows.map((row) => row.servedObserved)), rows: gapRows }, note: body };
  const strings = candidateStrings(candidate);
  if (snapshot.privateKeys.some((key) => key.length >= 6 && strings.some((value) => value.includes(key)))) {
    return { state: "refused", reason: "private-join-key-in-candidate" };
  }
  return { state: "candidate", candidate, window: { releaseId: body.releaseId, windowStart, windowEnd, sourceRepos, sourceDigest,
    consentReceipts: receipts.sort(), createdAt: candidate.createdAt } };
}
