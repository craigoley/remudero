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
import { appendFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { parseSync } from "@swc/core";
import { tsImport } from "tsx/esm/api";
import { createScanner, SyntaxKind as K } from "../node_modules/typescript/dist/ast/index.js";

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
    field: "snoozed_until",
    threshold: "escalation snooze wake time",
    source: "src/lib/now-view.ts",
    evidence: ["Date.parse(row.snoozed_until) > now"],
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
    legacyLedgerFragment: true,
  },
  {
    field: "ts",
    threshold: "sweep refusal-amendment window (REFUSAL_AMENDMENT_MAX_AGE_MS, 3 days)",
    source: "src/lib/refusal-amendment.ts",
    evidence: ["REFUSAL_AMENDMENT_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000", "Date.parse(row.ts)", "nowMs - at > maxAgeMs"],
    offsetDays: 3,
    consumers: ["draftRefusalAmendments", "noPrVerdictRowsFromLedger"],
    readsWithRealClock: readsRefusalWindowWithRealClock,
  },
];

function syntaxSome(node, predicate) {
  return node !== null && typeof node === "object" &&
    (predicate(node) || Object.values(node).some((child) => syntaxSome(child, predicate)));
}

function syntaxName(node) {
  if (node?.type === "Computed") return node.expression.type === "StringLiteral" ? node.expression.value : undefined;
  if (node?.type === "MemberExpression") return syntaxName(node.property);
  return node?.value;
}

function isOpaqueSweepOption(property) {
  return property.type === "SpreadElement" ||
    (property.key?.type === "Computed" && syntaxName(property.key) === undefined);
}

function sweepOptionName(property) {
  return syntaxName(property.key ?? property);
}

function lastSweepOption(deps, name) {
  return deps.properties.findLast((property) => isOpaqueSweepOption(property) || sweepOptionName(property) === name);
}

function isMissingOption(node) {
  return node?.type === "NullLiteral" || (node?.type === "Identifier" && node.value === "undefined");
}

function readsSystemClock(expression) {
  return syntaxSome(expression, (node) =>
    (node.type === "CallExpression" && node.callee.type === "MemberExpression" &&
      syntaxName(node.callee) === "now" && ["Date", "systemClock"].includes(node.callee.object.value)) ||
    (node.type === "NewExpression" && node.callee.value === "Date" && !node.arguments?.length),
  );
}

function sweepReadsRefusalWindow(deps) {
  if (deps.type !== "ObjectExpression") return true;
  const draft = lastSweepOption(deps, "draftRefusalAmendments");
  const surface = lastSweepOption(deps, "repairAdmissionSurface");
  const clock = lastSweepOption(deps, "now");
  if (!draft || isMissingOption(draft.value) || surface?.value?.value === "light") return false;
  return !clock || isOpaqueSweepOption(clock) || isMissingOption(clock.value);
}

const TRANSPARENT_EXPRESSIONS = new Set([
  "ParenthesisExpression", "TsAsExpression", "TsTypeAssertion", "TsSatisfiesExpression", "TsNonNullExpression",
  "TsConstAssertion",
]);

function bindingKey(identifier) {
  return `${identifier.ctxt}:${identifier.value}`;
}

function unwrapExpression(node) {
  while (node && TRANSPARENT_EXPRESSIONS.has(node.type)) node = node.expression;
  return node;
}

function resolveFixtureExpression(node, initializers) {
  const seen = new Set();
  while (node) {
    if (TRANSPARENT_EXPRESSIONS.has(node.type)) {
      node = node.expression;
      continue;
    }
    if (node.type !== "Identifier") break;
    const key = bindingKey(node);
    const initializer = initializers.get(key);
    if (!initializer || seen.has(key)) break;
    seen.add(key);
    node = initializer;
  }
  return node;
}

function readsRefusalWindowWithRealClock(text) {
  let tree;
  try {
    tree = parseSync(text, { syntax: "typescript" });
  } catch (error) {
    if (error.code !== "GenericFailure") throw error;
    return text.includes("draftRefusalAmendments") && text.includes("runSweep");
  }

  const initializers = new Map();
  const importedNames = new Map();
  let hasDraftOption = false;
  syntaxSome(tree, (node) => {
    if (node.type === "ObjectExpression" && node.properties.some((p) => sweepOptionName(p) === "draftRefusalAmendments")) {
      hasDraftOption = true;
    }
    if (node.type === "VariableDeclaration" && node.kind === "const") {
      for (const { id, init } of node.declarations) {
        if (id.type === "Identifier" && init) initializers.set(bindingKey(id), init);
      }
    }
    if (node.type === "ImportSpecifier" && node.imported) {
      importedNames.set(bindingKey(node.local), node.imported.value);
    }
    return false;
  });
  const resolve = (node) => resolveFixtureExpression(node, initializers);

  return syntaxSome(tree, (node) => {
    if (node.type !== "CallExpression") return false;
    const expression = resolve(node.callee);
    const imported = expression.type === "Identifier" ? importedNames.get(bindingKey(expression)) : undefined;
    const callee = imported ?? syntaxName(expression);
    // Drafting receives already-selected candidates. A direct caller ages ledger rows only if
    // it runs the verdict filter with the wall clock and the default three-day window.
    if (callee === "noPrVerdictRowsFromLedger") {
      const maxAge = resolve(node.arguments[2]?.expression);
      return (maxAge === undefined || maxAge.value === "undefined" ||
        maxAge.value === "REFUSAL_AMENDMENT_MAX_AGE_MS" || maxAge.value === 3 * MS_PER_DAY) &&
        readsSystemClock(resolve(node.arguments[1]?.expression));
    }
    if (callee !== "runSweep" || !hasDraftOption) return false;
    const deps = node.arguments[1];
    // Opaque deps may wire the effect. An object we can inspect has to wire it on this call,
    // enable the refusal pass, and use the real-time default.
    return Boolean(deps && (deps.spread || sweepReadsRefusalWindow(resolve(deps.expression))));
  });
}

/** True when `row` applies to a file with this text: an unscoped row applies everywhere, a row
 *  with `consumers` only where the file names one of its entry points and uses the real clock. */
export function rowAppliesTo(row, text) {
  return (!row.consumers || row.consumers.some((c) => text.includes(c))) && (row.readsWithRealClock?.(text) ?? true);
}

/** The one spelling of a date that the census counts: a literal stamp holds it, and a derived stamp is reckoned from such a string in
 *  its own file. Every pattern below is built from it, so a file that is skipped for holding none is one they could not match. */
const DATE_SOURCE = String.raw`\d{4}-\d{2}-\d{2}T`;
const WRITTEN_DATE = new RegExp(DATE_SOURCE);
const DATE_AT_START = new RegExp(`^${DATE_SOURCE}`);

/** False only for a text that can hold no stamp. An escape can spell a part of a date, so a text with one is read. */
function mayHoldStamp(text) {
  return WRITTEN_DATE.test(text) || /\\[xu\dT\r\n-]/.test(text);
}

/** A row's key, bare, quoted or JSON-escaped inside a string, after a left word boundary, then an
 *  ISO stamp in any quote: `field: "…"`, `"field":"…"`, `\"field\":\"…\"`. */
function stampRe(field) {
  return new RegExp(`(?:^|[^\\w$])\\\\?["'\u0060]?${field}\\\\?["'\u0060]?\\s*:\\s*\\\\?["'\u0060](${DATE_SOURCE}[^"'\u0060\\\\]*)`);
}

const MAX_ALIAS_HOPS = 8;

/** Index the parser's resolved identifier contexts, including block and parameter shadowing. */
function fileClockConstants(text) {
  let parsed;
  let legacy;
  return {
    resolve(offset, row) {
      if (parsed === undefined) parsed = parseClockBindings(text) ?? null;
      if (parsed) return propertyInstant(parsed.properties.get(offset + 1), parsed.bindings);
      if (!row.legacyLedgerFragment) return undefined;
      if (legacy === undefined) legacy = parseLedgerFragment(text) ?? null;
      if (!legacy) return undefined;
      const prefixBytes = offset < legacy.start ? 0 : legacy.prefixBytes;
      return propertyInstant(legacy.properties.get(offset + prefixBytes + 1), legacy.bindings);
    },
    resolveLedgerComment(line, offset) {
      const stamp = /^[\t ]*\/\/.*?\bts[\"'\x60]?\s*:\s*(new Date\([^()]+\)\.toISOString\(\))/.exec(line);
      if (!stamp) return undefined;
      // The dispatch census historically reads derived ts examples in comments. Parse the expression
      // in the comment's own lexical scope so a shadowing binding still prevents a fixed instant.
      const source = Buffer.from(text);
      const prefix = "void ({";
      const before = source.subarray(0, offset).toString();
      const after = source.subarray(offset + Buffer.byteLength(line)).toString();
      const parsedComment = parseClockBindings(`${before}${prefix}ts: ${stamp[1]}});${after}`);
      if (!parsedComment) return undefined;
      const key = offset + Buffer.byteLength(prefix) + 1;
      return propertyInstant(parsedComment.properties.get(key), parsedComment.bindings);
    },
  };
}

/** Recover the two forms of historical dispatch excerpts that predate the TypeScript parser. */
function parseLedgerFragment(text) {
  const fragment = /((?:^[\t ]*ts:[\t ]*new Date\([^\r\n]*\)\.toISOString\(\),?[\t ]*(?:\r?\n|$))+)\s*$/dm.exec(text);
  if (fragment) {
    const [start] = fragment.indices[1];
    const prefix = "({\n";
    const parsed = parseClockBindings(`${text.slice(0, start)}${prefix}${text.slice(start)}\n});`);
    return parsed && { ...parsed, start: Buffer.byteLength(text.slice(0, start)), prefixBytes: Buffer.byteLength(prefix) };
  }

  // A transcript can end with the continuation of a different block. Keep a complete prefix
  // only when that trailing fragment cannot add another binding to it.
  const lastBlock = text.lastIndexOf("\n}\n");
  const suffix = text.slice(lastBlock + 3);
  if (lastBlock === -1 || !/^[\t ]+\S/.test(suffix) || !/}\s*,\s*$/.test(suffix)
      || /\b(?:const|let|var|function|class|import)\b/.test(suffix)) return undefined;
  const parsed = parseClockBindings(text.slice(0, lastBlock + 3));
  return parsed && { ...parsed, start: Infinity, prefixBytes: 0 };
}

function parseClockBindings(text) {
  const bindings = new Map();
  const properties = new Map();
  let tree;
  // A truncated final declaration still shadows earlier reads. Its missing initializer has no instant.
  const source = /\b(?:const|let|var)\s+[$\w]+\s*=\s*$/.test(text) ? `${text}\nvoid 0` : text;
  try {
    tree = parseSync(source, { syntax: "typescript", target: "es2022", decorators: true });
  } catch (error) {
    if (error.code !== "GenericFailure") throw error;
    // Literal reads still work even when the source has no recoverable binding tree.
    return undefined;
  }
  syntaxSome(tree, (node) => {
    if (node.type === "KeyValueProperty") properties.set(node.key.span.start, node.value);
    if (node.type === "VariableDeclaration" && node.kind === "const") {
      for (const { id, init } of node.declarations) {
        if (id.type === "Identifier" && init) bindings.set(bindingKey(id), init);
      }
    }
    return false;
  });
  // A function above a file-level string constant still reads it when called, so position is no bar.
  for (const statement of tree.body) {
    const declaration = statement.type === "ExportDeclaration" ? statement.declaration : statement;
    if (declaration.type !== "VariableDeclaration" || declaration.kind !== "const") continue;
    for (const { init } of declaration.declarations) {
      if (unwrapExpression(init)?.type === "StringLiteral") init.fileLevelString = true;
    }
  }
  return { bindings, properties };
}

function isGlobalDate(node) {
  // SWC gives unresolved globals context 1 and local or imported bindings their own contexts.
  return node.type === "Identifier" && node.value === "Date" && node.ctxt === 1;
}

function methodReceiver(node, name) {
  if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression"
      || node.callee.property.type !== "Identifier" || node.callee.property.value !== name) return undefined;
  return node.callee.object;
}

function singleArgument(node) {
  const [arg] = node.arguments ?? [];
  return node.arguments?.length === 1 && !arg.spread ? arg.expression : undefined;
}

function fixedInstant(node, bindings, hops) {
  const receiver = methodReceiver(node, "parse");
  if (receiver && isGlobalDate(receiver)) {
    const arg = singleArgument(node);
    const stamp = evaluate(arg, bindings, hops + 1);
    return stamp?.type === "string" ? { ...stamp, type: "number" } : undefined;
  }
  const getTime = methodReceiver(node, "getTime");
  if (getTime && node.arguments.length === 0) {
    const stamp = evaluate(getTime, bindings, hops + 1);
    return stamp?.type === "date" ? { ...stamp, type: "number" } : undefined;
  }
  if (node.type === "NewExpression" && isGlobalDate(node.callee)) {
    const arg = singleArgument(node);
    const stamp = evaluate(arg, bindings, hops + 1);
    return stamp?.instant && Number.isFinite(new Date(stamp.value).getTime())
      ? { ...stamp, type: "date" } : undefined;
  }
  const stamp = node.type === "StringLiteral" ? node.value
    : node.type === "TemplateLiteral" && node.expressions.length === 0 ? node.quasis[0].cooked : undefined;
  if (!DATE_AT_START.test(stamp ?? "")) return undefined;
  const value = Date.parse(stamp);
  return Number.isFinite(value) ? { value, type: "string", instant: true } : undefined;
}

function evaluate(node, bindings, hops = 0) {
  if (!node || hops > MAX_ALIAS_HOPS) return undefined;
  if (node.type === "Identifier") {
    const init = bindings.get(bindingKey(node));
    const readable = init && (init.fileLevelString || init.span.end <= node.span.start);
    return readable ? evaluate(init, bindings, hops + 1) : undefined;
  }
  if (node.type === "NumericLiteral") return { value: node.value, type: "number", instant: false };
  if (TRANSPARENT_EXPRESSIONS.has(node.type)) return evaluate(node.expression, bindings, hops);
  if (node.type !== "BinaryExpression") return fixedInstant(node, bindings, hops);
  const left = evaluate(node.left, bindings, hops + 1);
  const right = evaluate(node.right, bindings, hops + 1);
  if (!left || right?.type !== "number" || right.instant) return undefined;
  if (node.operator === "-" && left.type !== "string") {
    return { value: left.value - right.value, type: "number", instant: left.instant };
  }
  if (left.type !== "number") return undefined;
  if (node.operator === "+") return { ...left, value: left.value + right.value };
  if (node.operator === "*" && !left.instant) return { ...left, value: left.value * right.value };
  return undefined;
}

function propertyInstant(value, bindings) {
  const node = unwrapExpression(value);
  if (!node) return undefined;
  if (node.type === "Identifier") return evaluate(node, bindings);
  if (node.type === "TemplateLiteral" && node.expressions.length === 1 && node.quasis.every(q => q.raw === "")) {
    const stamp = evaluate(node.expressions[0], bindings);
    return stamp?.type === "string" ? stamp : undefined;
  }
  const receiver = methodReceiver(node, "toISOString");
  if (!receiver || node.arguments.length !== 0) return undefined;
  if (receiver.type === "Identifier") {
    const stamp = evaluate(receiver, bindings);
    return stamp?.type === "date" ? stamp : undefined;
  }
  if (receiver.type !== "NewExpression" || !isGlobalDate(receiver.callee)) return undefined;
  const arg = singleArgument(receiver);
  if (!arg || !["Identifier", "BinaryExpression", "ParenthesisExpression"].includes(arg.type)) return undefined;
  return evaluate(arg, bindings);
}

function inheritanceStampKey(stampText) {
  const instant = Date.parse(stampText);
  return Number.isNaN(instant) ? stampText : String(instant);
}

/** A literal stamp or a supported expression based on a preceding clock binding. */
function stampOnLine(line, row, constants, offset, literalLine = line) {
  // Both patterns below hold the field's name as it is written, so a line without it can match neither.
  if (!line.includes(row.field)) return undefined;
  const literal = stampRe(row.field).exec(literalLine);
  if (literal) return { stampText: literal[1], named: false };
  // The regex bounds the parse work. Only a property at that exact source position can supply a named stamp.
  const candidate = new RegExp(String.raw`(?:^|[^\w$])(["']?${row.field}["']?)\s*:\s*(?:[A-Za-z_$]|\x60)`, "dg");
  for (const match of line.matchAll(candidate)) {
    const keyStart = offset + Buffer.byteLength(line.slice(0, match.indices[1][0]));
    const result = constants.resolve(keyStart, row)
      ?? (row.legacyLedgerFragment ? constants.resolveLedgerComment(line, offset) : undefined);
    if (!result?.instant) continue;
    const date = new Date(result.value);
    if (!Number.isNaN(date.getTime())) return { stampText: date.toISOString(), named: true };
  }
  return undefined;
}

const EXPRESSION_ENDS = new Set([
  K.Identifier, K.PrivateIdentifier, K.NumericLiteral, K.BigIntLiteral, K.StringLiteral, K.RegularExpressionLiteral,
  K.NoSubstitutionTemplateLiteral, K.TemplateTail, K.CloseParenToken, K.CloseBracketToken, K.CloseBraceToken,
  K.PlusPlusToken, K.MinusMinusToken, K.ThisKeyword, K.SuperKeyword, K.TrueKeyword, K.FalseKeyword, K.NullKeyword,
]);

/** Mask comments for literal matching, preserving strings, template text and source offsets. */
function literalFixtureText(text) {
  const parts = [];
  let kept = 0;
  const scanner = createScanner(false, undefined, text);
  const braces = [];
  let previous = K.Unknown;
  for (let kind = scanner.scan(); kind !== K.EndOfFile; kind = scanner.scan()) {
    if (kind === K.SingleLineCommentTrivia || kind === K.MultiLineCommentTrivia) {
      parts.push(text.slice(kept, scanner.getTokenStart()), scanner.getTokenText().replace(/[^\n\r]/g, " "));
      kept = scanner.getTokenEnd();
      continue;
    }
    if (kind === K.WhitespaceTrivia || kind === K.NewLineTrivia) continue;
    if ((kind === K.SlashToken || kind === K.SlashEqualsToken) && !EXPRESSION_ENDS.has(previous)) kind = scanner.reScanSlashToken();
    else if (kind === K.CloseBraceToken && braces.at(-1) === "template") {
      braces.pop();
      kind = scanner.reScanTemplateToken(false);
    } else if (kind === K.OpenBraceToken) braces.push("brace");
    else if (kind === K.CloseBraceToken) braces.pop();
    if (kind === K.TemplateHead || kind === K.TemplateMiddle) braces.push("template");
    if (scanner.getTokenEnd() <= scanner.getTokenStart()) scanner.resetTokenState(scanner.getTokenStart() + 1);
    previous = kind;
  }
  return parts.join("") + text.slice(kept);
}

function* fixtureLines(text, json = false) {
  if (json) {
    // Keep each JSON property visible even when several rows share one physical line.
    const names = [...new Set(AGED_FIELDS.map((row) => row.field))].join("|");
    for (const match of text.matchAll(new RegExp(`"(?:${names})"\\s*:\\s*"${DATE_SOURCE}[^"\\n]*"`, "g"))) {
      yield { index: text.slice(0, match.index).split("\n").length - 1, line: match[0], offset: Buffer.byteLength(text.slice(0, match.index)) };
    }
    return;
  }
  // Masking only turns text into spaces, so a line without a date holds no literal stamp, masked or not. Most files need no mask.
  let literalLines;
  let offset = 0;
  for (const [index, line] of text.split("\n").entries()) {
    const literalLine = WRITTEN_DATE.test(line) ? (literalLines ??= literalFixtureText(text).split("\n"))[index] : line;
    yield { index, line, literalLine, offset };
    offset += Buffer.byteLength(line) + 1;
  }
}

/** The population ratchet, reconciled across the full test tree with comment-only ISO stamps excluded.
 *
 * This is intentionally a per-file ledger, not a parser for helper indirection. If a literal moves
 * behind a helper, the scanner's measured count drops and this ledger names the file that left.
 * If a fixture is genuinely deleted, lower this one reviewed line for that file in the same change.
 */
export const RECORDED_POPULATION_BY_FILE = Object.freeze({
  "test/a-batched-pr-carries-its-merge-time.test.ts": 1,
  "test/a-build-head-missing-its-own-task-record-is-refreshed-not-escalated.test.ts": 1,
  "test/a-bundled-checks-remedy-follows-the-gate-that-refused.test.ts": 1,
  "test/a-cancelled-check-escalation-names-the-reason-it-was-raised.test.ts": 1,
  "test/a-capped-pr-advances-to-a-corrected-task-contract.test.ts": 1,
  "test/a-capped-pr-exhausts-repair-before-it-reaches-a-human.test.ts": 1,
  "test/a-capped-pr-with-repairable-proofs-is-repaired-not-escalated.test.ts": 1,
  "test/a-capped-repair-waits-for-an-available-progress-judge.test.ts": 1,
  "test/a-capped-verdict-stalls-a-pr-with-no-actor.test.ts": 2,
  "test/a-ceiling-is-rejudged-against-current-main-before-a-merge.test.ts": 2,
  "test/a-ci-gate-timed-out-on-a-never-started-check-gets-a-new-head.test.ts": 1,
  "test/a-ci-gate-timeout-names-a-required-check-that-never-registered.test.ts": 1,
  "test/a-cleared-refresh-is-pressed-before-the-pass-finishes.test.ts": 1,
  "test/a-cohort-prs-later-push-never-holds-the-refresh-admission.test.ts": 1,
  "test/a-commit-status-is-not-a-check-run.test.ts": 1,
  "test/a-conflict-escalation-whose-cause-has-cleared-does-not-hold-the-repair.test.ts": 1,
  "test/a-conflicted-pr-is-never-escalated-as-checkless.test.ts": 3,
  "test/a-declined-fix-claim-is-not-a-dispatched-fix.test.ts": 1,
  "test/a-deferred-requeue-survives-a-no-commit-rerun.test.ts": 1,
  "test/a-delivered-verdict-ends-the-supersedes-re-review-demand.test.ts": 1,
  "test/a-delivered-verdict-settles-a-pending-status-by-reposting-its-state.test.ts": 1,
  "test/a-dep-review-engine-fix-rearms-a-terminal-outcome.test.ts": 1,
  "test/a-dependabot-refusal-names-its-own-security-verdict.test.ts": 1,
  "test/a-deterministic-shard-timeout-is-not-re-queued.test.ts": 1,
  "test/a-dirty-pr-is-repaired-before-its-review-or-ci-red.test.ts": 1,
  "test/a-dismissed-escalation-records-why.test.ts": 1,
  "test/a-disposition-is-logged-on-change-not-on-every-poll.test.ts": 1,
  "test/a-finished-plan-merge-frees-the-next-light-pass.test.ts": 1,
  "test/a-fired-ci-learning-must-not-hold-queue-reconciliation.test.ts": 10,
  "test/a-fix-dispatch-whose-daemon-run-ended-is-settled.test.ts": 1,
  "test/a-fix-round-refused-for-changing-nothing-reruns-the-failed-checks.test.ts": 1,
  "test/a-fix-round-that-changes-nothing-reruns-the-failed-checks.test.ts": 1,
  "test/a-fix-round-with-a-codeql-red-carries-its-alerts.test.ts": 1,
  "test/a-fixed-main-re-runs-what-it-was-blocking.test.ts": 2,
  "test/a-flapping-stalled-stage-escalates-once-per-head.test.ts": 1,
  "test/a-freshness-restart-lets-a-running-review-finish.test.ts": 1,
  "test/a-garden-pass-spawns-only-when-its-inputs-changed.test.ts": 1,
  "test/a-github-actions-incident-pauses-the-lanes-that-spend-ci.test.ts": 1,
  "test/a-handed-off-head-judgment-is-cancelled-at-its-bound.test.ts": 1,
  "test/a-held-dependabot-pr-is-refreshed-by-dependabot.test.ts": 1,
  "test/a-held-fix-dispatch-never-claims-it-is-dispatching.test.ts": 1,
  "test/a-held-plan-pr-merges-when-its-checks-turn-green.test.ts": 1,
  "test/a-human-changes-requested-hold-is-escalated-not-waited-on.test.ts": 2,
  "test/a-job-requeue-refused-while-its-run-is-running-is-retried-not-dropped.test.ts": 1,
  "test/a-judged-fix-lane-names-its-round-and-verdict-not-a-strike.test.ts": 1,
  "test/a-light-pass-names-a-review-already-in-flight.test.ts": 1,
  "test/a-main-caused-red-refusal-amendment-is-retried-once-main-moves.test.ts": 1,
  "test/a-main-repair-pr-is-never-held-for-the-red-it-repairs.test.ts": 1,
  "test/a-merge-hold-records-who-really-set-it.test.ts": 1,
  "test/a-merge-queue-ejection-during-an-actions-incident-spends-no-re-arm.test.ts": 1,
  "test/a-metadata-only-body-red-gets-its-proof-repaired-not-a-question.test.ts": 1,
  "test/a-missing-trailer-is-repairable-from-the-branch.test.ts": 1,
  "test/a-new-codeql-alert-is-judged-and-never-holds-the-pr.test.ts": 1,
  "test/a-no-commit-fix-on-a-moved-main-refreshes-instead-of-replaying-the-old-merge.test.ts": 1,
  "test/a-passed-pr-merges-after-a-few-own-file-refreshes.test.ts": 1,
  "test/a-pending-garden-pr-is-due-only-when-it-could-have-moved.test.ts": 1,
  "test/a-plan-only-pr-red-only-on-a-ci-infrastructure-step-is-re-run.test.ts": 1,
  "test/a-plan-only-pr-requeues-its-cancelled-check.test.ts": 1,
  "test/a-plan-pr-red-only-from-main-takes-main-not-a-plan-repair.test.ts": 1,
  "test/a-posted-gate-check-stays-rerunnable.test.ts": 2,
  "test/a-pr-held-only-by-a-superseded-failed-run-gets-a-branch-refresh.test.ts": 2,
  "test/a-prerequisite-is-not-a-supersession.test.ts": 1,
  "test/a-proof-amendment-identity-row-is-not-a-fix-strike.test.ts": 1,
  "test/a-queued-branch-is-not-refreshed-for-staleness.test.ts": 1,
  "test/a-ready-plan-pr-merges-on-the-next-pass.test.ts": 1,
  "test/a-ready-pr-is-armed-and-its-review-admitted-on-the-next-light-pass.test.ts": 1,
  "test/a-real-conflict-always-names-its-files.test.ts": 1,
  "test/a-rebase-that-could-not-start-is-not-a-conflict.test.ts": 1,
  "test/a-recycle-pause-holds-dispatch-not-merges.test.ts": 1,
  "test/a-red-decided-below-mains-head-is-re-judged-at-the-head.test.ts": 1,
  "test/a-red-held-by-a-fleet-pause-does-not-trip-the-stage-backstop.test.ts": 1,
  "test/a-red-main-stands-down-every-fix-it-could-have-caused.test.ts": 1,
  "test/a-red-pr-with-nothing-left-to-merge-is-closed-as-superseded.test.ts": 1,
  "test/a-red-proof-discrimination-check-reaches-proof-amendment.test.ts": 1,
  "test/a-red-quality-gate-is-visible-to-the-sweep.test.ts": 1,
  "test/a-red-shared-across-prs-is-repaired-on-main-once.test.ts": 1,
  "test/a-redundant-refix-is-not-an-ambiguous-conflict.test.ts": 1,
  "test/a-refreshed-head-reuses-its-review-when-main-cannot-reach-the-pr.test.ts": 1,
  "test/a-refused-dependabot-path-becomes-a-fleet-build.test.ts": 1,
  "test/a-remedy-that-changed-nothing-is-dispatched-again.test.ts": 2,
  "test/a-repaired-body-is-a-new-review-input.test.ts": 1,
  "test/a-requeue-never-cancels-a-sibling-run.test.ts": 1,
  "test/a-resequence-close-needs-a-corroborated-unmet-dependency.test.ts": 1,
  "test/a-resequence-close-reads-fresh-merge-credit.test.ts": 1,
  "test/a-retro-that-cannot-publish-backs-off.test.ts": 4,
  "test/a-review-demand-cannot-re-admit-the-same-input-without-bound.test.ts": 1,
  "test/a-review-outranks-a-build-only-when-it-could-run.test.ts": 1,
  "test/a-reviewer-only-proof-failure-reaches-the-fix-worker.test.ts": 1,
  "test/a-security-alert-hold-dispatches-a-fix-round-for-its-alert.test.ts": 1,
  "test/a-security-policy-block-reaches-a-red-prs-fix-round.test.ts": 2,
  "test/a-stale-fleet-branch-is-rebased-before-it-is-escalated.test.ts": 1,
  "test/a-stale-proof-red-flags-the-plan-not-a-worker.test.ts": 1,
  "test/a-stalled-stage-re-escalation-appends-to-its-open-issue.test.ts": 1,
  "test/a-stuck-in-process-review-is-aborted-and-readmitted.test.ts": 1,
  "test/a-supersession-close-rechecks-the-winner.test.ts": 1,
  "test/a-sweep-pass-caps-its-stale-proof-supersession-closes.test.ts": 1,
  "test/a-sweep-updated-reviewed-head-still-reaches-review-reuse.test.ts": 1,
  "test/a-task-with-an-open-pull-request-never-gets-a-second-one.test.ts": 1,
  "test/a-verdict-is-reused-when-nothing-it-judged-changed.test.ts": 1,
  "test/action-time-pr-admission.test.ts": 1,
  "test/an-aggregator-red-is-attributed-to-its-failing-shard.test.ts": 1,
  "test/an-armed-dependabot-head-blocked-by-a-stale-event-is-recreated.test.ts": 1,
  "test/an-armed-pr-body-edited-after-its-arm-is-guarded-again.test.ts": 1,
  "test/an-empty-diff-is-superseded-whatever-its-blocker.test.ts": 1,
  "test/an-escalated-terminal-head-stands-down-before-redispatch.test.ts": 1,
  "test/an-inbox-retirement-is-audited-with-its-denominator.test.ts": 1,
  "test/an-open-pr-does-not-rot-while-it-waits.test.ts": 10,
  "test/an-operator-plan-pr-red-only-because-main-is-red-waits-for-main.test.ts": 1,
  "test/an-own-red-dependency-bump-becomes-a-fleet-build.test.ts": 1,
  "test/an-uncertain-risk-judgment-is-re-judged-with-the-diff.test.ts": 1,
  "test/an-update-branch-422-is-not-always-a-conflict.test.ts": 3,
  "test/analytics-route.test.ts": 1,
  "test/arm-failure-classification.test.ts": 1,
  "test/auto-merge-blocked-codeql-review-thread.test.ts": 3,
  "test/automerge-hold.test.ts": 1,
  "test/base-caused-release.test.ts": 4,
  "test/board-cap-covers-the-closed-history.test.ts": 1,
  "test/board-gateway-truncation.test.ts": 2,
  "test/board-github-off-loop.test.ts": 2,
  "test/board-pr-head-identity.test.ts": 1,
  "test/board-prewarm-does-not-block.test.ts": 3,
  "test/board-prewarm-refreshes-ahead.test.ts": 1,
  "test/board-prs-rest.test.ts": 5,
  "test/board-refresh-rollup.test.ts": 3,
  "test/board-snapshot-cache.test.ts": 2,
  "test/board-terminal-review-state.test.ts": 3,
  "test/board.test.ts": 4,
  "test/build-sweep-effects-takes-one-deps-object.test.ts": 1,
  "test/cancelled-check-arm-can-see-it.test.ts": 2,
  "test/cancelled-required-check-requeue.test.ts": 2,
  "test/ci-gate-reaggregate.test.ts": 1,
  "test/ci-log-unavailable-is-named.test.ts": 1,
  "test/ci-refresh-prevention.test.ts": 4,
  "test/ci/a-ci-log-that-cannot-be-fetched-is-retried-or-read-from-the-check-output.test.ts": 1,
  "test/ci/a-head-proven-clean-against-an-older-main-does-not-inherit-clean.test.ts": 3,
  "test/ci/a-truncated-compare-leaves-the-conflict-to-the-local-probe.test.ts": 1,
  "test/ci/coverage/code-health-opportunities.test.ts": 22,
  "test/ci/coverage/the-live-coverage-flip-requires-a-fresh-nightly-floor.test.ts": 4,
  "test/ci/gates/an-activity-stamp-held-in-a-named-constant-is-measured-by-the-census.test.ts": 1,
  "test/ci/gates/the-expiring-fixture-census-ages-a-refusal-verdict-row-against-the-sweeps-three-day-window.test.ts": 3,
  "test/close-and-escalate-external-prs.test.ts": 5,
  "test/console-api/board/a-status-regressed-to-pending-on-a-delivered-head-is-restored.test.ts": 2,
  "test/console-api/read-model/a-dead-writers-board-stage-files-are-removed.test.ts": 1,
  "test/console-api/read-model/board-snapshot-commits-write-off-the-loop.test.ts": 2,
  "test/console-api/read-model/daily-progress-projection.test.ts": 3,
  "test/console-api/views/code-health-projection.test.ts": 4,
  "test/console-api/views/daily-progress-contract.test.ts": 1,
  "test/console-api/views/daily-progress-worker.test.ts": 2,
  "test/console-review-three-state.test.ts": 1,
  "test/cost-anomaly.test.ts": 1,
  "test/cost-governor.test.ts": 1,
  "test/daemon-freshness.test.ts": 1,
  "test/daemon-gateway-injection.test.ts": 2,
  "test/daemon.test.ts": 2,
  "test/daemon/a-head-whose-hold-was-still-being-read-asks-the-recycle-wait.test.ts": 1,
  "test/daemon/a-proceeding-risk-judgment-wakes-the-sweep-to-arm-its-pr.test.ts": 1,
  "test/daemon/a-retired-daemon-starts-no-new-sweep-after-its-drain-release.test.ts": 4,
  "test/daemon/review-admission-is-ordered-by-measured-cost-and-value-in-shadow.test.ts": 2,
  "test/dedup-stand-downs-name-themselves.test.ts": 5,
  "test/dep-review.test.ts": 1,
  "test/deploy/every-product-files-its-alerts-in-the-private-repository.test.ts": 1,
  "test/dispatch/a-queued-machine-task-is-retired-when-its-symptom-has-stopped.test.ts": 2,
  "test/dispatch/a-tick-read-names-where-its-read-time-goes.test.ts": 1,
  "test/dispatch/lane-less-background-runs-yield-to-a-container-recycle-pause.test.ts": 1,
  "test/dispatch/review-and-build-lanes-share-one-memory-reading.test.ts": 1,
  "test/draft-pr-merge-hold.test.ts": 1,
  "test/draft-pull-request-ready.test.ts": 1,
  "test/entanglement-split-sweep-reachability.test.ts": 2,
  "test/every-production-fix-entrypoint-asks-the-progress-judge.test.ts": 1,
  "test/expiring-fixture-census.test.ts": 1,
  "test/failed-arm-fresh-evidence.test.ts": 1,
  "test/failed-ci-infrastructure-requeue.test.ts": 1,
  "test/feedback-origin-admission.test.ts": 5,
  "test/filing-forward-reference.test.ts": 2,
  "test/fix-lane/a-fix-child-refused-for-memory-is-retried-when-memory-frees.test.ts": 1,
  "test/fix-lane/a-held-fix-dispatch-lifts-when-its-recorded-cause-clears.test.ts": 1,
  "test/fix-lane/a-new-path-scope-refusal-becomes-a-plan-amendment.test.ts": 1,
  "test/fix-lane/a-red-that-is-red-at-its-blamed-merges-parent-opens-no-revert.test.ts": 4,
  "test/fix-lane/fix-rounds-with-no-progress-on-one-criterion-get-a-different-remedy.test.ts": 1,
  "test/fix-lane/manual-fix-collects-independent-red-evidence.test.ts": 1,
  "test/fix-lane/the-main-repair-history-read-opens-each-archive-once.test.ts": 1,
  "test/fix-mode-gate-failures.test.ts": 1,
  "test/fix-rung-no-progress-stop.test.ts": 1,
  "test/fixtures/rest-pulls-list/pulls-state-closed.json": 6,
  "test/flow-awaiting-review-own-diff-unchanged-since-head-sha-but-the-merge-base-moved.test.ts": 1,
  "test/follow-up-policy-stale.test.ts": 2,
  "test/follow-up-policy-stops.test.ts": 1,
  "test/full-sweep-fix-head-of-line.test.ts": 1,
  "test/gardeners/a-right-censored-open-queue-flow-report-recommends-producer-slowdown-in-shadow.test.ts": 2,
  "test/gardeners/a-trailerless-pr-the-architect-grills-reaches-the-held-escalation-ladder.test.ts": 1,
  "test/gardeners/an-agents-signed-comment-does-not-hold-an-issue-open.test.ts": 1,
  "test/gardeners/an-efficiency-gardener-files-a-waste-source-once-when-it-stays-above-its-own-history.test.ts": 3,
  "test/gardeners/scout-board-snapshot-observation-refused.test.ts": 1,
  "test/gardeners/scout-read-plane-open-failed.test.ts": 1,
  "test/gardeners/with-no-operator-list-an-admin-is-the-operator-and-fleet-text-is-not.test.ts": 1,
  "test/gh-call-timeout.test.ts": 1,
  "test/github-event-wake-enforcement-contract.test.ts": 6,
  "test/github/a-configuration-not-found-wait-whose-fresh-read-cleared-re-runs-the-producer.test.ts": 1,
  "test/github/a-kept-verdict-merges-its-pr-at-once.test.ts": 1,
  "test/github/a-pull-request-the-risk-judge-stopped-gets-one-fix-round.test.ts": 1,
  "test/github/a-security-api-unavailable-head-waits-and-re-runs-the-producer.test.ts": 1,
  "test/github/an-arm-never-carries-to-an-unreviewed-head.test.ts": 1,
  "test/github/an-unarmed-plan-pr-held-by-changes-requested-is-escalated.test.ts": 2,
  "test/github/every-ready-pr-has-its-distance-read-each-light-pass.test.ts": 1,
  "test/github/two-stale-gates-of-one-head-are-both-re-run.test.ts": 1,
  "test/green-pr-awaiting-merge.test.ts": 1,
  "test/handfiled-arm-handoff.test.ts": 1,
  "test/human-gate-feedback.test.ts": 13,
  "test/human-handoff-ownership.test.ts": 1,
  "test/inbox/a-fleet-escalation-files-into-the-private-ops-repo.test.ts": 4,
  "test/inbox/escalation-conversation-index.test.ts": 1,
  "test/inbox/escalation-conversation-serving.test.ts": 1,
  "test/inbox/escalation-conversation.test.ts": 1,
  "test/inbox/escalation-correspondence-serving.test.ts": 1,
  "test/inbox/escalation-correspondence.test.ts": 2,
  "test/infra/a-main-red-fixed-on-a-later-green-main-is-resolved.test.ts": 1,
  "test/infra/the-plan-reconcile-reads-credited-merges-by-sha.test.ts": 1,
  "test/learning/a-retro-keeps-its-finished-draft-through-a-restart.test.ts": 1,
  "test/learning/a-retro-that-keeps-failing-to-publish-raises-one-finding.test.ts": 3,
  "test/learning/retro-backoff-same-unit-count.test.ts": 4,
  "test/ledger/a-merged-pr-is-never-admitted-to-review.test.ts": 1,
  "test/ledger/an-old-head-handoff-cannot-own-a-new-head-fix-seed.test.ts": 1,
  "test/ledger/light-pass-merge-budget-uses-measured-interval.test.ts": 1,
  "test/ledger/the-arm-history-keeps-only-what-its-decision-reads.test.ts": 1,
  "test/ledger/the-security-producer-lock-never-makes-history-unreadable.test.ts": 1,
  "test/light-pass-requeue-admission.test.ts": 1,
  "test/light-pass-tick-is-not-bounded-by-ci.test.ts": 2,
  "test/live-write-guard-command-sites.test.ts": 1,
  "test/main-health-walks-back-to-the-newest-genuine-evidence.test.ts": 1,
  "test/now-view-parses-the-board-snapshot-once.test.ts": 2,
  "test/now-view-rederives-only-dirtied-tasks.test.ts": 1,
  "test/now-view.test.ts": 2,
  "test/open-pr-views-read-github-and-git-off-the-loop.test.ts": 1,
  "test/open-prs-rest.test.ts": 8,
  "test/openpr-taskid-resolver.test.ts": 1,
  "test/operator-agent.test.ts": 1,
  "test/operator-verdict-steering.test.ts": 1,
  "test/plan-filing-admission-bound.test.ts": 5,
  "test/plan-reconcile-names-the-shards-its-scan-window-cannot-judge.test.ts": 1,
  "test/plan-resequence-pr-invalidation-wiring.test.ts": 1,
  "test/plan-resequence-pr-invalidation.test.ts": 2,
  "test/plan/a-daemon-judges-pull-requests-by-the-plan-it-holds.test.ts": 1,
  "test/post-review-refusal-rearm.test.ts": 1,
  "test/protection-read-failure-is-named.test.ts": 1,
  "test/push-ci-on-main.test.ts": 1,
  "test/queue-governor.test.ts": 1,
  "test/red-quality-gate-producer.test.ts": 1,
  "test/report-commands-case-file.test.ts": 1,
  "test/report-commands.test.ts": 2,
  "test/requeue-count-reads-the-surface.test.ts": 1,
  "test/retired-task-open-pr-disposition.test.ts": 2,
  "test/review-admission-key-is-not-self-defeating.test.ts": 14,
  "test/review-body-edit-reoffer.test.ts": 9,
  "test/review-claim-timing.test.ts": 1,
  "test/review-command-closed-pr-preflight.test.ts": 1,
  "test/review-engine-revision-rearm.test.ts": 1,
  "test/review-lane-budget.test.ts": 1,
  "test/review-orphan-wiring.test.ts": 5,
  "test/review-rest-transport.test.ts": 1,
  "test/review-reuse-discrimination-outcome.test.ts": 3,
  "test/review-status-pending.test.ts": 1,
  "test/review/a-capped-code-review-does-not-post-success.test.ts": 1,
  "test/review/a-code-pass-needs-a-semantic-judgement-that-ran.test.ts": 1,
  "test/review/a-dependabot-arm-withheld-by-an-unreadable-read-is-retried-at-the-same-head.test.ts": 1,
  "test/review/a-held-dependabot-pr-whose-failing-test-file-main-changed-is-refreshed-once.test.ts": 1,
  "test/review/a-landing-review-reads-only-archives-since-its-pr-opened.test.ts": 1,
  "test/review/a-live-review-is-paired-with-a-shadow-review-on-the-other-provider.test.ts": 2,
  "test/review/a-material-reviewer-code-advance-queues-one-fresh-review.test.ts": 1,
  "test/review/a-parked-plan-filing-whose-only-failure-is-a-no-summary-lint-gets-its-lint-retried.test.ts": 1,
  "test/review/a-pending-claim-post-does-not-dedup-a-review-whose-reviewer-failed-to-start.test.ts": 3,
  "test/review/a-pull-request-keeps-the-reviewer-provider-that-judged-its-earlier-heads.test.ts": 1,
  "test/review/a-review-never-waits-for-memory-that-nothing-will-free.test.ts": 1,
  "test/review/a-review-run-renews-its-github-credential-before-it-posts.test.ts": 1,
  "test/review/a-review-that-fails-to-start-is-retried-and-does-not-stay-pending.test.ts": 1,
  "test/review/a-review-that-withholds-its-verdict-again-is-re-run-on-a-different-evaluator.test.ts": 1,
  "test/review/a-review-with-a-lane-keeps-its-place-until-it-starts.test.ts": 1,
  "test/review/reviewer-health-judges-fail-rates-per-evaluator-model.test.ts": 7,
  "test/review/the-daemon-admits-no-new-child-while-its-own-cgroup-throttles-at-memory-high.test.ts": 1,
  "test/review/the-review-replay-refresh-opens-a-pr-only-when-the-recorded-rows-change.test.ts": 1,
  "test/review/the-risk-judge-is-shown-link-and-dependency-facts.test.ts": 1,
  "test/reviews-and-detached-actions-run-as-run-children.test.ts": 1,
  "test/routing/the-case-file-build-links-prs-from-one-listing.test.ts": 2,
  "test/routing/the-daily-case-file-snapshot-covers-every-task-with-a-call.test.ts": 1,
  "test/run-task.test.ts": 4,
  "test/scout-sweep-repeat-escalated.test.ts": 1,
  "test/serve-keeps-github-facts-warm.test.ts": 1,
  "test/sre/an-escalation-assigns-the-configured-operator-never-the-org.test.ts": 1,
  "test/stacked-child-fix-hold.test.ts": 1,
  "test/stale-base-release-before-exhaustion.test.ts": 3,
  "test/stale-gate-discriminator-wiring.test.ts": 1,
  "test/status-answers-within-budget-under-a-hung-gh.test.ts": 1,
  "test/status-json-deadline.test.ts": 1,
  "test/status.test.ts": 1,
  "test/strike-cap-cumulative.test.ts": 1,
  "test/sweep-absent-repush.test.ts": 1,
  "test/sweep-arm-parity.test.ts": 1,
  "test/sweep-blocked-routing.test.ts": 2,
  "test/sweep-conflicted-disposition.test.ts": 2,
  "test/sweep-escalations-carry-the-task-contract.test.ts": 1,
  "test/sweep-review-admission.test.ts": 9,
  "test/sweep-stale-body.test.ts": 1,
  "test/sweep.test.ts": 11,
  "test/sweep/a-cancelled-coverage-ledger-is-re-run-before-coverage-is-judged.test.ts": 1,
  "test/sweep/a-carried-over-review-is-not-held-behind-the-review-slots.test.ts": 1,
  "test/sweep/a-cheap-review-never-waits-behind-the-cpu-review-bound.test.ts": 1,
  "test/sweep/a-corrected-record-refresh-that-found-nothing-to-merge-is-tried-again-once-main-moves.test.ts": 1,
  "test/sweep/a-corrected-record-refresh-waits-until-main-can-show-the-correction.test.ts": 1,
  "test/sweep/a-design-hold-splits-or-rebuilds-what-it-covers.test.ts": 1,
  "test/sweep/a-failed-check-run-that-a-later-run-superseded-is-not-read-as-red.test.ts": 1,
  "test/sweep/a-fix-child-is-admitted-on-the-first-red.test.ts": 1,
  "test/sweep/a-fix-child-keeps-its-merge-conflict-evidence-across-head-moves.test.ts": 1,
  "test/sweep/a-fix-round-re-reads-live-ci-at-act-time.test.ts": 1,
  "test/sweep/a-fix-rungs-conflict-read-hands-the-pr-to-the-conflict-round.test.ts": 1,
  "test/sweep/a-full-pass-never-waits-for-a-review-it-started-to-finish.test.ts": 1,
  "test/sweep/a-head-main-must-refresh-is-updated-when-it-turns-review-eligible.test.ts": 1,
  "test/sweep/a-late-codeql-result-re-runs-the-security-producer-once.test.ts": 1,
  "test/sweep/a-light-pass-admits-reviews-without-waiting-for-slow-diff-reads.test.ts": 1,
  "test/sweep/a-live-review-holds-the-distance-refresh.test.ts": 1,
  "test/sweep/a-parked-close-never-acts-on-a-head-the-sweep-already-moved.test.ts": 1,
  "test/sweep/a-parked-pr-remedy-that-changes-nothing-is-not-taken-again-at-the-same-head.test.ts": 1,
  "test/sweep/a-parked-pr-whose-verdict-was-delivered-is-not-handed-back-to-review.test.ts": 1,
  "test/sweep/a-passed-head-refreshed-from-main-keeps-its-review-queue-place.test.ts": 1,
  "test/sweep/a-passed-review-carries-over-a-clean-merge-of-main.test.ts": 2,
  "test/sweep/a-pending-plan-filing-review-is-not-charged-a-full-review.test.ts": 1,
  "test/sweep/a-per-pr-fix-hold-stops-fix-dispatch.test.ts": 1,
  "test/sweep/a-plan-lane-bound-row-names-its-reclassified-in-process-reviews.test.ts": 1,
  "test/sweep/a-plan-only-red-names-its-violation-and-a-light-pass-spends-no-repair.test.ts": 1,
  "test/sweep/a-posted-gate-that-reads-cancelled-is-folded-into-its-producers-one-retry.test.ts": 1,
  "test/sweep/a-pr-closed-for-an-unmerged-dependency-is-reopened-when-the-dependency-merges.test.ts": 3,
  "test/sweep/a-pr-whose-only-red-main-fixed-takes-main-before-a-rebuild.test.ts": 1,
  "test/sweep/a-proof-inconclusive-twice-at-one-input-holds-instead-of-re-running.test.ts": 1,
  "test/sweep/a-pull-request-next-in-line-takes-main-in-before-its-review.test.ts": 1,
  "test/sweep/a-pull-request-that-needs-operator-input-is-never-parked.test.ts": 2,
  "test/sweep/a-recovered-flake-does-not-explain-a-later-shard-hang.test.ts": 1,
  "test/sweep/a-red-plan-filing-waits-for-its-author-before-a-person-is-asked.test.ts": 1,
  "test/sweep/a-refreshed-head-whose-ci-is-running-has-started.test.ts": 1,
  "test/sweep/a-refused-review-post-on-a-github-success-escalates-once-instead-of-re-arming.test.ts": 1,
  "test/sweep/a-resequence-close-holds-a-pr-whose-dependency-has-an-open-pr.test.ts": 1,
  "test/sweep/a-review-scope-refusal-the-ops-record-already-declares-brings-main-into-its-pull-request.test.ts": 1,
  "test/sweep/a-review-the-ledger-holds-counts-when-the-pr-list-is-older.test.ts": 1,
  "test/sweep/a-review-width-earns-the-host-budget.test.ts": 1,
  "test/sweep/a-security-policy-status-left-pending-after-codeql-completed-re-runs-the-producer.test.ts": 3,
  "test/sweep/a-split-or-rebuild-refused-on-the-same-input-is-not-tried-again.test.ts": 1,
  "test/sweep/a-stood-down-repair-is-not-re-dispatched-on-the-same-head.test.ts": 1,
  "test/sweep/a-sweep-skips-check-reads-for-a-head-no-webhook-named.test.ts": 1,
  "test/sweep/an-empty-main-repair-pr-is-closed-as-superseded.test.ts": 1,
  "test/sweep/an-exhausted-plan-round-is-closed-and-rebuilt.test.ts": 1,
  "test/sweep/an-exhausted-stall-whose-parked-remedy-is-fix-on-pr-asks-a-person-once.test.ts": 1,
  "test/sweep/an-operator-ask-counts-the-parked-pr-remedies-already-tried.test.ts": 1,
  "test/sweep/an-unreadable-verdict-history-never-arms.test.ts": 1,
  "test/sweep/cancelled-coverage-shards-re-run-before-any-fix-round.test.ts": 1,
  "test/sweep/check-ci-log-security-merge-policy-security-merge-policy-failed-at-this.test.ts": 1,
  "test/sweep/commit-status-description-is-named-in-the-no-job-id-escalation.test.ts": 1,
  "test/sweep/finished-workflow-runs-with-no-unfinished-job-are-not-read.test.ts": 1,
  "test/sweep/flow-awaiting-review-parked-pr-remedy-fix-on-pr-task-nothing-is-unmet-and-nothing-is-.test.ts": 1,
  "test/sweep/flow-other-not-positively-mergeable.test.ts": 1,
  "test/sweep/flow-plan-proof-unrunnable-parked-pr-remedy-fix-on-pr-w1-t12709-a-plan-scoped-round-a.test.ts": 1,
  "test/sweep/flow-review-failed-empty-diff-supersession.test.ts": 1,
  "test/sweep/flow-review-failed-parked-pr-remedy-fix-on-pr-task-the-criteria-that-need-operator-in.test.ts": 1,
  "test/sweep/one-stalled-pr-keeps-one-needs-human-question.test.ts": 1,
  "test/sweep/one-stalled-pr-keeps-one-stall-question-across-heads-and-blockers.test.ts": 2,
  "test/sweep/sweep-summary-counts-the-heads-in-view.test.ts": 1,
  "test/sweep/the-early-review-batch-splits-in-eligibility-order.test.ts": 1,
  "test/sweep/the-queue-governor-counts-an-operator-hand-build-as-foreign.test.ts": 1,
  "test/sweep/the-reconciler-closes-an-escalation-whose-condition-cleared.test.ts": 1,
  "test/sweep/the-sweep-does-not-update-a-branch-a-live-fix-round-holds.test.ts": 1,
  "test/terminal-run-pinned-job-requeue.test.ts": 1,
  "test/terminal-run-pins-a-job-non-terminal.test.ts": 1,
  "test/the-beat-publishes-each-daemons-memory-high.test.ts": 2,
  "test/the-ci-fix-arm-acts-on-its-fresh-rollup-not-the-pass-snapshot.test.ts": 1,
  "test/the-ci-gate-timeout-names-the-checks-that-never-started.test.ts": 1,
  "test/the-code-time-to-merge-flow-stage-recovers.test.ts": 1,
  "test/the-codeql-blocker-repair-records-a-detached-dispatch-that-fails.test.ts": 1,
  "test/the-conflict-rung-cannot-admit-a-regenerable-artifact.test.ts": 1,
  "test/the-daemon-loop-lag-stays-bounded-through-a-cadence-phase.test.ts": 1,
  "test/the-defuse-lane-sees-a-wire-name-stamp.test.ts": 10,
  "test/the-fix-progress-judge-sees-the-red-it-rules-on.test.ts": 2,
  "test/the-fix-rung-strike-cap-does-not-bind.test.ts": 1,
  "test/the-flow-gardener-files-a-stage-that-slows-down.test.ts": 2,
  "test/the-full-pass-admits-reviews-under-the-same-width-the-light-pass-respects.test.ts": 1,
  "test/the-handed-off-head-risk-judge-never-holds-the-full-sweep.test.ts": 1,
  "test/the-inbox-slow-lane-is-not-a-second-github-fetcher.test.ts": 1,
  "test/the-light-pass-admits-the-cheap-review-modes.test.ts": 2,
  "test/the-now-view-snapshot-indexes-the-ledger-once-per-generation.test.ts": 2,
  "test/the-plan-queue-tends-itself.test.ts": 1,
  "test/the-pr-diff-reads-run-off-the-daemon-loop.test.ts": 1,
  "test/the-ratchet-repair-flag-is-reachable-from-policy.test.ts": 1,
  "test/the-read-plane-worker-starts-from-a-narrow-entry.test.ts": 1,
  "test/the-retro-shipped-since-read-runs-off-the-loop.test.ts": 1,
  "test/the-risk-judge-reads-the-shard-it-judges.test.ts": 1,
  "test/the-strike-ladder-reads-a-heads-merge-base-once.test.ts": 1,
  "test/the-sweep-never-sends-a-fix-worker-at-a-red-it-cannot-fix.test.ts": 1,
  "test/the-sweep-repairs-a-machine-plan-prs-mechanical-reds.test.ts": 1,
  "test/the-sweep-runs-the-risk-judge-on-a-handed-off-head.test.ts": 1,
  "test/the-sweeps-own-plan-prs-run-the-filer-preflight.test.ts": 3,
  "test/the-sweeps-plan-pr-preflight-runs-off-the-daemon-loop.test.ts": 1,
  "test/two-readers-cannot-disagree-about-one-sha.test.ts": 1,
  "test/unfiled-prs-do-not-supersede-each-other.test.ts": 1,
  "test/update-branch-stale-gate.test.ts": 5,
  "test/worker/sandbox/a-review-inside-the-daemon-is-charged-only-what-it-has-not-used-yet.test.ts": 1,
  "test/worker/spawn/a-review-re-admitted-after-an-unable-reviewer-avoids-that-provider.test.ts": 1,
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
export function censusExpiringFixtures({ files, sourceFiles = files, readFile, now, thresholdDays, marginDays = MARGIN_DAYS, readBaseFile }) {
  const reported = [];
  const exempt = [];
  const unread = [];
  const alreadyExpired = [];
  const populationByFile = {};
  let population = 0;
  const jsonRowsByFile = new Map();
  const testTexts = new Map(files.filter(file => file.endsWith(".test.ts")).map(file => [file, readFile(file)]));

  // Reader-only sources do not add their own stamps to the measured population.
  const jsonReaders = files.some(file => file.startsWith("test/fixtures/") && file.endsWith(".json"))
    ? [...new Set([...testTexts.keys(), ...sourceFiles])]
      .filter(file => /^(?:test|scripts|src|contracts)\/.*\.(?:tsx?|mjs|c?js)$/.test(file))
      .map(file => [file, testTexts.get(file) ?? readFile(file)])
      .filter(([, source]) => source?.includes(".json"))
    : [];

  for (const file of new Set(files)) {
    const text = testTexts.get(file) ?? readFile(file);
    if (!mayHoldStamp(text)) continue;
    const json = file.startsWith("test/fixtures/") && file.endsWith(".json");
    const readers = json ? jsonReaders.filter(([, source]) =>
      source.includes(file) || source.includes(posix.basename(file))) : [];
    const jsonExempt = json && readers.length > 0 && readers.every(([, source]) => source.includes(EXEMPT_MARKER));
    const readerSuites = jsonExempt ? readers.map(([suite]) => suite) : undefined;
    const lines = text.split("\n");
    const constants = fileClockConstants(text);
    // A JSON fixture is measured against the same rows as a .ts one; a row scoped by `consumers`
    // applies when a suite that loads the fixture names one of them. The 14-day row needs no such suite.
    const rows = AGED_FIELDS.filter((row) => json
      ? row.offsetDays === STALE_DAYS_OFFSET || readers.some(([, source]) => rowAppliesTo(row, source))
      : rowAppliesTo(row, text));
    if (json) jsonRowsByFile.set(file, rows);
    for (const { index, line, literalLine, offset } of fixtureLines(text, json)) {
      for (const row of rows) {
        // The stamp as it is actually written in a fixture: `field: "2026-08-26T18:15:00Z"`, or
        // derived from a fixed anchor: `field: new Date(NOW - DAY).toISOString()`.
        const match = stampOnLine(line, row, constants, offset, literalLine);
        if (!match) continue;
        const { stampText, named } = match;
        population += 1;
        populationByFile[file] = (populationByFile[file] ?? 0) + 1;

        const stamp = Date.parse(stampText);
        if (Number.isNaN(stamp)) continue;
        const expiresAt = stamp + (row.offsetDays === STALE_DAYS_OFFSET ? thresholdDays : row.offsetDays) * MS_PER_DAY;
        const daysLeft = (expiresAt - now) / MS_PER_DAY;

        const record = { file, line: index + 1, field: row.field, threshold: row.threshold, stamp: stampText, expiresAt, daysLeft };
        if (named && row.offsetDays === STALE_DAYS_OFFSET) record.namedSweep = true;

        // The marker may sit on the line itself or on the comment line directly above it.
        const nearby = `${line}\n${index > 0 ? lines[index - 1] : ""}`;
        if (!json && nearby.includes(EXEMPT_MARKER)) {
          exempt.push(record);
          continue;
        }
        // Already past: green today WITH it expired, so it cannot newly break anything. Counted and
        // reported as a total, never as a line item -- see the header note on the 83.
        if (daysLeft <= 0) {
          alreadyExpired.push(record);
          continue;
        }
        if (json && readers.length === 0) {
          if (daysLeft <= marginDays) unread.push(record);
          continue;
        }
        if (readerSuites) {
          exempt.push({ ...record, readerSuites });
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
      const json = file.startsWith("test/fixtures/") && file.endsWith(".json");
      const baseRows = json ? (jsonRowsByFile.get(file) ?? []) : AGED_FIELDS.filter(row => rowAppliesTo(row, baseText));
      for (const { line, literalLine, offset } of fixtureLines(baseText, json)) {
        for (const row of baseRows) {
          const match = stampOnLine(line, row, baseConstants, offset, literalLine);
          if (match) inheritedKeys.add(`${file}\u0000${row.field}\u0000${row.threshold}\u0000${inheritanceStampKey(match.stampText)}`);
        }
      }
    }
  }
  for (const r of reported) {
    r.inherited = readBaseFile ? inheritedKeys.has(`${r.file}\u0000${r.field}\u0000${r.threshold}\u0000${inheritanceStampKey(r.stamp)}`) : undefined;
  }
  return { population, populationByFile, reported, exempt, unread, alreadyExpired };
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
    if (crossingIsNear(row)) {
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

function crossingIsNear(row) {
  return row.daysLeft > 0 && row.daysLeft * 24 < NEAR_CROSSING_HOURS;
}

/** W1-T15653: the branch of a main-repair run, `run-<task id>-<ms>`, as the sweep reads it (src/lib/sweep.ts). */
const MAIN_REPAIR_HEAD_REF = /^run-main-repair-(?:(?:revert|ratchet)-)?[0-9a-f]{12}-\d+$/;

/** Headline and exit share this decision. Named sweep crossings need proof inside the 24-hour tier. */
export function isBlocked({ reported, populationDrop = [], mainRepairLane = false }) {
  return populationDrop.length > 0 || reported.some((row) => {
    if (mainRepairLane && row.inherited === true && crossingIsNear(row) && row.verification?.verdict === "confirmed") return false;
    if (row.namedSweep && crossingIsNear(row)) return row.verification?.verdict === "confirmed";
    return row.verification ? row.verification.verdict !== "shifted_passed" : row.inherited !== true;
  });
}

/** A shifted-run verdict as one report line prints it. */
function describeProof(proof) {
  return `${proof.verdict}${proof.reason ? ` -- ${proof.reason}` : ` -- ${proof.pass}/${proof.tests} pass with Date.now shifted +${proof.shiftDays}d`}`;
}

/** ISO day for a report line — the DATE IT GOES RED is the whole point of the output. */
export function expiryDay(expiresAt) {
  return new Date(expiresAt).toISOString().slice(0, 10);
}

export function formatReport({ population, reported, exempt, unread = [], alreadyExpired = [], populationDrop = [], mainRepairLane = false }, marginDays = MARGIN_DAYS) {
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
    if (isBlocked({ reported, populationDrop, mainRepairLane })) {
      out.push(`expiring-fixture-census: BLOCKED -- ${reported.length} fixture(s) CROSS their threshold within ${marginDays} day(s):`);
    } else if (reported.every((r) => r.inherited === true && !r.verification)) {
      out.push(
        `expiring-fixture-census: CLEAR -- this run charges nothing; ${reported.length} inherited crossing(s) reported below, owned ` +
          `by the base and warned ahead of its red date on the push-to-main lane (${CENSUS_MAIN_BRANCH_RUN}):`,
      );
    } else {
      out.push(`expiring-fixture-census: CLEAR -- no crossing met its blocking rule; ${reported.length} crossing(s) reported below:`);
    }
    if (introduced.length > 0 && inherited.length > 0) {
      out.push(`  This diff added ${introduced.length} of these ${reported.length}, listed first; the base already had the other ${inherited.length}.`);
    }
    const byDate = (a, b) => a.daysLeft - b.daysLeft;
    for (const r of [...introduced.sort(byDate), ...inherited.sort(byDate)]) {
      const owner = r.inherited === true ? "  [inherited from the base -- NOT this diff]" : "";
      out.push(`  - ${r.file}:${r.line}  ${r.field}="${r.stamp}" vs ${r.threshold}  --  goes red ${expiryDay(r.expiresAt)} (${r.daysLeft.toFixed(1)}d)${owner}`);
      const proof = r.verification;
      if (proof) {
        out.push(`    ${describeProof(proof)}`);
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
      out.push(`  Repair owner: the gate gardener's defuse lane (src/lib/gate-gardener.ts) judges each inherited crossing`);
      out.push(`  with a shifted run and files the repair when that run calls for one; a passing shifted run files nothing.`);
      out.push(`  No per-branch follow-up is needed.`);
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
    for (const e of exempt) {
      const measured = e.verification ? `  ${describeProof(e.verification).replace(/\s*\n\s*/g, " ")}` : "";
      out.push(`    - ${e.file}:${e.line}${measured}`);
    }
  }
  if (unread.length > 0) {
    out.push(`  ${unread.length} fixture stamp(s) unread:`);
    for (const r of unread) {
      out.push(`    - ${r.file}:${r.line}  ${r.field}="${r.stamp}"  --  goes red ${expiryDay(r.expiresAt)}  no_reader -- no suite in the census file list reads this fixture`);
      out.push(`      no suite reads this file -- delete it, or read it from a suite.`);
    }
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
function baseFileReader(execFile, baseRef, { fromMergeBase }) {
  let base = baseRef;
  try {
    execFile("git", ["rev-parse", "--verify", `${baseRef}^{commit}`], { encoding: "utf8", stdio: "pipe" });
  } catch {
    return undefined;
  }
  if (fromMergeBase) {
    try {
      base = execFile("git", ["merge-base", baseRef, "HEAD"], { encoding: "utf8", stdio: "pipe" }).trim() || baseRef;
    } catch {
      base = baseRef; // no shared history in this clone ⇒ read the base's tip
    }
  }
  return (path) => {
    try {
      return execFile("git", ["show", `${base}:${path}`], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, stdio: "pipe" });
    } catch {
      return undefined; // absent at base ⇒ the file is this diff's own
    }
  };
}

/** Every JSON file under test/fixtures, as repo-relative posix paths in a stable order. */
export function listJsonFixtureFiles(root = "test/fixtures") {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".json"))
    .map(entry => posix.join(entry.parentPath.split("\\").join("/"), entry.name))
    .sort();
}

function listFixtureSourceFiles() {
  return ["test", "scripts", "src", "contracts"].flatMap(root => existsSync(root)
    ? readdirSync(root, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile() && /\.(?:tsx?|mjs|c?js)$/.test(entry.name))
      .map(entry => posix.join(entry.parentPath.split("\\").join("/"), entry.name))
    : []).sort();
}

/** Tracked ISO-bearing JSON population checked against the classification manifest. */
export function readTrackedJsonFixtureIsoCounts({ execFile, readFile }) {
  const files = execFile("git", ["ls-files", "-z", "--", "test/**/*.json", "contracts/*-fixtures.json"], {
    encoding: "utf8",
    stdio: "pipe",
  });
  const counts = new Map();
  for (const file of files.split("\0").filter(Boolean)) {
    const count = readFile(file).match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/g)?.length ?? 0;
    if (count > 0) counts.set(file, count);
  }
  return counts;
}

function formatJsonFixtureIsoReport({ execFile, readFile }) {
  const prefix = "expiring-fixture-census: JSON ISO report (report-only)";
  try {
    const flagged = readTrackedJsonFixtureIsoCounts({ execFile, readFile });
    const manifest = JSON.parse(readFile("scripts/json-fixture-iso-classification.json"));
    const byFile = new Map(manifest.map((row) => [row.file, row]));
    const actionablePositives = [];
    const falsePositives = [];
    const unclassified = [];
    // The scan decides which files are flagged. Classified totals use the manifest's counts.
    for (const [file, observedCount] of flagged) {
      const row = byFile.get(file);
      if (!row) {
        unclassified.push({ file, observedCount });
        continue;
      }
      const group = row.classification === "threshold-live" ? actionablePositives : falsePositives;
      group.push({ file, count: row.count, classification: row.classification });
    }
    const countOccurrences = (rows) => rows.reduce((total, row) => total + row.count, 0);
    const actionablePositiveOccurrences = countOccurrences(actionablePositives);
    const falsePositiveOccurrences = countOccurrences(falsePositives);
    return `${prefix} ${JSON.stringify({
      flaggedFiles: flagged.size,
      classifiedOccurrences: actionablePositiveOccurrences + falsePositiveOccurrences,
      actionablePositiveOccurrences,
      falsePositiveOccurrences,
      actionablePositives,
      falsePositives,
      unclassified,
    })}`;
  } catch (error) {
    return `${prefix} unavailable: ${JSON.stringify(String(error))}`;
  }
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
  // The aging scan keeps its filesystem population. The separate ISO report reads tracked paths
  // through execFile, whose exact calls W1-T3272 pins.
  listJsonFixtures = () => listJsonFixtureFiles(),
  listSourceFiles = () => listFixtureSourceFiles(),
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
  const testFiles = execFile("git", ["ls-files", "test/*.test.ts"], { encoding: "utf8" }).split("\n").filter(Boolean);
  const files = [...new Set([...testFiles, ...listJsonFixtures()])];
  // The threshold comes from the policy the sweep actually loads, never a copy of the number here.
  const policy = JSON.parse(execFile("node", ["--import", "tsx", "-e", "import {loadDefaultPolicy} from './src/lib/policy.ts'; console.log(JSON.stringify(loadDefaultPolicy().values.sweep));"], { encoding: "utf8" }));
  // Default to origin/main rather than requiring a workflow change to pass it: CI checks out with
  // fetch-depth 0, so the ref is present. Unreadable leaves `readBaseFile` undefined: strict.
  // W1-T3655/W1-T5826: on the base's own run `origin/main` is the commit under test, so only an
  // EXPLICIT base -- ci.yml's `--base HEAD^`, the push's parent -- is read; without one, strict.
  const mainLane = Boolean(env[CENSUS_MAIN_BRANCH_RUN]);
  const baseRef = mainLane ? baseRefOverride : (baseRefOverride ?? "origin/main");
  // The default base is read where this branch LEFT it. Main's tip may have just repaired a stamp the
  // branch still carries, and the branch did not plant that one (core #23385, #23399, #23400).
  const readBaseFile = baseRef ? baseFileReader(execFile, baseRef, { fromMergeBase: baseRefOverride === undefined }) : undefined;
  const result = censusExpiringFixtures({
    files,
    sourceFiles: files.some(file => file.endsWith(".json")) ? listSourceFiles() : [],
    readFile,
    now: now(),
    thresholdDays: policy.staleDays,
    readBaseFile,
  });
  // A marker is measured too (W1-T15643), in its own batch: a waived suite that hangs the run must not
  // cost a reported crossing its verdict. Exempt verdicts are printed only; `isBlocked` never reads them.
  const batches = [result.reported, result.exempt]
    .map(rows => rows.filter(row => !row.file.endsWith(".json")))
    .filter(rows => rows.some(crossingIsNear));
  const nearJson = result.exempt.filter(row => row.readerSuites && crossingIsNear(row));
  // Keep JSON readers in their own batch so a failure of that batch cannot affect a marked TS suite.
  const readerCrossings = new Map();
  for (const row of nearJson) {
    for (const file of row.readerSuites) {
      const previous = readerCrossings.get(file);
      if (!previous || row.daysLeft > previous.daysLeft) readerCrossings.set(file, { file, daysLeft: row.daysLeft });
    }
  }
  if (readerCrossings.size > 0) batches.push([...readerCrossings.values()]);
  if (batches.length > 0) {
    const shared = await loadGateGardener();
    const batched = runSuites ?? (runSuite ? perFileRunSuites(runSuite) : (files, days) => shared.runSuitesShifted(repoRoot, files, days));
    for (const rows of batches) proveNearCrossings(rows, batched, shared.DEFUSE_CONTROL_SHIFT_DAYS);
  }
  for (const row of nearJson) {
    const proofs = row.readerSuites.map(file => readerCrossings.get(file).verification);
    const proof = proofs.find(p => p.verdict === "confirmed")
      ?? proofs.find(p => p.verdict !== "shifted_passed")
      ?? proofs[0];
    // A failed control leaves this reader without a verdict across the crossing.
    row.verification = proof.verdict === "control_failed" ? { verdict: "run_error", reason: proof.reason } : proof;
  }
  const populationDrop = refusePopulationDrop(result.populationByFile, recordedPopulationByFile);
  const mainRepairLane = MAIN_REPAIR_HEAD_REF.test(env.GITHUB_HEAD_REF ?? "");
  const report = formatReport({ ...result, populationDrop, mainRepairLane });
  log(report);
  // W1-T7812: near verdicts decide the block; W1-T5826 warnings remain for further inherited crossings.
  const blocked = isBlocked({ reported: result.reported, populationDrop, mainRepairLane });
  const warnings = mainLane ? result.reported.filter((r) => r.inherited === true && !r.verification) : [];
  emitCiReport("expiring-fixture-census", report, { blocked, warnings, env, log, append });
  log(formatJsonFixtureIsoReport({ execFile, readFile }));
  return blocked ? 1 : 0;
}

if (process.argv[1] && process.argv[1].endsWith("expiring-fixture-census.mjs")) process.exit(await main({ argv: process.argv.slice(2) }));
