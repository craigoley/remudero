/**
 * W1-T11291 — A MAIN REPAIR'S ACCEPTANCE PROOF IS THE RED SUITE, NEVER A COMMENT LINE.
 *
 * 2026-11-03: #16634 was a correct repair of a red main, yet both local reviews CAPPED it (0/1 proofs executed). The
 * dispatcher had rewritten its inert body to a `grep:` of the repair's FIRST added line, and that line was a `//`
 * comment, which `review.ts` grades `executed_stale`. CAPPED cannot arm, so main stayed red until an operator acted.
 *
 * Two repairs live here, outside `src/run-task.ts` so a test can import them without the CLI entrypoint:
 * the red suites a repair was dispatched for are the proof that fails at the base by construction, and
 * {@link diffAnchor} never anchors on a line the reviewer's own comment classifier reads as a comment.
 */
import { breMetacharsIn } from "./bre-metachars.js";
import { byteGrepPattern, byteStringLineCount, byteStringLineDigest, fileLineCount, fileStateProofText, type FileStateCheck } from "./file-state-proof.js";
import type { AcceptanceCriterion } from "./plan.js";
import { renderAcceptanceBlock } from "./plan-pr-emitter.js";
import { inertAcceptanceProofs } from "./proof-grammar.js";
import {
  acceptanceBlockRegion,
  matchedLinesAreAllComments,
  parseAcceptanceBlock,
  parseWhitelistedProof,
  testFileProofText,
  wrappedGrepPattern,
} from "./review.js";

export type DiffAnchorUnavailableReason = "no-diff" | "unparseable" | "no-safe-candidate";
type AnchoredDiffLine = { kind: "anchored"; path: string; line: string; proof: string };
export type DiffAnchor = AnchoredDiffLine | { kind: "unavailable"; reason: DiffAnchorUnavailableReason };
const DIFF_ANCHOR_MIN_LENGTH = 8;

function escapeGrepLiteral(line: string): string {
  let escaped = "";
  for (const ch of line) {
    if (ch === "\\") escaped += "\\\\";
    else if (ch === "?") escaped += "[?]";
    else if (".[]*^$".includes(ch)) escaped += `\\${ch}`;
    else escaped += ch;
  }
  return escaped;
}

/** Reads a repo-relative path at the head the diff was taken against; `undefined` when it cannot be read. */
export type DiffAnchorFileReader = (path: string) => string | undefined;

/** True when the reviewer's own classifier ({@link matchedLinesAreAllComments}) reads this added line as a comment in
 *  `path`'s language. With the file's text at head and the line's number, the classifier sees the whole file, so a
 *  line inside a block comment is read as one; without them it judges the line alone. */
function addedLineIsComment(path: string, line: string, lineNumber: number | undefined, fileText: string | undefined): boolean {
  if (fileText !== undefined && lineNumber !== undefined) {
    return matchedLinesAreAllComments([`${lineNumber}:${line}`], { pattern: line, fileText, path });
  }
  return matchedLinesAreAllComments([`0:${line}`], { pattern: line, fileText: "", path });
}

/** The first added line eligible to anchor a grep proof. */
export function diffAnchor(diffText: string | undefined, readFile?: DiffAnchorFileReader): DiffAnchor {
  const first = diffAnchorCandidates(diffText, readFile).next();
  if (first.done) return { kind: "unavailable", reason: first.value };
  const { kind, path, line, proof } = first.value;
  return { kind, path, line, proof };
}

/** Added lines eligible for grep, skipping moves and comment-only matches. A candidate may still match at base. */
export function* diffAnchorCandidates(
  diffText: string | undefined,
  readFile?: DiffAnchorFileReader,
  diffBytes?: string,
): Generator<AnchoredDiffLine & { literal: string; byteLine?: string }, DiffAnchorUnavailableReason> {
  if (diffText === undefined || diffText.trim() === "") return "no-diff";
  const added: Array<{ path: string; literal: string; lineNumber: number | undefined; byteLine?: string }> = [];
  const byteLines = diffBytes?.split("\n");
  const removed = new Set<string>();
  let file: string | undefined;
  let sawHeader = false;
  let newLine: number | undefined;
  const hunkHeader = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
  for (const [index, row] of diffText.split("\n").entries()) {
    const raw = row.replace(/\r$/, "");
    if (raw.startsWith("diff --git ")) {
      file = undefined;
      newLine = undefined;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      sawHeader = true;
      const path = raw.slice(4).replace(/^b\//, "").trim();
      file = path === "/dev/null" ? undefined : path;
      continue;
    }
    if (raw.startsWith("--- ")) continue;
    const hunk = hunkHeader.exec(raw);
    if (hunk !== null) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("-") || raw.startsWith("+")) {
      const literal = raw.slice(1);
      const bytes = byteLines?.[index]?.slice(1).replace(/\r$/, "");
      const byteLine = bytes !== undefined && bytes !== Buffer.from(literal, "utf8").toString("latin1") ? bytes : undefined;
      if (raw.startsWith("-")) {
        removed.add(byteLine === undefined ? literal.trim() : `\0${byteLine}`);
        continue;
      }
      if (file) added.push({ path: file, literal, lineNumber: newLine, byteLine });
      if (newLine !== undefined) newLine += 1;
    } else if (raw.startsWith(" ") && newLine !== undefined) newLine += 1;
  }
  if (!sawHeader) return "unparseable";
  const texts = new Map<string, string | undefined>();
  const textAt = (path: string): string | undefined => {
    if (!texts.has(path)) texts.set(path, readFile?.(path));
    return texts.get(path);
  };
  for (const { path, literal, lineNumber, byteLine } of added) {
    const line = literal.trim();
    if (line.length < DIFF_ANCHOR_MIN_LENGTH || removed.has(byteLine === undefined ? line : `\0${byteLine}`)) continue;
    if (byteLine === undefined && /\sin\s/i.test(line)) continue;
    if (!/\.[^/]+$/.test(path) || /\s/.test(path) || path.includes("..")) continue;
    if (addedLineIsComment(path, line, lineNumber, textAt(path))) continue;
    const pattern = byteLine === undefined ? escapeGrepLiteral(line) : byteGrepPattern(byteLine);
    const dialect = byteLine === undefined ? "grep" : "byte grep";
    const proof = `${dialect}: ${pattern} in ${path}`;
    if (parseWhitelistedProof(proof) === null || breMetacharsIn(pattern).blocking.length > 0) continue;
    if (wrappedGrepPattern(proof) !== undefined) continue;
    // The proof must survive the block it is written into, verbatim.
    const roundTrip = parseAcceptanceBlock(renderAcceptanceBlock([{ claim: "anchor", proof }]));
    if (roundTrip.length !== 1 || roundTrip[0].proof !== proof) continue;
    yield { kind: "anchored", path, line, proof, literal, byteLine };
  }
  return "no-safe-candidate";
}

export type MainRepairAcceptanceVerdict =
  | { body: string }
  | { body: string; defect: "inert-proofs" | "no-proofs"; inert: string[]; resolution: "rewritten" }
  | { defect: "inert-proofs" | "no-proofs"; inert: string[]; resolution: "refused"; reason: DiffAnchorUnavailableReason };

/** One `unit test:` criterion per red suite the repair was dispatched for, skipping a proof already in `taken`. A red
 *  suite fails at the base by definition, so this proof discriminates by construction. */
function redSuiteCriteria(
  redTestFiles: readonly string[],
  taken: ReadonlySet<string>,
  proofFor = (path: string) => `unit test: ${path}`,
): AcceptanceCriterion[] {
  const out: AcceptanceCriterion[] = [];
  for (const path of new Set(redTestFiles)) {
    const proof = proofFor(path);
    if (taken.has(proof) || parseWhitelistedProof(proof) === null) continue;
    out.push({ claim: `${path} passes again on the repaired head`, proof });
  }
  return out;
}

/**
 * W1-T8572 / W1-T11291 — a no-test-file worker body, checked BEFORE the dispatcher opens it. A body whose proofs all
 * execute is returned as written. Otherwise its inert bullets are dropped and replaced by, in order: a `unit test:`
 * of each red suite in `redTestFiles` (the `test_files` of `main.repair.located`); failing that, one `grep:` of a
 * non-comment line the pushed fix ADDS ({@link diffAnchor}); with neither the body is refused.
 */
export function mainRepairAcceptanceFor(args: {
  body: string;
  diffText: string | undefined;
  redTestFiles?: readonly string[];
  readFile?: DiffAnchorFileReader;
}): MainRepairAcceptanceVerdict {
  const { body, diffText, readFile } = args;
  const criteria = parseAcceptanceBlock(body);
  const inert = inertAcceptanceProofs(body);
  if (criteria.length > 0 && inert.length === 0) return { body };
  const defect = criteria.length === 0 ? "no-proofs" : "inert-proofs";
  const inertSet = new Set(inert);
  const kept = criteria.filter((c) => !inertSet.has(c.proof ?? "")) as AcceptanceCriterion[];
  const red = redSuiteCriteria(args.redTestFiles ?? [], new Set(kept.map((c) => c.proof ?? "")));
  let added: AcceptanceCriterion[] = red;
  if (red.length === 0) {
    const anchor = diffAnchor(diffText, readFile);
    if (anchor.kind === "unavailable") return { defect, inert, resolution: "refused", reason: anchor.reason };
    added = [{ claim: `the pushed repair adds this line to ${anchor.path}`, proof: anchor.proof }];
  }
  return { body: withAcceptanceCriteria(body, [...kept, ...added]), defect, inert, resolution: "rewritten" };
}

/** `body` with its Acceptance block replaced by `criteria`, or the block appended when the body has none. */
function withAcceptanceCriteria(body: string, criteria: AcceptanceCriterion[]): string {
  const block = renderAcceptanceBlock(criteria);
  const region = acceptanceBlockRegion(body);
  const lines = body.split("\n");
  return region === undefined
    ? `${body.replace(/\s*$/, "")}\n\n${block}\n`
    : [...lines.slice(0, region.headerLine), block, ...lines.slice(region.endLine)].join("\n");
}

/** The proof executor distinguishes a passing head, a failing head, and an incomplete comparison. */
export type BaseProofGrade = "discriminates" | "stale" | "head-failed" | "unknown";
export type BaseProofGrader = (proof: string) => Promise<BaseProofGrade>;

/** `grep:` requires a match, so a removal-only revert is proved by a changed suite present on both sides, by tree
 *  state, or by {@link removedLineAbsentCriterion}. */
export function revertDiffTestCriteria(diffText: string | undefined): AcceptanceCriterion[] {
  const paths = new Set<string>();
  for (const [, path] of (diffText ?? "").matchAll(/^--- a\/[^\r\n]+\r?\n\+\+\+ b\/(\S+)\r?$/gm)) {
    paths.add(path!);
  }
  return redSuiteCriteria([...paths], new Set(), testFileProofText).filter(({ proof }) => {
    const parsed = parseWhitelistedProof(proof);
    return parsed?.kind === "test" && !parsed.nameFiltered;
  });
}

export interface MainRepairRevertEvidence {
  testFiles?: readonly string[];
  revertDiff?: string;
  revertDiffBytes?: string;
  readFile?: DiffAnchorFileReader;
  readFileBytes?: DiffAnchorFileReader;
  treeChecks?: readonly FileStateCheck[];
}

interface RevertProofGroup {
  kind: "reported-suites" | "diff-anchor" | "diff-suites" | "diff-removal";
  criteria: AcceptanceCriterion[];
  /** W1-T15605: these count only once compared with the merge base, never ungraded. */
  needsComparison?: boolean;
}

function displayRevertPath(path: string): string {
  return JSON.stringify(path).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

function lineCountCriterion(path: string, line: string, text: string | undefined): AcceptanceCriterion | undefined {
  if (text === undefined || /[\0\uFFFD]/.test(text)) return;
  const expected = fileLineCount(text, line);
  const proof = fileStateProofText({ kind: "line-count", path, line, expected });
  if (proof) return { claim: `the revert leaves ${expected} exact match(es) for the changed line in ${displayRevertPath(path)}`, proof };
}

function byteLineCountCriterion(path: string, line: string, text: string | undefined): AcceptanceCriterion | undefined {
  if (text === undefined) return;
  const digest = byteStringLineDigest(line);
  const expected = byteStringLineCount(text, digest);
  const proof = fileStateProofText({ kind: "line-hash-count", path, digest, expected });
  if (proof) return { claim: `the revert leaves ${expected} exact match(es) for the changed line in ${displayRevertPath(path)}`, proof };
}

/** Git's C-quoting of a diff header path: a backslash escape, or three octal digits for one byte. */
function unquoteDiffPath(quoted: string): string {
  const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
  const bytes = Buffer.from(quoted, "utf8").toString("latin1").replace(/\\([0-7]{3}|.)/g, (_, code: string) =>
    code.length === 3 ? String.fromCharCode(parseInt(code, 8)) : (escapes[code] ?? code));
  return Buffer.from(bytes, "latin1").toString("utf8");
}

/** Each line the diff removes from a surviving file, in diff order; a deleted file is one entry with no line. */
function* removedDiffEntries(diff: string | undefined): Generator<{ path: string; line?: string; quoted?: boolean }> {
  let diffPath: string | undefined;
  let path: string | undefined;
  let quoted = false;
  let inHunk = false;
  for (const raw of (diff ?? "").split("\n").map((line) => line.replace(/\r$/, ""))) {
    if (raw.startsWith("diff --git ")) {
      diffPath = /^diff --git a\/(\S+) b\/\1$/.exec(raw)?.[1];
      path = undefined;
      quoted = false;
      inHunk = false;
    } else if (!inHunk && raw.startsWith("deleted file mode ") && diffPath) {
      yield { path: diffPath };
    } else if (!inHunk && raw.startsWith("+++ b/")) {
      path = raw.slice(6).replace(/\t$/, "");
    } else if (!inHunk && raw.startsWith('+++ "b/')) {
      path = unquoteDiffPath(raw.slice(7, raw.lastIndexOf('"')));
      quoted = true;
    } else if (raw.startsWith("@@ ")) {
      inHunk = true;
    } else if (inHunk && path && raw.startsWith("-")) {
      yield { path, line: raw.slice(1), quoted };
    }
  }
}

/** The removed line, trimmed, when it is long enough to tell apart and `text` (the reverted file) holds it nowhere, a
 *  longer line included. */
function distinctiveRemovedLine(removed: string, text: string | undefined): string | undefined {
  const line = removed.trim();
  if (line.length < DIFF_ANCHOR_MIN_LENGTH || /[\0\uFFFD]/.test(line)) return;
  if (text !== undefined && !text.includes(line)) return line;
}

/** W1-T15605: a revert that only takes lines out (under `-U0` each hunk reads `+<n>,0`), where every line that can be
 *  judged is short or still held. Blank lines and unreadable files keep W1-T15040's tree-state proofs. */
function removesNothingDistinctive(diff: string | undefined, readFile: DiffAnchorFileReader): boolean {
  if (/^@@ -\S+ \+\d+(?:,[1-9]\d*)? @@/m.test(diff ?? "")) return false;
  let judged = false;
  for (const { path, line } of removedDiffEntries(diff)) {
    if (!line?.trim()) continue;
    const text = readFile(path);
    if (text === undefined || /[\0\uFFFD]/.test(line) || distinctiveRemovedLine(line, text) !== undefined) return false;
    judged = true;
  }
  return judged;
}

/** `deletedOnly` withholds every surviving file's line count; a deleted file's absence still discriminates. */
function* removedDiffCriteria(diff: string | undefined, readFile: DiffAnchorFileReader, deletedOnly: boolean): Generator<AcceptanceCriterion> {
  for (const { path, line, quoted } of removedDiffEntries(diff)) {
    if (line === undefined) {
      const proof = fileStateProofText({ kind: "absent", path });
      if (proof) yield { claim: `the revert removes ${displayRevertPath(path)}`, proof };
      continue;
    }
    // A quoted header path is left to its tree-state entry.
    if (deletedOnly || quoted) continue;
    const criterion = lineCountCriterion(path, line, readFile(path));
    if (criterion) yield criterion;
  }
}

/** Longer removed lines are not offered: the pattern is one proof line of a PR body and one argv element. */
const ABSENT_LINE_MAX_LENGTH = 512;

/**
 * W1-T15605 — a `grep-absent:` proof of one distinctive line the revert removes. The line is present before the revert
 * by construction, so it discriminates only when the reverted file no longer holds it anywhere: grep matches
 * substrings, so a surviving copy inside a longer line disqualifies it too.
 */
function removedLineAbsentCriterion(diff: string | undefined, readFile: DiffAnchorFileReader): AcceptanceCriterion | undefined {
  for (const { path, line: removed, quoted } of removedDiffEntries(diff)) {
    const line = removed === undefined || quoted ? undefined : distinctiveRemovedLine(removed, readFile(path));
    if (line === undefined || line.length > ABSENT_LINE_MAX_LENGTH || /\sin\s/i.test(line)) continue;
    const criterion = { claim: `the revert removes this line from ${displayRevertPath(path)}`, proof: `grep-absent: ${escapeGrepLiteral(line)} in ${path}` };
    // The proof must parse to this file and survive the block it is written into, verbatim.
    if (parseWhitelistedProof(criterion.proof)?.args.at(-1) !== path) continue;
    if (parseAcceptanceBlock(renderAcceptanceBlock([criterion]))[0]?.proof !== criterion.proof) continue;
    return criterion;
  }
}

/** Prefer reported suites, then restored lines, surviving changed suites and proof of removal. */
function* revertProofGroups(
  request: { offendingSha: string },
  evidence: MainRepairRevertEvidence,
): Generator<RevertProofGroup, void> {
  const sha = request.offendingSha.slice(0, 12);
  const testFiles = evidence.testFiles ?? [];
  const texts = new Map<string, string | undefined>();
  const readFile = (path: string): string | undefined => {
    if (!texts.has(path)) texts.set(path, evidence.readFile?.(path));
    return texts.get(path);
  };
  if (testFiles.length > 0) {
    yield {
      kind: "reported-suites",
      criteria: testFiles.map((path) => ({ claim: `${path} passes again with ${sha} reverted`, proof: testFileProofText(path) })),
    };
  }
  const restoredEntries = new Map(
    (evidence.treeChecks ?? []).flatMap((check) =>
      check.kind === "entry" && check.rawPath === undefined ? [[check.path, check] as const] : []),
  );
  let anchored = false;
  // Reverts use the diff line's own comment shape, as the original revert opener did.
  // The whole-file heuristic can mistake regex literals for open block comments.
  for (const anchor of diffAnchorCandidates(evidence.revertDiff, undefined, evidence.revertDiffBytes)) {
    anchored = true;
    const claim = `reverting ${sha} restores its parent's ${anchor.path}`;
    const entry = restoredEntries.get(anchor.path);
    const entryProof = entry && fileStateProofText(entry);
    // The diff shows a symlink's recorded target. Search that Git blob without dereferencing the link.
    if (entry?.mode === "120000" && entryProof) {
      yield { kind: "diff-anchor", criteria: [{ claim, proof: `${entryProof} and ${anchor.proof}` }] };
      continue;
    }
    yield { kind: "diff-anchor", criteria: [{ claim, proof: anchor.proof }] };
    const criterion = anchor.byteLine === undefined
      ? lineCountCriterion(anchor.path, anchor.literal, readFile(anchor.path))
      : byteLineCountCriterion(anchor.path, anchor.byteLine, evidence.readFileBytes?.(anchor.path));
    // A restored duplicate can leave the grep true on both trees. Keep executing it and require the restored count too.
    if (criterion) yield { kind: "diff-anchor", criteria: [{ claim, proof: `${criterion.proof} and ${anchor.proof}` }] };
    // The entry pins the entire restored blob when it is too large to count or the count cannot be graded.
    if (entryProof) yield { kind: "diff-anchor", criteria: [{ claim, proof: `${entryProof} and ${anchor.proof}` }] };
  }
  const hollow = removesNothingDistinctive(evidence.revertDiff, readFile);
  const suites = revertDiffTestCriteria(evidence.revertDiff);
  if (suites.length > 0) yield { kind: "diff-suites", criteria: suites, needsComparison: hollow };
  // A removal-only revert that names no failing suite states the removed line beside its tree-state proof. Any other
  // revert reaches for that line only after every other candidate, as the last discriminator before a refusal.
  const absent = removedLineAbsentCriterion(evidence.revertDiff, readFile);
  const companion = absent && !anchored && testFiles.length === 0 && suites.length === 0 ? [absent] : [];
  for (const criterion of removedDiffCriteria(evidence.revertDiff, readFile, hollow)) {
    yield { kind: "diff-removal", criteria: [criterion, ...companion] };
  }
  for (const check of evidence.treeChecks ?? []) {
    if (hollow && check.kind !== "absent") continue;
    const proof = fileStateProofText(check);
    if (proof) yield { kind: "diff-removal", criteria: [{ claim: `reverting ${sha} changes the tracked state of ${displayRevertPath(check.path)}`, proof }, ...companion] };
  }
  if (absent) yield { kind: "diff-removal", criteria: [absent] };
}

/** Candidate criteria for a body preview, before a proof runner has compared the two trees. */
export function draftMainRepairRevertCriteria(
  request: { offendingSha: string },
  evidence: MainRepairRevertEvidence = {},
): AcceptanceCriterion[] {
  return revertProofGroups(request, evidence).next().value?.criteria ?? [];
}

/** Choose the criteria for publication. When a reported suite is stale, keep its peers and try a replacement anchor. */
export async function mainRepairRevertCriteria(
  request: { offendingSha: string },
  evidence: MainRepairRevertEvidence,
  grade: BaseProofGrader | undefined,
): Promise<{ criteria: AcceptanceCriterion[]; stale: string[] }> {
  const seen = new Set<string>();
  const stale: string[] = [];
  let reportedCandidates: AcceptanceCriterion[] = [];
  let reportedSurvivors: AcceptanceCriterion[] = [];
  let provisional: AcceptanceCriterion[] | undefined;
  for (const group of revertProofGroups(request, evidence)) {
    if (reportedSurvivors.length > 0 && reportedSurvivors.length === reportedCandidates.length && group.kind !== "diff-anchor") break;
    const candidates: Array<{ criterion: AcceptanceCriterion; headFailed: boolean }> = [];
    let discriminates = false;
    for (const criterion of group.criteria) {
      const { proof } = criterion;
      if (seen.has(proof)) continue;
      seen.add(proof);
      const parsed = parseWhitelistedProof(proof);
      if (parsed === null) continue;
      const result = grade ? await grade(proof) : "unknown";
      if (result === "stale") stale.push(proof);
      else if (result === "discriminates" || (!grade && !group.needsComparison)) {
        candidates.push({ criterion, headFailed: false });
        discriminates ||= result === "discriminates";
      }
      else if (result === "head-failed" && group.kind === "reported-suites") candidates.push({ criterion, headFailed: true });
      // A suite inferred from a diff has no prior failure report to support it. Require a completed comparison.
      else if (result === "unknown" && parsed.fileState === undefined && group.kind !== "diff-suites") candidates.push({ criterion, headFailed: false });
    }
    const criteria = candidates.filter(({ headFailed }) => !headFailed).map(({ criterion }) => criterion);
    if (group.kind === "reported-suites") {
      // Preserve the reports when this group or a later group supplies a discriminator.
      reportedCandidates = candidates.map(({ criterion }) => criterion);
      reportedSurvivors = discriminates ? reportedCandidates : criteria;
      if (criteria.length > 0 && stale.length === 0 && reportedSurvivors.length === reportedCandidates.length) {
        return { criteria: reportedSurvivors, stale };
      }
      continue;
    }
    if (criteria.length === 0) continue;
    if (discriminates) return { criteria: [...reportedCandidates, ...criteria], stale };
    const available = [...reportedSurvivors, ...criteria];
    if (reportedSurvivors.length === reportedCandidates.length) return { criteria: available, stale };
    provisional ??= available;
  }
  return { criteria: provisional ?? reportedSurvivors, stale };
}

/**
 * W1-T15605 — a revert either carries a discriminating proof or does not open, graded or not: with no criteria
 * `publish` (the branch push and the PR open) never runs, and the refusal is ledgered.
 */
export async function publishRevertOrRefuse<T>(
  criteria: readonly AcceptanceCriterion[],
  row: Record<string, unknown>,
  log: (step: string, extra: Record<string, unknown>) => void,
  publish: () => Promise<T>,
): Promise<T | { refused: string }> {
  if (criteria.length > 0) return publish();
  const reason = "no-discriminating-proof";
  for (const step of ["main-repair.revert_refused_no_discriminator", "main-repair.revert_refused"]) log(step, { ...row, reason });
  return { refused: reason };
}

export type StaleRepairProofVerdict =
  | { body: string; stale: []; resolution: "kept" }
  | { body: string; stale: string[]; resolution: "rewritten"; anchor?: string }
  | { body: string; stale: string[]; resolution: "anchor-unavailable"; reason: DiffAnchorUnavailableReason };

/**
 * W1-T13351 — A REPAIR'S RED SUITE CAN PASS AT THE BASE UNDER THE PROOF EXECUTOR.
 *
 * W1-T11291 took the red suite as discriminating "by construction". 2026-11-17 broke that: the GitHub runner image
 * moved to ubuntu-26.04, which ships bwrap, so test/proof-spawner-env-isolation.test.ts went red in CI. Inside the proof
 * sandbox the same suite passes at the base, so #19011's `unit test:` proofs graded executed_stale, the required
 * proof-discrimination gate refused the correct repair, and main stayed red until a session swapped the proofs by hand.
 *
 * Every proof of an assembled repair body is graded at the merge base with the gate's own executor. A stale proof is
 * dropped, and a grep of a non-comment line the repair adds ({@link diffAnchor}) takes its place. With no safe anchor
 * the body is returned unchanged and the caller ledgers why: no worse than before, and visible.
 */
export async function withoutStaleRepairProofs(args: {
  body: string;
  diffText: string | undefined;
  grade: BaseProofGrader;
  readFile?: DiffAnchorFileReader;
}): Promise<StaleRepairProofVerdict> {
  const { body, diffText, grade, readFile } = args;
  const criteria = parseAcceptanceBlock(body) as AcceptanceCriterion[];
  const stale: string[] = [];
  for (const criterion of criteria) {
    const proof = criterion.proof ?? "";
    if (proof !== "" && (await grade(proof)) === "stale") stale.push(proof);
  }
  if (stale.length === 0) return { body, stale: [], resolution: "kept" };
  const staleSet = new Set(stale);
  const kept = criteria.filter((c) => !staleSet.has(c.proof ?? ""));
  const anchor = diffAnchor(diffText, readFile);
  if (anchor.kind === "unavailable") {
    if (kept.length === 0) return { body, stale, resolution: "anchor-unavailable", reason: anchor.reason };
    return { body: withAcceptanceCriteria(body, kept), stale, resolution: "rewritten" };
  }
  const added = kept.some((c) => c.proof === anchor.proof) ? [] : [{ claim: `the repair adds this line to ${anchor.path}`, proof: anchor.proof }];
  return { body: withAcceptanceCriteria(body, [...kept, ...added]), stale, resolution: "rewritten", anchor: anchor.proof };
}
