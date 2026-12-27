import { existsSync } from "node:fs";
import { isAbsolute, join, posix } from "node:path";
import { isMap, isScalar, isSeq, parseDocument, type Scalar, type YAMLMap } from "yaml";
import { breMetacharsIn } from "./bre-metachars.js";
import { isPlacedTestPath, type Task } from "./plan.js";
import { grepProofTargetNamesNoFile, parseWhitelistedProof, type GrepProofTargetReader } from "./review.js";
import { designCreatedPaths, filesCoverPath, proofScopeViolations, rule15FilingViolation, rulingVerifyViolation } from "./task-linter.js";

/** While `state/DRAFT_AUTOFIX_OFF` exists the draft rung lints a drafted fragment as it came from the model, so every
 *  blocking violation spends a redraft as it did before the repair existed. */
export const DRAFT_AUTOFIX_OFF_FILE = "DRAFT_AUTOFIX_OFF";

export function draftAutofixOff(stateDir: string): boolean {
  return existsSync(join(stateDir, DRAFT_AUTOFIX_OFF_FILE));
}

/** What a repair needs from the checkout the draft is judged against. */
export interface DraftRepairFacts {
  /** True when the repo-relative path exists in the checkout or at origin/main. */
  pathExists: (path: string) => boolean;
  /** The slug-named new test the draft lint accepts for a task with this title and these files (placeTest's folder). */
  expectedTestPath: (title: string, files: readonly string[]) => string;
  /** True when the repo-relative path is a directory in the checkout, as the draft lint's `draft-directory-grep` reads it. */
  pathIsDirectory?: (path: string) => boolean;
  grepProofTargetKind?: GrepProofTargetReader;
}

export interface DraftRepair {
  fragmentYaml: string;
  /** One `<fix>:<task id>` entry per change made; empty when the fragment came back unchanged. */
  repaired: string[];
}

/** The lint checks whose remedy this module can compute. Every other check is left to a redraft. */
export const AUTOFIXABLE_DRAFT_CHECKS: ReadonlySet<string> = new Set([
  "draft-placeholder-title", "draft-path-missing", "draft-test-unplaced", "shard-shape", "ruling-verify", "rule15-filing",
  "proof-dialect", "proof-resolvability", "proof-grep-safety", "draft-directory-grep", "grep-proof-bare-identifier",
  "created-path-undeclared", "proof-scope",
]);

/** The checks a `grep:` proof with no file target, or with `^`/`$` anchors, raises; {@link repairedGrepProof} fixes them. */
const GREP_PROOF_CHECKS: ReadonlyArray<string> = ["proof-dialect", "proof-resolvability", "proof-grep-safety", "draft-directory-grep",
  "grep-proof-bare-identifier"];

/** review.ts DIALECT_GREP_PATH_RE: the pattern is everything before the last ` in <path>` whose path looks like one. */
const GREP_BODY_WITH_PATH = /^(.*?)\s+in\s+(\S*[./*]\S*)$/i;

const NEW_TEST_PATH = /^test\/[\w./-]+\.test\.[mc]?[jt]s$/;
const TITLE_ID_TOKEN = /\b(?:W\d+-T\d+|NEW-\d+)\b/g;

/** Separators beside a removed token: whitespace, `: ; , | /`, en and em dashes, and a hyphen only where it stands
 *  apart (` - `), so a flag such as `--dry-run` after the token keeps its dashes. */
const SEPARATORS_BEFORE = /(?:[\s:;,|/\u2013\u2014]|(?<=\s)-)*$/;
const SEPARATORS_AFTER = /^(?:[\s:;,|/\u2013\u2014]|-(?=\s))*/;

/** The title with its own id and every NEW-n placeholder taken out. Only the text around each removed token is tidied:
 *  the brackets that wrapped it alone and the separators beside it. The rest of the title is left as the model wrote it,
 *  so `[]`, `()` and `.env` elsewhere survive. A token joined to a word by an apostrophe (`NEW-1's`) has no clean
 *  removal, so the title comes back unchanged. `undefined` when nothing is left, since an empty title is no repair. */
export function titleWithoutOwnId(title: string, taskId: string): string | undefined {
  const removed = [...title.matchAll(TITLE_ID_TOKEN)].filter((m) => m[0] === taskId || m[0].startsWith("NEW-"));
  if (removed.length === 0) return title;
  // A token joined to a word (`NEW-1's`, `NEW-1-style`, `` `NEW-1` ``) or inside a bracket with other words
  // (`(see NEW-1)`) is part of the title's prose; cutting it would leave `-style` or `(see)`, so the redraft keeps it.
  const loose = (c: string | undefined): boolean => c === undefined || /[\s:;,|/\u2013\u2014()[\].!?]/.test(c);
  if (removed.some((m) => !loose(title[m.index! - 1]) || !loose(title[m.index! + m[0].length])
    || bracketHoldsProse(title, m.index!, m.index! + m[0].length))) return title;
  let out = title;
  for (const m of removed.reverse()) {
    let start = m.index!;
    let end = start + m[0].length;
    const open = /([([])\s*$/.exec(out.slice(0, start));
    const close = /^\s*([)\]])/.exec(out.slice(end));
    if (open && close && (open[1] === "(") === (close[1] === ")")) {
      start -= open[0].length;
      end += close[0].length;
    }
    const before = SEPARATORS_BEFORE.exec(out.slice(0, start))![0];
    const after = SEPARATORS_AFTER.exec(out.slice(end))![0];
    const kept = out.slice(0, start - before.length);
    const rest = out.slice(end + after.length);
    let join: string;
    if (kept.length === 0 || rest.length === 0) join = "";
    // Inside a bracket or before closing punctuation the separator would dangle: `(NEW-1, NEW-2)`, `[NEW-1].`.
    else if (/[([]$/.test(kept) || /^[,.;:!?)\]]/.test(rest)) join = "";
    else if (after.trim().length > 0) join = after;
    else if (before.trim().length > 0) join = before;
    else join = " ";
    out = kept + join + rest;
  }
  const stripped = out.trim();
  return stripped.length > 0 ? stripped : undefined;
}

/** True when the token at [start, end) sits inside a bracket that also holds a word that is not an id token. */
function bracketHoldsProse(title: string, start: number, end: number): boolean {
  const open = Math.max(title.lastIndexOf("(", start), title.lastIndexOf("[", start));
  if (open < 0 || /[)\]]/.test(title.slice(open + 1, start))) return false;
  const close = title.slice(end).search(/[)\]]/);
  if (close < 0 || /[([]/.test(title.slice(end, end + close))) return false;
  return title.slice(open + 1, end + close).replace(TITLE_ID_TOKEN, "").replace(/[\s:;,|/\u2013\u2014-]/g, "").length > 0;
}

/** True when a `grep:` pattern reads as an absence ("x removed", "no `x`"), which the draft lint refuses because no file
 *  holds that text. A markdown heading is the literal text of a line, so it never reads as one. */
export function grepPatternReadsAsAbsence(pattern: string): boolean {
  const text = pattern.trim();
  if (/^#{1,6}\s/.test(text)) return false;
  return /\s(?:not found|absent|no longer|is gone|removed)$/i.test(text) || /^(?:no|not)\s+["'`]/i.test(text);
}

/** A file whose text is prose, where a trailing `in <word>` is as likely the sentence as a search target. */
const PROSE_DOCUMENT = /\.(?:md|markdown|mdx|txt|rst|adoc)$/i;
/** Code punctuation: a pattern holding any is a code fragment, never a sentence. */
const CODE_PUNCTUATION = /[(){}[\];=<>`"$\\|]/;

/** A `grep:` proof with only the remedies its own text, the task's declared files and the checkout determine, and the
 * fixes made:
 * - `grep-target`: a proof with no `in <path>` clause gets the task's one declared file; one aimed at a directory, by
 *   name or by the checkout, gets the one declared file under it. Only a path-shaped final word can be a target, so
 *   `in enabledProviders");` is pattern text; a quoted or backticked name is still a name. A path-shaped `in <name>`
 *   that names anything in the checkout, file or directory, is the author's target, since the original search may
 *   match there (`id: NEW-1 in test`); a directory holding no declared file is then left for the redraft. Only an
 *   unresolved name (`sequence`) is pattern text, and only after a sentence (words, no code punctuation) when the one
 *   declared file is a prose document; after a code fragment or aimed at a script (`FROM node: in Dockerfile` with
 *   `deploy/entrypoint.sh`), it is left for the redraft. Two candidates, or none, is no repair. Every declared file is a
 *   candidate, so an extensionless `deploy/Dockerfile` is never passed over for the other one. An extensionless
 *   target needs confirmation from the checkout before it can be chosen.
 * - `grep-anchor`: a leading `^` and a trailing `$` are line anchors, which the draft lint blocks. Dropping them keeps
 *   every line the anchored pattern matched, so the proof still finds its text. Only applied when no other blocking
 *   metacharacter is left, since an escape needs the author's intent, and when the bare text does not read as an absence.
 * Any other proof, and any other refusal (`..`, an absolute path, a glob), comes back unchanged. */
export function repairedGrepProof(
  proof: string,
  declaredFiles: readonly string[],
  checkout: Partial<Pick<DraftRepairFacts, "pathIsDirectory" | "pathExists" | "grepProofTargetKind">> = {},
): { proof: string; fixes: string[] } {
  const unchanged = { proof, fixes: [] };
  const m = /^(\s*grep:\s*)(.*?)\s*$/is.exec(proof);
  if (!m || m[2].includes("\n")) return unchanged;
  const isDirectory = (path: string) => path.endsWith("/") || checkout.pathIsDirectory?.(path.replace(/^\.\//, "").replace(/\/+$/, "")) === true;
  const candidates = declaredFiles.filter((f) => !NEW_TEST_PATH.test(f) && !isDirectory(f));
  const fixes: string[] = [];
  let pattern: string;
  let path: string;
  const dialect = GREP_BODY_WITH_PATH.exec(m[2]);
  const bare = dialect ? null : /^(.*?)\s+in\s+([`'"]?)([\w./-]+)\2$/i.exec(m[2]);
  const split: readonly [string, string, string] | null = dialect ? [dialect[0], dialect[1], dialect[2]] : bare ? [bare[0], bare[1], bare[3]] : null;
  const dirPrefix = (dir: string) => { const root = dir.replace(/^\.\//, "").replace(/\/+$/, ""); return root === "." || root === "" ? "" : `${root}/`; };
  let named = true;
  if (bare !== null && split !== null) {
    const onDisk = isDirectory(split[2]) || checkout.pathExists?.(split[2].replace(/^\.\//, "")) === true;
    if (!onDisk) {
      const sentence = /\s/.test(split[1].trim()) && !CODE_PUNCTUATION.test(split[1]);
      if (!sentence || candidates.length !== 1 || !PROSE_DOCUMENT.test(candidates[0])) return unchanged;
      named = false;
    }
  }
  if (!named || split === null) {
    if (candidates.length !== 1 || m[2].trim() === "") return unchanged;
    [pattern, path] = [m[2], candidates[0]];
    fixes.push("grep-target");
  } else {
    [pattern, path] = [split[1], split[2]];
    if (path.includes("..") || path.includes("*") || isAbsolute(path)) return unchanged;
    if (isDirectory(path) || (grepProofTargetNamesNoFile(path) !== undefined && checkout.grepProofTargetKind?.(path) !== "file")) {
      if (!isDirectory(path) && checkout.pathExists?.(path.replace(/^\.\//, "")) === true) return unchanged;
      const dir = dirPrefix(path);
      const under = candidates.filter((f) => f.replace(/^\.\//, "").startsWith(dir));
      if (under.length !== 1) return unchanged;
      path = under[0];
      fixes.push("grep-target");
    }
  }
  if (!parseWhitelistedProof(`grep: x in ${path}`, undefined, checkout.grepProofTargetKind)) return unchanged;
  const blocking = breMetacharsIn(pattern).blocking;
  if (blocking.includes("^") || blocking.includes("$")) {
    let unanchored = pattern.startsWith("^") ? pattern.slice(1) : pattern;
    // A final `$` after an even run of backslashes, none included, is unescaped: an anchor, not the text.
    if (/(?<!\\)(?:\\\\)*\$$/.test(unanchored)) unanchored = unanchored.slice(0, -1);
    if (unanchored !== pattern && unanchored.trim() !== "" && breMetacharsIn(unanchored).blocking.length === 0
      && !grepPatternReadsAsAbsence(unanchored)) {
      pattern = unanchored;
      fixes.push("grep-anchor");
    }
  }
  if (fixes.length === 0) return unchanged;
  return { proof: `${m[1]}${pattern} in ${path}`, fixes };
}

/** A `grep:` proof whose whole pattern is a bare identifier, which `grep-proof-bare-identifier` blocks since it also
 * matches inside a longer name, rewritten to the call form `name(` the lint names. Only when the task's own drafted
 * text writes `name(` (a design line, a claim, another proof), so the call form is the author's, not a guess: a
 * constant, a type or a heading word the draft never calls is left for the redraft. */
export function callFormGrepProof(proof: string, taskText: string): string | undefined {
  const m = /^(\s*grep:\s*)([A-Za-z_$][A-Za-z0-9_$]*)(\s+in\s+\S+\s*)$/i.exec(proof);
  if (!m) return undefined;
  const name = m[2];
  for (let at = taskText.indexOf(`${name}(`); at !== -1; at = taskText.indexOf(`${name}(`, at + 1)) {
    if (at === 0 || !/[A-Za-z0-9_$]/.test(taskText[at - 1])) return `${m[1]}${name}(${m[3]}`;
  }
  return undefined;
}

/** The same bare-identifier proof, word-bounded as `\bname\b`, the lint's other named fix, for a name the draft
 * never calls (2026-12-10: still half of all redrafts, and redrafts guessed `(` onto constants such as `UNKNOWN(`).
 * A word boundary never matches inside a longer name and holds for a constant, a type or a call alike. A name with
 * `$` is left for the redraft, since `$` is not a word character and is a BRE anchor at the end of a pattern. */
export function wordBoundedGrepProof(proof: string): string | undefined {
  const m = /^(\s*grep:\s*)([A-Za-z_][A-Za-z0-9_]*)(\s+in\s+\S+\s*)$/i.exec(proof);
  return m ? `${m[1]}\\b${m[2]}\\b${m[3]}` : undefined;
}

/** True when THIS task, not merely some task of the fragment, raises a ruling-verify or rule15-filing the lint reported:
 *  the linter's own predicates on the task's own id, files, verify and status. */
function raisesRecordCheck(target: Record<string, unknown>, id: string, files: readonly string[], checks: ReadonlySet<string>): boolean {
  const task = { id, files: [...files], verify: target["verify"], status: target["status"] ?? "queued" } as unknown as Task;
  return (checks.has("ruling-verify") && rulingVerifyViolation(task) !== undefined)
    || (checks.has("rule15-filing") && rule15FilingViolation(task) !== undefined);
}

/** A task the fleet App cannot push, so the draft lint lets it stay `verify: human` (inbox.ts `declaresWorkflowPath`). */
function declaresWorkflowPath(files: readonly string[]): boolean {
  return files.some((f) => f.trim().replace(/^\.\//, "").startsWith(".github/workflows/"));
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

/** Folders a checkout holds on disk that no commit's tree does: git's own, and the linked dependencies. */
const OUTSIDE_THE_TREE = /(?:^|\/)(?:\.git|node_modules)(?:\/|$)/i;

/** The undeclared files this task's proofs name that `files:` may declare: the path proof-scope itself reports, criterion
 *  by criterion, kept only when it is a plain repo-relative path to a file the checkout holds. An absent path is never
 *  declared (W1-T9307), nor one that leaves the repository, nor a workflow file: the fleet cannot push one, so dispatch
 *  parks a task that declares it (W1-T5351), and that is its author's choice. */
function declarableProofPaths(target: Record<string, unknown>, facts: Pick<DraftRepairFacts, "pathExists" | "pathIsDirectory">): string[] {
  const files = stringsOf(target["files"]);
  const criteria = Array.isArray(target["acceptance"]) ? target["acceptance"] as unknown[] : [];
  const paths: string[] = [];
  for (const criterion of criteria) {
    if (typeof criterion !== "object" || criterion === null) continue;
    const { proof, satisfied_by } = criterion as Record<string, unknown>;
    if (typeof proof !== "string") continue;
    // The claim is left out, so no text but the lint's own can stand before the path it names.
    const task = { files: [...files, ...paths], verify: target["verify"], acceptance: [{ claim: "", proof, satisfied_by }] } as unknown as Task;
    const path = /^criterion 1 \(""\) proof names "(.+?)", which is OUTSIDE /.exec(proofScopeViolations(task)[0]?.message ?? "")?.[1];
    if (path === undefined || path.includes("..") || path.includes("\\") || isAbsolute(path) || posix.normalize(path) !== path
      || path.endsWith("/") || OUTSIDE_THE_TREE.test(path) || declaresWorkflowPath([path])) continue;
    if (facts.pathExists(path) && facts.pathIsDirectory?.(path) !== true) paths.push(path);
  }
  return paths;
}

function stringOf(node: YAMLMap, key: string): string | undefined {
  const value: unknown = node.get(key);
  return typeof value === "string" ? value : undefined;
}

function pathPattern(path: string): RegExp {
  // A `./test/…` spelling of the same path is the same path.
  return new RegExp(`(?<![\\w./-])(?:\\./)?${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\.?[\\w/-])`, "g");
}

/**
 * Apply only the repairs a drafted fragment's own lint violations determine, never a guess. Each fixer runs only when a
 * violation with its check id is present, and re-derives the task it acts on from the fragment, so a repair of an
 * already-repaired fragment changes nothing:
 * - `draft-placeholder-title`: the title loses its own id and every NEW-n placeholder.
 * - `draft-path-missing` / `draft-test-unplaced` (or a title this pass changed, which moves the slug): the task's one
 *   new test path that is not the slug-named test placeTest computes is renamed to that path, in `files:`, in `design`
 *   and in every criterion that names it. Two such paths, or the computed path already declared, is no repair.
 * - `shard-shape` with a verify outside the enum: `auto`, as the draft prompt files every task, or `human` for a task
 *   that declares a `.github/workflows/` path, the one exception the prompt and `draft-human-ask-repeated` allow.
 * - `ruling-verify` / `rule15-filing`: `verify: human`, only for a workflow-path task that itself raises the check, since the draft lint refuses
 *   `verify: human` everywhere else and the remedy left is a split no script can choose.
 * - `proof-dialect` / `proof-resolvability` / `proof-grep-safety` / `draft-directory-grep`: each `grep:` proof gets the
 *   target and anchor fixes of {@link repairedGrepProof}, the two most common causes of a redraft (2026-11-28..12-04).
 * - `created-path-undeclared`: each path a design line `CREATES: <path>` names that no `files:` entry covers is appended to
 *   `files:` (W1-T16628); a path holding `..` or absolute is never added.
 * - `proof-scope`: each file a proof names outside `files:` is appended to it, the lint's own remedy, only when the
 *   checkout holds that file (W1-T17561). It runs last, so every other fixer reads `files:` as the task declared it.
 * Bytes outside the edited scalars are kept. A result that does not re-parse to exactly the intended change comes back
 * as the original fragment with nothing repaired.
 */
export function repairDraftedFragment(
  fragmentYaml: string,
  violations: ReadonlyArray<{ check: string }>,
  facts: DraftRepairFacts,
): DraftRepair {
  const unchanged: DraftRepair = { fragmentYaml, repaired: [] };
  const checks = new Set(violations.map((v) => v.check));
  if (![...checks].some((c) => AUTOFIXABLE_DRAFT_CHECKS.has(c))) return unchanged;
  const document = parseDocument(fragmentYaml);
  if (document.errors.length > 0 || !isSeq(document.contents)) return unchanged;
  const intended: unknown = document.toJS();
  if (!Array.isArray(intended)) return unchanged;

  const edits = new Map<Scalar, { text: string }>();
  // Text added where no scalar stood (a new `files:` item): `at` is a byte offset of the original fragment.
  const inserts: Array<{ at: number; text: string }> = [];
  const repaired: string[] = [];
  const replaceScalar = (node: Scalar, value: string, text: string, target: Record<string, unknown> | unknown[], key: string | number) => {
    edits.set(node, { text });
    (target as Record<string | number, unknown>)[key] = value;
  };
  const renameIn = (node: unknown, from: string, to: string, target: Record<string, unknown> | unknown[], key: string | number): boolean => {
    if (!isScalar(node) || typeof node.value !== "string" || !node.range) return false;
    const pattern = pathPattern(from);
    if (!pattern.test(node.value)) return false;
    const source = fragmentYaml.slice(node.range[0], node.range[1]);
    const value = node.value.replace(pathPattern(from), to);
    const inPlace = source.replace(pathPattern(from), to);
    replaceScalar(node, value, inPlace === source ? JSON.stringify(value) : inPlace, target, key);
    return true;
  };

  /** Append paths to a task's non-empty `files:` list, in its own block or flow style. */
  const appendFiles = (node: YAMLMap, target: Record<string, unknown>, added: readonly string[]): boolean => {
    const filesNode = node.get("files", true);
    const filesTarget = target["files"];
    const last = isSeq(filesNode) ? filesNode.items.at(-1) : undefined;
    if (added.length === 0 || !isSeq(filesNode) || !Array.isArray(filesTarget) || !isScalar(last) || !last.range) return false;
    const lineStart = fragmentYaml.lastIndexOf("\n", last.range[0] - 1) + 1;
    const bullet = /^[ \t]*-[ \t]+$/.exec(fragmentYaml.slice(lineStart, last.range[0]));
    if (filesNode.flow !== true && bullet === null) return false;
    const lineEnd = fragmentYaml.indexOf("\n", last.range[1]);
    const text = (path: string) => (/^[\w.][\w@+./-]*$/.test(path) ? path : JSON.stringify(path));
    if (filesNode.flow === true) inserts.push({ at: last.range[1], text: added.map((p) => `, ${text(p)}`).join("") });
    else inserts.push({ at: lineEnd < 0 ? fragmentYaml.length : lineEnd, text: added.map((p) => `\n${bullet![0]}${text(p)}`).join("") });
    filesTarget.push(...added);
    return true;
  };

  for (const [index, node] of document.contents.items.entries()) {
    const target = intended[index] as Record<string, unknown> | undefined;
    if (!isMap(node) || typeof target !== "object" || target === null) continue;
    const id = stringOf(node, "id") ?? "";
    const files = stringsOf(target["files"]);
    let title = stringOf(node, "title") ?? "";

    const titleNode = node.get("title", true);
    if (checks.has("draft-placeholder-title") && isScalar(titleNode) && titleNode.range) {
      const next = titleWithoutOwnId(title, id);
      if (next !== undefined && next !== title) {
        replaceScalar(titleNode, next, JSON.stringify(next), target, "title");
        title = next;
        repaired.push(`title:${id}`);
      }
    }

    // A new title moves the slug, so the slug-named test it declared moves with it, or the title fix raises V2 itself.
    const draftedTitle = stringOf(node, "title") ?? "";
    if (checks.has("draft-path-missing") || checks.has("draft-test-unplaced") || title !== draftedTitle) {
      const expected = facts.expectedTestPath(title, files);
      // The old title's slug test moves even when CREATES declares it: it is named for the placeholder, not a choice.
      const stale = title !== draftedTitle ? facts.expectedTestPath(draftedTitle, files) : undefined;
      const design = stringOf(node, "design") ?? "";
      const creates = new Set(designCreatedPaths(design));
      const misnamed = files.filter((path) => NEW_TEST_PATH.test(path) && path !== expected && !facts.pathExists(path)
        && (path === stale || !creates.has(path) || !isPlacedTestPath(path) || checks.has("draft-test-unplaced")));
      const filesNode = node.get("files", true);
      if (misnamed.length === 1 && !files.includes(expected) && isSeq(filesNode)) {
        const from = misnamed[0];
        const filesTarget = target["files"] as unknown[];
        filesNode.items.forEach((item, i) => { renameIn(item, from, expected, filesTarget, i); });
        renameIn(node.get("design", true), from, expected, target, "design");
        const acceptance = node.get("acceptance", true);
        const acceptanceTarget = target["acceptance"];
        if (isSeq(acceptance) && Array.isArray(acceptanceTarget)) {
          acceptance.items.forEach((criterion, i) => {
            const criterionTarget = acceptanceTarget[i] as Record<string, unknown>;
            if (!isMap(criterion) || typeof criterionTarget !== "object" || criterionTarget === null) return;
            for (const field of ["claim", "proof"]) renameIn(criterion.get(field, true), from, expected, criterionTarget, field);
          });
        }
        repaired.push(`test-path:${id}`);
      }
    }

    // A path the design says the task CREATES is a path it touches, so `files:` declares it (W1-T16628).
    if (checks.has("created-path-undeclared") && typeof target["design"] === "string") {
      const declared = stringsOf(target["files"]);
      const added: string[] = [];
      for (const created of designCreatedPaths(target["design"])) {
        const path = created.replace(/^\.\//, "");
        if (path.includes("..") || isAbsolute(path) || filesCoverPath([...declared, ...added], path)) continue;
        added.push(path);
      }
      if (appendFiles(node, target, added)) {
        files.push(...added);
        repaired.push(`created-path:${id}`);
      }
    }

    const verifyNode = node.get("verify", true);
    const verify = target["verify"];
    if (isScalar(verifyNode) && verifyNode.range) {
      const workflow = declaresWorkflowPath(files);
      let next: string | undefined;
      if (checks.has("shard-shape") && verify !== "auto" && verify !== "human") next = workflow ? "human" : "auto";
      else if (workflow && verify !== "human" && raisesRecordCheck(target, id, files, checks)) next = "human";
      if (next !== undefined) {
        replaceScalar(verifyNode, next, next, target, "verify");
        repaired.push(`verify:${id}`);
      }
    }

    if (target["verify"] === "auto" && GREP_PROOF_CHECKS.some((c) => checks.has(c))) {
      const acceptance = node.get("acceptance", true);
      const acceptanceTarget = target["acceptance"];
      if (isSeq(acceptance) && Array.isArray(acceptanceTarget)) {
        const fixed = new Set<string>();
        const taskText = node.range ? fragmentYaml.slice(node.range[0], node.range[1]) : "";
        acceptance.items.forEach((criterion, i) => {
          const criterionTarget = acceptanceTarget[i] as Record<string, unknown>;
          if (!isMap(criterion) || typeof criterionTarget !== "object" || criterionTarget === null) return;
          const proofNode = criterion.get("proof", true);
          if (!isScalar(proofNode) || typeof proofNode.value !== "string" || !proofNode.range) return;
          let next = repairedGrepProof(proofNode.value, files, facts);
          const bare = checks.has("grep-proof-bare-identifier");
          const called = bare ? callFormGrepProof(next.proof, taskText) : undefined;
          const bounded = bare && called === undefined ? wordBoundedGrepProof(next.proof) : undefined;
          if (called !== undefined) next = { proof: called, fixes: [...next.fixes, "grep-call-form"] };
          else if (bounded !== undefined) next = { proof: bounded, fixes: [...next.fixes, "grep-word-bound"] };
          if (next.fixes.length === 0) return;
          replaceScalar(proofNode, next.proof, JSON.stringify(next.proof), criterionTarget, "proof");
          for (const fix of next.fixes) fixed.add(fix);
        });
        for (const fix of fixed) repaired.push(`${fix}:${id}`);
      }
    }

    if (checks.has("proof-scope") && appendFiles(node, target, declarableProofPaths(target, facts))) {
      repaired.push(`proof-scope:${id}`);
    }
  }

  if (edits.size === 0 && inserts.length === 0) return unchanged;
  const operations = [
    ...[...edits].map(([node, edit]) => ({ start: node.range![0], end: node.range![1], text: edit.text })),
    // Applied from the end back, so of two inserts at one offset the later goes in first and lands after the earlier.
    ...[...inserts].reverse().map(({ at, text }) => ({ start: at, end: at, text })),
  ].sort((a, b) => b.start - a.start);
  let out = fragmentYaml;
  for (const op of operations) out = out.slice(0, op.start) + op.text + out.slice(op.end);
  const check = parseDocument(out);
  if (check.errors.length > 0 || JSON.stringify(check.toJS()) !== JSON.stringify(intended)) return unchanged;
  return { fragmentYaml: out, repaired };
}
