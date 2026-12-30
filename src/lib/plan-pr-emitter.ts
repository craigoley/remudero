import { CHECK_PROOF_CHILD_ENTRY, COMMENT_ONLY_DISCRIMINATION_LINE, checkProofChildArgv } from "./check-proof.js";
import { childEntryArgv } from "./child-entry-argv.js";
/**
 * The shared gate-contract module for every machine flow that opens a plan PR (W1-T136: `rmd retro` and
 * `rmd approve`). Two flows once reinvented commit and PR-body hygiene independently and both tripped the
 * same CI gate stack — commitlint and the review gate's fail-closed-on-no-Acceptance-
 * block rule. Why: the three incidents that forced this module into existence — docs/forensics/plan-pr-emitter.md
 * Six primitives: {@link renderAcceptanceBlock} renders a judgeable Acceptance block; {@link ensureJudgeableBody}
 * repairs one that parses defectively; {@link filingAcceptanceCriteria} writes acceptance for a PR that files a
 * task rather than building it; {@link buildPlanPrCommitMessage} / {@link buildPlanPrBody} assemble a gate-clean
 * commit and PR body.
 * INVARIANT: a plan-FILING PR — one adding a task to `plan/tasks.yaml` that did not exist on `origin/main` —
 * must never carry a `Remudero-Task: <id>` trailer. `findMergedByTrailer` (lib/status.ts) marks the trailered
 * task DONE on merge, and a filing PR only adds the task, it does not build it. Every function below that
 * emits a trailer takes the task id as an optional argument for exactly this reason: omit it to file, supply it to implement.
 * FALSIFIER: test/plan-pr-emitter.test.ts and the acceptance-block/retro-acceptance test suites.
 */

import { withoutOneMovedFromLine, type AcceptanceCriterion } from "./plan.js";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync,
} from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { promisify } from "node:util";
import { homedir, tmpdir } from "node:os";
import { configPath } from "./config.js";
import { readFileIfExists } from "./fs-race-safe.js";
import { resolvePlanDestination } from "./plan-destination.js";
import { basename, dirname, join, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { acceptanceBlockDiagnostics, acceptanceHeaderLine, movedFromCommit, parseAcceptanceBlock, parseWhitelistedProof, probeProofSandbox, wrappedGrepPattern } from "./review.js";
import { breMetacharsIn } from "./bre-metachars.js";
import { emDashSeparatedProof, refuseNonDiscriminatingCriteria } from "./body-repair.js";
import {
  checkCommitMessage,
  renderCommitNarrativeParagraphs,
  shapeCommitMessage,
} from "./commit-message.js";
import {
  type OperatorMessageSlot,
} from "./operator-message.js";
import type { GhApiFetcher } from "./open-prs-rest.js";
import { RMD_TMP_PREFIX } from "./tmp.js";
import { RmdError } from "./errors.js";
import { isTaskShardName } from "./task-shard-name.js";
import { budgetedSpawn, inTreeCheckBudgetMs, killBudgetLeftovers, waitForProcessGroupExit } from "./in-tree-budget.js";
import { isDialectGrepProof } from "./proof-base-stale.js";
import {
  ledgerPlanLint, PLAN_LINT_VERDICT_STEP, PLAN_LINT_WAKE, trustedPlanLintOverCandidate, type PlanLintEvidence, type TrustedPlanLint,
} from "./git-push.js";
import { hostWorktreeGit, hostWorktreeGitAsync } from "./worktree-git.js";
import { lowPriorityCommand, testRunArgv } from "./test-slot.js";

const PLAN_TASK_SHARD_PREFIX = ["plan", "tasks.d"].join("/") + "/";

// ── 1. Acceptance-block rendering (the missing counterpart to parseAcceptanceBlock) ─────────

/**
 * Render a bare `Acceptance:` header (nothing else on the line) followed directly by one bullet per
 * criterion, with no blank or prose line between them — `parseAcceptanceBlock` requires both, and the
 * round trip through it is this function's whole contract.
 * TRAP: a `|` anywhere in a claim or proof cannot ride the single-line `- <claim> | <proof>` form, because
 * the parser splits the line at it. Emit the other accepted shape instead — `- claim: "<claim>"` / indented
 * `  proof: "<proof>"` — which carries no separator to split. Why: the pipe-truncation incident (PR #4082) — docs/forensics/plan-pr-emitter.md
 * Throws on an empty `criteria` list: an empty block resolves to zero criteria and fails closed at review
 * time, so a caller bug must surface immediately, not ship silently.
 */
export function renderAcceptanceBlock(criteria: AcceptanceCriterion[]): string {
  if (criteria.length === 0) {
    throw new Error(
      "renderAcceptanceBlock: at least one criterion is required — an empty Acceptance block is " +
        "unjudgeable by construction (parseAcceptanceBlock would resolve zero criteria, which fails " +
        "CLOSED at review time).",
    );
  }
  const lines = ["Acceptance:"];
  for (const criterion of criteria) {
    const { claim, proof } = criterion;
    // Both sides quoted and escaped as YAML double quotes, so `stripQuotes` returns exactly what was passed in
    // (it unescapes `\"` and `\\`, W1-T14913).
    if (claim.includes("|") || proof.includes("|")) {
      const quoted = (text: string) => `"${text.replace(/[\\"]/g, "\\$&")}"`;
      lines.push(`- claim: ${quoted(claim)}`, `  proof: ${quoted(proof)}`);
    } else {
      lines.push(`- ${claim} | ${proof}`);
    }
    if ((criterion as { kind?: unknown }).kind === "guard") lines.push("  kind: guard");
  }
  const block = lines.join("\n"), parsed = parseAcceptanceBlock(block);
  const lost = criteria.findIndex((criterion, index) => !criterion.proof.trim() ||
    parsed[index]?.claim !== criterion.claim || parsed[index]?.proof !== criterion.proof ||
    (parsed[index] as { kind?: unknown } | undefined)?.kind !== (criterion as { kind?: unknown }).kind);
  if (parsed.length !== criteria.length || lost >= 0) {
    throw new Error(`renderAcceptanceBlock: lossless round trip refused at criterion ${lost >= 0 ? lost + 1 : parsed.length + 1}; preserve every authored claim, proof and kind`);
  }
  return block;
}

// ── 2. "Ensure judgeable" repair (the #394 backstop) ─────────────────────────────────────────

/**
 * Repair `body`'s Acceptance block only when {@link bodyNeedsAcceptanceRepair} calls it defective — a
 * healthy block, even a differently-formatted one, is never touched. Otherwise demote the defective header
 * (if any) and append a rendered fallback block built from `fallbackCriteria`, so the result parses judgeably.
 *
 * `bodyNeedsAcceptanceRepair` checks more than "zero criteria parsed": a wrapped or truncated bullet can
 * still parse to one criterion with a real proof, which used to read as healthy even though every bullet
 * after it was silently discarded (W1-T2316; `truncatedAtBullet`, from
 * {@link "./review.js".acceptanceBlockDiagnostics}, reads that off the text itself). Why: the measured
 * false-healthy rate — docs/forensics/plan-pr-emitter.md. `parseAcceptanceBlock` itself stays unchanged and
 * permissive, since it must keep accepting bodies that merge today; this is where the stricter check lives.
 */
export function bodyNeedsAcceptanceRepair(body: string): boolean {
  const diagnostics = acceptanceBlockDiagnostics(body);
  // No header, or a header with no bullets.
  if (diagnostics.criteriaParsed === 0) return true;
  // A bullet the parser wrote but never reached.
  if (diagnostics.truncatedAtBullet !== undefined) return true;
  // Everything parsed, but at least one resolved with nothing to execute.
  return diagnostics.emptyProofs > 0;
}

/** The suffix that demotes a superseded header. Prose, not a marker — nothing parses it. */
export const SUPERSEDED_HEADER_SUFFIX = " (superseded — unparseable, see the repaired block below)";

/**
 * W1-T3038 — RECOVER BEFORE YOU REPLACE.
 *
 * MEASURED: a body carrying FOUR real criteria written `- <claim> — unit test: <title>` went in and
 * ONE placeholder came out, silently. An em dash is not a separator, so each bullet parsed with an
 * empty proof, `bodyNeedsAcceptanceRepair` called the body defective, and the fallback displaced
 * the author's own criteria — which were one character from correct the whole time.
 *
 * `emDashSeparatedProof` (body-repair.ts, W1-T3028) already knew how to split those bullets; it
 * fed the DIAGNOSER and nothing else, so the REPAIR could not use what the report had worked out.
 * That is the gap this closes: the fallback is for a body with nothing recoverable in it, not for
 * one whose criteria merely need their separator fixed.
 *
 * Returns `[]` when nothing is recoverable, which is exactly when the fallback is right.
 */
export function recoverableCriteria(body: string): AcceptanceCriterion[] {
  const out: AcceptanceCriterion[] = [];
  for (const raw of body.split("\n")) {
    const m = /^\s*(?:[-*]|\d+[.)])\s+(.*)$/.exec(raw);
    if (!m) continue;
    const split = emDashSeparatedProof(m[1]);
    if (split) out.push({ claim: split.claim, proof: split.proof });
  }
  return out;
}

export function ensureJudgeableBody(body: string, fallbackCriteria: AcceptanceCriterion[]): string {
  if (!bodyNeedsAcceptanceRepair(body)) return body;
  return replaceAcceptanceBlock(body, fallbackCriteria);
}

/**
 * The unconditional half of {@link ensureJudgeableBody} — demote any existing header and append a
 * fresh block, with NO `bodyNeedsAcceptanceRepair` guard. Extracted (W1-T3066 class) so a caller that
 * has ALREADY decided repair is warranted for a reason `bodyNeedsAcceptanceRepair` cannot see — e.g.
 * `repairRetroAcceptanceBlock` (run-task.ts) detecting that a body's only criterion IS the generic
 * PR-open-time fallback, which parses fine and carries a non-empty proof (so `bodyNeedsAcceptanceRepair`
 * calls it healthy) but whose proof is stale by construction and REFUSED by `proof-discrimination` —
 * can still replace it, rather than being silently no-op'd by `ensureJudgeableBody`'s own guard.
 */
export function replaceAcceptanceBlock(body: string, fallbackCriteria: AcceptanceCriterion[]): string {
  // The author's own criteria, where they are recoverable, ALWAYS beat a generic fallback: they say
  // something about this diff and the fallback says only that the body parses.
  const recovered = recoverableCriteria(body);
  const block = renderAcceptanceBlock(recovered.length > 0 ? recovered : fallbackCriteria);
  // Demote the header the parser reads, so it walks past it to the repaired block appended below —
  // otherwise a broken block would still be the only one it reaches. THE SAME fence-aware walker
  // (W1-T5621): a fenced example header is left as written; a body with no header is unaffected.
  const lines = body.split("\n");
  const header = acceptanceHeaderLine(lines);
  if (header >= 0) lines[header] = `${lines[header].replace(/\s+$/, "")}${SUPERSEDED_HEADER_SUFFIX}`;
  const trimmed = lines.join("\n").replace(/\s*$/, "");
  return trimmed.length > 0 ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

// ── 3. Filing-PR Acceptance auto-authorship ──────────────────────────────────────────────────

/**
 * Acceptance criteria about the filing itself, for a PR that files one or more new plan tasks. A filing PR
 * cannot yet cite the filed task's own acceptance criteria — the task does not exist in the working checkout
 * `remudero-review` resolves against until the PR is opened — so this substitutes a claim about the filing
 * being well-formed, provable by the gate that already runs on every PR (commitlint, lint-plan).
 */
export function filingAcceptanceCriteria(taskIds: string[], files: string[]): AcceptanceCriterion[] {
  if (taskIds.length === 0) {
    throw new Error("filingAcceptanceCriteria: at least one filed task id is required");
  }
  // W1-T3383b — THE PROOF MUST EXECUTE, OR THE OPERATOR'S ONE-BIT APPROVE CANNOT PRODUCE A
  // MERGEABLE PR. This function used to emit ONE criterion whose proof was PROSE ("this diff's only
  // files are …; commitlint and lint-plan both pass"), which carries no runnable dialect
  // prefix. `acceptance-author-gate` refuses exactly that with `proof-shape`: the verdict caps at
  // proof_exec 0/1 and cannot arm. MEASURED 2026-09-11: every open ratification PR on the board was
  // refused this way — #5122, #5123, #5124, #5125 — so `rmd approve` was structurally incapable of
  // opening a PR that could land, and each one had to be repaired by hand.
  //
  // A `grep:` ON THE FILED SHARD DOES RESOLVE, and the header's old objection does not apply to it.
  // That objection — "a filing PR cannot cite the filed task's own acceptance criteria, the task
  // does not exist in the checkout review resolves against" — is about citing the task's OWN
  // criteria. This cites the shard FILE, which exists on the PR head that review reads.
  const shardFor = (taskId: string): string | undefined =>
    files.find(
      (f) =>
        f.startsWith(PLAN_TASK_SHARD_PREFIX) &&
        isTaskShardName(f.slice(PLAN_TASK_SHARD_PREFIX.length), taskId),
    );
  const criteria: AcceptanceCriterion[] = [];
  for (const taskId of taskIds) {
    const shard = shardFor(taskId);
    if (shard === undefined) continue;
    criteria.push({
      claim: `${taskId} is filed as a well-formed plan task shard by this PR, not (yet) implemented`,
      // `id: <taskId>` rather than the bare id: the id also appears in the FILENAME, and a pattern
      // that matched the path would pass against a file holding no such record.
      proof: `grep: id: ${taskId} in ${shard}`,
    });
  }
  // NO SHARD PAIRED WITH ANY ID — a filing shape this function has not seen. Keep the legacy prose
  // criterion rather than inventing a path: an unexecutable proof caps the verdict, while a WRONG
  // one would fail it outright, and capping is the direction this repo already takes on ignorance.
  if (criteria.length === 0) {
    return [
      {
        claim: `${taskIds.join("/")} filed as well-formed plan task shard(s), not (yet) implemented`,
        proof: `this diff's only files are ${files.join(", ")}; commitlint and lint-plan both pass on the resulting commit`,
      },
    ];
  }
  return criteria;
}

// ── 3b. The safety bar for a grep proof over a line a diff ADDS (W1-T4263, shared by W1-T11625) ─────

const ANCHOR_MIN_LENGTH = 8;

/** Escape a literal line into a BRE `grep` pattern the proof executor reads back as that literal. */
export function escapeGrepLiteral(line: string): string {
  let escaped = "";
  for (const ch of line) {
    if (ch === "\\") escaped += "\\\\";
    else if (ch === "?") escaped += "[?]";
    else if (".[]*^$".includes(ch)) escaped += `\\${ch}`;
    else escaped += ch;
  }
  return escaped;
}

/** The lines a unified diff adds (with the path they land in) and removes. `sawHeader` is false for text that is
 *  not a diff at all. */
export function parseDiffLines(diffText: string): { sawHeader: boolean; added: Array<{ path: string; line: string }>; removed: Set<string> } {
  const added: Array<{ path: string; line: string }> = [];
  const removed = new Set<string>();
  let file: string | undefined;
  let sawHeader = false;
  for (const raw of diffText.split("\n").map((l) => l.replace(/\r$/, ""))) {
    if (raw.startsWith("diff --git ")) {
      file = undefined;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      sawHeader = true;
      const path = raw.slice(4).replace(/^b\//, "").trim();
      file = path === "/dev/null" ? undefined : path;
      continue;
    }
    if (raw.startsWith("--- ")) continue;
    if (raw.startsWith("-")) removed.add(raw.slice(1).trim());
    else if (file && raw.startsWith("+")) added.push({ path: file, line: raw.slice(1).trim() });
  }
  return { sawHeader, added, removed };
}

/** The ONE safety bar: a `grep:` proof for `line` in `path`, or `undefined` when the line cannot be a runnable,
 *  parser-valid proof that survives the Acceptance block verbatim. A line the diff also REMOVES is a move. */
export function safeAddedLineProof(path: string, line: string, removed: ReadonlySet<string>): string | undefined {
  if (line.length < ANCHOR_MIN_LENGTH || removed.has(line) || /\sin\s/i.test(line)) return undefined;
  if (!/\.[^/]+$/.test(path) || /\s/.test(path) || path.includes("..")) return undefined;
  const pattern = escapeGrepLiteral(line);
  const proof = `grep: ${pattern} in ${path}`;
  if (parseWhitelistedProof(proof) === null || breMetacharsIn(pattern).blocking.length > 0) return undefined;
  if (wrappedGrepPattern(proof) !== undefined) return undefined;
  const roundTrip = parseAcceptanceBlock(renderAcceptanceBlock([{ claim: "anchor", proof }]));
  if (roundTrip.length !== 1 || roundTrip[0].proof !== proof) return undefined;
  return proof;
}

/** A shard's task id from its own first `- id:` line, or `undefined`. */
function shardOwnId(content: string): string | undefined {
  return /^\s*-\s+id:\s*["']?([A-Za-z0-9._-]+)["']?\s*$/m.exec(content)?.[1];
}

function readShardAt(cwd: string, relPath: string): string | undefined {
  try {
    return readFileSync(join(cwd, relPath), "utf8");
  } catch (e) {
    void e; // an unreadable (deleted or absent) shard has no head content to prove against; the caller skips it
    return undefined;
  }
}

/**
 * W1-T11625 — acceptance criteria for a PLAN PR (`rmd plan`) that may file new shards AND amend existing ones.
 * A reserved id's shard keeps {@link filingAcceptanceCriteria}'s `grep: id:` proof (absent at base, so it
 * discriminates). A changed shard no reserved id pairs with is an AMENDMENT of an existing task, whose `id:` line
 * passes at the merge base too, so its proof greps a line the amendment adds to THAT shard, under the same
 * safety bar as {@link safeAddedLineProof}, and only when that line occurs nowhere else in the head shard and in
 * no removed line (so it cannot already match at base). NEVER prose: with no runnable proof it THROWS.
 */
export function planPrAcceptanceCriteria(
  reservedIds: string[],
  files: string[],
  diffText: string | undefined,
  cwd: string = process.cwd(),
): AcceptanceCriterion[] {
  const criteria: AcceptanceCriterion[] = [];
  const shards = files.filter((f) => f.startsWith(PLAN_TASK_SHARD_PREFIX) && !f.slice(PLAN_TASK_SHARD_PREFIX.length).includes("/"));
  const paired = new Set<string>();
  for (const id of reservedIds) {
    const shard = shards.find((f) => isTaskShardName(f.slice(PLAN_TASK_SHARD_PREFIX.length), id));
    if (shard === undefined) continue;
    paired.add(shard);
    criteria.push({
      claim: `${id} is filed as a well-formed plan task shard by this PR, not (yet) implemented`,
      proof: `grep: id: ${id} in ${shard}`,
    });
  }
  const parsed = diffText === undefined ? undefined : parseDiffLines(diffText);
  for (const shard of shards) {
    if (paired.has(shard) || parsed === undefined) continue;
    const content = readShardAt(cwd, shard);
    const id = content === undefined ? undefined : shardOwnId(content);
    if (content === undefined || id === undefined || !isTaskShardName(shard.slice(PLAN_TASK_SHARD_PREFIX.length), id)) continue;
    const headLines = content.split("\n");
    for (const { path, line } of parsed.added) {
      if (path !== shard) continue;
      if (headLines.filter((l) => l.includes(line)).length !== 1) continue;
      if ([...parsed.removed].some((r) => r.includes(line))) continue;
      const proof = safeAddedLineProof(path, line, parsed.removed);
      if (proof === undefined) continue;
      criteria.push({
        claim: `${id} is amended (not implemented) by this PR; its proof greps a line this PR adds to ${shard}`,
        proof,
      });
      break;
    }
  }
  if (criteria.length === 0 && parsed !== undefined) {
    const otherPlanFiles = files
      .filter((f) => f === "plan/tasks.yaml" || f === "MASTER-PLAN.md" || f.startsWith("plan/"))
      .filter((f) => !shards.includes(f))
      .sort((a, b) => {
        const rank = (path: string): number => path === "plan/tasks.yaml" ? 0 : path === "MASTER-PLAN.md" ? 1 : 2;
        return rank(a) - rank(b) || files.indexOf(a) - files.indexOf(b);
      });
    for (const path of otherPlanFiles) {
      const content = readShardAt(cwd, path);
      if (content === undefined) continue;
      const headLines = content.split("\n");
      for (const { path: addedPath, line } of parsed.added) {
        if (addedPath !== path || headLines.filter((candidate) => candidate.includes(line)).length !== 1) continue;
        if ([...parsed.removed].some((removedLine) => removedLine.includes(line))) continue;
        const proof = safeAddedLineProof(path, line, parsed.removed);
        if (proof === undefined) continue;
        criteria.push({ claim: `${path} is amended by this PR; its proof greps a line this PR adds to ${path}`, proof });
        break;
      }
      if (criteria.length > 0) break;
    }
  }
  const runnable = criteria.filter((c) => {
    if (parseWhitelistedProof(c.proof) === null) return false;
    const roundTrip = parseAcceptanceBlock(renderAcceptanceBlock([c]));
    return roundTrip.length === 1 && roundTrip[0].proof === c.proof;
  });
  if (runnable.length === 0) {
    throw new Error(`plan PR refused: no runnable acceptance proof derivable from ${files.join(", ") || "(no files)"}`);
  }
  return runnable;
}

// ── 4. Gate-compliant commit-message assembly (the #387 body fix) ───────────────────────────

export interface PlanPrCommitOpts {
  /** The conventional-commit scope, e.g. `"plan"` -> `chore(plan): ...`. */
  scope: string;
  /** The commit subject (goes through `shapeCommitMessage`'s header shaping/trimming). */
  subject: string;
  /** Free-text extra body, wrapped via `shapeCommitMessage` — never spliced in raw (a raw stamp line once
   *  blew `body-max-line-length`, PR #387). Paragraphs separated by `"\n\n"`. */
  extraBody?: string;
  /** Task id for the `Remudero-Task:` trailer. Omit for a plan-FILING PR (file header's invariant). */
  taskId?: string;
  /** W1-T2807: what a reader can do about this commit ({@link PlanPrCommitOpts.consequence} says why). Both
   *  optional; omitting either leaves the output byte-identical, and an explicit `null` records "nothing to do" rather than silence. */
  whatToDo?: OperatorMessageSlot;
  consequence?: OperatorMessageSlot;
}

/** Assemble a commit message that is guaranteed commitlint-clean (header/body limits all via
 *  `shapeCommitMessage`, never reimplemented here) and carries a `Remudero-Task:` trailer only when `taskId` is given. */
export function buildPlanPrCommitMessage(opts: PlanPrCommitOpts): string {
  const { scope, subject, extraBody, taskId } = opts;
  // The narrative slots render as ordinary body paragraphs, above the trailer, so shapeCommitMessage wraps
  // them like any other body text. Both omitted renders nothing.
  const narrative = renderCommitNarrativeParagraphs({
    prefix: `chore(${scope})`,
    subject,
    whatToDo: opts.whatToDo,
    consequence: opts.consequence,
  });
  const body = [extraBody ?? "", narrative].filter((part) => part.trim() !== "").join("\n\n");
  const shaped = shapeCommitMessage(`chore(${scope})`, subject, body);
  if (!taskId) return shaped.message;
  return `${shaped.message.replace(/\n+$/, "")}\n\nRemudero-Task: ${taskId}\n`;
}

// ── 5. PR-body assembly ───────────────────────────────────────────────────────────────────

/** The heading {@link renderChangedFilesBlock} emits and {@link changedFilesBlockIsStale} reads. One
 *  constant so the writer and the reader can never drift — the two-enumerator defect this repo has paid for elsewhere. */
export const CHANGED_FILES_HEADING = "## Changed files";

/**
 * The "## Changed files" section, generated from the diff rather than restated in prose — a rendered block
 * cannot contradict the diff, because it IS the diff. A hand-written claim like "exactly N files" went stale
 * the moment a later commit widened the diff, the same failure {@link renderAcceptanceBlock} already solved
 * for hand-written acceptance blocks by generating the section instead. Why: the staleness incidents this
 * reproduces — docs/forensics/plan-pr-emitter.md
 * Emits no count: a count is a second assertion about the same list, and the two drift apart.
 */
export function renderChangedFilesBlock(files: readonly string[]): string {
  const sorted = [...files].map((f) => f.trim()).filter(Boolean).sort();
  if (sorted.length === 0) {
    // An empty section reads as an omission; say explicitly that nothing changed.
    return `${CHANGED_FILES_HEADING}\n\n(none — this changeset adds, removes and modifies no files.)`;
  }
  return [CHANGED_FILES_HEADING, "", ...sorted.map((f) => `- \`${f}\``)].join("\n");
}

/**
 * Does a body carry a rendered changed-files block that no longer matches the diff it names — one left
 * behind by a later commit, or hand-edited to disagree? Returns the two differences rather than a bare
 * boolean, since "which files" is the whole remedy.
 * A body with no block at all is absent, not stale: both arrays come back empty, and
 * {@link hasChangedFilesBlock} tells the caller which case it is.
 */
export function changedFilesBlockDrift(
  body: string,
  actual: readonly string[],
): { missing: string[]; extra: string[] } {
  const listed = listedChangedFiles(body);
  if (listed === undefined) return { missing: [], extra: [] };
  const a = new Set([...actual].map((f) => f.trim()).filter(Boolean));
  const l = new Set(listed);
  return {
    missing: [...a].filter((f) => !l.has(f)).sort(),
    extra: [...l].filter((f) => !a.has(f)).sort(),
  };
}

/** True iff `body` carries a rendered changed-files block at all. */
export function hasChangedFilesBlock(body: string): boolean {
  return listedChangedFiles(body) !== undefined;
}

/** The paths a rendered block lists, or undefined when the body carries no block. Reads only the backticked
 *  bullets the renderer emits, so ordinary prose mentioning a path is never mistaken for the block itself. */
function listedChangedFiles(body: string): string[] | undefined {
  const i = (body ?? "").indexOf(CHANGED_FILES_HEADING);
  if (i < 0) return undefined;
  const rest = body.slice(i + CHANGED_FILES_HEADING.length);
  const end = rest.search(/\n#{1,6} /);
  const section = end < 0 ? rest : rest.slice(0, end);
  const out: string[] = [];
  for (const line of section.split("\n")) {
    const m = /^- `([^`]+)`\s*$/.exec(line.trim());
    if (m) out.push(m[1].trim());
  }
  return out;
}

/**
 * W1-T3362 — does this diff CONTRIBUTE the task's own plan shard for `taskId`?
 * That is exactly the refusal condition of the shipped `files-and-credits-the-same-task` gate
 * (`filingSelfCreditCheck`, lib/review.ts): a PR that introduces a task's record cannot be that task's
 * implementation, so a `Remudero-Task: <taskId>` trailer on it is a self-credit. Path-only, like
 * {@link filingAcceptanceCriteria}'s shard lookup, so producer and gate agree on what "the shard" is.
 */
export function diffContributesTaskShard(taskId: string, files: readonly string[]): boolean {
  return files.some(
    (f) => f.startsWith(PLAN_TASK_SHARD_PREFIX) && isTaskShardName(f.slice(PLAN_TASK_SHARD_PREFIX.length), taskId),
  );
}

export interface PlanPrBodyOpts {
  /** Free-text intro prose (may itself be multi-line/multi-paragraph). */
  intro: string;
  /** Rendered via {@link renderAcceptanceBlock} — always the last thing before an optional trailer, so the
   *  block's bullets are never interrupted. */
  criteria: AcceptanceCriterion[];
  /** Omit for a plan-FILING PR — see the file header's invariant. W1-T3362: a `taskId` whose shard this same
   *  diff contributes (see `addedFiles` / `changedFiles`) is dropped rather than emitted, since the shipped gate
   *  refuses that self-credit — the producer must not write a body its own gate rejects. */
  taskId?: string;
  /** The diff this body describes, rendered via {@link renderChangedFilesBlock} instead of restated in
   *  prose. Optional; omitting it leaves the output byte-identical unless `taskId` names a shard listed here. */
  changedFiles?: readonly string[];
  /** W1-T3362: the paths the diff ADDS, when the caller knows them apart from modifications — a plan-only PR
   *  that merely EDITS an existing shard still legitimately credits it. Defaults to `changedFiles`. */
  addedFiles?: readonly string[];
  /** W1-T2807: who is speaking, what the reviewer can do, and why it matters. All optional and independent;
   *  omitting any leaves the body byte-identical, and an explicit `null` on `whatToDo` records "nothing to do" rather than silence. */
  speaker?: string;
  whatToDo?: OperatorMessageSlot;
  consequence?: OperatorMessageSlot;
  /** The fork point to compare with this checkout; the default is `git merge-base origin/main HEAD`. */
  baseRef?: string;
  /** `rmd check-proof --base`'s exit status. Injected only to test the author-time decision. */
  proofCheck?: (proof: string, baseRef: string) => number | null;
  /** Checkout whose HEAD and `origin/main` describe the body being emitted (usually its author worktree). */
  proofCwd?: string;
}

function authorBaseRef(cwd: string): string {
  const result = spawnSync("git", ["merge-base", "origin/main", "HEAD"], { cwd, encoding: "utf8" });
  const base = result.stdout?.trim();
  if (result.status !== 0 || !base) {
    throw new Error(`body emission refused: cannot resolve the merge base for acceptance proofs; ask for a human ruling (checkout: ${cwd})`);
  }
  return base;
}

function checkProofAtAuthorTime(proof: string, baseRef: string, cwd: string): number | null {
  // Resolve the narrow entry and tsx from the harness, while proving the consumer's HEAD/base.
  const result = spawnSync(
    process.execPath,
    checkProofChildArgv(proof, baseRef),
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, RMD_SELF_SYNC_DONE: "1" },
    },
  );
  return result.status;
}

/**
 * Assemble a PR body: intro prose, a blank line, a rendered (always judgeable) Acceptance block, and an
 * optional `Remudero-Task:` trailer.
 */
export function buildPlanPrBody(opts: PlanPrBodyOpts): string {
  const { intro, criteria, taskId, changedFiles } = opts;
  // Execute at base rather than guessing from claim wording. Keep synthetic legacy inputs for the
  // other author gate, but never emit a runnable stale or zero-match proof.
  if (opts.proofCheck || criteria.some((c) => parseWhitelistedProof(c.proof.trim()) !== null)) {
    const proofCwd = opts.proofCwd ?? process.cwd();
    const baseRef = opts.baseRef ?? authorBaseRef(proofCwd);
    refuseNonDiscriminatingCriteria(criteria, (proof) =>
      opts.proofCheck ? opts.proofCheck(proof, baseRef) : checkProofAtAuthorTime(proof, baseRef, proofCwd),
    );
  }
  // W1-T3362: never credit a task whose record this same diff adds — `filingSelfCreditCheck` refuses it.
  const selfCredit = taskId !== undefined && diffContributesTaskShard(taskId, opts.addedFiles ?? changedFiles ?? []);
  // Order is load-bearing: the changed-files block sits above the Acceptance block, and the narrative slots
  // render inside the intro region, above both. Nothing goes below the acceptance bullets — one interposed
  // line breaks parseAcceptanceBlock and fails closed.
  const narrative = renderPrNarrativeParagraphs(opts);
  const parts = [[intro.trim(), narrative].filter((part) => part !== "").join("\n\n")];
  if (changedFiles !== undefined) parts.push("", renderChangedFilesBlock(changedFiles));
  parts.push("", renderAcceptanceBlock(criteria));
  if (taskId && !selfCredit) parts.push("", `Remudero-Task: ${taskId}`);
  return `${parts.join("\n")}\n`;
}

/** The PR body's narrative slots as intro paragraphs, in the standard's order. `""` when neither carries
 *  text — which is what keeps an existing caller's body byte-identical. */
export function renderPrNarrativeParagraphs(opts: PlanPrBodyOpts): string {
  const paragraphs: string[] = [];
  if (typeof opts.consequence === "string" && opts.consequence.trim() !== "") {
    paragraphs.push(opts.consequence.trim());
  }
  if (typeof opts.whatToDo === "string" && opts.whatToDo.trim() !== "") {
    paragraphs.push(opts.whatToDo.trim());
  }
  return paragraphs.join("\n\n");
}

// ── 6. Ratification PR — REST create + resumption probe (W1-T903) ───────────────────────────
// `gh pr create` is GraphQL: an exhausted GraphQL budget once stranded an already-pushed ratification
// branch with no PR, and a naive re-run pushed a second branch instead of finishing the first. These two
// primitives are a pure REST transport swap at that one site, reusing the same {@link GhApiFetcher} `fetchOpenPrsRest` already takes.

/** `gh api --method POST repos/{owner}/{repo}/pulls` argv — the REST create call. */
export function ratifyPrCreateRestArgs(owner: string, repo: string, opts: { title: string; body: string; head: string; base: string }): string[] {
  return ["api", "--method", "POST", `repos/${owner}/${repo}/pulls`, "-f", `title=${opts.title}`, "-f", `body=${opts.body}`, "-f", `head=${opts.head}`, "-f", `base=${opts.base}`];
}

/** A ratification PR reference — `number` and `html_url` are both present on the create response and the
 *  list-by-head probe response below, so neither caller needs a second call. */
export interface RatifyPrRef {
  prUrl: string;
  prNumber: number;
}

/** Open the ratification PR over REST. Throws on a malformed/absent response — a create that produced no
 *  usable reference must fail loud, not silently report success. */
export function createPlanPrRest(fetch: GhApiFetcher, owner: string, repo: string, opts: { title: string; body: string; head: string; base: string }): RatifyPrRef {
  const row = fetch(ratifyPrCreateRestArgs(owner, repo, opts)) as { html_url?: string; number?: number };
  if (!row?.html_url || typeof row.number !== "number") {
    throw new Error("rmd approve: `gh api ... pulls` (POST) produced no html_url/number");
  }
  return { prUrl: row.html_url, prNumber: row.number };
}

/**
 * W1-T14311: the arguments `rmd approve` hands the review command for the plan PR it just opened. A PR URL
 * names its number only: the review command reads `repos/<owner>/<repo>/pulls/<n>` in the repository it
 * resolves for itself (this checkout's, the public one) unless `--repo` names another. A ratification filed in
 * the plan destination therefore carries `--repo`, so the read-back addresses the repository the PR opened in
 * (2026-11-22: PRs 297..313 of remudero-ops were read from the public repository and 404ed). A public filing
 * keeps the bare PR number and no flags, exactly as before.
 */
export function planPrReviewInvocation(
  filing: { owner: string; repo: string; destination: boolean },
  prUrl: string,
  prNum: string,
): { prArg: string; rest: string[] } {
  return filing.destination ? { prArg: prUrl, rest: ["--repo", `${filing.owner}/${filing.repo}`] } : { prArg: prNum, rest: [] };
}

/** `gh api repos/{owner}/{repo}/pulls?head=...` argv, filtered to one head branch — the same REST surface
 *  {@link "./open-prs-rest.js".fetchOpenPrsRest} reads, never `gh pr list` (GraphQL). `state=open`: a
 *  stranded prior attempt's PR, if any, is still open moments later. */
export function ratifyPrProbeRestArgs(owner: string, repo: string, headBranch: string): string[] {
  return ["api", `repos/${owner}/${repo}/pulls?head=${owner}:${headBranch}&state=open`];
}

/**
 * The resumption probe: whether a PR already exists for `headBranch`, asked before creating one — covers a
 * prior run whose create succeeded server-side but never returned a reference. `undefined` means none
 * found; a probe failure throws, rather than risk a duplicate PR.
 */
export function probeExistingPlanPr(fetch: GhApiFetcher, owner: string, repo: string, headBranch: string): RatifyPrRef | undefined {
  const rows = fetch(ratifyPrProbeRestArgs(owner, repo, headBranch)) as Array<{ html_url?: string; number?: number }>;
  const row = rows?.[0];
  if (!row?.html_url || typeof row.number !== "number") return undefined;
  return { prUrl: row.html_url, prNumber: row.number };
}

// ── 7. Plan-PR preflight (W1-T5348) ──────────────────────────────────────────────────────────
// MEASURED 09-25..10-02: 31 machine-lane plan-only PRs went red for 67.2 red-hours; the 8 generator template
// defects among them (#7946 a proof grepping a record id already on base, #7861 a declared path that did not exist,
// #8725 a 105-character title) were each detectable offline before the push. W1-T4901's pre-push hook does not
// reach them: feedback-landing pushes a `commit-tree` sha from a checkout whose HEAD is not that commit, and the
// hook runs only the plan lint. So every machine plan-PR producer asks {@link planPrPreflight} about the EXACT tree
// it is about to push, and a red answer refuses the push. A check that cannot run is reported, never refusing —
// the same rule the hook keeps with its exit 2. Operator and session PRs never pass through here.

/** A preflight reads a plan tree and, optionally, a separately pinned public code tree. */
export interface PlanPrPreflightInput {
  cwd: string;
  title: string;
  body: string;
  headRef?: string;
  codeRoot?: string;
  /** Public main pinned and fetched by the caller; never inferred from a moved copy. */
  publicCommit?: string;
  /** Check PR-body proofs against the candidate plan checkout when they assert plan-file contents. */
  bodyProofRoot?: "code" | "plan";
  /** W1-T17810: set by a task-file landing: a tree with no lint script of its own is linted by this harness's lint. */
  fleetLint?: true;
}
export interface PlanPrDestinationChecks {
  destinationStateDir?: () => string | undefined;
  publicCodeRoot?: () => string;
}
/** Read-only, with loadConfig's existing root fallback. Importing feedback's helper here would
 * introduce feedback -> landing -> emitter -> feedback; do not create that production cycle. */
function preflightStateDir(): string | undefined {
  const raw = readFileIfExists(configPath());
  if (raw === undefined) return undefined;
  let root: unknown;
  try { root = (JSON.parse(raw) as { root?: unknown } | null)?.root; }
  catch (error) { void error; /* malformed config keeps loadConfig's documented default root */ }
  return join(typeof root === "string" && root !== "" ? root : join(homedir(), "Remudero"), "state");
}
function preflightCodeRoot(input: Pick<PlanPrPreflightInput, "cwd" | "codeRoot">, checks: PlanPrDestinationChecks): string | undefined {
  if (input.codeRoot !== undefined) return realpathSync(input.codeRoot);
  const destination = resolvePlanDestination("task", (checks.destinationStateDir ?? preflightStateDir)(), { owner: "", repo: "", checkoutDir: "" });
  if (destination.outcome === "unreadable") throw new Error("plan destination is unreadable");
  if (destination.outcome !== "destination") return undefined;
  const cwd = realpathSync(input.cwd), checkout = realpathSync(destination.checkoutDir);
  if (cwd !== checkout && !sharesGitCommonDir(cwd, checkout)) return undefined;
  const root = checks.publicCodeRoot ?? (() => (createRequire(import.meta.url)("../../scripts/lib/repo-root.mjs") as { REPO_ROOT: string }).REPO_ROOT);
  return realpathSync(root());
}
/** W1-T14453: a plan-scoped fix round preflights from its own linked worktree of the destination checkout
 *  (remudero-ops#427, 2026-11-23); git's common dir says it is that repository, so it takes the same code root.
 *  It reads git's own metadata (`.git`, then the gitdir's `commondir`), the directory `git rev-parse --git-common-dir`
 *  names, with no child: this runs on the daemon loop through planPrPreflightAtCommitAsync, where a synchronous git
 *  spawn is refused (W1-T12952). A cwd with no `.git` entry is no worktree root; metadata it cannot read throws. */
function gitCommonDir(worktree: string): string | undefined {
  const dotGit = join(worktree, ".git");
  let fd: number;
  try {
    fd = openSync(dotGit, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return undefined;
    throw new Error("the git common dir is unreadable", { cause: error }); // no errno: public-code-root-unreadable
  }
  try {
    if (fstatSync(fd).isDirectory()) return realpathSync(dotGit);
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(fd, "utf8"));
    if (!pointer) throw new Error("the .git file names no gitdir");
    const gitDir = resolve(worktree, pointer[1]!);
    const common = readFileIfExists(join(gitDir, "commondir"));
    return realpathSync(common === undefined ? gitDir : resolve(gitDir, common.trim()));
  } catch (error) {
    throw new Error("the git common dir is unreadable", { cause: error }); // no errno: public-code-root-unreadable
  } finally {
    closeSync(fd);
  }
}
function sharesGitCommonDir(cwd: string, checkout: string): boolean {
  const own = gitCommonDir(cwd);
  return own !== undefined && own === gitCommonDir(checkout);
}
function codeRootFailureReason(error: unknown): string {
  if (error instanceof Error && error.message === "plan destination is unreadable") return "host-selection-unreadable";
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return ["ENOENT", "EACCES", "EPERM", "ENOTDIR", "ELOOP"].includes(code ?? "") ? `public-code-root-${code}` : "public-code-root-unreadable";
}
const unreadableCodeRoot = (reason: string): PlanPrPreflightResult => ({ ok: false, failures: [], unreadable: [{ check: "tree", firstLine: `the selected plan destination or its public code root is unreadable (${reason})` }] });

export type PlanPrPreflightCheck = "tree" | "lint-plan" | "task-id-existence" | "proof-discrimination" | "pr-title" | "shard-census";
export interface PlanPrPreflightFinding {
  check: PlanPrPreflightCheck;
  firstLine: string;
  lines?: string[];
  task_ids?: string[];
  heldLint?: PlanLintEvidence; // W1-T11763: no route could lint this candidate, so it stays unpublished
  couldNotRun?: true; // W1-T17810: in `timedOut` for a check that never gave a verdict, not for one its budget ended
}
export interface PlanPrPreflightResult {
  ok: boolean;
  failures: PlanPrPreflightFinding[];
  unreadable: PlanPrPreflightFinding[];
  lintVerdict?: PlanLintEvidence; // W1-T11763: the trees a trusted lint's pass or finding answers for
  timedOut?: PlanPrPreflightFinding[]; // no verdict (killed at inTreeCheckBudgetMs, or couldNotRun): the push waits for a later pass
}
/** One check's reading: 0 green, 1 red, anything else (null included) could not run. */
export interface PlanPrPreflightReading {
  status: number | null;
  output: string;
  timedOutMs?: number; // killed at this budget: `status` is no verdict at all
  lint?: PlanLintEvidence; // W1-T11763: set by the trusted route
  couldNotRun?: string; // W1-T17810: why a check that must answer did not: the push waits, as for a timeout
}
export type ProofCheckStatus = number | null | { timedOutMs: number } | { commentOnly: true }; // check-proof's exit, the budget it was killed at, or its comment-only exit 5
export { inTreeCheckBudgetMs };

const LINT_PLAN_SCRIPT = "scripts/lint-plan-precheck.mjs";
const TASK_ID_SCRIPT = "scripts/task-id-existence-check.mjs";
const SHARD_CENSUS_TEST = "test/every-shard-on-main-is-lintable.test.ts";
/** `--require-open-prs` refuses an unreadable open-PR list or base; that is a check that could not run, not a red. */
export const TASK_ID_UNREADABLE_RE = /REQUIRED \(--require-open-prs\) but|could not read declared plan ids at base/;
/** check-proof exits that make a PR-body proof red (fail, refused, no match, passes at base too). */
const RED_BODY_PROOF_EXIT: Record<number, string> = { 1: "fails on this tree", 2: "does not parse as a proof", 3: "matches no tests", 5: "passes at origin/main too" };
const CHECK_PROOF_STALE_EXIT = 5;

const LINT_PLAN_ARGV = [LINT_PLAN_SCRIPT];
const TASK_ID_ARGV = [TASK_ID_SCRIPT, "--base", "origin/main", "--require-open-prs"];
const taskIdArgv = (headRef?: string): string[] => (headRef ? [...TASK_ID_ARGV, "--head-ref", headRef] : TASK_ID_ARGV);
const SHARD_CENSUS_ARGV = ["--import", "tsx", "--test", "--test-reporter=tap", SHARD_CENSUS_TEST];

function inTreeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, RMD_SELF_SYNC_DONE: "1" };
  delete env.NODE_TEST_CONTEXT; // a nested `node --test` under a test runner otherwise reports to the parent, not to stdout
  return env;
}
function inTreeCommand(cwd: string, relPath: string, argv: string[], judged?: JudgedRun, onlyEnv?: NodeJS.ProcessEnv) {
  const env = onlyEnv ?? inTreeEnv();
  if (relPath !== SHARD_CENSUS_TEST) return { file: process.execPath, args: argv, env };
  delete env.RMD_SELF_SYNC_DONE;
  const setup = "./test/setup/tmp-hygiene.ts";
  let args = existsSync(join(cwd, setup)) ? [...argv.slice(0, 2), "--import", setup, ...argv.slice(2)] : argv;
  if (judged) args = loadCensusJudge().judgedNodeTestArgs(args, judged.args);
  return { ...lowPriorityCommand(process.execPath, testRunArgv(args, 1)), env: { ...env, ...judged?.env } };
}
const absentFromTree = (relPath: string): PlanPrPreflightReading => ({ status: null, output: `${relPath} is absent from the tree` });
const taskIdReading = (r: PlanPrPreflightReading): PlanPrPreflightReading => {
  if (r.status !== 1) return r;
  if (TASK_ID_UNREADABLE_RE.test(r.output)) return { ...r, status: null };
  const unread = unreadHolders(r.output);
  return unread === undefined ? r
    : { ...r, status: null, couldNotRun: `the reservation of ${unread.join(", ")} could not be read, so nothing is known about who holds it` };
};
const TASK_ID_FAILED = /^task-id-existence: FAILED -- /;
const HOLDER_HEADER = /^task-id-existence: FAILED -- the following added id\(s\) are HELD by a different reservation holder:$/;
const HOLDER_ROW = /^ {2}([A-Z][A-Z0-9]*-T[0-9]+[A-Za-z]?) -- (.*)$/;
/**
 * W1-T18889: the ids whose reservation could not be read, when that is all the check found. "Could not look" says nothing
 * about the filing, so it waits for a later pass; it is neither refused nor let through. Any other finding beside it, or a
 * reservation that was read and is not a valid claim, is a refusal as before.
 */
function unreadHolders(output: string): string[] | undefined {
  const lines = output.split("\n");
  if (!lines.filter((l) => TASK_ID_FAILED.test(l.trim())).every((l) => HOLDER_HEADER.test(l.trim()))) return undefined;
  const rows = lines.flatMap((l) => { const row = HOLDER_ROW.exec(l); return row ? [{ id: row[1]!, why: row[2]! }] : []; });
  return rows.length > 0 && rows.every((r) => /^holder unreadable \(could not (?:fetch|read) refs\/rmd-id\//.test(r.why)) ? rows.map((r) => r.id) : undefined;
}
/** W1-T14187: the unresolved-citation block of a task-id-existence reading (its two-space-indented id rows). */
const UNRESOLVED_IDS_HEADER = /^task-id-existence: FAILED -- the following id\(s\) are cited under .+ but resolve to NEITHER a reservation ref NOR a declared plan record:$/;
const UNRESOLVED_ID_ROW = /^ {2}([A-Z][A-Z0-9]*-T[0-9]+[A-Za-z]?)$/;
const UNRESOLVED_OCCURRENCE_ROW = /^ {4}\S/;
function unresolvedIdBlock(output: string): { lines: string[]; header: number; end: number; ids: string[] } | undefined {
  const lines = output.split("\n");
  const header = lines.findIndex((l) => UNRESOLVED_IDS_HEADER.test(l.trim()));
  if (header < 0) return undefined;
  const ids: string[] = [];
  let end = header + 1;
  for (; end < lines.length; end++) {
    const id = UNRESOLVED_ID_ROW.exec(lines[end]!)?.[1];
    if (id !== undefined) ids.push(id);
    else if (lines[end]!.trim() !== "" && !UNRESOLVED_OCCURRENCE_ROW.test(lines[end]!)) break;
  }
  return { lines, header, end, ids };
}
/** W1-T14187: an ops commit's task-id-existence red, less the unresolved ids its first parent already cites. Only a
 *  parent red with that block subtracts: a green, unreadable or timed-out parent leaves the commit's red standing. */
function withoutInheritedIds(commit: PlanPrPreflightReading, parent: FirstParentTaskIdsReading): PlanPrPreflightReading {
  if ("dependencyProblem" in parent) return { ...commit, output: `${commit.output}\n${parent.dependencyProblem}` };
  const block = unresolvedIdBlock(commit.output);
  const parentBlock = parent.status === 1 && parent.timedOutMs === undefined ? unresolvedIdBlock(parent.output) : undefined;
  if (block === undefined || parentBlock === undefined) return commit;
  const inherited = new Set(parentBlock.ids.filter((id) => block.ids.includes(id)));
  if (inherited.size === 0) return commit;
  const kept: string[] = [];
  let dropping = false;
  for (const line of block.lines.slice(block.header + 1, block.end)) {
    const id = UNRESOLVED_ID_ROW.exec(line)?.[1];
    if (id !== undefined) dropping = inherited.has(id);
    else if (!UNRESOLVED_OCCURRENCE_ROW.test(line)) dropping = false;
    if (!dropping) kept.push(line);
  }
  const before = block.lines.slice(0, block.header);
  const note = `task-id-existence: ${inherited.size} unresolved id(s) the commit's first parent already cites are not this commit's (W1-T14187)`;
  if (block.ids.some((id) => !inherited.has(id))) {
    return { ...commit, output: [...before, block.lines[block.header]!, ...kept, ...block.lines.slice(block.end), note].join("\n") };
  }
  const otherRefusal = before.some((l) => /^task-id-existence: FAILED\b/.test(l.trim()));
  return { ...commit, status: otherRefusal ? 1 : 0, output: [...before, note].join("\n") };
}
const shardCensusReading = (r: PlanPrPreflightReading): PlanPrPreflightReading =>
  r.status === 1 && !/^# fail [1-9]/m.test(r.output) ? { ...r, status: null } : r; // no `# fail N`: a load error, not a result

interface JudgedRun {
  args: string[];
  env: Record<string, string>;
  read(): { tallyText: string; markerText: string };
  cleanup(): void;
}
interface CensusJudge {
  prepareJudgedRun(): JudgedRun;
  judgedNodeTestArgs(args: readonly string[], judgedArgs: readonly string[]): string[];
  judgeRun(files: readonly string[], opts: { status: number; pool: boolean; root: string; tallyText: string; markerText: string }): { complete: boolean; status: number };
  describeJudgedRun(role: string, verdict: { complete: boolean }, opts: { prefix: string }): string;
}
const loadCensusJudge = (): CensusJudge => createRequire(import.meta.url)("../../scripts/pure-test-pool.mjs") as CensusJudge;

function judgedCensusReading(cwd: string, judged: JudgedRun, r: PlanPrPreflightReading): PlanPrPreflightReading {
  if (r.status !== 0 || r.timedOutMs !== undefined) return r;
  const judge = loadCensusJudge();
  const verdict = judge.judgeRun([SHARD_CENSUS_TEST], { status: 0, pool: false, root: cwd, ...judged.read() });
  if (verdict.complete) return r;
  return { status: verdict.status, output: `${judge.describeJudgedRun("shard census", verdict, { prefix: "test-judge" })}\n${r.output}` };
}
function runShardCensus(cwd: string, budgetMs: number): PlanPrPreflightReading {
  if (!existsSync(join(cwd, SHARD_CENSUS_TEST))) return absentFromTree(SHARD_CENSUS_TEST);
  const judged = loadCensusJudge().prepareJudgedRun();
  try {
    return judgedCensusReading(cwd, judged, shardCensusReading(runInTree(cwd, SHARD_CENSUS_TEST, SHARD_CENSUS_ARGV, budgetMs, judged)));
  } finally {
    judged.cleanup();
  }
}
async function runShardCensusAsync(cwd: string, budgetMs: number): Promise<PlanPrPreflightReading> {
  if (!existsSync(join(cwd, SHARD_CENSUS_TEST))) return absentFromTree(SHARD_CENSUS_TEST);
  const judged = loadCensusJudge().prepareJudgedRun();
  try {
    return judgedCensusReading(cwd, judged, shardCensusReading(await runInTreeAsync(cwd, SHARD_CENSUS_TEST, SHARD_CENSUS_ARGV, budgetMs, judged)));
  } finally {
    judged.cleanup();
  }
}

/** Run a script the tree itself carries; a tree without it is a check that cannot run. Killed at `budgetMs`. */
function runInTree(cwd: string, relPath: string, argv: string[], budgetMs: number, judged?: JudgedRun, onlyEnv?: NodeJS.ProcessEnv): PlanPrPreflightReading {
  if (!existsSync(resolve(cwd, relPath))) return absentFromTree(relPath);
  const { file, args, env } = inTreeCommand(cwd, relPath, argv, judged, onlyEnv);
  const r = spawnSync(file, args, { cwd, encoding: "utf8", maxBuffer: 1 << 26, env, ...budgetedSpawn(budgetMs) });
  const output = `${r.stdout ?? ""}\n${r.stderr ?? ""}`;
  if ((r.error as NodeJS.ErrnoException | undefined)?.code !== "ETIMEDOUT") return { status: r.status, output };
  killBudgetLeftovers(r.pid);
  return { status: null, output, timedOutMs: budgetMs };
}

const execFileAsync = promisify(execFile);
/** One awaited child process, read as a {@link PlanPrPreflightReading}: `spawnSync`'s status, never its stall (W1-T5521). */
async function runChildAsync(file: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv, budgetMs?: number): Promise<PlanPrPreflightReading> {
  const run = execFileAsync(file, args, { cwd, encoding: "utf8", maxBuffer: 1 << 26, env, ...(budgetMs === undefined ? {} : budgetedSpawn(budgetMs)) });
  try {
    const r = await run;
    return { status: 0, output: `${r.stdout}\n${r.stderr}` };
  } catch (e) {
    // A numeric code is a non-zero exit; a signal, spawn error or buffer cap is spawnSync's null (could not run).
    const err = e as { code?: unknown; killed?: boolean; stdout?: string; stderr?: string };
    const output = `${err.stdout ?? ""}\n${err.stderr ?? ""}`;
    if (budgetMs === undefined || err.killed !== true || err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") { // killed by node: budget, not buffer
      return { status: typeof err.code === "number" ? err.code : null, output };
    }
    killBudgetLeftovers(run.child.pid);
    return { status: null, output, timedOutMs: budgetMs };
  }
}
async function runInTreeAsync(cwd: string, relPath: string, argv: string[], budgetMs: number, judged?: JudgedRun, onlyEnv?: NodeJS.ProcessEnv): Promise<PlanPrPreflightReading> {
  if (!existsSync(resolve(cwd, relPath))) return absentFromTree(relPath);
  const { file, args, env } = inTreeCommand(cwd, relPath, argv, judged, onlyEnv);
  return runChildAsync(file, args, cwd, env, budgetMs);
}

/** W1-T15402: a `grep:` proof matching MORE lines at head than at origin/main was made true in more places by this
 *  change, so it discriminates by count, as scripts/proof-discrimination-gate.mjs's `countDiscriminated` credits it
 *  in CI. Reads check-proof's own `hits:` and `base hits:` lines; a missing or unequal-shaped count is not grown. */
export function grepCountGrew(proof: string, output: string): boolean {
  // The CI gate credits only a proof spelled with the `grep:` prefix at its start; a code-span spelling keeps its
  // backticks there, so crediting it here would land a proof CI then reports stale.
  if (!proof.startsWith("grep:") || !isDialectGrepProof(proof)) return false;
  // check-proof prints the head count before its matched-line preview, then the base count
  // after it. A matched line can contain U+2028/U+2029 and count-shaped text, so do not use
  // multiline anchors (which treat those characters as line breaks) or accept preview counts.
  const lines = output.split("\n");
  const count = (line: string, label: "hits" | "base hits"): number | undefined => {
    const match = new RegExp(`^${label}:\\s*(\\d+)\\s*\\r?$`).exec(line);
    return match === null ? undefined : Number(match[1]);
  };
  const headIndex = lines.findIndex((line) => count(line, "hits") !== undefined);
  const baseIndex = lines.findLastIndex((line) => count(line, "base hits") !== undefined);
  if (headIndex < 0 || baseIndex <= headIndex) return false;
  const head = count(lines[headIndex], "hits");
  const base = count(lines[baseIndex], "base hits");
  return head !== undefined && base !== undefined && head > base;
}
const proofCheckStatus = (r: PlanPrPreflightReading, proof: string): ProofCheckStatus =>
  r.timedOutMs !== undefined ? { timedOutMs: r.timedOutMs }
    : r.status === CHECK_PROOF_STALE_EXIT && r.output.split("\n").includes(COMMENT_ONLY_DISCRIMINATION_LINE) ? { commentOnly: true }
    : r.status === CHECK_PROOF_STALE_EXIT && grepCountGrew(proof, r.output) ? 0 : r.status;
const commentOnlyStatus = (status: ProofCheckStatus): boolean => status !== null && typeof status === "object" && "commentOnly" in status;

export type CheckProofChildLog = (step: string, extra?: Record<string, unknown>) => void;
const CHECK_PROOF_CHILD_NAME = "check-proof-main";
const stderrChildLog: CheckProofChildLog = (step, extra) => {
  process.stderr.write(`${step} ${Object.entries(extra ?? {}).map(([k, v]) => `${k}=${String(v)}`).join(" ")}\n`);
};
function checkProofLaunchArgv(cwd: string, proof: string, log: CheckProofChildLog = stderrChildLog, storeRoot?: string | false): string[] {
  const launch = childEntryArgv(cwd, CHECK_PROOF_CHILD_NAME, CHECK_PROOF_CHILD_ENTRY, [proof, "--base", "origin/main"], undefined, { root: storeRoot, log });
  log("plan_pr.check_proof_child", { kind: launch.kind, reason: launch.reason });
  return launch.argv;
}
function runProofInTree(cwd: string, entryRoot: string, proof: string, budgetMs: number,
  log?: CheckProofChildLog, storeRoot?: string | false): PlanPrPreflightReading {
  if (!existsSync(join(entryRoot, CHECK_PROOF_CHILD_ENTRY))) return absentFromTree(CHECK_PROOF_CHILD_ENTRY);
  const args = checkProofLaunchArgv(entryRoot, proof, log, storeRoot);
  // Reuse the shared sync tree runner so this adds no second sync-spawn path to the daemon census.
  return runInTree(cwd, join(entryRoot, CHECK_PROOF_CHILD_ENTRY), args, budgetMs);
}
async function runProofInTreeAsync(cwd: string, entryRoot: string, proof: string, budgetMs: number,
  log?: CheckProofChildLog, storeRoot?: string | false): Promise<PlanPrPreflightReading> {
  if (!existsSync(join(entryRoot, CHECK_PROOF_CHILD_ENTRY))) return absentFromTree(CHECK_PROOF_CHILD_ENTRY);
  const args = checkProofLaunchArgv(entryRoot, proof, log, storeRoot);
  return runInTreeAsync(cwd, join(entryRoot, CHECK_PROOF_CHILD_ENTRY), args, budgetMs);
}

interface PlanLintScriptTools { lintArgvFromPackage(text: string): { args: string[]; base?: string } | undefined; }
/** Reuse the maintained package-script parser. The precheck wrapper does not forward arbitrary
 * argv; the cross-repository case must invoke its actual configured lint, with both roots. */
function codeRootLint(cwd: string, codeRoot: string): { entry: string; args: string[] } {
  const tools = createRequire(import.meta.url)("../../scripts/lint-plan-precheck.mjs") as PlanLintScriptTools;
  const lint = tools.lintArgvFromPackage(readFileSync(join(codeRoot, "package.json"), "utf8"));
  if (!lint) throw new Error("the public code root has no plain Node plan lint");
  const args = [...lint.args];
  let entry: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (["--import", "--require", "--loader", "--experimental-loader"].includes(args[i]!)) {
      const value = args[++i];
      if (!value) throw new Error("the public code root lint has an incomplete loader option");
      args[i] = value.startsWith(".") || value.startsWith("/") ? resolve(codeRoot, value) : createRequire(join(codeRoot, "package.json")).resolve(value);
    } else if (!args[i]!.startsWith("-")) { entry = resolve(codeRoot, args[i]!); args[i] = entry; break; }
  }
  if (!entry) throw new Error("the public code root lint has no script");
  return { entry, args: [...args, "--repo-root", cwd, "--code-root", codeRoot] };
}
function codeRootTaskIds(codeRoot: string, headRef?: string, publicCommit?: string): { entry: string; args: string[] } {
  const entry = join(codeRoot, TASK_ID_SCRIPT);
  return { entry, args: [entry, ...taskIdArgv(headRef).slice(1), "--code-root", codeRoot, "--baseline", join(codeRoot, "scripts/task-id-existence-baseline.json"),
    ...(publicCommit === undefined ? [] : ["--public-commit", publicCommit])] };
}
/**
 * W1-T17810: a managed repository that carries no plan-lint script is linted by this harness's own lint-plan child, as the
 * review lints it (run-task.ts lintPlanForReview). Its landing used to read "could not run" as passed, and the review then
 * refused what the landing had pushed. Only for a landing's request, and never for a tree with its own script or no plan.
 */
function lintsWithFleet(cwd: string, codeRoot: string | undefined, asked: true | undefined): boolean {
  return asked === true && codeRoot === undefined && !existsSync(join(cwd, LINT_PLAN_SCRIPT)) && existsSync(join(cwd, "plan", "tasks.yaml"));
}
const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RUN_TASK_ENTRY = "src/run-task.ts";
/** The child finds the merge base itself: the daemon loop reaches the sync form below, which may gain no blocking git call. */
const fleetLintArgv = (cwd: string): string[] => childEntryArgv(HARNESS_ROOT, "run-task", RUN_TASK_ENTRY,
  ["lint-plan", "--plan", join(cwd, "plan", "tasks.yaml"), "--base", "origin/main", "--merge-base", "--offline", "--repo-root", cwd]).argv;
/** Exit 0 and 1 are verdicts only beside the lint's own summary; without one the child never linted. */
function fleetLintReading(cwd: string, reading: PlanPrPreflightReading): PlanPrPreflightReading {
  if (reading.timedOutMs !== undefined) return reading;
  const output = reading.output.replaceAll(cwd, "."); // the tree's path is new on each pass and would make one cause read as many
  if ((reading.status === 0 || reading.status === 1) && /rmd lint-plan: \d+ task\(s\) checked/.test(output)) return { ...reading, output };
  return fleetLintHeld(`exit ${reading.status}: ${outputLines(output).at(-1) ?? "it printed nothing"}`);
}
const fleetLintHeld = (cause: string): PlanPrPreflightReading =>
  ({ status: null, output: cause, couldNotRun: `the fleet's own plan lint could not run on this tree (${cause.slice(0, 300)})` });
/**
 * W1-T11763: where the proof sandbox cannot start, the tree's own lint script is not run. The harness's lint reads the
 * tree as data, or the check is held and the push waits. Undefined leaves the check to the tree's own script: the sandbox
 * starts here, or the repository carries no plan lint that the harness's could be compared with.
 */
function trustedLintReading(cwd: string, lint: TrustedPlanLint): PlanPrPreflightReading | undefined {
  if (lint.kind === "sandbox" || lint.kind === "foreign") return undefined;
  if (lint.kind === "not_needed") return { status: 0, output: "" };
  if (lint.kind === "timed_out") return { status: null, output: "", timedOutMs: lint.timedOutMs };
  const { evidence } = lint;
  if (lint.kind === "held") return { status: null, output: "", lint: evidence, couldNotRun: `held unpublished: ${evidence.reason}` };
  return { status: lint.kind === "pass" ? 0 : 1, output: lint.lines.join("\n").replaceAll(cwd, "."), lint: evidence };
}
/** {@link trustedPlanLintOverCandidate} for the sync preflight: one child of this harness asks it, so the caller gains no
 *  blocking git call. A child that gives no answer is a hold, as every other missing lint verdict is. */
const TRUSTED_LINT_SCRIPT = `const [url, tree, gateRoot] = process.argv.slice(1);
const p = await import(url);
console.log("\\n" + JSON.stringify(await p.trustedPlanLintOverCandidate({ tree, gateRoot }, p.runPlanLintChild)));`;
function trustedLintInChild(cwd: string, budgetMs: number): TrustedPlanLint {
  // A tree with neither the linter nor its entry is another repository's: the child's answer would be the same.
  if (!["src/lib/task-linter.ts", RUN_TASK_ENTRY].some((path) => existsSync(join(cwd, path)))) return { kind: "foreign", planChanged: true };
  if (probeProofSandbox().mode === "bwrap") return { kind: "sandbox" };
  const entry = "src/lib/git-push.ts";
  const child = runInTree(HARNESS_ROOT, entry, ["--import", "tsx", "--input-type=module", "-e", TRUSTED_LINT_SCRIPT, "--",
    pathToFileURL(join(HARNESS_ROOT, entry)).href, cwd, HARNESS_ROOT], budgetMs);
  if (child.timedOutMs !== undefined) return { kind: "timed_out", timedOutMs: child.timedOutMs };
  const answer = child.output.split("\n").find((line) => line.startsWith('{"kind":'));
  if (child.status === 0 && answer !== undefined) return JSON.parse(answer) as TrustedPlanLint;
  const reason = `the trusted lint's own process gave no answer (exit ${child.status}): ${outputLines(child.output).at(-1) ?? "it printed nothing"}`;
  return { kind: "held", lines: [], evidence: { route: "held", outcome: "held", base_sha: null, candidate_sha: null, candidate_tree: null, gate_root_sha: null, reason, wake: PLAN_LINT_WAKE } };
}
/** The four checks that shell out inside `cwd` (`checkProof` answers check-proof's exit), sync and awaited, budgeted. */
const defaultPreflightChecks = {
  lintPlan: (cwd: string, budgetMs: number, codeRoot?: string, fleetLint?: true): PlanPrPreflightReading => {
    if (lintsWithFleet(cwd, codeRoot, fleetLint)) {
      try {
        return fleetLintReading(cwd, runInTree(HARNESS_ROOT, RUN_TASK_ENTRY, fleetLintArgv(cwd), budgetMs));
      } catch (error) {
        const reason = errorText(error).split("\n")[0]!;
        return fleetLintHeld(reason);
      }
    }
    if (codeRoot === undefined) {
      const lint = trustedLintInChild(cwd, budgetMs);
      return trustedLintReading(cwd, lint) ?? runInTree(cwd, LINT_PLAN_SCRIPT, LINT_PLAN_ARGV, budgetMs);
    }
    const launch = codeRootLint(cwd, codeRoot); return runInTree(cwd, launch.entry, launch.args, budgetMs);
  },
  taskIdExistence: (cwd: string, headRef: string | undefined, budgetMs: number, codeRoot?: string, publicCommit?: string): PlanPrPreflightReading => {
    const launch = codeRoot === undefined ? { entry: TASK_ID_SCRIPT, args: taskIdArgv(headRef) } : codeRootTaskIds(codeRoot, headRef, publicCommit);
    return taskIdReading(runInTree(cwd, launch.entry, launch.args, budgetMs));
  },
  shardCensus: (cwd: string, budgetMs: number): PlanPrPreflightReading => runShardCensus(cwd, budgetMs),
  checkProof: (cwd: string, proof: string, budgetMs: number, log?: CheckProofChildLog, storeRoot?: string | false, codeRoot?: string): ProofCheckStatus =>
    proofCheckStatus(runProofInTree(cwd, codeRoot ?? cwd, proof, budgetMs, log, storeRoot), proof),
};
/** A test's stand-ins for any of {@link defaultPreflightChecks}, and for the budget each in-tree check gets. */
export type PlanPrPreflightChecks = Partial<typeof defaultPreflightChecks> & PlanPrDestinationChecks & { budgetMs?: () => number; log?: CheckProofChildLog; storeRoot?: string | false;
  /** W1-T18376: the answers this process already has, by where a proof ran and its text; the sync form reads and adds to it. */
  proofAnswers?: ProofAnswers };

/** Only decided answers are kept: a proof that timed out or gave no exit code is asked again. */
export type ProofAnswers = Map<string, ProofCheckStatus>;
function answeredOnce(answers: ProofAnswers | undefined, cwd: string, proof: string, ask: () => ProofCheckStatus): ProofCheckStatus {
  const key = `${cwd}\n${proof}`, known = answers?.get(key);
  if (known !== undefined) return known;
  const status = ask();
  if (status !== null && !(typeof status === "object" && "timedOutMs" in status)) answers?.set(key, status);
  return status;
}
const defaultPreflightChecksAsync = {
  lintPlan: async (cwd: string, budgetMs: number, codeRoot?: string, fleetLint?: true): Promise<PlanPrPreflightReading> => {
    if (lintsWithFleet(cwd, codeRoot, fleetLint)) {
      try {
        return fleetLintReading(cwd, await runInTreeAsync(HARNESS_ROOT, RUN_TASK_ENTRY, fleetLintArgv(cwd), budgetMs));
      } catch (error) {
        const reason = errorText(error).split("\n")[0]!;
        return fleetLintHeld(reason);
      }
    }
    if (codeRoot === undefined) {
      const lint = await trustedPlanLintOverCandidate({ tree: cwd, gateRoot: HARNESS_ROOT }, (argv, o) => runInTreeAsync(o.cwd, RUN_TASK_ENTRY, argv, budgetMs, undefined, o.env));
      return trustedLintReading(cwd, lint) ?? runInTreeAsync(cwd, LINT_PLAN_SCRIPT, LINT_PLAN_ARGV, budgetMs);
    }
    const launch = codeRootLint(cwd, codeRoot); return runInTreeAsync(cwd, launch.entry, launch.args, budgetMs);
  },
  taskIdExistence: async (cwd: string, headRef: string | undefined, budgetMs: number, codeRoot?: string, publicCommit?: string): Promise<PlanPrPreflightReading> => {
    const launch = codeRoot === undefined ? { entry: TASK_ID_SCRIPT, args: taskIdArgv(headRef) } : codeRootTaskIds(codeRoot, headRef, publicCommit);
    return taskIdReading(await runInTreeAsync(cwd, launch.entry, launch.args, budgetMs));
  },
  shardCensus: (cwd: string, budgetMs: number): Promise<PlanPrPreflightReading> => runShardCensusAsync(cwd, budgetMs),
  checkProof: async (cwd: string, proof: string, budgetMs: number, log?: CheckProofChildLog, storeRoot?: string | false, codeRoot?: string): Promise<ProofCheckStatus> =>
    proofCheckStatus(await runProofInTreeAsync(cwd, codeRoot ?? cwd, proof, budgetMs, log, storeRoot), proof),
};
export type PlanPrPreflightAsyncChecks = Partial<typeof defaultPreflightChecksAsync> & PlanPrDestinationChecks & { budgetMs?: () => number; log?: CheckProofChildLog; storeRoot?: string | false };

const DIAGNOSTIC_LINE = /^(?:not ok |REFUSES\b|FAILED\b|✗|task-id-existence: FAILED\b|lint-plan-precheck:[^\n]*\bREFUSES\b)/;
const outputLines = (output: string): string[] => output.split("\n").map((l) => l.trim()).filter(Boolean);
function firstLineOf(output: string, status: number | null): string {
  const lines = outputLines(output);
  return lines.find((l) => DIAGNOSTIC_LINE.test(l)) ?? lines[0] ?? `exited ${status}`;
}

export const FAILURE_DETAIL_CHARS = 4000;
const REFUSED_TASK_ROW = /^✗ ([A-Z][A-Z0-9]*-T[0-9]+[A-Za-z]?):/;

function redFinding(check: PlanPrPreflightCheck, output: string, status: number | null): PlanPrPreflightFinding {
  const firstLine = firstLineOf(output, status);
  const all = outputLines(output);
  const from = all.slice(Math.max(0, all.indexOf(firstLine)));
  const lines: string[] = [];
  let used = 0;
  for (const line of from) {
    if (lines.length > 0 && used + line.length > FAILURE_DETAIL_CHARS) break;
    lines.push(line);
    used += line.length;
  }
  if (lines.length < from.length) lines.push(`… ${from.length - lines.length} more line(s)`);
  const taskIds = [...new Set(all.flatMap((l) => REFUSED_TASK_ROW.exec(l)?.[1] ?? []))];
  return { check, firstLine, ...(lines.length > 1 ? { lines } : {}), ...(taskIds.length > 0 ? { task_ids: taskIds } : {}) };
}

/** W1-T18510: `judged` leaves out each `kind: guard` proof. A guard protects what is already true, so it passes at
 *  origin/main by design, as scripts/proof-discrimination-gate.mjs reads it on GitHub. A task made only of guards has no
 *  proof of its own change, so its guards stay in and are refused as before. */
function parsedShardProofs(text: string, opts?: { uniqueKeys?: false; judged?: true }): string[] | undefined {
  let tasks: unknown;
  try {
    tasks = parseYaml(text, opts?.uniqueKeys === false ? { uniqueKeys: false } : undefined);
  } catch {
    // A head is the plan lint's to refuse, by name; a base (duplicate keys allowed: a W1-T5519 repair's) falls back to its bytes.
    return undefined;
  }
  const proofs: string[] = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const acceptance = (task as { acceptance?: unknown } | null)?.acceptance;
    const criteria = Array.isArray(acceptance) ? (acceptance as Array<{ proof?: unknown; kind?: unknown } | null>) : [];
    const skipGuards = opts?.judged === true && criteria.some((c) => typeof c?.proof === "string" && c.kind !== "guard");
    for (const c of criteria) {
      if (typeof c?.proof === "string" && !(skipGuards && c.kind === "guard")) proofs.push(c.proof.trim());
    }
  }
  return proofs;
}

function introducedProofs(headText: string, baseText: string | undefined): string[] {
  const head = parsedShardProofs(headText, { judged: true }) ?? [];
  if (baseText === undefined) return head;
  const atBase = parsedShardProofs(baseText, { uniqueKeys: false });
  const preexisting = atBase === undefined ? (p: string) => baseText.includes(p) : (p: string) => atBase.includes(p);
  return head.filter((p) => !preexisting(p));
}
const CHANGED_SHARDS_ARGS = ["diff", "--name-only", "--diff-filter=AM", "origin/main...HEAD", "--", PLAN_TASK_SHARD_PREFIX];

/** W1-T14603 (operator ruling 2026-11-24 "Exempt moved copies"): the `<commit>:<path>` blob a shard names as its public
 *  original, when it carries exactly one moved_from line of the mover's shape; otherwise undefined, and it is judged. */
function movedCopyOriginal(head: Buffer, rel: string): string | undefined {
  const text = head.toString("utf8");
  const commit = withoutOneMovedFromLine(text) === undefined ? undefined : movedFromCommit(text);
  return commit === undefined ? undefined : `${commit}:${rel}`;
}
/** True only when the shard's bytes, less its one moved_from line, equal the public original's byte for byte: such a
 *  copy introduces no proof. Any other edit, or an original the code root could not read, is judged (fail closed). */
function isExactMoveCopy(head: Buffer, original: Buffer | undefined): boolean {
  const text = head.toString("utf8");
  const stripped = withoutOneMovedFromLine(text);
  return original !== undefined && stripped !== undefined && Buffer.from(text, "utf8").equals(head) && Buffer.from(stripped, "utf8").equals(original);
}

/** Proofs this tree INTRODUCES in changed task shards (undefined when unreadable): a MERGED task's own proofs pass at
 *  base by construction, so a status edit to its shard (plan-reconcile) is not this PR's to discriminate. */
function changedShardProofs(cwd: string): string[] | undefined {
  const diff = spawnSync("git", CHANGED_SHARDS_ARGS, { cwd, encoding: "utf8" });
  if (diff.status !== 0) return undefined;
  const proofs: string[] = [];
  for (const rel of diff.stdout.split("\n").filter(Boolean)) {
    const base = spawnSync("git", ["show", `origin/main:${rel}`], { cwd, encoding: "utf8", maxBuffer: 1 << 26 });
    proofs.push(...introducedProofs(readFileSync(join(cwd, rel), "utf8"), base.status === 0 ? base.stdout : undefined));
  }
  return proofs;
}
/** W1-T14603: with a code root (an ops tree), an exact catalog-move copy introduces no proof. The sync form above stays
 *  as it was (amended design item 3): another blocking git read there would evade the sync-spawn census, and move
 *  steps run this awaited preflight (plan-task-move.ts defaultPreflight). */
async function changedShardProofsAsync(cwd: string, codeRoot?: string): Promise<string[] | undefined> {
  const diff = await runChildAsync("git", CHANGED_SHARDS_ARGS, cwd);
  if (diff.status !== 0) return undefined;
  const show = (root: string, spec: string): Promise<Buffer | undefined> =>
    execFileAsync("git", ["show", spec], { cwd: root, encoding: "buffer", maxBuffer: 1 << 26 }).then(
      (r) => r.stdout,
      () => undefined, // a failed `git show` (a shard new on this tree, an unreadable commit) reads as no blob, as the sync form's does
    );
  const proofs: string[] = [];
  for (const rel of diff.output.split("\n").filter(Boolean)) {
    const head = await readFile(join(cwd, rel));
    const original = codeRoot === undefined ? undefined : movedCopyOriginal(head, rel);
    if (codeRoot !== undefined && original !== undefined && isExactMoveCopy(head, await show(codeRoot, original))) continue;
    proofs.push(...introducedProofs(head.toString("utf8"), (await show(cwd, `origin/main:${rel}`))?.toString("utf8")));
  }
  return proofs;
}

const bodyProofsOf = (body: string): Set<string> => new Set(parseAcceptanceBlock(body).map((c) => c.proof.trim()).filter(Boolean));
interface ProofTimeouts {
  lines: string[];
  budgetMs?: number;
}
function timedOutProof(kind: string, proof: string, status: ProofCheckStatus, timeouts: ProofTimeouts): status is { timedOutMs: number } {
  if (status === null || typeof status !== "object" || !("timedOutMs" in status)) return false;
  timeouts.lines.push(`${kind} proof ${JSON.stringify(proof)} timed out after ${status.timedOutMs} ms`);
  timeouts.budgetMs = status.timedOutMs;
  return true;
}
function sortBodyProof(proof: string, status: ProofCheckStatus, red: string[], unreadable: string[], timeouts: ProofTimeouts): void {
  if (status === 0 || timedOutProof("PR-body", proof, status, timeouts)) return;
  if (commentOnlyStatus(status)) red.push(`PR-body proof ${JSON.stringify(proof)} matches only comment lines`);
  else if (typeof status === "number" && RED_BODY_PROOF_EXIT[status]) red.push(`PR-body proof ${JSON.stringify(proof)} ${RED_BODY_PROOF_EXIT[status]}`);
  else unreadable.push(`PR-body proof ${JSON.stringify(proof)} could not be checked (check-proof exit ${status})`);
}
function sortShardProof(proof: string, status: ProofCheckStatus, red: string[], timeouts: ProofTimeouts): void {
  if (timedOutProof("shard", proof, status, timeouts)) return;
  if (status === CHECK_PROOF_STALE_EXIT || commentOnlyStatus(status)) red.push(`shard proof ${JSON.stringify(proof)} passes at origin/main too`);
}
function discriminationReading(red: string[], unreadable: string[], timeouts: ProofTimeouts, shardProofList: string[] | undefined): PlanPrPreflightReading {
  if (shardProofList === undefined) unreadable.push("the changed task shards could not be read against origin/main");
  if (red.length > 0) return { status: 1, output: red.join("\n") };
  if (timeouts.budgetMs !== undefined) return { status: null, output: timeouts.lines.join("\n"), timedOutMs: timeouts.budgetMs }; // undecided: asked again
  return unreadable.length > 0 ? { status: null, output: unreadable.join("\n") } : { status: 0, output: "" };
}

/** W1-T17661: where a PR-body proof runs. A caller's bodyProofRoot decides; with none, a `grep:` proof whose target is a
 *  plan record (`plan/...`) runs in the plan tree that holds it. Before, a landing whose code root was derived (the
 *  feedback landing on the ops checkout) ran it in the code root, where the record does not exist: check-proof exited 4
 *  (path-absent) and the preflight logged it unreadable, about 40 times a day (RECON ED, 2026-12-21). */
export function bodyProofCwdFor(input: Pick<PlanPrPreflightInput, "cwd" | "bodyProofRoot">, codeRoot: string | undefined, proof: string): string {
  if (codeRoot === undefined || input.bodyProofRoot === "plan") return input.cwd;
  if (input.bodyProofRoot === "code") return codeRoot;
  const parsed = parseWhitelistedProof(proof);
  const target = parsed?.kind === "grep" && parsed.fileState === undefined ? parsed.args[parsed.args.length - 1] : undefined;
  return target !== undefined && target.startsWith("plan/") ? input.cwd : codeRoot;
}
/** A PR-body proof is red on any non-pass; a shard's only when it passes at origin/main (a filed task fails at head) and
 *  isn't a marked guard. */
function proofDiscrimination(
  cwd: string,
  body: string,
  checkProof: (cwd: string, proof: string) => ProofCheckStatus,
  bodyProofCwd: (proof: string) => string = () => cwd,
  shardProofCwd = cwd,
): PlanPrPreflightReading {
  const red: string[] = [];
  const unreadable: string[] = [];
  const timeouts: ProofTimeouts = { lines: [] };
  for (const proof of bodyProofsOf(body)) sortBodyProof(proof, checkProof(bodyProofCwd(proof), proof), red, unreadable, timeouts);
  const shardProofList = changedShardProofs(cwd);
  for (const proof of new Set(shardProofList ?? [])) sortShardProof(proof, checkProof(shardProofCwd, proof), red, timeouts);
  return discriminationReading(red, unreadable, timeouts, shardProofList);
}
async function proofDiscriminationAsync(
  cwd: string,
  body: string,
  checkProof: (cwd: string, proof: string) => Promise<ProofCheckStatus>,
  bodyProofCwd: (proof: string) => string = () => cwd,
  shardProofCwd = cwd,
  codeRoot?: string,
): Promise<PlanPrPreflightReading> {
  const red: string[] = [];
  const unreadable: string[] = [];
  const timeouts: ProofTimeouts = { lines: [] };
  for (const proof of bodyProofsOf(body)) sortBodyProof(proof, await checkProof(bodyProofCwd(proof), proof), red, unreadable, timeouts);
  const shardProofList = await changedShardProofsAsync(cwd, codeRoot);
  for (const proof of new Set(shardProofList ?? [])) sortShardProof(proof, await checkProof(shardProofCwd, proof), red, timeouts);
  return discriminationReading(red, unreadable, timeouts, shardProofList);
}

const timedOutFinding = (check: PlanPrPreflightCheck, budgetMs: number): PlanPrPreflightFinding => ({
  check,
  firstLine: `timed out after ${budgetMs} ms (its budget scales with host load) — no verdict; the push waits for a later pass`,
});

function preflightTally() {
  const failures: PlanPrPreflightFinding[] = [];
  const unreadable: PlanPrPreflightFinding[] = [];
  const timedOut: PlanPrPreflightFinding[] = [];
  let lintVerdict: PlanLintEvidence | undefined;
  return {
    record(check: PlanPrPreflightCheck, reading: PlanPrPreflightReading): void {
      if (reading.timedOutMs !== undefined) {
        timedOut.push(timedOutFinding(check, reading.timedOutMs));
        return;
      }
      if (reading.couldNotRun !== undefined) {
        timedOut.push({ check, firstLine: reading.couldNotRun, couldNotRun: true, ...(reading.lint === undefined ? {} : { heldLint: reading.lint }) });
        return;
      }
      lintVerdict = reading.lint ?? lintVerdict;
      if (reading.status === 0) return;
      if (reading.status === 1) failures.push(redFinding(check, reading.output, reading.status));
      else unreadable.push({ check, firstLine: firstLineOf(reading.output, reading.status) });
    },
    result: (): PlanPrPreflightResult => ({ ok: failures.length === 0, failures, unreadable, ...(lintVerdict === undefined ? {} : { lintVerdict }), ...(timedOut.length > 0 ? { timedOut } : {}) }),
  };
}
const errorText = (e: unknown): string => String((e as Error)?.message ?? e);

const DECISION_RECORD_PREFIX = "plan/decisions.d/";
const CHANGED_PATHS_ARGS = ["diff", "--name-only", "origin/main...HEAD"];
/**
 * W1-T12201: a tree with no `scripts/` directory is a plan destination checkout. When its change holds only
 * decision files, the awaited preflight runs the PR-title lint only: the plan lint, the task-id check, proof
 * discrimination and the shard census read task files and run scripts that such a tree does not carry.
 * The sync form keeps every check: one more sync spawn there would reach the daemon loop.
 */
const withoutScripts = (cwd: string): boolean => !existsSync(join(cwd, "scripts"));
async function decisionFilesOnly(cwd: string): Promise<boolean> {
  let paths: string[];
  try {
    paths = (await hostWorktreeGitAsync(cwd, CHANGED_PATHS_ARGS)).split("\n").map((l) => l.trim()).filter(Boolean);
  } catch {
    return false; // an unreadable diff runs every check, as before
  }
  return paths.length > 0 && paths.every((p) => p.startsWith(DECISION_RECORD_PREFIX));
}

function prTitleReading(title: string): PlanPrPreflightReading {
  const v = checkCommitMessage(title)[0];
  return v ? { status: 1, output: `${v.rule}: ${v.message}` } : { status: 0, output: "" };
}

/**
 * Would CI refuse this plan PR? Runs, inside `cwd` (a checkout whose HEAD is the commit about to be pushed and whose
 * `origin/main` is current): the plan lint on changed tasks (W1-T4901's `runLintPlanPrecheck`, never a retyped argv),
 * task-id-existence `--require-open-prs`, proof discrimination of the PR body and of each changed shard through
 * `rmd check-proof --base origin/main`, the PR-title lint, and the `every-shard-on-main-is-lintable` census.
 */
export function planPrPreflight(input: PlanPrPreflightInput, checks: PlanPrPreflightChecks = {}): PlanPrPreflightResult {
  let codeRoot: string | undefined;
  try { codeRoot = preflightCodeRoot(input, checks); } catch (error) {
    const reason = codeRootFailureReason(error);
    return unreadableCodeRoot(reason);
  }
  const d = { ...defaultPreflightChecks, ...checks };
  const budgetMs = checks.budgetMs ?? (() => inTreeCheckBudgetMs());
  const tally = preflightTally();
  const read = (check: PlanPrPreflightCheck, run: () => PlanPrPreflightReading): void => {
    let reading: PlanPrPreflightReading;
    try {
      reading = run();
    } catch (e) {
      reading = { status: null, output: errorText(e) };
    }
    tally.record(check, reading);
  };
  read("lint-plan", () => codeRoot === undefined ? d.lintPlan(input.cwd, budgetMs(), undefined, input.fleetLint) : d.lintPlan(input.cwd, budgetMs(), codeRoot));
  read("task-id-existence", () => codeRoot === undefined ? d.taskIdExistence(input.cwd, input.headRef, budgetMs()) : d.taskIdExistence(input.cwd, input.headRef, budgetMs(), codeRoot, input.publicCommit));
  read("proof-discrimination", () => proofDiscrimination(
    input.cwd,
    input.body,
    (cwd, proof) => answeredOnce(checks.proofAnswers, cwd, proof, () => d.checkProof(cwd, proof, budgetMs(), checks.log, checks.storeRoot, codeRoot)),
    (proof) => bodyProofCwdFor(input, codeRoot, proof),
    codeRoot ?? input.cwd,
  ));
  read("pr-title", () => prTitleReading(input.title));
  read("shard-census", () => d.shardCensus(codeRoot ?? input.cwd, budgetMs()));
  return tally.result();
}

/** W1-T18001: {@link planPrPreflight} for `rmd approve`, a process of its own whose filing steps are sync. As in
 *  {@link planPrPreflightAsync}, an ops commit is refused only for the unresolved ids it adds (W1-T14187). It is a form of
 *  its own because the daemon loop reaches the plain sync one, and may gain no synchronous spawn. */
export function approvePlanPrPreflight(input: PlanPrPreflightInput, checks: PlanPrPreflightChecks = {}): PlanPrPreflightResult {
  const taskIdExistence = checks.taskIdExistence ?? defaultPreflightChecks.taskIdExistence;
  return planPrPreflight(input, {
    ...checks,
    taskIdExistence: (cwd, headRef, budgetMs, codeRoot, publicCommit) => {
      const taskIds = (tree: string) => taskIdExistence(tree, headRef, budgetMs, codeRoot, publicCommit);
      const reading = taskIds(cwd);
      if (codeRoot === undefined || reading.status !== 1 || unresolvedIdBlock(reading.output) === undefined) return reading;
      return withoutInheritedIds(reading, firstParentTaskIdsSync(cwd, budgetMs, taskIds));
    },
  });
}

type FirstParentTaskIdsReading = PlanPrPreflightReading | { dependencyProblem: string };

/** {@link firstParentTaskIds} for {@link approvePlanPrPreflight}. */
function firstParentTaskIdsSync(cwd: string, budgetMs: number, read: (tree: string) => PlanPrPreflightReading): FirstParentTaskIdsReading {
  const parent = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}plan-pr-first-parent-`));
  const tree = join(parent, "tree");
  const realTree = join(realpathSync(parent), "tree");
  try {
    hostWorktreeGit(cwd, ["worktree", "add", "--detach", "--quiet", tree, "HEAD^1"], { timeout: budgetMs, killSignal: "SIGKILL" });
    const problem = borrowNodeModules(cwd, tree);
    if (problem) return { dependencyProblem: problem };
    return read(tree);
  } catch (e) {
    return { status: null, output: errorText(e) };
  } finally {
    removeTemporaryWorktreeSync(cwd, parent, tree, realTree);
  }
}

/** W1-T14187: the task-id-existence reading of the first parent of `cwd`'s HEAD, taken in a second detached tree. A
 *  parent it cannot materialize or read has no verdict, so the commit's red stands. `cwd` can be a garden's worktree, so
 *  its git runs through the hardened leaf, which stops the whole process group at the budget. */
async function firstParentTaskIds(cwd: string, budgetMs: number, read: (tree: string) => Promise<PlanPrPreflightReading>): Promise<FirstParentTaskIdsReading> {
  const parent = await mkdtemp(join(tmpdir(), `${RMD_TMP_PREFIX}plan-pr-first-parent-`));
  const tree = join(parent, "tree");
  try {
    await hostWorktreeGitAsync(cwd, ["worktree", "add", "--detach", "--quiet", tree, "HEAD^1"], { timeout: budgetMs, killSignal: "SIGKILL", processGroup: true });
    const problem = borrowNodeModules(cwd, tree);
    if (problem) return { dependencyProblem: problem };
    return await read(tree);
  } catch (e) {
    return { status: null, output: errorText(e) };
  } finally {
    await removeTemporaryWorktree(cwd, tree);
    await rm(parent, { recursive: true, force: true });
  }
}

/** {@link planPrPreflight} as awaited child processes (W1-T5521): the same checks, order and verdict, off the loop,
 *  except that an ops (code-root) commit's unresolved-id red stands only for ids its first parent does not already cite
 *  (W1-T14187). W1-T17744: read here, so a garden that opens its own PR from its checkout gets it too. */
export async function planPrPreflightAsync(
  input: PlanPrPreflightInput,
  checks: PlanPrPreflightAsyncChecks = {},
): Promise<PlanPrPreflightResult> {
  let codeRoot: string | undefined;
  try { codeRoot = preflightCodeRoot(input, checks); } catch (error) {
    const reason = codeRootFailureReason(error);
    return unreadableCodeRoot(reason);
  }
  const d = { ...defaultPreflightChecksAsync, ...checks };
  const budgetMs = checks.budgetMs ?? (() => inTreeCheckBudgetMs());
  const tally = preflightTally();
  const read = async (check: PlanPrPreflightCheck, run: () => PlanPrPreflightReading | Promise<PlanPrPreflightReading>): Promise<void> => {
    let reading: PlanPrPreflightReading;
    try {
      reading = await run();
    } catch (e) {
      reading = { status: null, output: errorText(e) };
    }
    tally.record(check, reading);
  };
  if (withoutScripts(input.cwd) && await decisionFilesOnly(input.cwd)) {
    await read("pr-title", () => prTitleReading(input.title));
    return tally.result();
  }
  await read("lint-plan", () => codeRoot === undefined ? d.lintPlan(input.cwd, budgetMs(), undefined, input.fleetLint) : d.lintPlan(input.cwd, budgetMs(), codeRoot));
  await read("task-id-existence", async () => {
    if (codeRoot === undefined) return d.taskIdExistence(input.cwd, input.headRef, budgetMs());
    const taskIds = async (cwd: string) => d.taskIdExistence(cwd, input.headRef, budgetMs(), codeRoot, input.publicCommit);
    const reading = await taskIds(input.cwd);
    if (reading.status !== 1 || unresolvedIdBlock(reading.output) === undefined) return reading;
    return withoutInheritedIds(reading, await firstParentTaskIds(input.cwd, budgetMs(), taskIds));
  });
  await read("proof-discrimination", () => proofDiscriminationAsync(
    input.cwd,
    input.body,
    (cwd, proof) => d.checkProof(cwd, proof, budgetMs(), checks.log, checks.storeRoot, codeRoot),
    (proof) => bodyProofCwdFor(input, codeRoot, proof),
    codeRoot ?? input.cwd,
    codeRoot,
  ));
  await read("pr-title", () => prTitleReading(input.title));
  await read("shard-census", () => d.shardCensus(codeRoot ?? input.cwd, budgetMs()));
  return tally.result();
}

const unmaterialized = (commitSha: string, e: unknown): PlanPrPreflightFinding => ({
  check: "tree",
  firstLine: `${commitSha} could not be materialized: ${firstLineOf(errorText(e), null)}`,
});
function treeNotMaterialized(commitSha: string, e: unknown, budgetMs: number, pid = (e as { pid?: number }).pid): PlanPrPreflightResult {
  const err = e as { code?: unknown; killed?: boolean };
  if (err.code !== "ETIMEDOUT" && err.killed !== true) return { ok: true, failures: [], unreadable: [unmaterialized(commitSha, e)] }; // never refuses
  killBudgetLeftovers(pid);
  return { ok: true, failures: [], unreadable: [], timedOut: [timedOutFinding("tree", budgetMs)] };
}
function validatePreflightDependencies(modules: string): void {
  if (!statSync(modules).isDirectory()) throw new Error(`${modules} is not a directory`);
  const localRequire = createRequire(join(dirname(modules), "package.json"));
  // The plan lint and shard census load tsx. The plan readers use yaml, including
  // the task-id check's feedback classification. Resolve both through package-level links.
  for (const name of ["tsx", "yaml"]) {
    const localPackage = realpathSync(join(modules, name));
    const entry = realpathSync(localRequire.resolve(name));
    if (!entry.startsWith(localPackage + sep) || !statSync(entry).isFile()) {
      throw new Error(`${name} does not resolve to a file in ${localPackage}`);
    }
    accessSync(entry, constants.R_OK);
  }
}

function borrowNodeModules(repoDir: string, tree: string): string | undefined {
  const destination = join(tree, "node_modules");
  try {
    if (lstatSync(destination, { throwIfNoEntry: false }) === undefined) {
      const donor = resolve(repoDir, "node_modules");
      if (lstatSync(donor, { throwIfNoEntry: false }) === undefined) return undefined;
      validatePreflightDependencies(donor);
      try {
        symlinkSync(donor, destination, "dir");
        return undefined;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        // A competing creator owns the entry. Check it just like a hook's entry.
      }
    }
    validatePreflightDependencies(destination);
  } catch (error) {
    const reason = errorText(error).split("\n")[0];
    return `preflight dependencies at ${destination} are unusable: ${reason}`;
  }
  return undefined;
}

function dependencyPreflightHold(firstLine: string): PlanPrPreflightResult {
  // Dependency provisioning can recover without a commit change, so let the lane retry this commit.
  return { ok: true, failures: [], unreadable: [], timedOut: [{ check: "tree", firstLine, couldNotRun: true }] };
}

function dropOrphanedWorktreeAdmin(tree: string, realTree: string, gitCommonDir: string): void {
  const dotGit = join(tree, ".git");
  if (!existsSync(dotGit)) return;
  const pointer = readFileSync(dotGit, "utf8").match(/^gitdir:\s*(.+)\s*$/);
  if (!pointer) return;
  const admin = resolve(dirname(dotGit), pointer[1]!);
  const common = realpathSync(gitCommonDir);
  const adminRoot = realpathSync(join(common, "worktrees"));
  const adminReal = realpathSync(admin);
  if (adminReal === adminRoot || !adminReal.startsWith(`${adminRoot}${sep}`) || !lstatSync(admin).isDirectory()) return;
  const backLink = join(adminReal, "gitdir");
  if (!existsSync(backLink)) return;
  const recordedTree = resolve(dirname(backLink), readFileSync(backLink, "utf8").trim());
  const expectedTree = join(realTree, ".git");
  if (existsSync(recordedTree) && realpathSync(recordedTree) === realpathSync(expectedTree)) rmSync(adminReal, { recursive: true, force: true });
}

function cleanupErrorText(error: unknown): string {
  const value = error as { message?: unknown; stderr?: unknown };
  return `${String(value?.message ?? error)}\n${String(value?.stderr ?? "")}`;
}

function canonicalWorktreePath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      return join(realpathSync(dirname(absolute)), basename(absolute));
    } catch (parentError) {
      if ((parentError as NodeJS.ErrnoException).code !== "ENOENT") throw parentError;
      return absolute;
    }
  }
}

/** {@link planPrPreflight} on a commit no checkout has at HEAD (feedback-landing's `commit-tree` sha): a detached
 *  worktree of it is materialized beside `repoDir`, borrows its node_modules, and is removed after. */
export function planPrPreflightAtCommit(
  repoDir: string,
  commitSha: string,
  pr: Omit<PlanPrPreflightInput, "cwd">,
  checks: PlanPrPreflightChecks = {},
): PlanPrPreflightResult {
  let codeRoot: string | undefined;
  try { codeRoot = preflightCodeRoot({ cwd: repoDir, ...pr }, checks); } catch (error) {
    const reason = codeRootFailureReason(error);
    return unreadableCodeRoot(reason);
  }
  const parent = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}plan-pr-preflight-`));
  const tree = join(parent, "tree");
  const realTree = join(realpathSync(parent), "tree");
  const budgetMs = (checks.budgetMs ?? (() => inTreeCheckBudgetMs()))();
  try {
    try {
      execFileSync("git", ["-C", repoDir, "worktree", "add", "--detach", "--quiet", tree, commitSha], { stdio: "pipe", ...budgetedSpawn(budgetMs) });
    } catch (e) {
      return treeNotMaterialized(commitSha, e, budgetMs); // failed or killed: it names which, unreadable or timedOut
    }
    const problem = borrowNodeModules(repoDir, tree);
    if (problem) return dependencyPreflightHold(problem);
    return planPrPreflight({ cwd: tree, ...pr, ...(codeRoot === undefined ? {} : { codeRoot }) }, checks);
  } finally {
    removeTemporaryWorktreeSync(repoDir, parent, tree, realTree);
  }
}

function removeTemporaryWorktreeSync(repoDir: string, parent: string, tree: string, realTree: string): void {
  let removed = true;
  try {
    hostWorktreeGit(repoDir, ["worktree", "remove", "--force", "--force", realTree]); // twice: a killed add leaves it locked
  } catch {
    removed = false; // the orphaned-admin fallback below decides what is left
  }
  if (!removed && existsSync(join(tree, ".git"))) {
    const common = hostWorktreeGit(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
    dropOrphanedWorktreeAdmin(tree, realTree, common);
  }
  rmSync(parent, { recursive: true, force: true });
}

/** {@link planPrPreflightAtCommit} for a daemon lane (W1-T5521): the tree's add and removal are awaited too. */
export async function planPrPreflightAtCommitAsync(
  repoDir: string,
  commitSha: string,
  pr: Omit<PlanPrPreflightInput, "cwd">,
  checks: PlanPrPreflightAsyncChecks = {},
): Promise<PlanPrPreflightResult> {
  let codeRoot: string | undefined;
  try { codeRoot = preflightCodeRoot({ cwd: repoDir, ...pr }, checks); } catch (error) {
    const reason = codeRootFailureReason(error);
    return unreadableCodeRoot(reason);
  }
  const parent = await mkdtemp(join(tmpdir(), `${RMD_TMP_PREFIX}plan-pr-preflight-`));
  const tree = join(parent, "tree");
  const budgetMs = (checks.budgetMs ?? (() => inTreeCheckBudgetMs()))();
  let leaveTreeForSafety = false;
  try {
    const add = execFileAsync("git", ["-C", repoDir, "worktree", "add", "--detach", "--quiet", tree, commitSha], budgetedSpawn(budgetMs));
    try {
      await add;
    } catch (e) {
      const result = treeNotMaterialized(commitSha, e, budgetMs, add.child.pid); // failed or killed: it names which
      if (result.timedOut !== undefined && !(await waitForProcessGroupExit(add.child.pid))) {
        leaveTreeForSafety = true;
        throw new Error(`timed-out plan-PR checkout still has live processes; leaving its worktree for safety: ${tree}`);
      }
      return result;
    }
    const problem = borrowNodeModules(repoDir, tree);
    if (problem) return dependencyPreflightHold(problem);
    return await planPrPreflightAsync({ cwd: tree, ...pr, ...(codeRoot === undefined ? {} : { codeRoot }) }, checks);
  } finally {
    if (!leaveTreeForSafety) {
      await removeTemporaryWorktree(repoDir, tree);
      await rm(parent, { recursive: true, force: true });
    }
  }
}

async function removeTemporaryWorktree(repoDir: string, tree: string): Promise<void> {
  if (!existsSync(join(repoDir, ".git"))) return; // test/minimal trees with no Git metadata cannot own a registration
  const target = canonicalWorktreePath(tree);
  const registered = (output: string) => output.split("\n").some((line) => line.startsWith("worktree ") && canonicalWorktreePath(line.slice("worktree ".length)) === target);
  let listed: string;
  try {
    listed = await hostWorktreeGitAsync(repoDir, ["worktree", "list", "--porcelain"]);
  } catch (error) {
    if (!existsSync(join(tree, ".git")) && /not a git repository/i.test(cleanupErrorText(error))) return;
    throw new Error(`could not verify plan-PR worktree cleanup: ${cleanupErrorText(error).trim()}`);
  }
  if (!registered(listed)) return;
  let lastRemovalFailure: string | undefined;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await hostWorktreeGitAsync(repoDir, ["worktree", "remove", "--force", "--force", target]);
      lastRemovalFailure = undefined;
    } catch (error) {
      const reason = cleanupErrorText(error);
      lastRemovalFailure = reason;
    }
    listed = await hostWorktreeGitAsync(repoDir, ["worktree", "list", "--porcelain"]);
    if (!registered(listed)) return;
    if (attempt < 2) await new Promise<void>((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
  }
  const common = await hostWorktreeGitAsync(repoDir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  dropOrphanedWorktreeAdmin(tree, target, common.trim());
  listed = await hostWorktreeGitAsync(repoDir, ["worktree", "list", "--porcelain"]);
  if (!registered(listed)) return;
  const detail = lastRemovalFailure === undefined ? "" : `; last removal error: ${lastRemovalFailure}`;
  throw new Error(`plan-PR worktree remains registered after cleanup attempts: ${tree}${detail}`);
}

/** Ledger a preflight verdict for one lane — `plan_pr.preflight_unreadable` when a check could not run, `_refused`
 *  when one is red, `_timed_out` when one ran out of its budget (never a pass: asked again) — and answer whether to push. */
export function planPrPreflightAllows(
  result: PlanPrPreflightResult,
  ctx: { lane: string; branch: string; log?: (step: string, extra?: Record<string, unknown>) => void },
): boolean {
  // W1-T11763: a lint verdict's row is its evidence, so a lane without a log writes it to the ledger itself.
  const lintLog = ctx.log ?? ledgerPlanLint;
  const at = { owner: ctx.lane, lane: ctx.lane, branch: ctx.branch };
  if (result.lintVerdict !== undefined) lintLog(PLAN_LINT_VERDICT_STEP, { ...at, ...result.lintVerdict });
  for (const f of result.timedOut ?? []) if (f.heldLint !== undefined) lintLog("plan_pr.lint_held", { ...at, ...f.heldLint });
  if (result.unreadable.length > 0) ctx.log?.("plan_pr.preflight_unreadable", { lane: ctx.lane, branch: ctx.branch, unreadable: result.unreadable });
  if (!result.ok) {
    const taskIds = [...new Set(result.failures.flatMap((f) => f.task_ids ?? []))];
    ctx.log?.("plan_pr.preflight_refused", { lane: ctx.lane, branch: ctx.branch, ...(taskIds.length > 0 ? { task_ids: taskIds } : {}), failures: result.failures });
    return false;
  }
  if (result.timedOut === undefined) return true;
  const [held, late] = [result.timedOut.filter((f) => f.couldNotRun && f.heldLint === undefined), result.timedOut.filter((f) => !f.couldNotRun)];
  if (held.length > 0) ctx.log?.("plan_pr.preflight_unreadable", { lane: ctx.lane, branch: ctx.branch, unreadable: held });
  if (late.length > 0) ctx.log?.("plan_pr.preflight_timed_out", { lane: ctx.lane, branch: ctx.branch, timed_out: late });
  return false;
}

export class PlanPrPreflightRefusedError extends RmdError {
  constructor(readonly lane: string, readonly failures: PlanPrPreflightFinding[], verb = "refused") {
    super("plan", 1, `plan-PR preflight ${verb} the ${lane} push: ${failures.map((f) => `[${f.check}] ${f.firstLine}`).join("; ")}`, { lane, failures });
    this.name = "PlanPrPreflightRefusedError";
  }
}

export class PlanPrPreflightTimedOutError extends PlanPrPreflightRefusedError {
  constructor(lane: string, timedOut: PlanPrPreflightFinding[]) {
    super(lane, timedOut, "deferred");
    this.name = "PlanPrPreflightTimedOutError";
  }
}

/** The throwing form of {@link planPrPreflightAllows}, for a lane whose not-landed outcome is a throw. */
export function refuseRedPlanPr(result: PlanPrPreflightResult, ctx: Parameters<typeof planPrPreflightAllows>[1]): void {
  if (planPrPreflightAllows(result, ctx)) return;
  throw result.ok ? new PlanPrPreflightTimedOutError(ctx.lane, result.timedOut ?? []) : new PlanPrPreflightRefusedError(ctx.lane, result.failures);
}

// ── 8. Retro changeset-claim reconciliation (W1-T911) ───────────────────────────────────────
// The retro worker opens a PR body whose changeset claim is true at that instant; the harness then commits
// ORIENTATION.md into the same PR afterward, widening the diff past what the body
// already described, and `bodyContradictsDiff` (review.ts) correctly refuses the now-stale claim. Why: the
// four incidents this reconciler exists to stop — docs/forensics/plan-pr-emitter.md
// A pure reconciler — no git, no network, no I/O — repairing only the two claim shapes `bodyContradictsDiff`
// keys on: (a) a stated file count, rewritten as an enumeration with no count at all (see
// {@link retroChangesetSentence}); (b) a "no <path>" denial the diff actually refutes, dropped rather than
// rewritten. A denial the diff does not refute survives untouched.
// Deliberately not built on `bodyContradictsDiff`'s own regexes, so the two are held together by a falsifier
// (test/retro-changeset-claim.test.ts) instead of a shared symbol that could drift.

/** Matches the count-shaped claim `bodyContradictsDiff`'s arm (a) reads, including an optional colon-led
 *  enumeration ("exactly one file: MASTER-PLAN.md"). Built fresh per call: a `/g` regex carries `lastIndex`
 *  between calls, so a shared instance answers `.test()` wrong twice. */
function changesetCountClaimRe(): RegExp {
  return /\bexactly\s+\w+\s+files?\b(?:\s*:\s*[^\s,]+(?:\s*,\s*[^\s,]+)*)?/gi;
}

/**
 * Render the changeset as paths, never a count — a count is what failed four PRs, and a corrected count is
 * the same defect with a new number. Sorted for a stable sentence.
 */
export function retroChangesetSentence(paths: readonly string[]): string {
  const sorted = [...paths].sort();
  if (sorted.length === 0) return "no files";
  if (sorted.length === 1) return sorted[0];
  return `${sorted.slice(0, -1).join(", ")} and ${sorted[sorted.length - 1]}`;
}

/** Arm (a): replace every count-shaped claim in `body` with {@link retroChangesetSentence}'s enumeration.
 *  `undefined` when there is nothing to repair. */
function reconcileChangesetCountClaim(body: string, paths: readonly string[]): string | undefined {
  if (!changesetCountClaimRe().test(body)) return undefined;
  return body.replace(changesetCountClaimRe(), retroChangesetSentence(paths));
}

/** Matches a `no <path>` denial the way `bodyContradictsDiff`'s arm (b) does. */
const NO_PATH_CLAIM_RE = /\bno\s+([A-Za-z0-9_./-]+)/gi;

/** A path-shaped token (contains `.` or `/`), so "no bugs"/"no issues" never match — mirrored from
 *  `bodyContradictsDiff`'s arm (b), not imported (see the module comment above). */
function looksLikeChangesetPath(token: string): boolean {
  return /[./]/.test(token);
}

/** Does `file` fall under the claimed-absent `path` (an exact file, or a directory prefix)? */
function fileUnderClaimedPath(file: string, path: string): boolean {
  const normalized = path.replace(/\/$/, "");
  return file === normalized || file.startsWith(`${normalized}/`);
}

/** Tidy the punctuation a dropped `no <path>` clause leaves behind — dangling or doubled commas, doubled
 *  spacing. Never touches a newline: a paragraph break is structural. */
function cleanupDroppedNoPathClauses(text: string): string {
  return text
    .replace(/,([ \t]*)(?=[.!?]|\n|$)/g, "$1")
    .replace(/(^|[.!?\n][ \t]*),([ \t]*)/g, "$1$2")
    .replace(/,([ \t]*),/g, ",$1")
    .replace(/[ \t]{2,}/g, " ");
}

/** Arm (b): drop every `no <path>` denial `paths` refutes; a denial it does not refute survives untouched.
 *  `undefined` when there is nothing to repair. */
function reconcileNoPathDenials(body: string, paths: readonly string[]): string | undefined {
  let changed = false;
  const out = body.replace(NO_PATH_CLAIM_RE, (whole: string, rawToken: string) => {
    const token = rawToken.replace(/[,.\s]+$/, "");
    if (!looksLikeChangesetPath(token)) return whole;
    const refuted = paths.some((f) => fileUnderClaimedPath(f, token));
    if (!refuted) return whole;
    changed = true;
    return "";
  });
  if (!changed) return undefined;
  return cleanupDroppedNoPathClauses(out);
}

/**
 * The pure reconciler. Given a retro PR body and the real changeset it carries, returns the corrected body,
 * or `undefined` when it already agrees with `paths` — so a caller can tell "healthy" from "rewritten"
 * without diffing strings. Runs arm (a) before arm (b), since (a)'s replacement sentence can introduce new
 * prose for (b) to read, never the reverse.
 */
export function reconcileRetroChangesetClaim(body: string, paths: readonly string[]): string | undefined {
  let current = body;
  let changed = false;
  const afterCount = reconcileChangesetCountClaim(current, paths);
  if (afterCount !== undefined) {
    current = afterCount;
    changed = true;
  }
  const afterDenials = reconcileNoPathDenials(current, paths);
  if (afterDenials !== undefined) {
    current = afterDenials;
    changed = true;
  }
  return changed ? current : undefined;
}
