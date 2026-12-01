/**
 * lib/producer-audit.ts — W1-T11257: BEFORE A BUILD'S PR OPENS, NAME THE PRODUCTION LINE THAT SUPPLIES EACH NEW INPUT ITS
 * TESTS INJECT, OR SAY THAT NONE DOES. SHADOW ONLY.
 *
 * On 2026-11-03, four of five review FAILs triaged by hand had one shape: a new optional field, seam or option that only
 * the PR's own test supplied, so each feature passed its test and was dead in production (#16412 reviewLoad, #16452
 * onPhase, #16474 setup_ms). On 2026-12-01 the same shape was the commonest real defect among 251 first-round unmet
 * criteria. The reviewer is told to trace every new input to its producer; nothing before review does.
 *
 * WHY A GREP AND NOT A MODEL OR THE TYPE CHECKER. "Does a non-test src line supply this name?" is mechanical: one
 * `git grep` answers it in milliseconds, cannot invent a file:line, and needs no model call on a CPU-bound host. Core pins
 * TypeScript 7.0.2, whose only API (`typescript/unstable/*`) has no find-references call. The grep is imprecise in a known
 * way (a destructured read can look like a write), and that imprecision is what {@link scoreProducerAudits} measures
 * against the reviewer's later findings before anyone promotes the audit to a repair step.
 *
 * The audit never throws and never reports clean on a read it could not make: a failed diff or grep is `audited: false`
 * with its reason.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { systemClock } from "./clock.js";
import type { AsyncGitRunner } from "./git-fetch-retry.js";
import type { PreopenGateOptions } from "./preopen-gate.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

export const PRODUCER_AUDIT_METHOD = "git-grep-v1";

/** One input a changed test names that a changed non-test src file declares optional. */
export interface AuditedInput {
  name: string;
  /** `path:line` of the added `name?:` declaration. */
  declaredAt: string;
  /** `path:line` of the first non-test src line shaped as a write of `name`, or null when none is. */
  producer: string | null;
}

export type ProducerAudit =
  | { audited: true; method: typeof PRODUCER_AUDIT_METHOD; durationMs: number; inputs: AuditedInput[] }
  | { audited: false; method: typeof PRODUCER_AUDIT_METHOD; durationMs: number; reason: string };


/** Added lines of one file: 1-based line number in the new file, and its text. */
export interface AddedFile { path: string; lines: Array<{ line: number; text: string }> }

const IDENT = "[A-Za-z_$][\\w$]*";
const OPTIONAL_DECL = new RegExp(`^\\s*(?:readonly\\s+)?(${IDENT})\\?\\s*:`);

/** Every regex metacharacter made literal, backslash included (CodeQL js/incomplete-sanitization). */
function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
}

/** `name` as a whole identifier: no identifier character on either side. */
const identifierPattern = (name: string) => new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`);

const isTestPath = (path: string) => path.startsWith("test/") || /\.test\.[cm]?[jt]s$/.test(path);
const isProductionSource = (path: string) => path.startsWith("src/") && /\.[cm]?ts$/.test(path) && !isTestPath(path) && !path.endsWith(".d.ts");

/** The added lines of a `git diff --unified=0` text, per new-side path. Pure. */
export function addedLinesFromDiff(diff: string): AddedFile[] {
  const files: AddedFile[] = [];
  let current: AddedFile | undefined;
  let next = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      const path = raw.slice(4).trim();
      current = path === "/dev/null" ? undefined : { path: path.replace(/^b\//, ""), lines: [] };
      if (current) files.push(current);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) { next = Number(hunk[1]); continue; }
    if (!current || raw.startsWith("--- ")) continue;
    if (raw.startsWith("+")) current.lines.push({ line: next++, text: raw.slice(1) });
    else if (raw.startsWith(" ")) next++;
  }
  return files.filter((f) => f.lines.length > 0);
}

/**
 * The inputs worth auditing: each optional property an added non-test src line declares whose name also appears, as a
 * word, in an added line of a changed test. The first declaration of a name wins. Pure.
 */
export function auditCandidates(files: readonly AddedFile[]): Array<{ name: string; declaredAt: string }> {
  const testText = files.filter((f) => isTestPath(f.path)).flatMap((f) => f.lines.map((l) => l.text)).join("\n");
  const out = new Map<string, string>();
  for (const f of files) {
    if (!isProductionSource(f.path)) continue;
    for (const { line, text } of f.lines) {
      const name = OPTIONAL_DECL.exec(text)?.[1];
      if (!name || out.has(name)) continue;
      if (identifierPattern(name).test(testText)) out.set(name, `${f.path}:${line}`);
    }
  }
  return [...out].map(([name, declaredAt]) => ({ name, declaredAt }));
}

/**
 * Whether one source line is shaped as a WRITE of `name`: an object-literal key that is not a type member, a shorthand
 * property, a quoted key, or a member assignment. Declarations, type members, destructuring reads and ternary branches
 * are not. Pure; a heuristic whose error rate the shadow score measures.
 */
export function isProducerLine(text: string, name: string): boolean {
  const n = escapeRegExp(name);
  const code = text.replace(/\/\/.*$/, "");
  if (new RegExp(`(?<![\\w$])${n}\\?\\s*:`).test(code)) return false;
  if (new RegExp(`^\\s*(?:readonly\\s+)?${n}\\s*:(?:[^=]|=>)*;\\s*$`).test(code)) return false;
  if (/^\s*(?:export\s+)?(?:const|let|var)\s*\{/.test(code)) return false;
  if (/^\s*(?:import|export)\b[^=]*\{/.test(code) || /\}\s*from\s*["'`]/.test(code)) return false;
  if (new RegExp(`\\.${n}\\s*=(?![=>])`).test(code)) return true;
  if (new RegExp(`\\[\\s*["'\`]${n}["'\`]\\s*\\]\\s*=(?![=>])`).test(code)) return true;
  if (new RegExp(`["'\`]${n}["'\`]\\s*:`).test(code)) return true;
  if (new RegExp(`(?:^|[{,]|[^?\\w$.(]\\s)\\s*${n}\\s*:(?!:)`).test(code) && !new RegExp(`\\?\\s*${n}\\s*:`).test(code)) return true;
  // A shorthand property `{ a, name }` writes it; a parameter list `({ name }) =>` or `function f({ name })` reads it.
  if (new RegExp(`(?:^|[{,])\\s*${n}\\s*(?:,|}|$)`).test(code) && !/\}\s*(?:\)|:\s*[\w{]|=(?![=>]))/.test(code)) return true;
  return false;
}

const GREP_MAX_BUFFER = 64 * 1024 * 1024;

/** `/widget.js` for `src/lib/widget.ts:3`: the tail every relative or `#src/*` import of that module ends with. Pure. */
export function moduleSpecifierTail(declaredAt: string): string {
  const path = declaredAt.slice(0, declaredAt.lastIndexOf(":"));
  return `/${path.slice(path.lastIndexOf("/") + 1).replace(/\.([cm]?)ts$/, ".$1js")}`;
}

/** `git grep -o` output (`path:match` lines) as the set of files naming each module tail. Pure. */
export function importersByModule(output: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const raw of output.split("\n")) {
    const at = raw.indexOf(":");
    if (at <= 0) continue;
    const tail = raw.slice(at + 1);
    const set = out.get(tail) ?? new Set<string>();
    set.add(raw.slice(0, at));
    out.set(tail, set);
  }
  return out;
}

/** git grep exits 1 when nothing matches; that is an empty answer, not a failure. */
async function grepOrEmpty(git: AsyncGitRunner, args: string[]): Promise<string> {
  try { return await git(args); } catch (error) {
    const exit = (error as { code?: unknown; status?: unknown })?.code ?? (error as { status?: unknown })?.status;
    if (exit === 1 && !String((error as { stderr?: unknown }).stderr ?? "").trim()) return "";
    throw error;
  }
}

/**
 * Audit the build in `cwd` against origin/main: its committed, uncommitted and untracked changes. Never throws. Its seams
 * reuse the gate's own `readFile` and `clock`, plus an {@link AsyncGitRunner} run in the worktree (default {@link hostWorktreeGitAsync}: the gate runs on the
 * daemon loop, so it never blocks it on a synchronous git child).
 */
export async function producerAudit(cwd: string, deps: Pick<PreopenGateOptions, "readFile" | "clock"> & { git?: AsyncGitRunner } = {}): Promise<ProducerAudit> {
  const clock = deps.clock ?? systemClock;
  const startedAt = clock.now();
  const git: AsyncGitRunner = deps.git ?? ((args) => hostWorktreeGitAsync(cwd, args, { timeout: 20_000, maxBuffer: GREP_MAX_BUFFER }));
  const readFile = deps.readFile ?? ((path: string) => readFileSync(join(cwd, path), "utf8"));
  const done = (fields: { inputs: AuditedInput[] } | { reason: string }): ProducerAudit => {
    const durationMs = clock.now() - startedAt;
    return "inputs" in fields
      ? { audited: true, method: PRODUCER_AUDIT_METHOD, durationMs, inputs: fields.inputs }
      : { audited: false, method: PRODUCER_AUDIT_METHOD, durationMs, reason: fields.reason };
  };
  let files: AddedFile[];
  try {
    const base = (await git(["merge-base", "origin/main", "HEAD"])).trim();
    files = addedLinesFromDiff(await git(["diff", "--unified=0", "--no-color", "--no-ext-diff", "--diff-filter=AMRC", base, "--", "src/", "test/"]));
    const untracked = (await git(["ls-files", "--others", "--exclude-standard", "--", "src/", "test/"])).split("\n").map((p) => p.trim()).filter(Boolean);
    for (const path of untracked) {
      if (!isTestPath(path) && !isProductionSource(path)) continue;
      files.push({ path, lines: readFile(path).split("\n").map((text, i) => ({ line: i + 1, text })) });
    }
  } catch (error) {
    return done({ reason: `the build's change is unreadable: ${String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 160)}` });
  }
  const candidates = auditCandidates(files);
  if (candidates.length === 0) return done({ inputs: [] });
  let hits: string;
  try {
    hits = await grepOrEmpty(git, ["grep", "--untracked", "-n", "-w", "-F", "--no-color", ...candidates.flatMap((c) => ["-e", c.name]),
      "--", "src/", ":(exclude)src/**/*.test.ts", ":(exclude)src/**/*.d.ts"]);
  } catch (error) {
    return done({ reason: `the producer grep failed: ${String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 160)}` });
  }
  const lines = hits.split("\n").flatMap((raw) => {
    const m = /^([^:]+):(\d+):(.*)$/.exec(raw);
    return m ? [{ path: m[1]!, at: `${m[1]}:${m[2]}`, text: m[3]! }] : [];
  });
  // A producer must be able to reach the declaration: the declaring file itself, or a file that imports its module.
  const modules = [...new Set(candidates.map((c) => moduleSpecifierTail(c.declaredAt)))];
  let importers: Map<string, Set<string>>;
  try {
    importers = importersByModule(await grepOrEmpty(git, ["grep", "--untracked", "-o", "-F", "--no-color", ...modules.flatMap((m) => ["-e", m]),
      "--", "src/", ":(exclude)src/**/*.test.ts", ":(exclude)src/**/*.d.ts"]));
  } catch (error) {
    return done({ reason: `the importer grep failed: ${String((error as Error)?.message ?? error).split("\n")[0]!.slice(0, 160)}` });
  }
  return done({
    inputs: candidates.map(({ name, declaredAt }) => {
      const home = declaredAt.slice(0, declaredAt.lastIndexOf(":"));
      const reach = importers.get(moduleSpecifierTail(declaredAt)) ?? new Set<string>();
      return {
        name, declaredAt,
        producer: lines.find((l) => l.at !== declaredAt && (l.path === home || reach.has(l.path)) && isProducerLine(l.text, name))?.at ?? null,
      };
    }),
  });
}

/** The `producer_audit` field of an `implement.preopen_gate` row. */
export function producerAuditLedgerField(audit: ProducerAudit): Record<string, unknown> {
  if (!audit.audited) return { audited: false, method: audit.method, duration_ms: audit.durationMs, reason: audit.reason };
  return {
    audited: true, method: audit.method, duration_ms: audit.durationMs,
    inputs_audited: audit.inputs.length,
    unproduced: audit.inputs.filter((i) => i.producer === null).map((i) => i.name),
    producers: Object.fromEntries(audit.inputs.map((i) => [i.name, i.producer])),
  };
}

/** A review.finding mechanism that says no production code supplies an input. */
export const NO_PRODUCER_MECHANISM = /no production (?:producer|caller|path|code)|only (?:by|in|from) (?:the )?(?:fixtures?|tests?)|never (?:populated|written|passed|set|supplied|produced)|nothing in production/i;

export interface ProducerAuditScore {
  /** Audited gate rows read. */
  audits: number;
  /** No-producer findings whose mechanism names an input the same task's earlier audit flagged unproduced. */
  hits: number;
  /** No-producer findings, after an audit of the same task, that name no flagged input. */
  misses: number;
  /** Flagged inputs no later no-producer finding named. */
  unconfirmed: number;
}

/**
 * Join each audited `implement.preopen_gate` row to the same task's LATER `review.finding` rows. Pure over the rows given.
 */
export function scoreProducerAudits(rows: readonly Record<string, unknown>[]): ProducerAuditScore {
  const audits: Array<{ task: string; ts: string; flagged: string[] }> = [];
  for (const row of rows) {
    const field = row.step === "implement.preopen_gate" ? row.producer_audit as Record<string, unknown> | undefined : undefined;
    if (!field || field.audited !== true || typeof row.task_id !== "string" || typeof row.ts !== "string") continue;
    audits.push({ task: row.task_id, ts: row.ts, flagged: Array.isArray(field.unproduced) ? field.unproduced.filter((n): n is string => typeof n === "string") : [] });
  }
  let hits = 0, misses = 0;
  const confirmed = new Set<string>();
  for (const row of rows) {
    if (row.step !== "review.finding" || typeof row.task_id !== "string" || typeof row.ts !== "string") continue;
    const mechanism = typeof row.mechanism === "string" ? row.mechanism : "";
    if (!NO_PRODUCER_MECHANISM.test(mechanism)) continue;
    const earlier = audits.filter((a) => a.task === row.task_id && a.ts <= (row.ts as string));
    if (earlier.length === 0) continue;
    const named = earlier.flatMap((a) => a.flagged).filter((n) => identifierPattern(n).test(mechanism));
    if (named.length > 0) { hits++; for (const n of named) confirmed.add(`${row.task_id}\u0000${n}`); } else misses++;
  }
  const flagged = new Set(audits.flatMap((a) => a.flagged.map((n) => `${a.task}\u0000${n}`)));
  return { audits: audits.length, hits, misses, unconfirmed: [...flagged].filter((k) => !confirmed.has(k)).length };
}
