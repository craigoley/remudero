#!/usr/bin/env node
// expiring-fixture-census — refuse a test fixture whose hardcoded date will expire against a real
// threshold, BEFORE the day it takes CI red.
//
// WHY THIS IS A GATE AND NOT A CLAUDE.md BULLET (W1-T3272). The rule "a fixed date constant
// compared against rows stamped at REAL time is a time bomb" has been written down since W1-T2250
// and bound nothing. On 2026-09-09 a fixture stamped 2026-08-26T18:15:00Z crossed the sweep's
// 14-day staleness rung at exactly 18:15:00Z and took `main` red, blocking every PR in the repo
// (W1-T3270). main's last green CI ran 18:05, the first red 18:22, and the commit that merged at
// 18:22 touched no src/ file at all -- it reads as the cause on every signal except the clock.
// CLAUDE.md's own preamble says a rule that turns out to matter gets a refusal rather than sharper
// wording. This is the refusal.
//
// WHAT IT CHECKS, AND WHAT IT DELIBERATELY DOES NOT. A hardcoded ISO stamp is fine. A hardcoded
// stamp that some threshold ages against `Date.now()` is the defect. So the census pairs each
// fixture stamp with the threshold that judges it and reports THE DATE IT GOES RED -- a margin
// before it does, because a check that reddens the same hour the suite does has bought nothing.
//
// IT REPORTS THE TRANSITION, NOT THE STATE, AND THAT NARROWING IS THE WHOLE DESIGN. MEASURED on
// this tree: 83 fixture stamps sit at or past the threshold, and all but one of them are FINE --
// most cases never reach the staleness rung, and some are testing staleness itself. A gate that
// named all 83 would be a gate nobody could act on, which is how the comment-drift check failed
// before W1-T2953 rewrote it. A fixture that is ALREADY past the threshold has had whatever effect
// it is going to have and the suite is green with it; the dangerous set is exactly those still
// INSIDE the threshold that are about to cross it. That set was 14 rows when this shipped, five of
// them due to flip the next day.

import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { tsImport } from "tsx/esm/api";

/** Days of warning before a fixture actually expires. One CI-week: long enough that the failure
 *  lands as a named warning someone can act on, short enough not to flag half the corpus. */
export const MARGIN_DAYS = 7;

/** W1-T7812: the operator's 24 h tier requires a measured verdict before charging a crossing. */
export const NEAR_CROSSING_HOURS = 24;

const MS_PER_DAY = 86_400_000;

/** A fixture whose crossing does not matter says so on its own line or the one above it, WITH ITS
 *  REASON. The carve-out is REQUIRED, not a convenience, and there are two honest reasons: the case
 *  is testing staleness itself, or the case's outcome does not depend on the disposition at all.
 *  The second is not a matter of opinion -- it is settled by ageing the fixture past the threshold
 *  and re-running, which is how every marker in this tree was placed. A check that cannot tell
 *  those from a real bomb names 83 rows instead of 2 and gets reverted within a week. */
export const EXEMPT_MARKER = "expiring-fixture: exempt";

/**
 * Set (to any truthy string) by ci.yml ONLY on the `ci` job's push-to-main lane (W1-T3655), never
 * on a `pull_request` run. On that lane `origin/main` IS the commit under test, so it is never read
 * as a base: a stamp sitting on main would excuse itself as "inherited" on the one run that exists
 * to watch it. W1-T5826: the lane attributes against the push's PARENT instead, which ci.yml passes
 * explicitly (`--base HEAD^`). A crossing already on that parent is a calendar crossing no push
 * planted -- warned ahead, never a red main; one this push introduced or moved still blocks. No
 * explicit base, or an unreadable one, keeps the reading strict -- the flag decides the arm, never
 * a `rev-parse` comparison a coincidental match could satisfy by accident.
 */
export const CENSUS_MAIN_BRANCH_RUN = "CENSUS_MAIN_BRANCH_RUN";

/** An `offsetDays` that is the sweep's own staleness policy, read where `main` reads it. */
export const STALE_DAYS_OFFSET = "sweep.staleDays";

/**
 * The fields a live threshold ages against `Date.now()`, and where that happens.
 *
 * This table is the one thing that can silently go stale, so {@link assertFieldsStillAged} pins
 * every row against its own source: rename the field or drop the comparison and the census FAILS
 * rather than quietly covering nothing. That is the difference between a gate and an ornament.
 *
 * W1-T6036: `offsetDays` is how long after its stamp a row's threshold fires. A deadline fires AT
 * its instant, so dating it a staleness threshold later reported a crossing two weeks after it
 * happened. The `updated_at`/`updatedAt` rows are the wire names one rename away from
 * `lastActivityAt`: main went red on `updated_at: "2026-09-22T12:00:00Z"` while this read OK.
 */
export const AGED_FIELDS = [
  {
    field: "nextDueAt",
    threshold: "daily progress collection due time",
    source: "src/lib/daily-progress-collector.ts",
    evidence: ["Date.parse(previousJob.nextDueAt) > now"],
    offsetDays: 0,
  },
  {
    field: "savedAt",
    threshold: "daily progress open snapshot cutoff",
    source: "src/lib/daily-progress-collector.ts",
    evidence: ["Date.parse(s.open.snapshot.savedAt) <= now"],
    offsetDays: 0,
  },
  {
    field: "publishedAt",
    threshold: "flow allocation snapshot first becomes eligible at its publication time",
    source: "src/lib/sweep.ts",
    evidence: ["Date.parse(snapshot.publishedAt) <= now"],
    offsetDays: 0,
    consumers: ["runSweep", "runSweepLightPass"],
  },
  {
    field: "asOf",
    threshold: "Code health repository-scope freshness (three minutes)",
    source: "src/lib/code-health-view.ts",
    evidence: ["const SCOPE_BUDGET_MS = 180_000;", "Date.parse(value.asOf)", "<= SCOPE_BUDGET_MS"],
    offsetDays: 0,
    consumers: ["validateCodeHealthRequest"],
  },
  {
    field: "observedAt",
    threshold: "code health finding-source freshness (24 hours)",
    source: "src/lib/codeql-quality-intake.ts",
    evidence: ["const observedAt = Date.parse(scan.observedAt)", "observedAt <= now", "now - observedAt <= 86_400_000"],
    offsetDays: 1,
    // Pure projections take an injected clock. Measure fixtures reaching the view or saved-chat
    // entry points that can evaluate this source against the current service clock.
    consumers: ["readCodeHealthReport", "createImprovementThread", "readImprovementThread", "buildImprovementThreadRoutes", "requestImprovementAction", "runImprovementAction"],
  },
  {
    field: "lastActivityAt",
    threshold: "sweep.staleDays",
    source: "src/lib/sweep.ts",
    // `deriveDisposition` parses this field and compares the resulting ageDays to policy.staleDays.
    evidence: ["Date.parse(pr.lastActivityAt)", "policy.staleDays"],
    offsetDays: STALE_DAYS_OFFSET,
  },
  {
    // The GitHub REST wire name for the same instant: mapRestPr copies it to updatedAt.
    field: "updated_at",
    threshold: "sweep.staleDays (REST updated_at -> updatedAt -> lastActivityAt)",
    source: "src/lib/open-prs-rest.ts",
    evidence: ["updatedAt: row.updated_at"],
    offsetDays: STALE_DAYS_OFFSET,
  },
  {
    // buildOpenPrViews copies it to lastActivityAt, which deriveDisposition ages.
    field: "updatedAt",
    threshold: "sweep.staleDays (updatedAt -> lastActivityAt)",
    source: "src/lib/tick-read-worker.ts",
    evidence: ["lastActivityAt: pr.updatedAt"],
    offsetDays: STALE_DAYS_OFFSET,
  },
  {
    field: "deadline",
    threshold: "follow-up policy evaluation time",
    source: "src/lib/follow-up-policy.ts",
    evidence: ["Date.parse(candidate.deadline)", "<= now"],
    offsetDays: 0,
  },
  {
    field: "snoozedUntil",
    threshold: "follow-up policy evaluation time",
    source: "src/lib/follow-up-policy.ts",
    evidence: ["Date.parse(current.snoozedUntil)", "> now"],
    offsetDays: 0,
  },
  {
    field: "freshUntil",
    threshold: "operator preference evaluation time",
    source: "src/lib/preference-policy.ts",
    evidence: ["Date.parse(preference.freshUntil)", "now >"],
    offsetDays: 0,
  },
  {
    field: "registeredAt",
    threshold: "Codex balanced trial assignment window (seven days)",
    source: "src/lib/routing-experiments.ts",
    evidence: ["Date.parse(protocol.registeredAt)", "now >= start", "protocol.cash.windowMs"],
    offsetDays: 7,
    consumers: ["codexExperimentArmForTask"],
  },
  {
    field: "retroAttemptAt",
    threshold: "automated retro attempt backoff",
    source: "src/lib/retro.ts",
    // The first failure's wait; a streak doubles it, so this is the earliest the row can cross.
    evidence: ["Date.parse(lastAttempt.retroAttemptAt)", "now.getTime() >= nextEligibleAtMs", "baseDelayMs: 6 * 60 * 60 * 1000"],
    offsetDays: 0.25,
  },
  {
    field: "from",
    threshold: "feedback age observation-window start",
    source: "src/lib/human-gate.ts",
    evidence: ["Date.parse(supplied.window.from)", "input.now >= Date.parse(supplied.window.from)"],
    offsetDays: 0,
  },
  {
    field: "through",
    threshold: "feedback age observation-window end",
    source: "src/lib/human-gate.ts",
    evidence: ["Date.parse(supplied.window.through)", "input.now <= Date.parse(supplied.window.through)"],
    offsetDays: 0,
  },
  {
    // W1-T7650-class gap (2026-10-10): a ledger row's `ts` is read inside a TRAILING WINDOW whose
    // right edge is the real clock. test/new-work-is-ordered-by-cost-of-delay.test.ts stamped its
    // rows `ts: new Date(NOW - DAY)` off a fixed `NOW`, while `dispatchValueContextForSelection`
    // takes its `nowMs` from a real `git commit` date -- so every row aged out of the 7-day window
    // at 2026-10-10T12:00Z and main went red with no diff involved. `ts` is in nearly every ledger
    // fixture, so this row is SCOPED by `consumers`: only a test file that reaches the real-clock
    // reader is measured against it. A file that drives the pure function with an injected clock
    // never names those symbols and is never read here.
    field: "ts",
    threshold: "dispatch-value trailing window (DISPATCH_VALUE_WINDOW_MS, 7 days, real-clock right edge)",
    source: "src/lib/dispatch-value.ts",
    evidence: ["DISPATCH_VALUE_WINDOW_MS = 7 * 24 * 60 * 60_000", "const since = nowMs - windowMs", "ts >= since"],
    offsetDays: 7,
    consumers: ["dispatchValueContextForSelection", ".buildDispatchValueContext?.("],
  },
];

/** True when `row` applies to a file with this text: an unscoped row applies everywhere, a row
 *  with `consumers` only where the file names one of the real-clock entry points it lists. */
export function rowAppliesTo(row, text) {
  return !row.consumers || row.consumers.some((c) => text.includes(c));
}

/** A row's key, bare, quoted or JSON-escaped inside a string, after a left word boundary, then an
 *  ISO stamp in any quote: `field: "…"`, `"field":"…"`, `\"field\":\"…\"`. */
function stampRe(field) {
  return new RegExp(`(?:^|[^\\w$])\\\\?["'\u0060]?${field}\\\\?["'\u0060]?\\s*:\\s*\\\\?["'\u0060](\\d{4}-\\d{2}-\\d{2}T[^"'\u0060\\\\]*)`);
}

const IDENTIFIER = String.raw`[A-Za-z_$][\w$]*`;
const ISO_LITERAL = String.raw`["'\x60](\d{4}-\d{2}-\d{2}T[^"'\x60]*)["'\x60]`;
const ANCHOR_RE = new RegExp(
  String.raw`^(?:${ISO_LITERAL}|Date\.parse\(\s*${ISO_LITERAL}\s*\)|new Date\(\s*${ISO_LITERAL}\s*\)(?:\.getTime\(\))?)\s*;?\s*(?://.*)?$`,
);
const UNIT_VALUE = String.raw`([\d_]+(?:\s*\*\s*[\d_]+)*)`;

function braceDepthAt(lines) {
  const depths = [];
  let depth = 0;
  for (const line of lines) {
    depths.push(depth);
    // Fixture texts are source snippets; ignoring quoted braces keeps object literals harmless.
    let quote = "";
    let escaped = false;
    for (const char of line) {
      if (escaped) { escaped = false; continue; }
      if (char === "\\") { escaped = true; continue; }
      if (quote) { if (char === quote) quote = ""; continue; }
      if (char === "\"" || char === "'" || char === "`") { quote = char; continue; }
      if (char === "{") depth += 1;
      else if (char === "}") depth = Math.max(0, depth - 1);
    }
  }
  return depths;
}

/** Remove JavaScript comments without changing offsets, so comment text cannot invent bindings. */
function codeWithoutComments(lines) {
  let inBlockComment = false;
  return lines.map((line) => {
    let result = "";
    let quote = "";
    let escaped = false;
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i];
      const next = line[i + 1];
      if (inBlockComment) {
        if (char === "*" && next === "/") {
          result += "  ";
          i += 1;
          inBlockComment = false;
        } else result += " ";
        continue;
      }
      if (escaped) {
        result += char;
        escaped = false;
        continue;
      }
      if (quote && char === "\\") {
        result += char;
        escaped = true;
        continue;
      }
      if (quote) {
        result += char;
        if (char === quote) quote = "";
        continue;
      }
      if (char === "\"" || char === "'" || char === "`") {
        quote = char;
        result += char;
      } else if (char === "/" && next === "*") {
        result += "  ";
        i += 1;
        inBlockComment = true;
      } else if (char === "/" && next === "/") {
        result += " ".repeat(line.length - i);
        break;
      } else result += char;
    }
    return result;
  });
}

function parameterShadows(lines) {
  const shadows = [];
  for (let i = 0; i < lines.length; i += 1) {
    // Test helpers commonly extract an inline callback into an arrow function. Treat those
    // parameters as lexical bindings too; otherwise an outer fixed stamp leaks into the helper.
    const declaration = /\bfunction\b[^({]*\(([^)]*)\)\s*\{|\(([^)]*)\)\s*=>\s*\{/.exec(lines[i]);
    if (!declaration) continue;
    const paramsText = declaration[1] ?? declaration[2];
    const params = paramsText.split(",").map((part) => /^\s*([A-Za-z_$][\w$]*)/.exec(part)?.[1]).filter(Boolean);
    if (!params.length) continue;
    let depth = 0;
    let end = i;
    for (; end < lines.length; end += 1) {
      for (const char of lines[end]) {
        if (char === "{") depth += 1;
        else if (char === "}") depth -= 1;
      }
      if (depth === 0) break;
    }
    for (const name of params) shadows.push({ name, start: i, end });
  }
  return shadows;
}

function valueInScope(binding, index, depth, depths) {
  return binding.index < index && binding.depth <= depth &&
    (binding.endDepth === undefined || depths[index] <= binding.endDepth);
}

/** Clock bindings in source order and file-level numeric units (`DAY = 86_400_000`). */
export function fileClockConstants(text) {
  const anchors = new Map();
  const units = new Map();
  const lines = text.split("\n");
  const codeLines = codeWithoutComments(lines);
  const depths = braceDepthAt(codeLines);
  const shadows = parameterShadows(codeLines);
  for (const [index, line] of codeLines.entries()) {
    // Find each declarator independently, including declarations after a comma on the same line.
    const declarations = [...line.matchAll(/(?:^|\bconst\s+|,)\s*([A-Za-z_$][\w$]*)\s*(?::\s*number\s*)?=\s*/g)];
    for (const declaration of declarations) {
      const name = declaration[1];
      const start = declaration.index + declaration[0].length;
      const rest = line.slice(start);
      const end = rest.search(/,(?=\s*[A-Za-z_$][\w$]*\s*(?::\s*number\s*)?=)|;|$/);
      const initializer = (end < 0 ? rest : rest.slice(0, end)).trim();
      const anchor = ANCHOR_RE.exec(initializer);
      const ms = anchor ? Date.parse(anchor[1] ?? anchor[2] ?? anchor[3]) : NaN;
      const binding = { index, depth: depths[index], ms };
      const bindings = anchors.get(name) ?? [];
      bindings.push(binding);
      anchors.set(name, bindings);
      const unit = new RegExp(`^${UNIT_VALUE}$`).exec(initializer);
      if (unit) {
        const values = units.get(name) ?? [];
        values.push({ index, depth: depths[index], value: unit[1].split("*").reduce((acc, n) => acc * Number(n.trim().replace(/_/g, "")), 1) });
        units.set(name, values);
      }
    }
  }
  return { anchors, units, depths, shadows };
}

/** `ANCHOR`, `ANCHOR - DAY`, `ANCHOR - 30 * DAY + 2 * HOUR`, `ANCHOR - 60_000`: the ms value, or
 *  undefined for anything else (a call, a dynamic binding, an unknown unit). */
export function resolveAnchorExpr(expr, { anchors, units }, index) {
  const tokens = expr.replace(/\s+/g, "").match(/^([A-Za-z_$][\w$]*)((?:[+-][\w$*]+)*)$/);
  if (!tokens) return undefined;
  const depth = arguments[1]?.depths?.[index] ?? 0;
  const shadows = arguments[1]?.shadows ?? [];
  if (shadows.some((shadow) => shadow.name === tokens[1] && shadow.start < index && index <= shadow.end)) return undefined;
  const anchor = anchors.get(tokens[1])?.filter((binding) => valueInScope(binding, index, depth, arguments[1]?.depths ?? [])).at(-1);
  if (!anchor || Number.isNaN(anchor.ms)) return undefined;
  let total = anchor.ms;
  for (const [, sign, term] of tokens[2].matchAll(/([+-])([\w$*]+)/g)) {
    let value = 1;
    for (const factor of term.split("*")) {
      if (/^[\d_]+$/.test(factor)) value *= Number(factor.replace(/_/g, ""));
      else {
        const unit = units.get(factor)?.filter((binding) => valueInScope(binding, index, depth, arguments[1]?.depths ?? [])).at(-1);
        if (!unit) return undefined;
        value *= unit.value;
      }
    }
    total += sign === "-" ? -value : value;
  }
  return total;
}

function namedStampRe(field) {
  const key = String.raw`(?:^|[^\w$])["'\x60]?${field}["'\x60]?\s*:\s*`;
  // Keep reading derived stamps embedded in backtick-delimited text.
  const derived = String.raw`new Date\(([^()]+)\)\.toISOString\(\)\x60?`;
  const direct = String.raw`(${IDENTIFIER})(?:\.toISOString\(\))?`;
  const template = String.raw`\x60\$\{\s*(${IDENTIFIER})\s*\}\x60`;
  const end = String.raw`(?=\s*(?:[,;)}\]]|//|$))`;
  return new RegExp(`${key}(?:${derived}|${direct}|${template})${end}`);
}

function inheritanceStampKey(stampText) {
  const instant = Date.parse(stampText);
  return Number.isNaN(instant) ? stampText : String(instant);
}

/** A literal stamp or a supported expression based on a preceding clock binding. */
export function stampsOnLine(line, row, constants, index) {
  const literal = stampRe(row.field).exec(line);
  if (literal) return [literal[1]];
  if (!constants?.anchors.size) return [];
  const value = namedStampRe(row.field).exec(line);
  if (!value) return [];
  const ms = resolveAnchorExpr(value[1] ?? value[2] ?? value[3], constants, index);
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? [] : [date.toISOString()];
}

/** The population ratchet: each file's measured fixture count as captured on W1-T3334.
 *
 * This is intentionally a per-file ledger, not a parser for helper indirection. If a literal moves
 * behind a helper, the scanner's measured count drops and this ledger names the file that left.
 * If a fixture is genuinely deleted, lower this one reviewed line for that file in the same change.
 */
export const RECORDED_POPULATION_BY_FILE = Object.freeze({
  "test/a-capped-verdict-stalls-a-pr-with-no-actor.test.ts": 1,
  "test/a-disposition-is-logged-on-change-not-on-every-poll.test.ts": 1,
  "test/a-permanent-diff-refusal-is-not-retried-forever.test.ts": 0,
  "test/a-push-does-not-re-ask-a-head-independent-question.test.ts": 0,
  // W1-T3837: 0, not 1 — its one stamp is now DERIVED from the clock (RECENT_ACTIVITY_ISO),
  // because `routeFix` ages that fixture against the REAL clock and a fixed date made the
  // suite fail on 2026-09-25 with no diff involved. The literal is gone on purpose, so the
  // population it was counted in drops with it.
  "test/a-refusal-is-a-verdict-not-a-strike.test.ts": 0,
  "test/a-remedy-that-changed-nothing-is-dispatched-again.test.ts": 1,
  "test/a-retro-that-cannot-publish-backs-off.test.ts": 1,
  "test/a-stale-fleet-branch-is-rebased-before-it-is-escalated.test.ts": 0,
  "test/an-open-pr-does-not-rot-while-it-waits.test.ts": 2,
  "test/arm-failure-classification.test.ts": 1,
  "test/board.test.ts": 4,
  "test/cancelled-check-arm-can-see-it.test.ts": 1,
  "test/ci-log-unavailable-is-named.test.ts": 1,
  "test/cost-anomaly.test.ts": 1,
  "test/daemon-freshness.test.ts": 0,
  "test/daemon.test.ts": 2,
  "test/entanglement-split-sweep-reachability.test.ts": 1,
  "test/failed-ci-infrastructure-requeue.test.ts": 1,
  "test/filing-forward-reference.test.ts": 1,
  "test/fix-mode-gate-failures.test.ts": 1,
  "test/open-prs-rest.test.ts": 1,
  "test/operator-verdict-steering.test.ts": 1,
  "test/plan-filing-admission-bound.test.ts": 4,
  "test/post-review-refusal-rearm.test.ts": 1,
  "test/push-ci-on-main.test.ts": 1,
  "test/review-admission-key-is-not-self-defeating.test.ts": 14,
  "test/review-body-edit-reoffer.test.ts": 2,
  "test/review-claim-timing.test.ts": 1,
  "test/review-engine-revision-rearm.test.ts": 0,
  "test/review-lane-budget.test.ts": 1,
  "test/review-orphan-wiring.test.ts": 4,
  "test/stale-base-release-before-exhaustion.test.ts": 3,
  "test/stale-gate-discriminator-wiring.test.ts": 1,
  "test/sweep-conflicted-disposition.test.ts": 1,
  "test/sweep-review-admission.test.ts": 9,
  "test/sweep.test.ts": 8,
  "test/terminal-run-pins-a-job-non-terminal.test.ts": 1,
  "test/the-conflict-rung-cannot-admit-a-regenerable-artifact.test.ts": 1,
  "test/the-fix-rung-strike-cap-does-not-bind.test.ts": 1,
  "test/the-ratchet-repair-flag-is-reachable-from-policy.test.ts": 1,
  "test/the-sweep-fan-out-respects-the-host-budget.test.ts": 0,
  "test/update-branch-stale-gate.test.ts": 4,
});

/** Refuse to run if a table row no longer describes the source. A census that has quietly stopped
 *  covering its population answers with a confident zero, which is worse than not existing. */
export function assertFieldsStillAged(readFile = (p) => readFileSync(p, "utf8")) {
  for (const row of AGED_FIELDS) {
    const src = readFile(row.source);
    for (const needle of row.evidence) {
      if (!src.includes(needle)) {
        throw new Error(
          `expiring-fixture-census: STALE TABLE — ${row.source} no longer contains ${JSON.stringify(needle)}, ` +
            `so the census can no longer prove it ages "${row.field}". Update AGED_FIELDS or the census covers nothing.`,
        );
      }
    }
  }
}

// ── W1-T3838: THE INVERSE DIRECTION — REAL => LISTED ────────────────────────────────────────────
//
// `assertFieldsStillAged` above proves LISTED => STILL REAL: pin a row against its own source and
// the census fails rather than quietly covering nothing. That guard runs in exactly one direction.
// Nothing proved REAL => LISTED, and incompleteness -- not staleness -- is what actually took `main`
// and three PRs down on 2026-09-20: `expiresAt` aged a proposal against `Date.now()` in
// src/lib/operator-agent.ts the whole time, AGED_FIELDS never named it, and the census measured 95
// fixture stamps that morning and reported none crossing -- true of the one field it read, useless
// about the one that fired.
//
// DISCOVER, DO NOT HAND-LIST (design (i)). `discoverClockAgedFields` scans source text for the two
// shapes a live threshold actually takes: `Date.parse(x.field) <op> now` on one line (the shape that
// detonated), and `const v = Date.parse(x.field)` followed, within a short window, by `v` and `now`
// (or `Date.now()`) meeting in the same expression -- the shape {@link deriveDisposition} and
// {@link absentAgeMinutes} already use for `lastActivityAt`. A bare variable (`Date.parse(raw)`, no
// property access) is not a FIELD and is not reported; a census that named every local would be the
// noise CLAUDE.md already warns a gate gets reverted over.

const CLOCK_TOKEN = /(?:\bnow\b|Date\.now\(\))/.source;
const CLOCK_WORD_RE = new RegExp(CLOCK_TOKEN);
const DIRECT_COMPARE_RE = new RegExp(
  `Date\\.parse\\(([\\w.?]+)\\)\\s*(?:<=|>=|<|>|===|!==)\\s*${CLOCK_TOKEN}` +
    `|${CLOCK_TOKEN}\\s*(?:<=|>=|<|>|===|!==)\\s*Date\\.parse\\(([\\w.?]+)\\)`,
);
const ASSIGN_RE = /(?:const|let)\s+(\w+)\s*=\s*Date\.parse\(([\w.?]+)\)/;
/** How many lines after an assignment to search for it meeting `now` -- wide enough to cover
 *  {@link deriveDisposition}'s `const parsed = Date.parse(pr.lastActivityAt);` two lines above its
 *  own use, narrow enough that an unrelated `now` later in a long function is not falsely joined. */
const CLOCK_WINDOW_LINES = 6;

/** A property access only, e.g. `pr.lastActivityAt` or `proposal?.expiresAt` -- never a bare local. */
function propertyField(expr) {
  if (!/^[\w$]+(?:\?\.|\.)[\w$]+(?:(?:\?\.|\.)[\w$]+)*$/.test(expr)) return undefined;
  return expr.split(/\?\.|\./).filter(Boolean).pop();
}

/**
 * Every `Date.parse(x.field)` in `files` that a nearby comparison ages against the clock, found
 * instead of hand-listed. PURE: files and reader are parameters, exactly like
 * {@link censusExpiringFixtures}. Each record also carries whether ITS OWN line (or the one above
 * it) waives the finding with {@link EXEMPT_MARKER} -- the identical convention a fixture's own
 * exemption already uses (design (iii): one convention covers both).
 */
export function discoverClockAgedFields({ files, readFile }) {
  const discovered = [];
  for (const file of files) {
    const lines = readFile(file).split("\n");
    for (const [index, line] of lines.entries()) {
      let expr;
      let clockLine = index;
      const direct = DIRECT_COMPARE_RE.exec(line);
      if (direct) {
        expr = direct[1] ?? direct[2];
      } else {
        const assigned = ASSIGN_RE.exec(line);
        if (assigned) {
          const [, varName, varExpr] = assigned;
          const windowEnd = Math.min(lines.length, index + 1 + CLOCK_WINDOW_LINES);
          for (let j = index + 1; j < windowEnd; j++) {
            if (CLOCK_WORD_RE.test(lines[j]) && new RegExp(`\\b${varName}\\b`).test(lines[j])) {
              expr = varExpr;
              clockLine = j;
              break;
            }
          }
        }
      }
      if (!expr) continue;
      const field = propertyField(expr);
      if (!field) continue; // a bare local, not a field -- see the header note above

      const above = (i) => (i > 0 ? lines[i - 1] : "");
      const waived =
        `${line}\n${above(index)}`.includes(EXEMPT_MARKER) ||
        `${lines[clockLine]}\n${above(clockLine)}`.includes(EXEMPT_MARKER);
      discovered.push({ field, source: file, line: index + 1, expr, waived });
    }
  }
  return discovered;
}

/**
 * THE INVERSE OF {@link assertFieldsStillAged}: that one proves LISTED => STILL REAL; this proves
 * REAL => LISTED. A field `src` ages against the clock that is neither a row in `agedFields` nor
 * waived on its own line is a census failure naming the field AND the source that ages it, so the
 * gate fails closed on an unknown field (design (ii)) instead of answering a confident, useless "OK".
 */
export function assertFieldListComplete({ files, readFile, agedFields = AGED_FIELDS }) {
  const discovered = discoverClockAgedFields({ files, readFile });
  const known = new Set(agedFields.map((row) => row.field));
  const missing = new Map();
  for (const d of discovered) {
    if (d.waived || known.has(d.field) || missing.has(d.field)) continue;
    missing.set(d.field, d);
  }
  if (missing.size > 0) {
    const lines = [...missing.values()].map(
      (m) => `  - "${m.field}" ages against the clock at ${m.source}:${m.line}, not in AGED_FIELDS and not waived`,
    );
    throw new Error(
      `expiring-fixture-census: INCOMPLETE TABLE — ${missing.size} clock-aged field(s) are not in AGED_FIELDS:\n` +
        `${lines.join("\n")}\n` +
        `  TO FIX: add a row to AGED_FIELDS in scripts/expiring-fixture-census.mjs, or, if the field genuinely\n` +
        `  needs no census row, waive it with a reason on the line: ${EXEMPT_MARKER} -- <why>.`,
    );
  }
  return discovered;
}

/**
 * MEASURED 2026-09-20 (W1-T3838), by running {@link discoverClockAgedFields} over every tracked
 * `src/**\/*.ts` file: 14 (field, source) findings -- 11 distinct field names, with `ts`,
 * `expires_at`, and `lastActivityAt` each discovered at two sources -- exist beyond
 * `lastActivityAt`, none of them written as a hardcoded ISO fixture literal this census's own
 * population ever measured (the sizing note this task shipped with: run the discovery, read what
 * it finds, and let that decide whether it lands refusing or advisory). Refusing on all fourteen
 * in the same change that adds the discovery would touch eleven different files, only one of them this incident's own
 * (src/lib/operator-agent.ts), with no bearing on this task's one declared concern --
 * scripts/expiring-fixture-census.mjs's AGED_FIELDS completeness, not a src-wide audit of every
 * clock comparison. So {@link main} treats
 * this ledger as ALREADY KNOWN,
 * the identical ratchet shape {@link RECORDED_POPULATION_BY_FILE} already uses: a field discovered
 * OUTSIDE this ledger is unreviewed and blocks; one recorded here is a known, accepted gap that stays
 * visible in the report without failing the build. Removing a row here re-arms that field as blocking
 * on the next scan unless it is also added to AGED_FIELDS or waived with {@link EXEMPT_MARKER}.
 */
export const KNOWN_UNCOVERED_CLOCK_FIELDS = Object.freeze([
  // W1-T4820: generated at rotation-lock acquisition; this is live coordination state, not a
  // hardcoded fixture timestamp for the census to age.
  { field: "startedAt", source: "src/lib/ledger.ts" },
  { field: "ts", source: "src/lib/console-shell-client.ts" },
  { field: "ts", source: "src/run-task.ts" },
  { field: "lastPollIso", source: "src/lib/daemon.ts" },
  { field: "lastFireIso", source: "src/lib/feedback-docket.ts" },
  { field: "expires_at", source: "src/lib/github-app.ts" },
  { field: "receivedAtIso", source: "src/lib/github-event-wake.ts" },
  { field: "lastCheckedIso", source: "src/lib/github-posture.ts" },
  { field: "expiresAt", source: "src/lib/operator-agent.ts" },
  { field: "createdAt", source: "src/lib/ops.ts" },
  { field: "postedAt", source: "src/lib/review.ts" },
  { field: "reviewInputLastAttemptAt", source: "src/lib/sweep.ts" },
]);

/**
 * Every fixture stamp in `files` that a threshold will age past, within `marginDays` of `now`.
 *
 * Pure: callers supply the file list, the reader and the clock, so the suite drives it over a
 * fixture tree with a pinned clock and no repo state.
 */
export function censusExpiringFixtures({ files, readFile, now, thresholdDays, marginDays = MARGIN_DAYS, readBaseFile }) {
  const reported = [];
  const exempt = [];
  const alreadyExpired = [];
  const populationByFile = {};
  let population = 0;

  for (const file of files) {
    const text = readFile(file);
    const lines = text.split("\n");
    const constants = fileClockConstants(text);
    const rows = AGED_FIELDS.filter((row) => rowAppliesTo(row, text));
    for (const [index, line] of lines.entries()) {
      for (const row of rows) {
        // The stamp as it is actually written in a fixture: `field: "2026-08-26T18:15:00Z"`, or
        // derived from a fixed anchor: `field: new Date(NOW - DAY).toISOString()`.
        const [stampText] = stampsOnLine(line, row, constants, index);
        if (stampText === undefined) continue;
        population += 1;
        populationByFile[file] = (populationByFile[file] ?? 0) + 1;

        const stamp = Date.parse(stampText);
        if (Number.isNaN(stamp)) continue;
        const expiresAt = stamp + (row.offsetDays === STALE_DAYS_OFFSET ? thresholdDays : row.offsetDays) * MS_PER_DAY;
        const daysLeft = (expiresAt - now) / MS_PER_DAY;

        const record = { file, line: index + 1, field: row.field, threshold: row.threshold, stamp: stampText, expiresAt, daysLeft };

        // The marker may sit on the line itself or on the comment line directly above it.
        const nearby = `${line}\n${index > 0 ? lines[index - 1] : ""}`;
        if (nearby.includes(EXEMPT_MARKER)) {
          exempt.push(record);
          continue;
        }
        // Already past: green today WITH it expired, so it cannot newly break anything. Counted and
        // reported as a total, never as a line item -- see the header note on the 83.
        if (daysLeft <= 0) {
          alreadyExpired.push(record);
          continue;
        }
        if (daysLeft <= marginDays) reported.push(record);
      }
    }
  }
  // W1-T3388: ATTRIBUTE each crossing to the diff or to the base it was inherited from. Without
  // this the gate cannot tell a bomb this branch PLANTED from one `origin/main` already carried, so
  // a single stamp on main reddens every open PR at once and each author pays the same diagnosis
  // (measured 2026-09-16: #5725, #5733, #5734, #5736, #5738 and #5739, all on one main-branch
  // stamp). It is the same base attribution scripts/test-tier-manifest.mjs already performs, for
  // the same reason: inherited debt is not charged to the branch that merely stands next to it.
  const inheritedKeys = new Set();
  if (readBaseFile) {
    for (const file of new Set(reported.map((r) => r.file))) {
      const baseText = readBaseFile(file);
      if (baseText === undefined) continue; // absent at base ⇒ every stamp in it is this diff's
      const baseConstants = fileClockConstants(baseText);
      for (const [index, line] of baseText.split("\n").entries()) {
        for (const row of AGED_FIELDS) {
          for (const stampText of stampsOnLine(line, row, baseConstants, index)) inheritedKeys.add(`${file}\u0000${row.field}\u0000${inheritanceStampKey(stampText)}`);
        }
      }
    }
  }
  for (const r of reported) {
    r.inherited = readBaseFile ? inheritedKeys.has(`${r.file}\u0000${r.field}\u0000${inheritanceStampKey(r.stamp)}`) : undefined;
  }
  return { population, populationByFile, reported, exempt, alreadyExpired };
}

/** Refuse any file whose measured fixture population fell below the recorded ledger. */
export function refusePopulationDrop(currentByFile, recordedByFile = RECORDED_POPULATION_BY_FILE) {
  const drops = [];
  for (const [file, recorded] of Object.entries(recordedByFile)) {
    const current = currentByFile[file] ?? 0;
    if (current < recorded) drops.push({ file, current, recorded, missing: recorded - current });
  }
  return drops.sort((a, b) => a.file.localeCompare(b.file));
}

/**
 * W1-T14578: prove every crossing inside the 24 h tier from ONE control run and ONE shifted run, each
 * reading every near-crossing file once, so the census's run time does not grow with its crossing
 * count (core #20566 was cancelled at light-gates' limit re-running suites one file at a time).
 * `runSuites(files, days)` maps each file to its measurement, or to `{ error }` when that file
 * reached no verdict of its own; a throw is no verdict for every file in the run.
 */
export function proveNearCrossings(reported, runSuites, controlShiftDays) {
  const byFile = new Map();
  for (const row of reported) {
    if (row.daysLeft > 0 && row.daysLeft * 24 < NEAR_CROSSING_HOURS) {
      const rows = byFile.get(row.file) ?? [];
      rows.push(row);
      byFile.set(row.file, rows);
    }
  }
  if (byFile.size === 0) return;
  // Inside 24 h every crossing has under a day left, so one shift past the latest passes them all.
  const shiftDays = Math.ceil(Math.max(...[...byFile.values()].flat().map((r) => r.daysLeft))) + 1;
  const run = (files, days) => {
    let results;
    try {
      results = runSuites(files, days);
    } catch (error) {
      return () => ({ error });
    }
    return (file) => results.get(file) ?? { error: new Error(`shifted suite ${file}: the run returned no verdict for it`) };
  };
  const verdicts = new Map();
  const control = run([...byFile.keys()], controlShiftDays);
  const shiftable = [];
  for (const file of byFile.keys()) {
    const measured = control(file);
    if ("error" in measured) verdicts.set(file, { verdict: "run_error", reason: String(measured.error) });
    else if (!measured.passed) {
      verdicts.set(file, { verdict: "control_failed", reason: `suite failed the +${controlShiftDays}d clock control (${measured.pass}/${measured.tests} pass)`, ...measured });
    } else shiftable.push(file);
  }
  if (shiftable.length > 0) {
    const shifted = run(shiftable, shiftDays);
    for (const file of shiftable) {
      const measured = shifted(file);
      verdicts.set(file, "error" in measured ? { verdict: "run_error", reason: String(measured.error) }
        : { verdict: measured.passed ? "shifted_passed" : "confirmed", shiftDays, ...measured });
    }
  }
  for (const [file, rows] of byFile) for (const row of rows) row.verification = verdicts.get(file);
}

/** A one-file `runSuite(file, days)` seam as the batched `runSuites(files, days)` {@link proveNearCrossings} takes. */
export function perFileRunSuites(runSuite) {
  return (files, days) => new Map(files.map((file) => {
    try {
      return [file, runSuite(file, days)];
    } catch (error) {
      return [file, { error }];
    }
  }));
}

/** Headline and exit share this decision: near crossings need verdicts; further crossings keep attribution. */
export function isBlocked({ reported, populationDrop = [] }) {
  const introduced = reported.filter((r) => r.verification
    ? r.verification.verdict !== "shifted_passed"
    : r.inherited !== true);
  return introduced.length > 0 || populationDrop.length > 0;
}

/** ISO day for a report line — the DATE IT GOES RED is the whole point of the output. */
export function expiryDay(expiresAt) {
  return new Date(expiresAt).toISOString().slice(0, 10);
}

export function formatReport({ population, reported, exempt, alreadyExpired = [], populationDrop = [] }, marginDays = MARGIN_DAYS) {
  const out = [];
  if (populationDrop.length > 0) {
    out.push(`expiring-fixture-census: BLOCKED -- ${populationDrop.length} file(s) dropped below the recorded fixture population:`);
    for (const drop of populationDrop) {
      out.push(`  - ${drop.file}: measured ${drop.current} stamp(s), recorded ${drop.recorded} (${drop.missing} missing)`);
    }
    out.push(`  TO FIX: if the fixture was genuinely deleted, lower RECORDED_POPULATION_BY_FILE in scripts/expiring-fixture-census.mjs in the same reviewed change.`);
    out.push(`  Otherwise, put the date literal back where the census can see it; helper indirection hides the fixture from this gate.`);
  }
  if (reported.length > 0) {
    if (out.length > 0) out.push("");
    const introduced = reported.filter((r) => r.inherited !== true);
    const inherited = reported.filter((r) => r.inherited === true);
    // W1-T3839: the headline states the same decision as the exit code.
    if (isBlocked({ reported, populationDrop })) {
      out.push(`expiring-fixture-census: BLOCKED -- ${reported.length} fixture(s) CROSS their threshold within ${marginDays} day(s):`);
    } else if (reported.every((r) => r.inherited === true && !r.verification)) {
      out.push(
        `expiring-fixture-census: CLEAR -- this run charges nothing; ${reported.length} inherited crossing(s) reported below, owned ` +
          `by the base and warned ahead of its red date on the push-to-main lane (${CENSUS_MAIN_BRANCH_RUN}):`,
      );
    } else {
      out.push(`expiring-fixture-census: CLEAR -- near crossings stayed green in their shifted re-runs; ${reported.length} crossing(s) reported below:`);
    }
    for (const r of [...reported].sort((a, b) => a.daysLeft - b.daysLeft)) {
      const owner = r.inherited === true ? "  [inherited from the base -- NOT this diff]" : "";
      out.push(`  - ${r.file}:${r.line}  ${r.field}="${r.stamp}" vs ${r.threshold}  --  goes red ${expiryDay(r.expiresAt)} (${r.daysLeft.toFixed(1)}d)${owner}`);
      const proof = r.verification;
      if (proof) {
        out.push(`    ${proof.verdict}${proof.reason ? ` -- ${proof.reason}` : ` -- ${proof.pass}/${proof.tests} pass with Date.now shifted +${proof.shiftDays}d`}`);
        if (proof.verdict === "shifted_passed") {
          out.push(`    ${EXEMPT_MARKER} -- suite remains green across the crossing; ${proof.pass}/${proof.tests} pass with Date.now shifted +${proof.shiftDays}d`);
        }
      }
    }
    if (introduced.some((r) => !r.verification || r.verification.verdict === "confirmed")) {
      out.push(`  TO FIX: stamp the fixture from the clock (see test/stale-ci-gate-wiring.test.ts), or, if it must`);
      out.push(`  stay fixed, age it past the threshold, re-run, and if nothing fails say so: ${EXEMPT_MARKER} -- <why>.`);
      out.push(`  Moving the constant forward only re-arms the same bomb on a later date.`);
    }
    if (inherited.length > 0) {
      const n = inherited.length;
      out.push(`  ${n} of these ${n === 1 ? "is" : "are"} ALREADY crossing on the base ref, so this diff did not plant ${n === 1 ? "it" : "them"}.`);
      out.push(`  Every open PR is seeing the same ${n === 1 ? "one" : n}, and each will pay this diagnosis separately until the`);
      out.push(`  base is repaired -- so fix it THERE, in one change, rather than defusing it per branch.`);
    }
  }
  if (populationDrop.length === 0 && reported.length === 0) {
    out.push(`expiring-fixture-census: OK -- ${population} fixture stamp(s) measured, none crossing within ${marginDays} day(s).`);
  }
  if (alreadyExpired.length > 0) {
    out.push(`  (${alreadyExpired.length} stamp(s) are already past their threshold and green as they stand -- state, not a transition.)`);
  }
  if (exempt.length > 0) {
    out.push(`  ${exempt.length} fixture(s) exempted by marker, each with its reason on the line:`);
    for (const e of exempt) out.push(`    - ${e.file}:${e.line}`);
  }
  return out.join("\n");
}

// SELF-DESCRIBING FAILURES (W1-T3578). A BLOCKED run used to leave only GitHub's bare exit-code
// annotation (`Process completed with exit code 1.`) -- the actionable report above only ever
// reached stdout, which an unproxied job-log read cannot see (the same #2828/#2895 shape
// scripts/{coverage-ratchet,diff-coverage}.mjs already fixed for their own gates). The fix rung's
// evidence reader (`failingTestFilesFromCiFailures` in src/lib/sweep.ts, W1-T3278) already
// recognizes a `test/...test.ts:<line>` path inside a check-run annotation; this gate simply never
// published one. `formatReport`'s output above already names every crossing fixture's path, line
// and remedy verbatim, so it is published AS-IS -- no second report-assembly function is invented.
//
// OPT-IN, AND DELIBERATELY NOT AN "in Actions" CHECK. test/expiring-fixture-census.test.ts spawns
// this very script over BLOCKING fixture trees with no env override, so an automatic-detection
// gate would publish those as real annotations. `RMD_CI_REPORT` is set per-STEP on the real
// "Expiring-fixture census" step in ci.yml (never job-wide -- see the comment there), matching the
// identical trap the two coverage gates already guard against.

/** Encode a report for a `::error::` workflow command. `%` FIRST or the escapes eat each other.
 *  Identical to scripts/{coverage-ratchet,diff-coverage}.mjs's encoder -- reused, not reinvented,
 *  so the three gates cannot drift into different escaping dialects for the same channel. */
export function encodeAnnotation(text) {
  return text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

/** One inherited crossing as a single line: file, line, threshold and the date it goes red. */
export function describeWarning(r) {
  return `${r.file}:${r.line} ${r.field}="${r.stamp}" vs ${r.threshold} -- goes red ${expiryDay(r.expiresAt)}, inherited from the push's parent (not charged; defuse it before then)`;
}

/** Write the report to the two channels a job can actually reach. No-op unless RMD_CI_REPORT is set.
 *  `warnings` (W1-T5826) are the main lane's inherited crossings: a `::warning` each, anchored to
 *  the fixture's file and line, plus one step-summary line each -- named ahead, never a red. */
export function emitCiReport(tool, report, { blocked, warnings = [], env = process.env, log = console.log, append = null } = {}) {
  if (!env.RMD_CI_REPORT) return false;
  if (blocked) log(`::error title=${tool}::${encodeAnnotation(report)}`);
  for (const w of warnings) log(`::warning file=${w.file},line=${w.line},title=${tool}::${encodeAnnotation(describeWarning(w))}`);
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    const write = append ?? appendFileSync;
    const warned = warnings.map((w) => `- :warning: ${describeWarning(w)}\n`).join("");
    write(summaryPath, `### ${tool}\n\n${warned}${warned ? "\n" : ""}\u0060\u0060\u0060\n${report}\n\u0060\u0060\u0060\n\n`);
  }
  return true;
}

/** `--base <ref>` from the CLI: the explicit base to attribute crossings against, else undefined. */
export function baseArg(argv) {
  const i = argv.indexOf("--base");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : undefined;
}

/** A reader for `<baseRef>:<path>`, or undefined when the ref does not resolve (a shallow clone, a
 *  fresh local repo, a root commit's absent parent) -- the gate then reads strict, as it always has. */
function baseFileReader(execFile, baseRef) {
  try {
    execFile("git", ["rev-parse", "--verify", `${baseRef}^{commit}`], { encoding: "utf8", stdio: "pipe" });
  } catch {
    return undefined;
  }
  return (path) => {
    try {
      return execFile("git", ["show", `${baseRef}:${path}`], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: "pipe" });
    } catch {
      return undefined; // absent at base ⇒ the file is this diff's own
    }
  };
}

let gateGardener;

/** W1-T9565: the gardener loads as ESM, lazily and once. tsx/cjs/api's require compiled it and its src graph
 *  as CommonJS, whose esbuild `import.meta` define put `SF:src/lib/<define:import.meta>` in every coverage
 *  shard that reached the near-crossing path, and coverage-merge-ratchet refused an unrelated PR (#11757).
 *  Under an active tsx resolver (the suites) a plain import shares the instance already loaded; the bare
 *  `node` CLI gets tsImport, whose namespace would otherwise reload the graph on every call. */
function loadGateGardener() {
  const url = new URL("../src/lib/gate-gardener.ts", import.meta.url).href;
  gateGardener ??= import.meta.resolve(url.replace(/\.ts$/, ".js")) === url ? import(url) : tsImport(url, import.meta.url);
  return gateGardener;
}

export async function main({
  execFile = execFileSync,
  readFile = (p) => readFileSync(p, "utf8"),
  now = () => Date.now(),
  log = (message) => console.log(message),
  assertAged = assertFieldsStillAged,
  // W1-T3838 — THE INVERSE DIRECTION, wired the same way `assertAged` is: a real closure by
  // default, fully overridable so a test that is not exercising completeness never has to mock a
  // fourth `git` seam. Ratcheted against `KNOWN_UNCOVERED_CLOCK_FIELDS` (see its own comment) so
  // this call refuses on a NEW clock-aged field, not on the tail already measured and accepted.
  assertComplete = () => {
    const srcFiles = [
      ...new Set(execFile("git", ["ls-files", "src/*.ts", "src/**/*.ts"], { encoding: "utf8" }).split("\n").filter(Boolean)),
    ];
    assertFieldListComplete({ files: srcFiles, readFile, agedFields: [...AGED_FIELDS, ...KNOWN_UNCOVERED_CLOCK_FIELDS] });
  },
  recordedPopulationByFile = RECORDED_POPULATION_BY_FILE,
  argv = [],
  baseRefOverride = baseArg(argv),
  env = process.env,
  append = null,
  runSuite,
  runSuites,
  repoRoot = process.cwd(),
} = {}) {
  assertAged();
  assertComplete();
  const files = execFile("git", ["ls-files", "test/*.test.ts"], { encoding: "utf8" }).split("\n").filter(Boolean);
  // The threshold comes from the policy the sweep actually loads, never a copy of the number here.
  const policy = JSON.parse(execFile("node", ["--import", "tsx", "-e", "import {loadDefaultPolicy} from './src/lib/policy.ts'; console.log(JSON.stringify(loadDefaultPolicy().values.sweep));"], { encoding: "utf8" }));
  // Default to origin/main rather than requiring a workflow change to pass it: CI checks out with
  // fetch-depth 0, so the ref is present. Unreadable leaves `readBaseFile` undefined: strict.
  // W1-T3655/W1-T5826: on the base's own run `origin/main` is the commit under test, so only an
  // EXPLICIT base -- ci.yml's `--base HEAD^`, the push's parent -- is read; without one, strict.
  const mainLane = Boolean(env[CENSUS_MAIN_BRANCH_RUN]);
  const baseRef = mainLane ? baseRefOverride : (baseRefOverride ?? "origin/main");
  const readBaseFile = baseRef ? baseFileReader(execFile, baseRef) : undefined;
  const result = censusExpiringFixtures({
    files,
    readFile,
    now: now(),
    thresholdDays: policy.staleDays,
    readBaseFile,
  });
  if (result.reported.some((r) => r.daysLeft > 0 && r.daysLeft * 24 < NEAR_CROSSING_HOURS)) {
    const shared = await loadGateGardener();
    const batched = runSuites ?? (runSuite ? perFileRunSuites(runSuite) : (files, days) => shared.runSuitesShifted(repoRoot, files, days));
    proveNearCrossings(result.reported, batched, shared.DEFUSE_CONTROL_SHIFT_DAYS);
  }
  const populationDrop = refusePopulationDrop(result.populationByFile, recordedPopulationByFile);
  const report = formatReport({ ...result, populationDrop });
  log(report);
  // W1-T7812: near verdicts decide the block; W1-T5826 warnings remain for further inherited crossings.
  const blocked = isBlocked({ reported: result.reported, populationDrop });
  const warnings = mainLane ? result.reported.filter((r) => r.inherited === true && !r.verification) : [];
  emitCiReport("expiring-fixture-census", report, { blocked, warnings, env, log, append });
  return blocked ? 1 : 0;
}

if (process.argv[1] && process.argv[1].endsWith("expiring-fixture-census.mjs")) process.exit(await main({ argv: process.argv.slice(2) }));
