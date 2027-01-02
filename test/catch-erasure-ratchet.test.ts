// test/catch-erasure-ratchet.test.ts — W1-T2295: stop the ERASURE population from growing back.
//
// THE CENSUS (2026-08-25, 135 src files, brace-matched extraction of every catch body): 755 catch
// sites. 110 rethrow, 154 record, 172 carry the distinction in their return shape (the house
// vocabulary -- `unreadable`, `{kind: "corrupt"}`, `ok: false`, `status: "measured" | "refused"`),
// 92 are commented deliberate skips, and 227 (30.1%) return a bare null/[]/{}/""/false/0 with no
// record, no reason and no marker -- a FAILURE and an ABSENCE arriving as the same value. Beside
// them, 11 negated optional-chain conflators across 7 files fold "no row" and "row says false"
// into one boolean the same way (`!ctx.services.find(...)?.running` in src/lib/status-board.ts is
// the named example).
//
// WHY A TEST, NOT A CLAUDE.md RULE. CLAUDE.md is capped and injected every session; a prose rule
// there costs a fold the file's own baseline cannot carry, and a same-day draft rule wrote the
// very literal it was prohibiting. What actually stopped a burned id was
// test/task-id-existence-check.test.ts; the no-raw-NUL gate (test/no-raw-nul.test.ts, W1-T438)
// holds ITS population at zero the same way. This file is one more car on that train: a per-file
// RATCHET, not a target. It does not outlaw erasure -- it prices it at one in-place sentence. A
// catch whose absence and failure genuinely coincide for every consumer writes that sentence (or
// carries the distinction in its return shape, or records, or rethrows) and passes.
//
// WHAT THIS RATCHET CANNOT SEE (residue, not a gap to close here -- see W1-T2295's design notes):
// semantic erasure -- one step name for a whole read path, a channel-less return type that cannot
// render "empty" and "unreadable" differently no matter what the catch does -- is invisible to any
// regex and stays in review. This file covers exactly two operators: bare erasing catches, and
// negated optional-chain conflators (sibling family: W1-T2266 owns the ORPHAN half; W1-T2260 is
// why a required result type across all 227 seams is refused as a migration, not attempted here).
//
// THE BASELINE TABLES BELOW are today's measured population (this detector's own count, run over
// this repo's own tracked src/**/*.ts at HEAD) -- not a hand-picked target. A file entering the
// tree for the first time, or renamed, has no row and so starts at an allowance of zero. A file
// that improves needs no edit to PASS: bareCatchViolations() only fires when actual > baseline.
//
// W1-T2906 ADDS THE OTHER HALF, so improving one still means editing the table: an allowance left
// standing after the code it counted shrinks is a never-tightened ceiling, the same drift an
// un-compared `scripts/*-baseline.json` score left against `origin/main` (this task's sibling
// gate, scripts/baseline-monotonic-check.mjs). slackViolations() fails a row sitting slack above
// its file's actual count, naming the allowance to lower -- see CATCH_COUNT_SLACK below.

import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { gitRepo } from "#test/helpers/git-repo.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
};

function srcFiles(root: string, scope: "working-tree" | "index" = "working-tree"): Set<string> {
  const options = scope === "working-tree" ? ["--cached", "--others", "--exclude-standard"] : ["--cached"];
  const listing = execFileSync("git", ["-C", root, "ls-files", "-z", ...options, "--", "src"], {
    encoding: "utf8", maxBuffer: 1 << 28,
  });
  return new Set(listing.split("\0").filter((file) => file.endsWith(".ts")));
}

// ─────────────────────────────── detector (a): bare erasing catches ───────────────────────────

/** Every `try { } catch (...) { }` and `.catch((e) => ...)` body in `source`, brace/paren-matched
 *  (not a full parser -- same trade-off the census itself made, and the one no-raw-nul.test.ts and
 *  the awareness-surface tests already make on this codebase's diffs). */
function extractCatchBlocks(source: string): string[] {
  const bodies: string[] = [];

  // `(?<!\.)` keeps this off `.catch(...)` calls -- those are handled below, where the param can
  // be a bare identifier (`err => ...`) instead of a parenthesized binding.
  const tryCatchRe = /(?<!\.)\bcatch\b\s*(\([^)]*\))?\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = tryCatchRe.exec(source))) {
    const braceStart = source.indexOf("{", m.index);
    let depth = 1;
    let i = braceStart + 1;
    for (; i < source.length && depth > 0; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") depth--;
    }
    bodies.push(source.slice(braceStart + 1, i - 1));
  }

  const dotCatchRe = /\.catch\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*/g;
  while ((m = dotCatchRe.exec(source))) {
    const after = m.index + m[0].length;
    if (source[after] === "{") {
      let depth = 1;
      let i = after + 1;
      for (; i < source.length && depth > 0; i++) {
        if (source[i] === "{") depth++;
        else if (source[i] === "}") depth--;
      }
      bodies.push(source.slice(after + 1, i - 1));
    } else {
      // Expression-arrow form, e.g. `.catch(() => null)` / `.catch(() => ({ entries: [] }))` --
      // read to the paren that closes the OUTER `.catch(`, tracking depth from 1 (that paren is
      // already open at `after`).
      let depth = 1;
      let i = after;
      for (; i < source.length && depth > 0; i++) {
        if (source[i] === "(") depth++;
        else if (source[i] === ")") depth--;
      }
      bodies.push(source.slice(after, i - 1));
    }
  }
  return bodies;
}

const RETHROW_RE = /\bthrow\b/;
// W1-T2670 — `\blog\s*\(` IS THE HOUSE SEAM, AND IT WAS THE ONE FORM THIS PATTERN COULD NOT SEE.
// `log\.\w+` matches a call on a PROPERTY named log (`log.info(...)`); every testable module here
// records through an INJECTED binding instead — `deps.log(...)` or a destructured `log(...)` — a
// call on `log` ITSELF. `\blog\s*\(` matches both spellings and, because `\b` needs a word
// boundary before `log`, matches neither `catalog(` nor `blog(`. MEASURED at this head: 131
// catches across 15 files record through a house form this pattern could not see. Only ONE was
// counted bare today; the other 130 pass on an INCIDENTAL route — a comment, or a `reason:`/
// `error:` key that happens to be in the logged object — and 112 of those hang on a single such
// route that any later edit can remove. That is the cost the filing names: not one cycle, but a
// detector that charges its price to the exact idiom the coverage guidance pushes authors toward,
// so the cheapest way past it is to buy a baseline row.
const RECORD_RE =
  /\b(console\.(error|warn|log|info|debug)|logger\.\w+|log\.\w+|log|process\.stderr\.write|recordError|captureException|reportError)\s*\(/;
// The house's own present/absent-with-reason vocabulary, carried in the RETURN SHAPE:
// `ok: false`, `{kind: "corrupt"}`, `status: "measured" | "refused"`, `reason: ...`, etc.
const DISTINCTION_KEY_RE =
  /\b(ok|kind|status|reason|error|corrupt|unreadable|refused|measured|failed|success)\s*:/i;
const COMMENT_RE = /\/\/[^\n]*|\/\*[\s\S]*?\*\//;

// W1-T2670 — THE SECOND HOUSE FORM. `DISTINCTION_KEY_RE` requires the vocabulary word followed by
// a COLON; the house shape binds it with an EQUALS and then carries it into the recorded object
// as ES shorthand:
//     const reason = "produced-head-unreadable" as const;
//     deps.log("pr.head_provider", { ..., reason, });
//     return { state: "unavailable", reason };
// so neither the binding nor the carry has a colon and the catch reads as bare. Recognising it
// requires BOTH halves — the `const` binding AND at least one later use — which is what keeps
// this from widening into "any const passes": a catch that returns a bare value binds nothing it
// then carries anywhere.
const CONST_REASON_RE =
  /\bconst\s+(ok|kind|status|reason|error|corrupt|unreadable|refused|measured|failed|success)\b\s*=/i;

/** True when the body BINDS one of the house vocabulary words with `const` AND uses it again —
 *  the binding plus at least one carry. A binding alone is not a record: it must go somewhere. */
function bindsAndCarriesReason(body: string): boolean {
  const m = CONST_REASON_RE.exec(body);
  if (!m) return false;
  const name = m[1];
  const uses = body.match(new RegExp(`\\b${name}\\b`, "g"))?.length ?? 0;
  return uses >= 2;
}

/** A catch body passes by ANY of the four routes design (i) names: rethrow, record, carry the
 *  distinction in its return shape, or state the reason in a comment. Anything else erases a
 *  failure into the same bare value an absence would produce. */
function isBareErasingCatch(body: string): boolean {
  if (RETHROW_RE.test(body)) return false;
  if (RECORD_RE.test(body)) return false;
  if (DISTINCTION_KEY_RE.test(body)) return false;
  if (bindsAndCarriesReason(body)) return false;
  if (COMMENT_RE.test(body)) return false;
  return true;
}

function bareCatchCountForSource(source: string): number {
  return extractCatchBlocks(source).filter(isBareErasingCatch).length;
}

interface BareCatchViolation {
  file: string;
  actual: number;
  baseline: number;
}

/** A file with no row in `baseline` enters at an allowance of zero -- true for a brand-new file
 *  and, since lookup is purely by current path, for a renamed one too. */
function bareCatchViolations(root: string, baseline: Record<string, number>): BareCatchViolation[] {
  const violations: BareCatchViolation[] = [];
  for (const file of srcFiles(root)) {
    const actual = bareCatchCountForSource(readFileSync(join(root, file), "utf8"));
    const allowed = baseline[file] ?? 0;
    if (actual > allowed) violations.push({ file, actual, baseline: allowed });
  }
  return violations;
}

// W1-T2906: ZERO SLACK -- the table above is EXACT-MEASURED already (see the file header), so no
// row should ever legitimately sit above its file's real count. `CATCH_COUNT_SLACK` is named
// rather than inlined so a future, reviewed tolerance is a one-line change, not a rewrite.
const CATCH_COUNT_SLACK = 0;

/** The OTHER half of the census (W1-T2906): an allowance that stays put after the code it counted
 *  shrinks is a NEVER-TIGHTENED ceiling, the same drift a `scripts/*-baseline.json` score left
 *  unchecked against `origin/main` (scripts/baseline-monotonic-check.mjs's sibling gate). A row
 *  whose recorded allowance sits more than {@link CATCH_COUNT_SLACK} above its file's actual count
 *  fails here, naming the allowance to lower -- so the census tracks the code DOWN, not just up. */
function slackViolations(root: string, baseline: Record<string, number>): BareCatchViolation[] {
  const violations: BareCatchViolation[] = [];
  for (const file of srcFiles(root)) {
    const actual = bareCatchCountForSource(readFileSync(join(root, file), "utf8"));
    const allowed = baseline[file] ?? 0;
    if (actual < allowed - CATCH_COUNT_SLACK) violations.push({ file, actual, baseline: allowed });
  }
  return violations;
}

// ─────────────────────── detector (b): negated optional-chain conflators ──────────────────────

// A regex literal can follow these; a `/` after anything else (an identifier, `)` or `]`) divides.
const REGEX_PRECEDER = /[(,=:[!&|?{};+\-*%<>~^]/;
const REGEX_KEYWORD_RE = /\b(?:return|typeof|case|do|else|in|of|void|yield|await|delete|throw)$/;

/** Blanks every comment to spaces (newlines kept, so offsets hold) with ONE left-to-right scan
 *  that knows where strings, template literals and regex literals begin and end. Two independent
 *  regex passes cannot: `"--test-coverage-exclude=test/**"` in src/lib/ci-parity.ts opened a
 *  "block comment" that ran to the next real `* /` and hid 391 lines of code from this detector,
 *  and a `//` inside a URL string hid the rest of its line. String and regex text is kept as is. */
function stripCommentsPreserveOffsets(source: string): string {
  const out = source.split("");
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== "\n") out[k] = " ";
  };
  // Each entry is the brace depth at which a template literal's `${` opened; closing it resumes
  // the template string rather than code.
  const templateResume: number[] = [];
  let braceDepth = 0;
  let lastSignificant = "";
  let i = 0;
  const n = source.length;

  const scanQuoted = (quote: string): void => {
    i++;
    while (i < n && source[i] !== quote && source[i] !== "\n") i += source[i] === "\\" ? 2 : 1;
    i++;
  };
  // Returns true when the template closed; false when it stopped at `${` (code resumes).
  const scanTemplate = (): boolean => {
    while (i < n) {
      const c = source[i];
      if (c === "\\") i += 2;
      else if (c === "`") {
        i++;
        return true;
      } else if (c === "$" && source[i + 1] === "{") {
        i += 2;
        templateResume.push(braceDepth);
        braceDepth++;
        return false;
      } else i++;
    }
    return true;
  };

  while (i < n) {
    const c = source[i];
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end === -1 ? n : end;
      blank(i, stop);
      i = stop;
    } else if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end === -1 ? n : end + 2;
      blank(i, stop);
      i = stop;
    } else if (c === '"' || c === "'") {
      scanQuoted(c);
      lastSignificant = c;
    } else if (c === "`") {
      i++;
      scanTemplate();
      lastSignificant = "`";
    } else if (c === "/" && (lastSignificant === "" || REGEX_PRECEDER.test(lastSignificant) || REGEX_KEYWORD_RE.test(source.slice(Math.max(0, i - 12), i).trimEnd()))) {
      i++;
      let inClass = false;
      while (i < n && source[i] !== "\n") {
        const r = source[i];
        if (r === "\\") {
          i += 2;
          continue;
        }
        if (r === "[") inClass = true;
        else if (r === "]") inClass = false;
        else if (r === "/" && !inClass) break;
        i++;
      }
      i++;
      lastSignificant = "/";
    } else {
      if (c === "{") braceDepth++;
      else if (c === "}") {
        braceDepth--;
        if (templateResume.length > 0 && templateResume[templateResume.length - 1] === braceDepth) {
          templateResume.pop();
          i++;
          scanTemplate();
          lastSignificant = "`";
          continue;
        }
      }
      if (!/\s/.test(c)) lastSignificant = /[A-Za-z0-9_$]/.test(c) ? "a" : c;
      i++;
    }
  }
  return out.join("");
}

const IDENT = "[A-Za-z_$][A-Za-z0-9_$]*";
const ARGS = "\\((?:[^()]|\\([^()]*\\))*\\)"; // one level of nested parens, e.g. `.find((s) => ...)`
const INDEX = "\\[(?:[^\\[\\]]|\\[[^\\[\\]]*\\])*\\]";
const TAIL = `(?:${ARGS}|${INDEX}|\\??\\.${IDENT})*`;

/** Every `!<chain>` / `!!<chain>` in `source` where `<chain>` contains a `?.` -- the shape that
 *  folds "no row" and "row says false" (or "" / 0 / undefined) into the same boolean, the same
 *  way a bare erasing catch folds a failure and an absence into the same return value. Comments
 *  are stripped first so a prose mention of the pattern (as directly above, in drain.ts) is never
 *  itself flagged as a site. */
function findConflatorSites(source: string): string[] {
  const clean = stripCommentsPreserveOffsets(source);
  const re = new RegExp(`(!{1,2})(${IDENT}${TAIL})`, "g");
  const sites: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) {
    const chain = m[2];
    if (chain.includes("?.")) sites.push((m[1] + chain).replace(/\s+/g, " ").trim());
  }
  return sites;
}

interface ConflatorSite {
  file: string;
  text: string;
}

/** Multiset comparison against the reviewed baseline: a site already accounted for (by file AND
 *  exact text, including duplicate occurrences) never re-trips the gate; anything beyond that is
 *  NEW and fails, naming the file and the site's own text. */
function conflatorViolations(root: string, baseline: ConflatorSite[]): ConflatorSite[] {
  const remaining = new Map<string, number>();
  for (const site of baseline) {
    const key = `${site.file}\u0000${site.text}`;
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const violations: ConflatorSite[] = [];
  for (const file of srcFiles(root)) {
    for (const text of findConflatorSites(readFileSync(join(root, file), "utf8"))) {
      const key = `${file}\u0000${text}`;
      const left = remaining.get(key) ?? 0;
      if (left > 0) remaining.set(key, left - 1);
      else violations.push({ file, text });
    }
  }
  return violations;
}

// ──────────────────────────────────── the baseline tables ─────────────────────────────────────
// Both generated by running the two detectors above over `git ls-files`-tracked src/**/*.ts at
// this task's HEAD. Reducing any number, or dropping any row, is a one-line reviewed diff -- the
// ratchet only ever tightens. Growing one, or adding a row for a file not already here, is what
// this gate exists to refuse.

// W1-T2670 RE-CAPTURED DOWNWARD (the ratchet only ever tightens; three rows, 243 -> 239).
// THE DROP IS ATTRIBUTED RATHER THAN POCKETED, because "no file's count moves except by this
// recognition" is only checkable if the two causes are separated. Measured by running the
// detector as it stood BEFORE this task against the same tree:
//   src/lib/relay-client.ts  1 -> 0   THIS TASK: a `log(...)` catch the old RECORD_RE could not see
//   src/lib/status.ts        8 -> 7   pre-existing slack — the old detector already read 7 here
//   src/lib/worker.ts       13 -> 11  pre-existing slack — the old detector already read 11 here
// So exactly ONE point of the four is this recognition; the other three are allowance the table
// had carried since capture, surfaced by the recount and lowered because leaving a known-loose
// row is the population growth W1-T2295 exists to stop.
const BASELINE_BARE_CATCH_COUNTS: Record<string, number> = {
  "src/lib/analytics-route.ts": 0,
  "src/lib/autonomy.ts": 1,
  "src/lib/board.ts": 3,
  "src/lib/ci-parity.ts": 3,
  "src/lib/containment.ts": 2,
  "src/lib/coverage-improvement.ts": 1,
  "src/lib/daemon-health.ts": 3,
  "src/lib/daemon.ts": 1,
  "src/lib/deployer.ts": 5,
  "src/lib/digest.ts": 1,
  "src/lib/doctor.ts": 2,
  "src/lib/drain-lock.ts": 2,
  "src/lib/escalate.ts": 2,
  "src/lib/feedback-docket.ts": 1,
  "src/lib/feedback-landing.ts": 2,
  "src/lib/feedback.ts": 3,
  "src/lib/fleet-control.ts": 2,
  "src/lib/fs-race-safe.ts": 1,
  "src/lib/github-posture.ts": 2,
  "src/lib/grep-zero-cause.ts": 1,
  "src/lib/image-drift.ts": 1,
  "src/lib/inbox.ts": 4,
  "src/lib/inflight-lock.ts": 1,
  "src/lib/init.ts": 1,
  "src/lib/install-root.ts": 2,
  "src/lib/issues-intake.ts": 1,
  "src/lib/last-seen.ts": 1,
  "src/lib/learnings.ts": 5,
  "src/lib/ledger.ts": 1,
  "src/lib/measurement-cadence.ts": 7,
  "src/lib/onboard/inventory.ts": 3,
  "src/lib/onboard/recon.ts": 1,
  "src/lib/onboard/synthesize.ts": 1,
  "src/lib/open-prs-rest.ts": 1,
  "src/lib/operator-notes.ts": 1,
  "src/lib/operator-sync.ts": 7,
  "src/lib/ops.ts": 1,
  "src/lib/panel-actions.ts": 2,
  "src/lib/panel-graph.ts": 4,
  "src/lib/panel-skill-run.ts": 1,
  "src/lib/plan-index.ts": 1,
  "src/lib/plan-pr-emitter.ts": 0,
  "src/lib/plan.ts": 3,
  "src/lib/provider-auth-sessions.ts": 7,
  "src/lib/reachability.ts": 1,
  "src/lib/relint.ts": 2,
  "src/lib/retro.ts": 2,
  "src/lib/review.ts": 3,
  "src/lib/risk-judge.ts": 1,
  "src/lib/self-sync.ts": 2,
  "src/lib/serve.ts": 3,
  "src/lib/skill.ts": 4,
  "src/lib/status-board.ts": 5,
  "src/lib/status.ts": 5,
  "src/lib/task-id-reservation.ts": 1,
  "src/lib/task-linter.ts": 1,
  "src/lib/trace.ts": 1,
  "src/lib/verdict-calibration.ts": 1,
  "src/lib/worker-containment.ts": 5,
  "src/lib/worker-home.ts": 3,
  "src/lib/worker.ts": 10,
  "src/run-task.ts": 42,
  "src/cli/commands/run-task-verb.ts": 4,
  "src/spike.ts": 1,
};

const BASELINE_CONFLATOR_SITES: ConflatorSite[] = [
  { file: "src/lib/drain.ts", text: "!closedUnmergedRunBranches?.has(id)" },
  { file: "src/lib/drain.ts", text: "!closedUnmergedRunBranches?.has(id)" },
  {
    file: "src/lib/escalate.ts",
    text: "!matchesOptionalDimension(e.headSha, HEAD_SHA_LINE_RE.exec(body)?.[1])",
  },
  {
    file: "src/lib/escalate.ts",
    text: "!matchesOptionalDimension(e.cause, CAUSE_LINE_RE.exec(body)?.[1])",
  },
  { file: "src/lib/github-posture.ts", text: "!entry.cost?.trim()" },
  { file: "src/lib/plan-pr-emitter.ts", text: "!row?.html_url" },
  { file: "src/lib/plan-pr-emitter.ts", text: "!row?.html_url" },
  {
    file: "src/lib/status-board.ts",
    text: '!ctx.services.find((s) => s.service === "daemon")?.running',
  },
  { file: "src/lib/task-linter.ts", text: "!entry?.qualifier" },
  { file: "src/lib/task-linter.ts", text: "!opts.newMonolithIds?.has(task.id)" },
  // These three were in the tree all along. The regex comment stripper hid them inside fake block
  // comments: ci-parity.ts's from a `"test/**"` string literal, run-task.ts's from a `/**` inside
  // a `//` line comment. The string-aware scanner shows them, so they are recorded as existing sites.
  { file: "src/lib/ci-parity.ts", text: "!Number.isSafeInteger(holder?.pid)" },
  { file: "src/run-task.ts", text: "!v?.headRefOid" },
  { file: "src/cli/commands/run-task-verb.ts", text: "!parseReport(fullText(impl))?.prUrl" },
  { file: "src/cli/commands/run-task-verb.ts", text: "!parseReport(fullText(impl))?.prUrl" },
  { file: "src/cli/commands/run-task-verb.ts", text: "!parseReport(fullText(impl))?.prUrl" },
  { file: "src/spike.ts", text: "!!report?.prUrl" },
];

// ──────────────────────────────────────── fixture helpers ─────────────────────────────────────

function initFixtureRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "catch-erasure-ratchet-fixture-"));
  execFileSync("git", ["init", "--quiet", "-b", "main", dir], { encoding: "utf8", env: GIT_ENV });
  return dir;
}

function commitFixture(dir: string): void {
  execFileSync("git", ["-C", dir, "add", "-A"], { encoding: "utf8", env: GIT_ENV });
  execFileSync("git", ["-C", dir, "commit", "--quiet", "-m", "fixture"], {
    encoding: "utf8",
    env: GIT_ENV,
  });
}

// ─────────────────────────────────────────────── tests ────────────────────────────────────────

// ── pure classification: the four passing routes, and the bare failure they're compared against

test("catch-erasure-ratchet: a catch stating its reason inside the braces passes the gate (acceptance criterion 3)", () => {
  const reasoned = `
    try {
      return readState();
    } catch {
      // deliberate: no consumer reads this state before the daemon boots, so a miss here is not
      // distinguishable from "not yet written" and is intentionally left silent.
      return null;
    }
  `;
  assert.equal(bareCatchCountForSource(reasoned), 0);
});

test("catch-erasure-ratchet: a catch carrying the distinction in its return shape passes the gate (acceptance criterion 4)", () => {
  const distinguishing = `
    try {
      return { ok: true, value: readState() };
    } catch (err) {
      return { ok: false, reason: String(err) };
    }
  `;
  assert.equal(bareCatchCountForSource(distinguishing), 0);
});

test("catch-erasure-ratchet: a catch that rethrows passes the gate", () => {
  const rethrowing = `
    try {
      return readState();
    } catch (err) {
      throw err;
    }
  `;
  assert.equal(bareCatchCountForSource(rethrowing), 0);
});

test("catch-erasure-ratchet: a catch that records the failure passes the gate", () => {
  const recording = `
    try {
      return readState();
    } catch (err) {
      console.error("readState failed", err);
      return null;
    }
  `;
  assert.equal(bareCatchCountForSource(recording), 0);
});

test("catch-erasure-ratchet: a catch with none of the four routes is counted as a bare erasure", () => {
  const bare = `
    try {
      return readState();
    } catch {
      return null;
    }
  `;
  assert.equal(bareCatchCountForSource(bare), 1);
});

test("catch-erasure-ratchet: a `.catch(() => null)` promise-chain erasure is counted the same as try/catch", () => {
  assert.equal(bareCatchCountForSource(`main().catch(() => null);`), 1);
  assert.equal(bareCatchCountForSource(`getJson("/x").catch(() => ({ entries: [] }));`), 1);
  assert.equal(
    bareCatchCountForSource(`getJson("/x").catch((e) => { console.error(e); return null; });`),
    0,
  );
});

// ── negated optional-chain conflator: pure detection

test("catch-erasure-ratchet: findConflatorSites finds a negated optional chain through a call with nested parens (the daemon-liveness shape)", () => {
  const src = 'applies: (ctx) => !ctx.services.find((s) => s.service === "daemon")?.running,';
  assert.deepEqual(findConflatorSites(src), [
    '!ctx.services.find((s) => s.service === "daemon")?.running',
  ]);
});

test("catch-erasure-ratchet: findConflatorSites ignores !== / != and ordinary negation with no optional chain", () => {
  const src = `if (value !== undefined && !value.trim()) { return; }`;
  assert.deepEqual(findConflatorSites(src), []);
});

test("catch-erasure-ratchet: findConflatorSites ignores a conflator-shaped string that appears only inside a comment", () => {
  const src = `// example: !closedUnmergedRunBranches?.has(id) is the whole fix\nconst x = 1;`;
  assert.deepEqual(findConflatorSites(src), []);
});

test("catch-erasure-ratchet: a string literal holding `test/**` does not open a block comment that hides the code after it", () => {
  const src = [
    'const args = ["--test-coverage-exclude=test/**", "--x"];',
    "if (!holder?.pid) stop();",
    "/** a real doc comment */",
    "const y = 2;",
  ].join("\n");
  assert.deepEqual(findConflatorSites(src), ["!holder?.pid"]);
});

test("catch-erasure-ratchet: a `/**` inside a line comment does not open a block comment that hides the next lines", () => {
  const src = ["// globs like `plan/feedback/**` stay clean", "if (!report?.prUrl) open();", "/* real */ const z = 3;"].join("\n");
  assert.deepEqual(findConflatorSites(src), ["!report?.prUrl"]);
});

test("catch-erasure-ratchet: comments are still blanked when strings, templates and regex literals hold comment markers", () => {
  const src = [
    'const url = "https://example.test/x"; if (!a?.b) go();',
    "const t = `${x // not a comment in a template expression\n}//y`; if (!c?.d) go(); // !e?.f",
    "const re = /\\/\\*[^*]*\\*\\//g; if (!g?.h) go(); /* !i?.j */",
  ].join("\n");
  assert.deepEqual(findConflatorSites(src), ["!a?.b", "!c?.d", "!g?.h"]);
});

// ── wiring: the git-ls-files-driven violation functions, on isolated fixture repos

test("catch-erasure-ratchet: a file whose bare-catch count exceeds its baseline fails naming file and count (acceptance criterion 2)", () => {
  const dir = initFixtureRepo();
  try {
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    writeFileSync(
      join(dir, "src", "lib", "erasing.ts"),
      [
        "export function a() {",
        "  try { return f(); } catch { return null; }",
        "}",
        "export function b() {",
        "  try { return g(); } catch { return []; }",
        "}",
        "",
      ].join("\n"),
    );
    commitFixture(dir);

    const violations = bareCatchViolations(dir, { "src/lib/erasing.ts": 1 });
    assert.deepEqual(violations, [{ file: "src/lib/erasing.ts", actual: 2, baseline: 1 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("catch-erasure-ratchet: a brand-new file with any bare catch enters at zero baseline and fails immediately -- no allowlist to add it to", () => {
  const dir = initFixtureRepo();
  try {
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    writeFileSync(join(dir, "src", "lib", "brand-new.ts"), `try { f(); } catch { return null; }\n`);
    commitFixture(dir);

    const violations = bareCatchViolations(dir, {});
    assert.deepEqual(violations, [{ file: "src/lib/brand-new.ts", actual: 1, baseline: 0 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T20474 criterion 2: the catch-erasure census reports violations in an untracked source file", (t) => {
  const { dir } = gitRepo({ scope: t, seedCommit: false, fresh: true });
  const file = "src/brand-new.ts";
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, file), [
    "export function load() { try { return f(); } catch { return null; } }",
    "export const missing = !ctx.thing?.present;",
    "",
  ].join("\n"));

  assert.deepEqual(bareCatchViolations(dir, {}), [{ file, actual: 1, baseline: 0 }]);
  assert.deepEqual(conflatorViolations(dir, []), [{ file, text: "!ctx.thing?.present" }]);
});

test("catch-erasure-ratchet: a file dropping below its baseline passes with no edit to the gate (acceptance criterion 5)", () => {
  const dir = initFixtureRepo();
  try {
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    writeFileSync(join(dir, "src", "lib", "improved.ts"), `try { return f(); } catch { return null; }\n`);
    commitFixture(dir);

    // Baseline still says 3, as if this file used to carry three bare catches -- the SAME table,
    // unedited, accepts the improvement; the ratchet never demands the table be lowered to pass.
    const violations = bareCatchViolations(dir, { "src/lib/improved.ts": 3 });
    assert.deepEqual(violations, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── W1-T2906: the OTHER half -- an allowance sitting slack above the actual count now fails too

test("catch-erasure-ratchet: an allowance sitting slack above the actual count fails and names the new allowance (acceptance criterion, W1-T2906)", () => {
  const dir = initFixtureRepo();
  try {
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    // The SAME fixture the growth-check test above accepts -- one bare catch, allowance 3 -- now
    // ALSO fails the slack check: the allowance never tightened when the code shrank.
    writeFileSync(join(dir, "src", "lib", "improved.ts"), `try { return f(); } catch { return null; }\n`);
    commitFixture(dir);

    const violations = slackViolations(dir, { "src/lib/improved.ts": 3 });
    assert.deepEqual(violations, [{ file: "src/lib/improved.ts", actual: 1, baseline: 3 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("catch-erasure-ratchet: an allowance exactly matching the actual count is not slack", () => {
  const dir = initFixtureRepo();
  try {
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    writeFileSync(join(dir, "src", "lib", "exact.ts"), `try { return f(); } catch { return null; }\n`);
    commitFixture(dir);

    assert.deepEqual(slackViolations(dir, { "src/lib/exact.ts": 1 }), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("catch-erasure-ratchet: a file entirely cleaned up (actual 0) still fails while its row is not removed", () => {
  const dir = initFixtureRepo();
  try {
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    writeFileSync(join(dir, "src", "lib", "clean.ts"), `try { return f(); } catch (err) { throw err; }\n`);
    commitFixture(dir);

    const violations = slackViolations(dir, { "src/lib/clean.ts": 2 });
    assert.deepEqual(violations, [{ file: "src/lib/clean.ts", actual: 0, baseline: 2 }], "lower the allowance to 0, or drop the row");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("catch-erasure-ratchet: a new negated optional-chain conflator fails the gate naming its site (acceptance criterion 1)", () => {
  const dir = initFixtureRepo();
  try {
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    writeFileSync(join(dir, "src", "lib", "conflator.ts"), `export const missing = !ctx.thing?.present;\n`);
    commitFixture(dir);

    const violations = conflatorViolations(dir, []);
    assert.deepEqual(violations, [{ file: "src/lib/conflator.ts", text: "!ctx.thing?.present" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("catch-erasure-ratchet: a conflator site already in the reviewed baseline does not re-trip the gate", () => {
  const dir = initFixtureRepo();
  try {
    mkdirSync(join(dir, "src", "lib"), { recursive: true });
    writeFileSync(join(dir, "src", "lib", "reviewed.ts"), `export const missing = !ctx.thing?.present;\n`);
    commitFixture(dir);

    const violations = conflatorViolations(dir, [
      { file: "src/lib/reviewed.ts", text: "!ctx.thing?.present" },
    ]);
    assert.deepEqual(violations, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── the real gate, as it runs against this repo's own src/**/*.ts

test("PROPERTY no tracked src/**/*.ts file's bare-catch count exceeds its baseline", () => {
  const violations = bareCatchViolations(REPO_ROOT, BASELINE_BARE_CATCH_COUNTS);
  assert.deepEqual(
    violations,
    [],
    violations.map((v) => `${v.file}: ${v.actual} bare catch(es) > baseline ${v.baseline}`).join("\n"),
  );
});

// W1-T2906: the census's other half, over this repo's own real table. Today's table is
// EXACT-MEASURED (see the file header), so this must read clean with zero slack.
test("PROPERTY no tracked src/**/*.ts file's baseline allowance sits slack above its actual bare-catch count", () => {
  const violations = slackViolations(REPO_ROOT, BASELINE_BARE_CATCH_COUNTS);
  assert.deepEqual(
    violations,
    [],
    violations
      .map((v) => `${v.file}: actual ${v.actual} < allowed ${v.baseline} -- lower the allowance to ${v.actual}`)
      .join("\n"),
  );
});

test("PROPERTY no negated optional-chain conflator exists beyond the reviewed baseline", () => {
  const violations = conflatorViolations(REPO_ROOT, BASELINE_CONFLATOR_SITES);
  assert.deepEqual(
    violations,
    [],
    violations.map((v) => `${v.file}: ${v.text}`).join("\n"),
  );
});

test("catch-erasure-ratchet: every row in both baseline tables names a currently-tracked src/**/*.ts file (no stale allowance left behind by a rename)", () => {
  const tracked = srcFiles(REPO_ROOT, "index");
  for (const file of Object.keys(BASELINE_BARE_CATCH_COUNTS)) {
    assert.equal(tracked.has(file), true, `${file} in the bare-catch baseline is no longer tracked`);
  }
  for (const site of BASELINE_CONFLATOR_SITES) {
    assert.equal(tracked.has(site.file), true, `${site.file} in the conflator baseline is no longer tracked`);
  }
});

// ── W1-T2670: the two HOUSE recording forms the detector used to read as erasure ───────────────

test("W1-T2670: a catch recording through an INJECTED log binding is not counted as bare", () => {
  // The seam every testable module here uses. `deps.log(` is a call on a property named log, and
  // a destructured `log(` is a call on the binding itself — `log\.\w+` saw neither.
  assert.equal(bareCatchCountForSource(`try { f(); } catch { deps.log("x.failed", { id }); return null; }`), 0, "deps.log(");
  assert.equal(bareCatchCountForSource(`try { f(); } catch { log("x.failed", { id }); return null; }`), 0, "a destructured log(");
  assert.equal(bareCatchCountForSource(`try { f(); } catch { this.log("x.failed", { id }); return null; }`), 0, "this.log(");
  // ...without admitting a word that merely ENDS in "log" — the boundary is load-bearing.
  assert.equal(bareCatchCountForSource(`try { f(); } catch { catalog("x"); return null; }`), 1, "catalog( is not a record");
  assert.equal(bareCatchCountForSource(`try { f(); } catch { blog("x"); return null; }`), 1, "blog( is not a record");
});

test("W1-T2670: a catch binding its reason by const and CARRYING it into a recorded object is not counted as bare", () => {
  // src/lib/review-provider-provenance.ts's own shape, reduced: an `=` binding and a shorthand
  // carry, so DISTINCTION_KEY_RE's required colon appears nowhere.
  const housed = `try { f(); } catch { const reason = "produced-head-unreadable" as const; return { state: "unavailable", reason }; }`;
  assert.equal(bareCatchCountForSource(housed), 0);
  assert.equal(bindsAndCarriesReason(' const reason = "x" as const; return { reason }; '), true);
});

test("W1-T2670: a const binding that goes NOWHERE is still erasure — the recognition needs both halves", () => {
  // The widening this deliberately does not do: "any const passes" would empty the gate.
  assert.equal(bindsAndCarriesReason(' const reason = "x"; return null; '), false, "bound, never carried");
  assert.equal(bareCatchCountForSource(`try { f(); } catch { const reason = "x"; return null; }`), 1);
  assert.equal(bindsAndCarriesReason(' const value = "x"; return { value }; '), false, "carried, but not a house vocabulary word");
  assert.equal(bindsAndCarriesReason(" return null; "), false, "no binding at all");
});

test("W1-T2670: a catch returning a bare value with no record, reason or marker is STILL counted — the direction is unchanged", () => {
  // THE CONTROL THAT IS PART OF THE DELIVERABLE: the fix must not have traded a false positive
  // for a false negative. These are the shapes the ratchet exists for.
  for (const bare of [
    `try { f(); } catch { return null; }`,
    `try { f(); } catch { return undefined; }`,
    `try { f(); } catch { return []; }`,
    `try { f(); } catch { return 0; }`,
    `try { f(); } catch { return ""; }`,
    `try { f(); } catch { return false; }`,
    `f().catch(() => null)`,
    `f().catch(() => ({ entries: [] }))`,
  ]) {
    assert.equal(bareCatchCountForSource(bare), 1, `still erasing: ${bare}`);
  }
});

test("W1-T2670: the recognition moves exactly the catches that record by a house form — every other count is untouched", () => {
  // The whole tracked population, re-derived here rather than quoted: a file's count may only
  // FALL, and only where the body actually carries one of the two house forms. Nothing rises, and
  // nothing falls for another reason.
  const withoutHouseForms = (body: string): boolean => {
    if (RETHROW_RE.test(body)) return false;
    if (/\b(console\.(error|warn|log|info|debug)|logger\.\w+|log\.\w+|process\.stderr\.write|recordError|captureException|reportError)\s*\(/.test(body)) return false;
    if (DISTINCTION_KEY_RE.test(body)) return false;
    if (COMMENT_RE.test(body)) return false;
    return true;
  };
  let moved = 0;
  for (const file of srcFiles(REPO_ROOT)) {
    const bodies = extractCatchBlocks(readFileSync(join(REPO_ROOT, file), "utf8"));
    const before = bodies.filter(withoutHouseForms).length;
    const after = bodies.filter(isBareErasingCatch).length;
    assert.ok(after <= before, `${file}: the recognition may only LOWER a count (${before} -> ${after})`);
    for (const b of bodies) {
      if (withoutHouseForms(b) && !isBareErasingCatch(b)) {
        moved += 1;
        assert.ok(
          /\blog\s*\(/.test(b) || bindsAndCarriesReason(b),
          `a catch stopped being counted for a reason other than the two house forms:\n${b}`,
        );
      }
    }
  }
  // Non-vacuity: the sweep must actually have found the population it is asserting over.
  assert.ok(moved > 0, "no catch moved at all — this test would be vacuously true");
});
