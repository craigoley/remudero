/**
 * A FIXED PARTIAL REVIEWER REGRESSION CLOSES ON ALWAYS-VALID EVIDENCE. The normal close (returnedToBaseline) asks for the
 * current reviewer's interval, read afresh at every evaluation and at the family tail over thousands of shas, to sit
 * wholly below the regressed level's. A total outage clears that in tens of reviews; a PARTIAL regression measured against
 * a steady background of by-design refusals needs tens of thousands, or never clears (W1-T13393 measured 10,063 clean
 * reviews for a 1 in 21 level, and no close at all at a background of 0.3% or more), so a fixed incident stays open and
 * keeps blaming a merge. The close now also takes a one-sided sequential test of "the fix did not work" (the post-fix rate
 * is at least the regressed level's exact lower bound), mixing the alternative uniformly so the evidence is a
 * nonnegative supermartingale under that null: by Ville's inequality it may be read at every evaluation and still errs at
 * most the close alpha. The states are built in the reviewer-health file's own shape; the error bound is computed
 * exactly, not sampled.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import * as health from "#src/lib/reviewer-health.js";

type ShaRecord = health.ReviewerShaRecord;
const fake = (seed: string): string => createHash("sha1").update(seed).digest("hex");
const PULL = "https://github.com/acme/remudero/pull";
let clock = Date.parse("2026-12-03T00:00:00.000Z");
const tick = (): string => new Date((clock += 1000)).toISOString();

/** One reviewer code sha: `posted` clean units and `refused` setup refusals, each a distinct PR head. */
function shaRecord(sha: string, seq: number, posted: number, refused: number, regressedAt?: string): ShaRecord {
  const units: ShaRecord["units"] = {};
  for (let i = 0; i < posted; i++) units[`${PULL}/${seq * 10_000 + i}#${fake(`${sha}-p${i}`)}`] = "posted";
  for (let i = 0; i < refused; i++) units[`${PULL}/${seq * 10_000 + 5_000 + i}#${fake(`${sha}-r${i}`)}`] = "setup-refused";
  return { sha, seq, firstSeen: tick(), healed: false, units, reasons: refused > 0 ? { "head-task-metadata-unavailable": refused } : {},
    ...(regressedAt === undefined ? {} : { regressedAt }) };
}

/** One reviewer code sha whose units arrive in `pattern` order: "p" a clean post, "r" a setup refusal. */
function patternRecord(sha: string, seq: number, pattern: string): ShaRecord {
  const rec = shaRecord(sha, seq, 0, 0);
  let refused = 0;
  for (const [i, c] of [...pattern].entries()) {
    rec.units[`${PULL}/${seq * 10_000 + i}#${fake(`${sha}-${i}`)}`] = c === "r" ? "setup-refused" : "posted";
    if (c === "r") refused += 1;
  }
  if (refused > 0) rec.reasons = { "head-task-metadata-unavailable": refused };
  return rec;
}

/**
 * An incident opened on one regressed sha at `level` (k of n), against a pre-incident baseline that carries the steady
 * background of by-design refusals (16 of 5267, 0.3%). `between` adds clean shas between further regressed shas, so the
 * incident's whole window reads a lower rate than its newest regressed sha.
 */
function incidentAt(level: { k: number; n: number }, between: Array<{ clean: number; refused: number }> = []) {
  const state = health.emptyReviewerHealthState();
  state.pooled = { k: 16, n: 5267, shas: 1475 };
  state.seq = 1475;
  state.seededAt = "2026-10-21T17:59:26.272Z";
  state.cursor = { liveOffset: 0 };
  const add = (rec: ShaRecord): ShaRecord => { state.shas[rec.sha] = rec; state.seq = rec.seq; return rec; };
  const onset = add(shaRecord(fake(`onset-${level.k}-${level.n}`), state.seq + 1, level.n - level.k, level.k, tick()));
  for (const [i, gap] of between.entries()) {
    add(shaRecord(fake(`between-clean-${i}`), state.seq + 1, gap.clean, 0));
    add(shaRecord(fake(`between-regressed-${i}`), state.seq + 1, 0, gap.refused, tick()));
  }
  const incident: health.ReviewerIncident = {
    id: `reviewer-regression-${onset.sha.slice(0, 12)}`, openedAt: onset.firstSeen, regressedSha: onset.sha, regressedSeq: onset.seq,
    bootHeadSha: null, lastHealthySha: fake("last-healthy"),
    offending: { sha: fake("offending"), subject: "fix(review): a merge that refuses some reviews (#100)", pr: 100, reason: "touches src/lib/reviewer.ts" },
    signature: ["head-task-metadata-unavailable"],
    evidence: { sha: onset.sha, state: "regressed", reason: null, k: level.k, n: level.n, baseline: { k: 16, n: 5267 },
      interval: { lower: 0, upper: 1 }, baselineInterval: { lower: 0, upper: 0.01 }, z: 4.36 },
    issueUrl: null,
  };
  state.incident = incident;
  return { state, incident };
}

/** The current reviewer after the fix, its units in `pattern` order on one fresh sha. */
function afterFixInOrder(shape: ReturnType<typeof incidentAt>, pattern: string) {
  const s = structuredClone(shape.state);
  const fixed = fake(`fixed-pattern-${pattern}`);
  s.shas[fixed] = patternRecord(fixed, s.seq + 1, pattern);
  return health.returnedToBaseline(s, s.incident!, fixed);
}

/** The current reviewer after the fix: `posted` clean units and `refused` refusals on one fresh sha. */
function afterFix(shape: ReturnType<typeof incidentAt>, posted: number, refused: number) {
  const s = structuredClone(shape.state);
  const fixed = fake(`fixed-${posted}-${refused}`);
  s.shas[fixed] = shaRecord(fixed, s.seq + 1, posted, refused);
  return health.returnedToBaseline(s, s.incident!, fixed);
}

/** The fewest clean reviews (with `per1000` refusals in every thousand) at which the incident closes, and by which test. */
function closesAt(shape: ReturnType<typeof incidentAt>, per1000: number, max: number, step = 10): { n: number; test: string } | null {
  for (let n = step; n <= max; n += step) {
    const refused = Math.floor((n * per1000) / 1000);
    const back = afterFix(shape, n - refused, refused);
    if (back.returned) return { n, test: back.test?.kind ?? "none" };
  }
  return null;
}

test("a fixed partial reviewer regression closes on the sequential test where the interval test never closes", () => {
  // The W1-T13393 class: 5 of 100 refused, the fix in, and the steady 0.6% of by-design refusals still arriving.
  const shape = incidentAt({ k: 5, n: 100 });
  const closed = closesAt(shape, 6, 20_000);
  assert.ok(closed !== null, "the fixed incident closes");
  assert.equal(closed.test, "sequential", "and it is the sequential test that closes it");
  assert.ok(closed.n <= 6_000, `within a few thousand reviews (closed at ${closed.n})`);
  // The interval test alone does not close it anywhere in 20,000 reviews: whatever closes, the sequential test did.
  for (let n = closed.n; n <= 20_000; n += 1_000) {
    const refused = Math.floor((n * 6) / 1000);
    assert.notEqual(afterFix(shape, n - refused, refused).test?.kind, "interval", `no interval close at ${n}`);
  }
  // With no background at all it closes sooner still, the evidence named on the close.
  const clean = closesAt(shape, 0, 20_000)!;
  assert.ok(clean.n < closed.n);
  const back = afterFix(shape, clean.n, 0);
  assert.ok(back.test?.kind === "sequential" && back.test.logEvidence >= back.test.logThreshold);
  assert.equal(back.test.logThreshold, Math.log(2 / health.REVIEWER_CLOSE_ALPHA));
});

test("a reviewer still failing at its regressed level never closes, however long it runs", () => {
  for (const level of [{ k: 5, n: 100 }, { k: 3, n: 3 }, { k: 4, n: 30 }, { k: 6, n: 300 }]) {
    const shape = incidentAt(level);
    const rate = (1000 * level.k) / level.n;
    assert.equal(closesAt(shape, rate, 20_000, 100), null, `${level.k} of ${level.n} still failing at that rate stays open`);
  }
});

test("invariant: reading the sequential test at every review errs at most half the close alpha, computed exactly", () => {
  // The null at its hardest point: the post-fix rate equals the regressed level's exact lower bound. The test closes at
  // n when k is at most a boundary; the chance of EVER crossing over 4000 looks is the first-passage probability, summed
  // over every path with none dropped: the whole distribution of the paths that have not crossed yet is carried, and the
  // mass still alive plus the mass crossed is checked to be the whole. A test read afresh at every look, like the
  // interval close, has no such bound.
  for (const level of [{ k: 5, n: 100 }, { k: 4, n: 30 }, { k: 3, n: 3 }, { k: 25, n: 25 }]) {
    const p0 = health.sequentialCloseEvidence(0, 1, level).levelLower;
    assert.ok(p0 > 0 && p0 < level.k / level.n);
    // The boundary is a prefix: more failures in the same n never carry more evidence (checked over every k at a few n).
    for (const n of [10, 100, 1000]) {
      let open = false;
      for (let k = 0; k <= n; k++) {
        const closes = health.sequentialCloseEvidence(k, n, level).closes;
        assert.ok(!(open && closes), `${level.k} of ${level.n}: closes at k=${k} of ${n} after an open k`);
        open ||= !closes;
      }
    }
    let alive = [1]; // P(k failures so far, never crossed), every k carried
    let crossed = 0;
    for (let n = 1; n <= 4000; n++) {
      const next = new Array<number>(alive.length + 1).fill(0);
      for (let k = 0; k < alive.length; k++) {
        next[k]! += alive[k]! * (1 - p0);
        next[k + 1]! += alive[k]! * p0;
      }
      // The boundary, found by bisection over k (a prefix, as checked above): every path at or below it has crossed.
      let lo = -1, hi = n + 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (health.sequentialCloseEvidence(mid, n, level).closes) lo = mid; else hi = mid;
      }
      for (let k = 0; k <= lo; k++) {
        crossed += next[k]!;
        next[k] = 0;
      }
      alive = next;
    }
    const stillAlive = alive.reduce((sum, mass) => sum + mass, 0);
    assert.ok(Math.abs(crossed + stillAlive - 1) < 1e-9, `${level.k} of ${level.n}: no mass lost (${crossed} + ${stillAlive})`);
    assert.ok(crossed <= health.REVIEWER_CLOSE_ALPHA / 2, `${level.k} of ${level.n}: P(ever close) = ${crossed}`);
  }
});

test("a reviewer failing at or above its regressed rate carries no evidence of a fix, however far above", () => {
  // The evidence's tail P(Binomial(n + 1, p0) >= k + 1) is tiny far above the mean; read as one minus the rest it is
  // rounding noise, which once read 19 of 100 refused (worse than the 5 of 100 that opened the incident) as a fix.
  for (const level of [{ k: 5, n: 100 }, { k: 4, n: 30 }, { k: 1, n: 21 }]) {
    for (const n of [25, 100, 400, 2_000]) {
      for (let k = Math.ceil((n * level.k) / level.n); k <= n; k++) {
        assert.equal(health.sequentialCloseEvidence(k, n, level).closes, false, `${k} of ${n} against ${level.k} of ${level.n}`);
      }
    }
  }
});

test("a clean stretch shorter than the regressed sample does not close the incident", () => {
  // A storm refusing 20 of 25: nine clean reviews in a row already carry evidence past the threshold, but outcomes come
  // in bursts, and the recorded October rows show a storm resuming after just such a lull. The sequential test closes
  // only on an unbroken clean stretch as long as the sample that opened it, still before the interval test would.
  const level = { k: 20, n: 25 };
  const shape = incidentAt(level);
  const early = Array.from({ length: 24 }, (_, i) => i + 1).find((n) => health.sequentialCloseEvidence(0, n, level).closes);
  assert.ok(early !== undefined && early < 25, `the evidence alone would close at ${early}`);
  assert.equal(afterFix(shape, 24, 0).returned, false);
  // A refusal breaks the stretch: 12 clean, a refusal, 12 clean carries the evidence of 1 in 25 and closes nothing.
  const broken = `${"p".repeat(12)}r${"p".repeat(12)}`;
  assert.ok(health.sequentialCloseEvidence(1, 25, level).closes, "its evidence crosses the threshold");
  assert.equal(afterFixInOrder(shape, broken).returned, false, "12, a refusal, 12: no stretch of 25");
  assert.equal(afterFixInOrder(shape, `${"p".repeat(5)}r${"p".repeat(19)}`).returned, false, "5, a refusal, 19: no stretch of 25");
  const back = afterFix(shape, 25, 0);
  assert.equal(back.returned, true, "25 unbroken");
  assert.equal(back.test?.kind, "sequential");
});

test("a storm that came and went is measured at the rate across the whole incident", () => {
  // The sequential test's null is the lower of the newest regressed level's exact lower bound and the whole window's:
  // the newest regressed sha refused 3 of 3, but clean shas sat between the regressed ones, so the clean stretch must
  // beat the window's lower rate.
  const sequentialAt = (shape: ReturnType<typeof incidentAt>) => {
    for (let n = 1; n <= 2_000; n++) { const back = afterFix(shape, n, 0); if (back.test?.kind === "sequential") return { n, back }; }
    return null;
  };
  const steady = incidentAt({ k: 3, n: 3 });
  const comesAndGoes = incidentAt({ k: 3, n: 3 }, [{ clean: 20, refused: 3 }]);
  const a = sequentialAt(steady)!;
  const window = health.sequentialCloseEvidence(0, 1, { k: 6, n: 26 }).levelLower;
  const newest = health.sequentialCloseEvidence(0, 1, { k: 3, n: 3 }).levelLower;
  assert.ok(window < newest, "the window's lower bound is the lower");
  assert.equal(afterFix(comesAndGoes, a.n, 0).returned, false, "the clean stretch that closes a steady storm does not close this one");
  // Every sequential close of the intermittent storm is measured at the window's bound, and none comes before the
  // window allows (the interval test, origin/main's and unchanged, still closes it on the newest sha's level).
  const windowFirst = Array.from({ length: 2_000 }, (_, i) => i + 1).find((n) => health.sequentialCloseEvidence(0, n, { k: 6, n: 26 }).closes)!;
  for (let n = 1; n <= 2_000; n++) {
    const back = afterFix(comesAndGoes, n, 0);
    if (back.test?.kind !== "sequential") continue;
    assert.ok(n >= windowFirst, `a sequential close at ${n}, the window allows ${windowFirst}`);
    assert.equal(back.test.levelLower, window);
  }
  const b = closesAt(comesAndGoes, 0, 2_000, 1)!;
  assert.ok(b.n > a.n, `the intermittent storm needs a longer clean stretch (${b.n} against ${a.n})`);
  // A long storm, a lull, then a short burst: the window reads lower than the burst, but its bound does not, so the
  // null stays the newest level's. Neither shape is held to a higher rate than the same bursts with no gap.
  const lullThenBurst = incidentAt({ k: 20, n: 20 }, [{ clean: 19, refused: 3 }]);
  const noGap = incidentAt({ k: 20, n: 20 }, [{ clean: 0, refused: 3 }]);
  const lull = sequentialAt(lullThenBurst)!;
  const gapless = sequentialAt(noGap)!;
  assert.ok(lull.n >= gapless.n, `came and went at ${lull.n}, no gap at ${gapless.n}`);
  assert.equal(lull.back.test?.kind === "sequential" && lull.back.test.levelLower, newest);
});

test("a total outage still closes no later than the interval test closes it", () => {
  const shape = incidentAt({ k: 3, n: 3 });
  const first = closesAt(shape, 0, 2_000, 1)!;
  assert.equal(first.test, "sequential");
  let interval = 0;
  for (let n = first.n; n <= 2_000 && interval === 0; n++) if (afterFix(shape, n, 0).test?.kind === "interval") interval = n;
  assert.ok(interval > first.n, `the sequential close (${first.n}) comes before the interval close (${interval})`);
  // A long total outage: the interval close is origin/main's and unchanged, so the floor on the sequential test (30
  // unbroken clean reviews) never holds it open past the point the interval test closes it.
  const long = incidentAt({ k: 30, n: 30 });
  const closed = closesAt(long, 0, 2_000, 1)!;
  assert.ok(closed.n < 30, `closes at ${closed.n}, before a 30-review clean stretch`);
  assert.equal(closed.test, "interval");
});
