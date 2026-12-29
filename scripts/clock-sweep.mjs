/**
 * scripts/clock-sweep.mjs — run the suite IN THE FUTURE, on a schedule, and say what drifted.
 *
 * WHY. `main` went red at exactly 2026-08-02T12:00:00Z and EVERY OPEN PR inherited it, because `ci`
 * runs the whole suite and `ci-gate` aggregates. A fixture hardcoded `lastActivityAt` as
 * `2026-07-19T12:00:00Z`; `staleDays` is 14; fourteen days later the disposition flipped from
 * `mergeable` to `stale` and three tests began asserting the wrong value. A PR whose `ci` ran at
 * 09:30Z passed; one at 13:40Z did not. Nothing changed but the wall clock, and it cost a session of
 * misattributed debugging.
 *
 * `scripts/clock-shift.mjs` (already committed, with its own guarding suite) is the instrument. This
 * is the scheduler around it: derive the population, exclude what cannot be measured, run the rest
 * shifted, and produce output an operator can act on months from now with no context.
 *
 * ── NOT A PR GATE, DELIBERATELY ─────────────────────────────────────────────────────────────────
 * A shifted run on every PR would roughly double CI cost for a defect that surfaces every few
 * months, and a red shifted run on an unrelated PR is exactly the noise that gets a check disabled.
 * Weekly matches the measured hazard: the real bomb had a 14-day fuse, so a weekly sweep at +400d
 * would have named it with ~2 weeks of warning.
 *
 * ── THE SHIFT VALUE ─────────────────────────────────────────────────────────────────────────────
 * ONE shift, +400 days. A larger shift strictly dominates a smaller one for detection — anything a
 * +30d sweep catches, +400d also catches — so a second shorter shift buys no signal and doubles the
 * cost. The theoretical price, a false flag on a legitimate multi-year expiry, was measured at zero.
 *
 * ── WHAT IT RUNS, AND WHAT IT MUST NEVER RUN ────────────────────────────────────────────────────
 * It runs ONE FILE PER INVOCATION over a derived candidate list. It never passes a glob to
 * `node --test`, and {@link SPAWN_REACHING} is subtracted from the candidate set before anything is
 * spawned — those six reach the real worker spawn primitive with no stub, and one has already cost
 * real money, ghost branches and PRs. A shifted clock does not make a paid spawn cheaper.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { isMainModule } from "./lib/argv.mjs";
import { REPO_ROOT } from "./lib/repo-root.mjs";

const REPO = REPO_ROOT;
const TEST_DIR = join(REPO, "test");
const BASELINE_PATH = join(REPO, "scripts", "clock-sweep-baseline.json");

/** The one shift. See the header for why one, and why this size. */
export const SWEEP_SHIFT_DAYS = 400;

/** PRIMARY CONTROL on how long one sweep may spend running suites; the workflow's 30-minute timeout is the BACKSTOP. */
export const SWEEP_BUDGET_MS = 27 * 60 * 1000;

/**
 * Shifts used to BOUND THE FUSE of a suite that drifted — smallest-first, so the report can say
 * "fails by +N days" rather than only "fails at +400". Only ever run for an already-failing suite,
 * so this costs nothing on a green sweep.
 */
export const FUSE_LADDER_DAYS = [0, 1, 7, 14, 30, 90, 180, 400];

/**
 * NEVER RUN. These reach the real worker spawn primitive with no stub.
 *
 * This is not a "flaky" list and its entries are not opinions: `mounts-wiring` alone spent real
 * money and left pushed branches and open PRs before it was contained. They are excluded BY NAME and
 * BEFORE the run loop, so no code path in this script can reach them.
 */
export const SPAWN_REACHING = new Map([
  ["mounts-wiring", "calls the real runTask with zero stubs — measured at $1.42 of model spend, plus pushed branches and opened PRs, in a single run"],
  ["containment-wiring", "drives the real containment preflight through a real worker spawn"],
  ["isolation-wiring", "drives the real isolation probe through a real worker spawn"],
  ["task-linter-wiring", "dispatches a real run to exercise the pre-dispatch linter"],
  ["wipe-test", "the A/B learning harness spawns a PAIR of paid runs by design"],
  ["diff-coverage", "shells out to the real coverage path and can reach a spawn"],
]);

/**
 * RUN, BUT EXPECTED TO FAIL SHIFTED. Each of these compares a shifted `Date.now()` against a clock
 * this probe cannot shift, so it fails for a reason that is not a fixture bomb. Each reason names
 * the MECHANISM, because "flaky" is not a reason and would rot into a silent mute.
 *
 * They are still RUN — that is the point. If one starts PASSING shifted, its stated mechanism no
 * longer holds, the entry has rotted, and {@link classifySweep} surfaces it as STALE rather than
 * letting the list quietly grow. Same idiom the producer-completeness, route-registration and
 * config-reader-seam checks already use.
 */
// Empty since 2026-10-13: W1-T6035 moved the file clock, so prune-liveness passed shifted; serve.glance's suite is gone.
export const CLOCK_ARTIFACTS = new Map();

/** Tokens that mark a suite as touching an age-judging surface — the population's own criterion. */
const SWEEP_AGE_SURFACE_RE =
  /staleDays|livenessBound|MAX_AGE_MS|RETENTION_WINDOW|minIntervalMinutes|lastActivityAt|ageMs|resets_at|\bstale\b/;
// Standalone sweep copies used by the shard CLI fixture carry only the original sweep files.
const fixtureCensus = existsSync(new URL("./expiring-fixture-census.mjs", import.meta.url))
  ? await import("./expiring-fixture-census.mjs") : undefined;
const { AGED_FIELDS = [] } = fixtureCensus ?? {};
const { parseSync } = fixtureCensus === undefined ? {} : await import("@swc/core");
// Match keys or bindings so census fields like `from` and `ts` do not match imports or paths.
const AGE_SURFACE_RE = new RegExp([
  SWEEP_AGE_SURFACE_RE.source,
  ...AGED_FIELDS.map(({ field }) => String.raw`\b${RegExp.escape(field)}\b(?:\\?["'\x60])?\s*(?::|=(?!=|>))`),
].join("|"));
/** A date literal: an ISO-ish date, which is what a bomb is built from. */
const DATE_LITERAL_RE = /\d{4}-\d{2}-\d{2}/;

/** `foo.test.ts` -> `foo`; `learning/foo.test.ts` -> `learning/foo` (the path under test/ is the suite id). */
export function suiteName(file) {
  return file.replace(/\.test\.ts$/, "");
}

/**
 * W1-T9870: the key an exclusion matches on. Exclusions (SPAWN_REACHING, CLOCK_ARTIFACTS and the
 * baseline's recorded set) are keyed by the stem of the file's BASENAME, so a suite moved into a
 * folder keeps its exclusion instead of silently losing it (mounts-wiring: a real $1.42 spend).
 */
export function exclusionKey(suite) {
  return basename(String(suite));
}

/** True when `exclusions` (a Map or Set keyed by stem) names this suite, wherever it sits under test/. */
export function isExcluded(exclusions, suite) {
  return exclusions.has(exclusionKey(suite));
}

/** Every `*.test.ts` under `testDir` as a suite id (path under testDir, no suffix), skipping fixtures. */
export function listSuites(testDir = TEST_DIR, readDirectory = readdirSync) {
  const out = [];
  const walk = (dir) => {
    for (const e of readDirectory(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (e.name !== "fixtures" && e.name !== "node_modules"
          && !e.name.startsWith(".tmp-") && !e.name.startsWith("mutants-")) walk(join(dir, e.name));
      } else if (e.isFile() && e.name.endsWith(".test.ts")) {
        out.push(suiteName(relative(testDir, join(dir, e.name)).split(sep).join("/")));
      }
    }
  };
  walk(testDir);
  return out.sort();
}

/**
 * W1-T9870: how each exclusion key lines up with the files that exist. `stale` keys match no file
 * (the exclusion rotted, or its file was renamed so it no longer protects anything) and `ambiguous`
 * keys match several (an exclusion would widen over files it never named). Pure.
 */
export function exclusionFindings(suites, keys) {
  const count = new Map();
  for (const s of suites) count.set(exclusionKey(s), (count.get(exclusionKey(s)) ?? 0) + 1);
  const stale = [];
  const ambiguous = [];
  for (const k of keys) {
    const n = count.get(k) ?? 0;
    if (n === 0) stale.push(k);
    else if (n > 1) ambiguous.push(k);
  }
  return { stale, ambiguous };
}

/**
 * The candidate population, DERIVED from source rather than listed — a hand-maintained copy of
 * "which suites matter" is the second registration list that has hidden defects in this repo before.
 * A suite that grows its first date literal tomorrow is swept the next run, with no edit here.
 */
export function deriveCandidates(testDir = TEST_DIR) {
  return listSuites(testDir)
    .filter((suite) => {
      const text = readFileSync(join(testDir, `${suite}.test.ts`), "utf8");
      // Preserve the original candidate boundary for suites that can spawn real workers.
      const ageSurface = isExcluded(SPAWN_REACHING, suite) ? SWEEP_AGE_SURFACE_RE : AGE_SURFACE_RE;
      return ageSurface.test(text) && DATE_LITERAL_RE.test(text);
    })
    .sort();
}

/** Newest-touched first; ties and files with no history by name. `touchedAt` is Map<suite, epochSeconds>. */
export function orderNewestFirst(suites, touchedAt) {
  return [...suites].sort((a, b) => (touchedAt.get(b) ?? 0) - (touchedAt.get(a) ?? 0) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Last commit time of each suite's file from ONE `git log` (the first mention is the newest). Throws when history is unreadable. */
export function readTouchedAt(cwd = REPO, exec = execFileSync) {
  const out = exec("git", ["-C", cwd, "log", "--format=%ct", "--name-only", "--", "test/"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const touched = new Map();
  let when = 0;
  for (const line of String(out).split("\n")) {
    const file = /^test\/(.+)\.test\.ts$/.exec(line);
    if (/^\d+$/.test(line)) when = Number(line);
    else if (file && !touched.has(file[1])) touched.set(file[1], when);
  }
  return touched;
}

/**
 * W1-T9870: the never-run and expected-to-fail exclusions that no longer name exactly one file, as
 * `{stale, ambiguous}` report lines. A stale key is REPORTED but does not fail the sweep (a throwaway
 * checkout, like the shard test's, legitimately lacks the real suites); an ambiguous key FAILS it,
 * because the exclusion would silently widen over a second file. Pure.
 */
export function exclusionProblems(suites, spawn = SPAWN_REACHING, artifacts = CLOCK_ARTIFACTS) {
  const { stale, ambiguous } = exclusionFindings(suites, [...spawn.keys(), ...artifacts.keys()]);
  return {
    stale: stale.map((k) => `exclusion "${k}" is stale: no test/**/${k}.test.ts exists, so it protects nothing`),
    ambiguous: ambiguous.map((k) => `exclusion "${k}" is ambiguous: more than one test/**/${k}.test.ts exists`),
  };
}

/** The candidates this sweep will actually execute: derived, minus the never-run set. */
export function runnableCandidates(candidates) {
  return candidates.filter((s) => !isExcluded(SPAWN_REACHING, s));
}

/**
 * The recorded drift CEILING (W1-T1128, scripts/clock-sweep-baseline.json). `classifySweep` used
 * to require `drifted.length === 0` -- ABSOLUTE cleanliness -- a bound the real workflow has never
 * once satisfied across its whole run history (9 runs: 4 failure / 5 cancelled / 0 success, both
 * triggers). This is a RATCHET like `scripts/coverage-baseline.json` and
 * `scripts/mutation-baseline.json`: it fails on REGRESSION above the recorded figure, never on
 * absolute cleanliness. See the baseline file's own `_comment` for the never-raise rule.
 */
export const DRIFT_BASELINE = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
export const DRIFT_CEILING = DRIFT_BASELINE.driftCeiling;

/**
 * Turn raw per-suite results into the two things an operator needs: what DRIFTED, and where the
 * exclusion list has ROTTED. Pure, so both are unit-testable without running a single suite.
 *
 * `ceiling` is the RATCHET (W1-T1128): a sweep is `ok` when `drifted.length` does not exceed it,
 * never only when it is zero -- but a STALE EXCLUSION is not a drift and is NEVER forgiven by any
 * ceiling, however generous, because it is a silently SHRINKING exclusion list, not a suite that
 * merely hasn't been fixed yet.
 *
 * W1-T3276 -- AND NEITHER IS *NEW* DRIFT: the ceiling forgave by COUNT alone, so a new bomb hid
 * behind a repaired one (`clock-sweep` reported SUCCESS on 2026-09-07 over the fixture that took
 * `main` red two days later, W1-T3270). A drifting suite whose NAME is not in
 * `driftingSuitesAtCapture` is a regression at ANY count; the ceiling forgives only the RECORDED backlog.
 *
 * @param results Map<suite, {failed: boolean}>
 */
export function classifySweep(
  results,
  artifacts = CLOCK_ARTIFACTS,
  ceiling = DRIFT_CEILING,
  recorded = DRIFT_BASELINE.driftingSuitesAtCapture ?? [],
) {
  const known = new Set(recorded.map(exclusionKey));
  const drifted = [];
  const newDrift = [];
  const staleExclusions = [];
  for (const [suite, r] of results) {
    if (isExcluded(artifacts, suite)) {
      // An artifact that now PASSES shifted means its stated mechanism no longer applies.
      if (!r.failed) staleExclusions.push({ suite, reason: artifacts.get(exclusionKey(suite)) });
      continue;
    }
    if (r.failed) {
      const row = { suite, ...r };
      drifted.push(row);
      // A name the baseline never recorded is a suite that STARTED drifting since it was captured.
      if (!known.has(exclusionKey(suite))) newDrift.push(row);
    }
  }
  return {
    drifted,
    newDrift,
    staleExclusions,
    ceiling,
    ok: newDrift.length === 0 && drifted.length <= ceiling && staleExclusions.length === 0,
  };
}

// The exec seam lets tests exercise the orchestration without spawning any test suites.
// W1-T9587: every suite runs under the same preload as `npm test` and CI. Without it a suite's
// loadConfig creates a real config and shells out to `which claude`, absent on a runner, so 30
// suites failed at +0 days and every actions bump touching clock-sweep.yml went red.
export const SUITE_PRELOAD = "test/setup/tmp-hygiene.ts";

export function runSuite(suite, days, exec = execFileSync, timeoutMs) {
  const isolatedTmp = mkdtempSync(join(tmpdir(), "rmd-clock-sweep-"));
  try {
    exec(
      process.execPath,
      ["--test", "--test-reporter=tap", "--import", "tsx", "--import", join(REPO, SUITE_PRELOAD),
        "--import", join(REPO, "scripts", "clock-shift.mjs"), join("test", `${suite}.test.ts`)],
      {
        cwd: REPO, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs,
        env: { ...process.env, TMPDIR: isolatedTmp, FK_SHIFT_DAYS: String(days) },
      },
    );
    return { failed: false, output: "" };
  } catch (e) {
    const output = String(e.stdout ?? "") + String(e.stderr ?? "");
    if (e.code === "ETIMEDOUT") return { failed: false, stopped: true, output };
    return { failed: true, output };
  } finally {
    rmSync(isolatedTmp, { recursive: true, force: true });
  }
}

/** The smallest ladder rung at which `suite` already fails — the fuse bound for the report. */
export function bisectFuse(suite, run = runSuite) {
  for (const days of FUSE_LADDER_DAYS) {
    if (run(suite, days).failed) return days;
  }
  return null;
}

const everyFailingTitle = (output) => [...output.matchAll(/^not ok \d+ - (.+)$/gm)].map((m) => m[1].trim());

/** The failing test titles, so the report names them rather than saying "a suite failed". */
export function failingTitles(output) {
  return everyFailingTitle(output).slice(0, 5);
}

/** W1-T1104: the first raw TAP diagnostic block under the first `not ok`, so a report read where nobody can log in carries WHY, not only the title. */
export function firstFailureDetail(output) {
  const lines = String(output).split("\n");
  const start = lines.findIndex((l) => /^not ok \d+ - /.test(l));
  if (start === -1) return "";
  const out = [];
  for (let i = start; i < lines.length && out.length < 30; i++) {
    if (i > start && /^(not ok|ok) \d+ - /.test(lines[i])) break;
    out.push(lines[i]);
  }
  return out.join("\n").trimEnd();
}

/** W1-T5102: `i/n` as `{i, n}` with integers 1 <= i <= n <= 64, else null. */
export function parseShard(spec) {
  const m = /^(\d+)\/(\d+)$/.exec(String(spec ?? ""));
  if (!m) return null;
  const i = Number(m[1]);
  const n = Number(m[2]);
  return i >= 1 && i <= n && n <= 64 ? { i, n } : null;
}

// A standalone sweep copy has neither the packer nor its durations.
const TIER_MODULE = new URL("./test-tier-manifest.mjs", import.meta.url);
const tier = existsSync(TIER_MODULE) ? await import(TIER_MODULE.href) : undefined;
const suiteDurations = () => tier?.loadManifest(join(REPO, tier.DEFAULT_MANIFEST_RELATIVE_PATH));

/** W1-T18722: shard i of n by CI's recorded suite durations; with none, name order in turn. Never the git-history order. */
export function shardSlice(suites, i, n, manifest = suiteDurations()) {
  const names = [...suites].sort();
  if (!tier || !manifest) return names.filter((_, k) => k % n === i - 1);
  const byFile = new Map(names.map((s) => [`test/${s}.test.ts`, s]));
  return tier.balanceFilesByDuration([...byFile.keys()], manifest, n)[i - 1].map((file) => byFile.get(file)).sort();
}

const BROWSER_RE = /chromium\.launch\(|browser-absence/;

function readSuiteText(suite) {
  const path = join(TEST_DIR, `${suite}.test.ts`);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/** W1-T5102: the suites that launch a browser, which no sweep job installs. */
export function browserSuites(suites, read = readSuiteText) {
  return suites.filter((s) => BROWSER_RE.test(read(s)));
}

const CLOCK_BOUNDARY = /^(?:spawn(?:Sync)?|exec(?:File)?(?:Sync)?|fork|[fl]?stat(?:Sync)?)$/;
const CLOCK_COMPARISON = /^(?:-|[<>]=?|[!=]==?)$/;

function* syntaxNodes(node) {
  if (node === null || typeof node !== "object") return;
  if (typeof node.type === "string") yield node;
  for (const child of Object.values(node)) yield* syntaxNodes(child);
}

const callName = (callee) => callee.type === "MemberExpression" ? callee.property.value : callee.value;
const bindingKey = (node) => `${node.ctxt}:${node.value}`;

function parseSuite(source) {
  if (parseSync === undefined || !source) return undefined;
  try { return parseSync(source, { syntax: "typescript", target: "es2022", decorators: true }); }
  catch (error) {
    if (error.code !== "GenericFailure") throw error;
    return undefined;
  }
}

function failingTestBodies(source, titles) {
  const file = parseSuite(source);
  if (!file) return [];
  const wanted = new Set(titles.filter(title => !title.endsWith(".test.ts")));
  const found = new Map();
  for (const node of syntaxNodes(file)) {
    if (node.type !== "CallExpression") continue;
    const name = callName(node.callee);
    if (name !== "test" && name !== "it" && !(name === "only" && /^(?:test|it)$/.test(node.callee.object?.value ?? ""))) continue;
    const [title, ...args] = node.arguments.map(arg => arg.expression);
    if (title?.type !== "StringLiteral" || !wanted.has(title.value)) continue;
    const callback = args.find(arg => arg.type === "ArrowFunctionExpression" || arg.type === "FunctionExpression");
    if (callback) found.set(title.value, found.has(title.value) ? undefined : callback.body);
  }
  return found.size === wanted.size && [...found.values()].every(Boolean) ? [...found.values()] : [];
}

/** Identify the clock inputs of a comparison, following a test's local constant bindings. */
function comparisonInputs(node, constants, seen = new Set()) {
  let inputs = 0;
  for (const part of syntaxNodes(node)) {
    if (part.type === "StringLiteral" && /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(part.value) && Number.isFinite(Date.parse(part.value))) inputs |= 1;
    if ((part.type === "CallExpression" || part.type === "NewExpression") && !part.arguments?.length) {
      const callee = part.callee;
      const date = callee.type === "MemberExpression" && callName(callee) === "now" ? callee.object : callee;
      if (date.type === "Identifier" && date.value === "Date" && date.ctxt === 1) inputs |= 2;
    }
    if (part.type !== "Identifier") continue;
    const key = bindingKey(part);
    if (!constants.has(key) || seen.has(key)) continue;
    seen.add(key);
    inputs |= comparisonInputs(constants.get(key), constants, seen);
  }
  return inputs;
}

function expiringFixtures(text, suite) {
  return fixtureCensus.censusExpiringFixtures({
    files: [`test/${suite}.test.ts`], readFile: () => text, now: 0, thresholdDays: 0, marginDays: Infinity,
  }).reported.length > 0;
}

function constantBindings(nodes, constants = new Map()) {
  for (const node of nodes) {
    if (node.type !== "VariableDeclaration" || node.kind !== "const") continue;
    for (const { id, init } of node.declarations) if (id.type === "Identifier" && init) constants.set(bindingKey(id), init);
  }
  return constants;
}

function testClockCause(body, source, suite) {
  const nodes = [...syntaxNodes(body)];
  const constants = constantBindings(nodes);
  const comparesLiteral = nodes.some(node => node.type === "BinaryExpression" && CLOCK_COMPARISON.test(node.operator) && comparisonInputs(node, constants) === 3);
  const clockBoundary = nodes.some(node => node.type === "CallExpression" && CLOCK_BOUNDARY.test(callName(node.callee)));
  const dateLiteral = comparesLiteral || expiringFixtures(source.subarray(body.span.start - 1, body.span.end - 1).toString(), suite);
  if (dateLiteral && !clockBoundary) return "date-literal";
  if (clockBoundary && !dateLiteral) return "clock-mismatch";
  return undefined;
}

function shiftedFailureCause(source, titles, suite) {
  const bytes = Buffer.from(source);
  const causes = failingTestBodies(source, titles).map(body => testClockCause(body, bytes, suite));
  return causes.every(cause => cause === causes[0]) ? causes[0] : undefined;
}

/**
 * True when a failing test compares a date literal with a real clock, whatever else that test does. A failing test
 * that cannot be found in the source (a computed or repeated title) is answered from the whole file. Undefined when the
 * source cannot be parsed: that suite stays drift, because nothing shows it holds no date.
 */
function failsOnDateLiteral(source, titles, suite) {
  const file = parseSuite(source);
  if (!file) return undefined;
  const bodies = failingTestBodies(source, titles);
  const constants = constantBindings(syntaxNodes(file));
  const bytes = Buffer.from(source);
  return (bodies.length ? bodies : [file]).some(body =>
    [...syntaxNodes(body)].some(node => node.type === "BinaryExpression" && CLOCK_COMPARISON.test(node.operator) && comparisonInputs(node, constants) === 3)
    || expiringFixtures(body === file ? source : bytes.subarray(body.span.start - 1, body.span.end - 1).toString(), suite));
}

/**
 * A suite that already fails ONE day ahead is failing on the probe, not on a date. The shift moves this process's
 * clock only: a child process, a shell script or a worker thread keeps the real one, so any gap at all looks like
 * lost time. Measured 2026-12-21 on the suites the sweep had been naming, some for two weeks: all 18 that still
 * failed at +7 days failed at +1 day too, and every suite that passed at +1 passed at +7. A real date that expires tomorrow says so in its own test
 * body (`dateLiteral`), beside a child process or not, and stays drift; any other one turns main red the next day, which no sweep can beat.
 */
export function isProbeArtifact({ fuse, dateLiteral }) {
  return fuse === 1 && dateLiteral === false;
}

/** The classification once every failing suite has its fuse: probe artifacts are reported, never counted as drift. */
export function withoutProbeArtifacts({ newDrift, staleExclusions, ceiling }, rows) {
  const probe = rows.filter(isProbeArtifact);
  const names = new Set(probe.map((d) => d.suite));
  const drift = rows.filter((d) => !names.has(d.suite));
  const fresh = newDrift.filter((d) => !names.has(d.suite));
  return { drift, probe, newDrift: fresh, ok: fresh.length === 0 && drift.length <= ceiling && staleExclusions.length === 0 };
}

/** The report row for one drifting suite: its fuse bound, failing titles and first TAP detail. */
export function describeDrift(row, run = runSuite, read = readSuiteText) {
  const output = row.output ?? "";
  const fuse = bisectFuse(row.suite, run);
  const titles = failingTitles(output);
  const cause = fuse === 0 ? undefined : shiftedFailureCause(read(row.suite), titles, row.suite);
  const dateLiteral = fuse === 1 ? failsOnDateLiteral(read(row.suite), everyFailingTitle(output), row.suite) : undefined;
  return { suite: row.suite, fuse, titles, detail: firstFailureDetail(output), cause, dateLiteral };
}

function likelyFix({ fuse, cause }) {
  if (fuse === 0) return "the suite fails with no clock shift. Reproduce at +0 and inspect the ordinary failure before changing the fixture.";
  if (cause === "date-literal") return "the fixture holds a DATE LITERAL compared against a real clock. Derive it at run time and assert its margin against the policy that judges it (PR #1116 is the shape).";
  if (cause === "clock-mismatch") return "check the clock shared by the test and its child process, script or file system. Derive both timestamps from the same clock before interpreting the failure as a deadline.";
  return "could not tell whether a date literal is being aged or a child process, script or file system uses a different clock. Inspect the failing assertion before filing a dated failure.";
}

/** The population header a single sweep, a shard and the W1-T5102 merge all print first. */
export function headerLines(candidates, runnable) {
  return [
    `clock-sweep — shift +${SWEEP_SHIFT_DAYS}d`,
    `  candidates derived : ${candidates.length}`,
    `  never run (spawn)  : ${candidates.length - runnable.length}  [${[...SPAWN_REACHING.keys()].filter((k) => candidates.some((c) => exclusionKey(c) === k)).join(", ") || "none in candidate set"}]`,
    `  will run           : ${runnable.length}`,
  ];
}

/** The report a single sweep and the W1-T5102 merge both print, as log lines. Pure. */
export function renderReport({ drift, probe = [], newDrift, staleExclusions, unreached, browsers = [], ceiling, ok, runnable, artifacts = CLOCK_ARTIFACTS }) {
  const out = [""];
  if (unreached.length) {
    out.push(`UNREACHED — ${unreached.length} suite(s) not run inside the ${SWEEP_BUDGET_MS / 60000}-minute budget (oldest-touched last): ${unreached.slice(0, 10).join(", ")}${unreached.length > 10 ? ` + ${unreached.length - 10} more` : ""}`);
    out.push("");
  }
  // ── THE REPORT. An operator reads this months from now with no context, so it names the suite,
  // the failing test, the fuse, and what to do — never just "the shifted run failed". Printed
  // whenever there IS drift, even a run that stays under the ceiling and therefore still exits
  // 0 — a ratchet that hides its own number is not actionable (W1-T1128 design iv).
  if (drift.length) {
    out.push(`WALL-CLOCK DRIFT — ${drift.length} suite(s) pass today and FAIL in the future.`);
    out.push(`This is the shape that took main red on 2026-08-02 and blocked every open PR at once.`);
    for (const d of drift) {
      const fuse = d.fuse;
      out.push(`\n  test/${d.suite}.test.ts`);
      out.push(fuse === 0 ? "    fails by      : +0 days - NOT CLOCK DRIFT: fails with no shift (a runner or environment defect, for example a missing browser)" : `    fails by      : +${fuse ?? SWEEP_SHIFT_DAYS} days from now${fuse ? "" : " (only at the full shift)"}`);
      for (const t of d.titles) out.push(`    failing test  : ${t}`);
      out.push(`    reproduce     : FK_SHIFT_DAYS=${fuse ?? SWEEP_SHIFT_DAYS} node --test --import tsx --import ./${SUITE_PRELOAD} --import scripts/clock-shift.mjs test/${d.suite}.test.ts`);
      out.push(`    likely fix    : ${likelyFix(d)}`);
      if (d.detail) {
        out.push(`    detail        :`);
        for (const line of d.detail.split("\n")) out.push(`      ${line}`);
      }
    }
    // A RATCHET, not absolute cleanliness (W1-T1128): the verdict compares against the recorded
    // ceiling, and each of the three relations gets its own line so an operator can tell "still
    // broken, unchanged", "just got worse" and "just got better -- lower the ceiling" apart.
    // W1-T3276 -- NEW DRIFT LEADS, because "12 suites drifted" is not actionable and "one NEW
    // suite drifted" is. A run that stays under the ceiling still fails when this list is non-empty.
    if (newDrift.length) {
      out.push(`\nNEW DRIFT — ${newDrift.length} suite(s) NOT in scripts/clock-sweep-baseline.json's recorded set:`);
      for (const d of newDrift) out.push(`  test/${d.suite}.test.ts`);
      out.push(`A suite that STARTED drifting is a regression at any count, and is never forgiven by the`);
      out.push(`ceiling -- the ceiling exists to forgive the recorded backlog, not a stranger. Fix it, or`);
      out.push(`record it deliberately in driftingSuitesAtCapture and say why in the same PR.`);
    }
    if (drift.length > ceiling) {
      out.push(`\nOVER CEILING — ${drift.length} drifting suite(s) exceeds the recorded ceiling of ${ceiling}.`);
      out.push(`This is a REGRESSION against scripts/clock-sweep-baseline.json: fix the new drift, or if a`);
      out.push(`bump is a deliberate, reviewed decision, raise driftCeiling there and say why.`);
    } else if (drift.length < ceiling) {
      out.push(`\nBELOW CEILING — ${drift.length} drifting suite(s) is under the recorded ceiling of ${ceiling}.`);
      out.push(`Drift genuinely improved; lower driftCeiling in scripts/clock-sweep-baseline.json to lock it in.`);
    } else {
      out.push(`\nAT CEILING — ${drift.length} drifting suite(s) matches the recorded ceiling of ${ceiling} exactly.`);
    }
  }
  if (probe.length) {
    out.push(`\nPROBE ARTIFACTS — ${probe.length} suite(s) fail one day ahead, because a child process or script keeps the real clock. Not drift, and no one is paged:`);
    for (const d of probe) out.push(`  test/${d.suite}.test.ts`);
  }
  if (staleExclusions.length) {
    out.push(`\nSTALE EXCLUSIONS — ${staleExclusions.length} suite(s) listed as clock artifacts now PASS shifted.`);
    out.push(`Their stated mechanism no longer holds; remove them from CLOCK_ARTIFACTS in scripts/clock-sweep.mjs.`);
    out.push(`A stale exclusion is never forgiven by the drift ceiling -- it always fails the sweep.`);
    for (const s of staleExclusions) out.push(`  test/${s.suite}.test.ts — was excluded because: ${s.reason}`);
  }
  if (browsers.length) {
    out.push(`\nBROWSER SUITES IN THE POPULATION — ${browsers.length} suite(s) launch a browser, and no sweep job installs one:`);
    for (const s of browsers) out.push(`  test/${s}.test.ts`);
    out.push(`Add \`npx playwright install chromium\` (no --with-deps, W1-T1027) to the shard job in clock-sweep.yml.`);
  }
  if (ok) {
    // Counted from what actually RAN, never `runnable.length - CLOCK_ARTIFACTS.size` (negative under
    // `--only`); drifting suites within the ceiling are not "immune" either (W1-T1128).
    const artifactsRun = runnable.filter((s) => isExcluded(artifacts, s)).length;
    const immune = runnable.length - artifactsRun - drift.length - probe.length;
    const notes = [];
    if (artifactsRun) notes.push(`${artifactsRun} known artifact(s) still failing as expected`);
    if (probe.length) notes.push(`${probe.length} failing only on the probe's own clock`);
    if (drift.length) notes.push(`${drift.length} drifting suite(s) within the ceiling (see above)`);
    out.push(`\nPASS — ${immune} suite(s) immune at +${SWEEP_SHIFT_DAYS}d` + (notes.length ? `; ${notes.join("; ")}.` : "."));
  }
  return out;
}

const writeJsonFile = (path, value) => {
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temporary, path);
};

// Every collaborator injected LAST with a real default, so the CLI call stays `main()` while a
// test can exercise the list / pass / drift / stale-exclusion paths without spawning anything.
// Returns the exit code rather than calling process.exit, so assertions read a value.
export function main({
  argv = process.argv.slice(2),
  run = runSuite,
  derive = deriveCandidates,
  ceiling = DRIFT_CEILING,
  // W1-T3276 — injected beside `ceiling` and for the same reason: the suite must be able to state
  // a recorded set without rewriting the shipped baseline.
  recorded = DRIFT_BASELINE.driftingSuitesAtCapture ?? [],
  touchedAt = readTouchedAt,
  now = Date.now,
  readSuite = readSuiteText,
  allSuites = listSuites,
  writeJson = writeJsonFile,
  artifacts = CLOCK_ARTIFACTS,
  log = console.log,
  write = (s) => process.stdout.write(s),
} = {}) {
  const listOnly = argv.includes("--list");
  // `--only <suite>` re-checks ONE suite — what the report's own reproduce line points an operator
  // at, and what makes this script's falsifier cheap. Still routed through runnableCandidates, so
  // even an explicit `--only mounts-wiring` cannot reach a spawn.
  const onlyIdx = argv.indexOf("--only");
  const only = onlyIdx !== -1 ? argv[onlyIdx + 1] : undefined;
  const shardIdx = argv.indexOf("--shard");
  const shard = shardIdx === -1 ? { i: 1, n: 1 } : parseShard(argv[shardIdx + 1]);
  const outIdx = argv.indexOf("--results-out");
  const resultsOut = outIdx === -1 ? undefined : argv[outIdx + 1];
  if (!shard) {
    log(`clock-sweep: --shard wants i/n with integers 1 <= i <= n <= 64, got ${JSON.stringify(argv[shardIdx + 1] ?? "")}`);
    return 2;
  }
  // A slice classified against the GLOBAL ceiling would be wrong, so a sharded sweep must hand its raw results to the merge.
  if ((outIdx !== -1 && !resultsOut) || (shard.n > 1 && !resultsOut && !listOnly)) {
    log(`clock-sweep: --shard ${shard.i}/${shard.n} needs --results-out <path>; only scripts/clock-sweep-aggregate.mjs classifies a shard`);
    return 2;
  }
  const problems = exclusionProblems(allSuites());
  for (const p of [...problems.stale, ...problems.ambiguous]) log(`  EXCLUSION PROBLEM  : ${p}`);
  const candidates = only ? [only] : derive();
  const runnable = runnableCandidates(candidates);
  const sharded = shard.n > 1 || resultsOut !== undefined;
  const slice = sharded ? shardSlice(runnable, shard.i, shard.n) : runnable;

  for (const line of headerLines(candidates, runnable)) log(line);
  if (sharded) log(`  shard ${shard.i}/${shard.n}          : ${slice.length} suites`);
  if (listOnly) {
    for (const s of slice) log(`    ${isExcluded(artifacts, s) ? "artifact" : "        "}  ${s}`);
    return 0;
  }

  let touched;
  let order = "name (git history unreadable)";
  try {
    touched = touchedAt();
    order = "newest-touched first";
  } catch {
    touched = new Map();
  }
  log(`  order: ${order}`);
  const ordered = orderNewestFirst(slice, touched);

  // PER-SUITE PROGRESS, written as it goes. The full sweep runs for tens of minutes; a job that
  // prints nothing until the end is indistinguishable from a stalled one (and `tee`'s block
  // buffering makes that worse), so each line lands as its suite finishes.
  const results = new Map();
  let done = 0;
  const started = now();
  const saveResults = (drift, complete) => writeJson(resultsOut, {
    version: 1, shard: shard.i, of: shard.n, candidates: candidates.length, runnable: runnable.length, order,
    elapsedMs: now() - started, ran: [...results.keys()], unreached: ordered.slice(done),
    results: [...results].map(([suite, r]) => ({ suite, failed: r.failed, ms: r.ms })), drift, complete,
  });
  for (const suite of ordered) {
    const suiteStarted = now();
    const remainingMs = SWEEP_BUDGET_MS - (suiteStarted - started);
    if (remainingMs <= 0) break;
    const r = run(suite, SWEEP_SHIFT_DAYS, undefined, remainingMs);
    if (r.stopped) break;
    results.set(suite, sharded ? { ...r, ms: now() - suiteStarted } : r);
    done++;
    if (sharded) saveResults([], false);
    const verdict = r.failed ? (isExcluded(artifacts, suite) ? "fail (known artifact)" : "FAIL") : "ok";
    write(`  [${String(done).padStart(3)}/${slice.length}] ${verdict.padEnd(21)} ${suite}\n`);
  }
  const unreached = ordered.slice(done);

  if (sharded) {
    const drift = [...results].filter(([s, r]) => r.failed && !isExcluded(artifacts, s)).map(([suite, r]) => describeDrift({ suite, ...r }, run, readSuite));
    saveResults(drift, true);
    if (unreached.length) log(`\nUNREACHED — ${unreached.length} suite(s) not run inside the ${SWEEP_BUDGET_MS / 60000}-minute budget: ${unreached.slice(0, 10).join(", ")}${unreached.length > 10 ? ` + ${unreached.length - 10} more` : ""}`);
    log(`\nshard ${shard.i}/${shard.n} wrote ${resultsOut}: ${results.size} run, ${drift.length} failing; the merge classifies them.`);
    return unreached.length ? 1 : 0;
  }

  const classes = classifySweep(results, artifacts, ceiling, recorded);
  const { staleExclusions } = classes;
  const { drift, probe, newDrift, ok: classified } = withoutProbeArtifacts(classes, classes.drifted.map((d) => describeDrift(d, run, readSuite)));
  const browsers = browserSuites(runnable, readSuite);
  const ok = classified && unreached.length === 0 && browsers.length === 0 && problems.ambiguous.length === 0;
  for (const line of renderReport({ drift, probe, newDrift, staleExclusions, unreached, browsers, ceiling, ok, runnable, artifacts })) log(line);
  return ok ? 0 : 1;
}

if (isMainModule(import.meta.url)) process.exit(main());
