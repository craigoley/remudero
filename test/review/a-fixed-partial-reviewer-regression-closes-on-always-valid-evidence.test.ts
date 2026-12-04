/**
 * A FIXED PARTIAL REVIEWER REGRESSION CLOSES ON ALWAYS-VALID EVIDENCE. The normal close (returnedToBaseline) asks for the
 * current reviewer's interval, read afresh at every evaluation and at the family tail over thousands of shas, to sit
 * wholly below the regressed level's. A total outage clears that in tens of reviews; a PARTIAL regression measured against
 * a steady background of by-design refusals needs tens of thousands, or never clears (W1-T13393 measured 10,063 clean
 * reviews for a 1 in 21 level, and no close at all at a background of 0.3% or more), so a fixed incident stays open and
 * keeps blaming a merge. The close now also takes a one-sided sequential test of "the fix did not work" (the post-fix rate
 * for each next outcome, conditional on the previous outcomes, is at least the regressed level's exact lower bound).
 * The mixture is a nonnegative supermartingale under that null. The first-passage bound is computed deterministically.
 * The production close also requires direct successful reviews of the previously failing PR heads.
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

/** One reviewer code SHA whose units complete in pattern order: "p" is a post and "r" a setup refusal. */
function patternRecord(sha: string, seq: number, pattern: string, retested: string[] = []): ShaRecord {
  const units: ShaRecord["units"] = {};
  const unitOutcomeAt: NonNullable<ShaRecord["unitOutcomeAt"]> = {};
  const unitFirstCounted: NonNullable<ShaRecord["unitFirstCounted"]> = {};
  const firstSeen = tick();
  let posted = 0, refused = 0;
  for (const [i, c] of [...pattern].entries()) {
    const fresh = `${PULL}/${seq * 10_000 + i}#${sha}`;
    const unit = c === "p" ? retested[posted++] ?? fresh : fresh;
    units[unit] = c === "r" ? "setup-refused" : "posted";
    unitOutcomeAt[unit] = tick();
    unitFirstCounted[unit] = { at: unitOutcomeAt[unit]!, failed: c === "r" };
    if (c === "r") refused += 1;
  }
  return { sha, seq, firstSeen, healed: false, units, unitOutcomeAt, unitFirstCounted, reasons: refused > 0 ? { "head-task-metadata-unavailable": refused } : {} };
}

function shaRecord(sha: string, seq: number, posted: number, refused: number, regressedAt?: string): ShaRecord {
  return { ...patternRecord(sha, seq, `${"p".repeat(posted)}${"r".repeat(refused)}`), regressedAt };
}

function affectedHeads(state: health.ReviewerHealthState): string[] {
  return Object.values(state.shas).flatMap((rec) =>
    Object.keys(rec.units).filter((unit) => rec.units[unit] === "setup-refused"));
}

/**
 * An incident opened on one regressed sha at `level` (k of n), against a pre-incident baseline that carries the steady
 * background of by-design refusals (16 of 5267, 0.3%). `between` adds clean shas between further regressed shas, so the
 * incident's whole window reads a lower rate than its newest regressed sha.
 */
function incidentAt(level: { k: number; n: number }, between: Array<{ clean: number; refused: number; burstClean?: number }> = []) {
  const state = health.emptyReviewerHealthState();
  state.pooled = { k: 16, n: 5267, shas: 1475 };
  state.seq = 1475;
  state.seededAt = "2026-10-21T17:59:26.272Z";
  state.cursor = { liveOffset: 0 };
  const add = (rec: ShaRecord): ShaRecord => { state.shas[rec.sha] = rec; state.seq = rec.seq; return rec; };
  const onset = add(shaRecord(fake(`onset-${level.k}-${level.n}`), state.seq + 1, level.n - level.k, level.k, tick()));
  for (const [i, gap] of between.entries()) {
    add(shaRecord(fake(`between-clean-${i}`), state.seq + 1, gap.clean, 0));
    add(shaRecord(fake(`between-regressed-${i}`), state.seq + 1, gap.burstClean ?? 0, gap.refused, tick()));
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
function afterFixInOrder(shape: ReturnType<typeof incidentAt>, pattern: string, retested = affectedHeads(shape.state), ordered?: string[]) {
  const s = structuredClone(shape.state);
  const fixed = fake("fixed-pattern");
  s.shas[fixed] = patternRecord(fixed, s.seq + 1, pattern, retested);
  return health.returnedToBaseline(s, s.incident!, fixed, ordered === undefined ? undefined : [...ordered, fixed]);
}

/** The current reviewer after the fix: clean reviews, then the remaining background refusals. */
function afterFix(shape: ReturnType<typeof incidentAt>, posted: number, refused: number) {
  return afterFixInOrder(shape, `${"p".repeat(posted)}${"r".repeat(refused)}`);
}

/** Git over one first-parent chain of reviewer code, oldest first. */
function chainGit(chain: string[]): health.GitText {
  return async (args) => {
    if (args[0] === "merge-base" && args[1] === "--octopus") {
      const at = args.slice(2).map((sha) => chain.indexOf(sha));
      if (at.some((i) => i < 0)) throw new Error("unknown commit");
      return chain[Math.min(...at)]!;
    }
    if (args[0] === "rev-list" && args[1] === "--ancestry-path") {
      const [from, to] = args.at(-1)!.split("..");
      return chain.slice(chain.indexOf(from!) + 1, chain.indexOf(to!) + 1).join("\n");
    }
    throw new Error(`no git in this fixture: ${args[0]}`);
  };
}

/** A two-SHA opening: a parent and its descendant both regressed. `parentLate` records the descendant's first result
 *  first, as a shadow that spans a main advance can. Returns the state and the code chain through a fixed SHA. */
function parentAndDescendant(parentLate: boolean, parent = { posted: 0, refused: 2 }, descendant = { posted: 0, refused: 2 }) {
  const shape = incidentAt({ k: parent.refused, n: parent.posted + parent.refused });
  const state = shape.state;
  const p = state.shas[shape.incident.regressedSha]!;
  const d = shaRecord(fake(`descendant-${parentLate}-${descendant.refused}`), 0, descendant.posted, descendant.refused, tick());
  // Record order: the descendant first when the parent's results finish late.
  const first = parentLate ? d : p, second = parentLate ? p : d;
  first.seq = state.seq;
  second.seq = state.seq + 1;
  state.seq += 1;
  state.shas[d.sha] = d;
  // Each SHA keeps the level it regressed at, whichever recorded first.
  for (const [rec, own] of [[p, parent], [d, descendant]] as const) {
    rec.regressedRun = { k: own.refused, n: own.posted + own.refused, shas: 1, since: null };
  }
  const k = parent.refused + descendant.refused, n = k + parent.posted + descendant.posted;
  const incident = state.incident!;
  incident.regressedSeq = first.seq;
  incident.regressedSha = first.sha;
  incident.openingRunFrom = first.seq;
  incident.evidence = { ...incident.evidence, sha: second.sha, k, n, run: { shas: 2, since: null } };
  return { shape, parent: p, descendant: d, chain: [fake("before-incident"), p.sha, d.sha] };
}

/** A 4 of 8 opening, a lull, and a second burst whose 4 of 5 run pools an older SHA's late refusals. The older SHA is a
 *  code ancestor of the opening SHA and its own 2 of 2 never read regressed, but it first records between the bursts. */
function pooledAncestor(retried = false) {
  const shape = incidentAt({ k: 4, n: 8 });
  const state = shape.state;
  const opening = state.shas[shape.incident.regressedSha]!;
  const lull = shaRecord(fake("pooled-lull"), ++state.seq, 1, 0);
  const older = shaRecord(fake("pooled-older"), ++state.seq, 0, 2);
  older.unitFailureAt = { ...older.unitOutcomeAt }; // As ingestion records each refusal's time.
  const burst = shaRecord(fake("pooled-burst"), ++state.seq, 1, 2, tick());
  burst.regressedRun = { k: 4, n: 5, shas: 2, since: lull.sha };
  for (const rec of [lull, older, burst]) state.shas[rec.sha] = rec;
  if (retried) {
    // A routine retry posts both of the older SHA's refused heads again on that same SHA after the burst was judged.
    health.ingestReviewerHealthRows(state, Object.keys(older.units).map((unit) => {
      const [pr_url, head_sha] = unit.split("#");
      return { pr_url, head_sha, reviewer_code_sha: older.sha, ts: tick(), step: "review.posted" };
    }));
  }
  return { shape, opening, lull, older, burst, chain: [fake("before-pooled"), older.sha, opening.sha, lull.sha, burst.sha] };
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

  // An incremental checkpoint written before timestamps existed has one post on a newer SHA. Its absence of
  // ordering evidence doesn't invalidate the fresh outcomes recorded after the upgrade.
  const legacy = shaRecord(fake("legacy-clean-prefix"), ++shape.state.seq, 1, 0);
  delete legacy.unitOutcomeAt;
  delete legacy.unitFirstCounted;
  shape.state.shas[legacy.sha] = legacy;
  const refused = Math.floor((closed.n * 6) / 1000);
  assert.equal(afterFix(shape, closed.n - refused, refused).test?.kind, "sequential");

  // A whole checkpoint from before completion times were kept: the five refusals are undated, and all five heads
  // already posted on newer code before the upgrade. Those saved retests count; only the fresh dated outcomes form the
  // clean stretch, so the incident closes where the dated control does.
  const upgraded = incidentAt({ k: 5, n: 100 });
  const onset = upgraded.state.shas[upgraded.incident.regressedSha]!;
  delete onset.unitOutcomeAt;
  delete onset.unitFirstCounted;
  const saved = patternRecord(fake("legacy-retests"), ++upgraded.state.seq, "ppppp", affectedHeads(upgraded.state));
  delete saved.unitOutcomeAt;
  delete saved.unitFirstCounted;
  upgraded.state.shas[saved.sha] = saved;
  assert.equal(afterFixInOrder(upgraded, `${"p".repeat(closed.n - refused)}${"r".repeat(refused)}`, []).test?.kind, "sequential",
    `the saved retests count, and the dated outcomes close it at ${closed.n}`);

  // A shadow that spans a main advance can refuse an affected head on the regressed SHA after that head already posted on
  // the fixed SHA. The head's next post on the fixed SHA retests it again; its first post must not stand in for it.
  const replay = structuredClone(shape.state);
  delete replay.shas[legacy.sha];
  const fixedSha = fake("fixed-retried");
  const heads = affectedHeads(replay);
  const row = (sha: string, unit: string, failed = false) => {
    const [pr_url, head_sha] = unit.split("#");
    return { ts: tick(), reviewer_code_sha: sha, pr_url, head_sha,
      step: failed ? "shadow.review.semantic_setup_refused" : "shadow.review.shadow_verdict" };
  };
  health.ingestReviewerHealthRows(replay, [
    ...heads.map((unit) => row(fixedSha, unit)),
    row(replay.incident!.regressedSha, heads[0]!, true),
    row(fixedSha, heads[0]!),
    ...Array.from({ length: clean.n }, (_, i) => row(fixedSha, `${PULL}/${90_000 + i}#${fake(`retried-${i}`)}`)),
  ]);
  assert.equal(health.returnedToBaseline(replay, replay.incident!, fixedSha).test?.kind, "sequential",
    "the newest post on the fixed SHA retests the head after its late refusal");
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

  // Sample 800 first attempts, with nine refusals near the null rate. A successful retry on the
  // same SHA revalidates the head, but the first refusal still belongs to the sample.
  const level = { k: 5, n: 100 };
  const { state, incident } = incidentAt(level);
  const current = fake("first-attempts");
  const retested = affectedHeads(state);
  const rows = [];
  for (let i = 0; i < 800; i++) {
    const [pr_url, head_sha] = (retested[i] ?? `${PULL}/${90_000 + i}#${current}`).split("#");
    const base = { reviewer_code_sha: current, pr_url, head_sha };
    if (i > 0 && i <= 630 && i % 70 === 0) rows.push({ ...base, step: "review.semantic_setup_refused", ts: tick() });
    rows.push({ ...base, step: "review.posted", ts: tick() });
  }
  health.ingestReviewerHealthRows(state, rows);
  assert.deepEqual(health.shaCounts(state.shas[current]!), { k: 0, n: 800 }, "the interval path still credits retries");
  assert.equal(health.sequentialCloseEvidence(0, 800, level).closes, true, "dropping refusals would close");
  assert.equal(health.sequentialCloseEvidence(9, 800, level).closes, false);
  assert.equal(health.returnedToBaseline(state, incident, current).returned, false, "retry successes do not erase trials");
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

test("the sequential close requires successful reviews of the affected PR heads on later unhealed code", async () => {
  const shape = incidentAt({ k: 20, n: 25 });
  const retested = affectedHeads(shape.state);
  const clean = "p".repeat(25);
  assert.equal(afterFixInOrder(shape, clean, []).returned, false, "unaffected reviews cannot establish recovery");
  assert.equal(afterFixInOrder(shape, clean, retested.slice(1)).returned, false, "one affected head still lacks evidence");
  assert.equal(afterFixInOrder(shape, clean, retested).test?.kind, "sequential");

  const [pr_url, head_sha] = retested[0]!.split("#");
  const original = { pr_url, head_sha, reviewer_code_sha: shape.incident.regressedSha };
  health.ingestReviewerHealthRows(shape.state, [
    { ...original, ts: tick(), step: "review.semantic_setup_refused" },
    { ...original, ts: tick(), step: "review.posted" },
  ]);
  assert.equal(afterFixInOrder(shape, clean, retested.slice(1)).returned, false,
    "a later post on the original SHA does not erase the affected case");
  assert.equal(afterFixInOrder(shape, clean, retested).test?.kind, "sequential");

  const legacy = patternRecord(fake("legacy-post"), ++shape.state.seq, "p", retested);
  delete legacy.unitOutcomeAt;
  delete legacy.unitFirstCounted;
  shape.state.shas[legacy.sha] = legacy;
  assert.equal(health.returnedToBaseline(shape.state, shape.incident, legacy.sha).returned, false,
    "a legacy state without completion times cannot prove an unbroken stretch");
  health.ingestReviewerHealthRows(shape.state, Object.keys(legacy.units).map((unit) => {
    const [pr_url, head_sha] = unit.split("#");
    return { pr_url, head_sha, reviewer_code_sha: legacy.sha, ts: tick(), step: "review.posted" };
  }));
  assert.equal(afterFixInOrder(shape, clean, retested.slice(1)).test?.kind, "sequential",
    "new terminal rows for the same heads revalidate them, and fresh trials establish the clean stretch");
  legacy.unitOutcomeAt![retested[0]!] = "";
  assert.equal(afterFixInOrder(shape, clean, retested.slice(1)).returned, false,
    "an invalid completion time in new data is not a trustworthy observation");

  const run = incidentAt({ k: 3, n: 3 });
  const trigger = run.state.shas[run.incident.regressedSha]!;
  const early = shaRecord(fake("early-run-contributor"), trigger.seq - 1, 0, 0);
  const firstUnit = affectedHeads(run.state)[0]!;
  early.units[firstUnit] = trigger.units[firstUnit]!;
  early.unitOutcomeAt![firstUnit] = trigger.unitOutcomeAt![firstUnit]!;
  delete trigger.units[firstUnit];
  delete trigger.unitOutcomeAt![firstUnit];
  run.state.shas[early.sha] = early;
  run.incident.evidence.run = { shas: 2, since: null };
  const laterHeads = affectedHeads(run.state).filter((unit) => unit !== firstUnit);
  assert.equal(afterFixInOrder(run, "p".repeat(39), laterHeads).returned, false,
    "the first SHA in the opening run supplied an affected head");
  assert.equal(afterFix(run, 39, 0).test?.kind, "sequential");

  // A same-SHA retry that posted before failure times were kept overwrote the refused head's class. Its carry record
  // still names the failure, so that head must post on newer code too.
  const retried = incidentAt({ k: 20, n: 25 });
  const regressedSha = retried.incident.regressedSha;
  const [overwritten, ...others] = affectedHeads(retried.state);
  const onsetRec = retried.state.shas[regressedSha]!;
  const refusedAt = onsetRec.unitOutcomeAt![overwritten!]!;
  onsetRec.units[overwritten!] = "posted";
  delete onsetRec.unitOutcomeAt;
  delete onsetRec.unitFirstCounted;
  retried.state.carriedFailures = { [overwritten!]: { "head-task-metadata-unavailable": { sha: regressedSha, at: refusedAt, postedAt: tick() } } };
  assert.equal(afterFixInOrder(retried, "p".repeat(25), others).returned, false, "19 of 20 heads retested is not enough");
  assert.equal(afterFixInOrder(retried, "p".repeat(25), [...others, overwritten!]).test?.kind, "sequential");

  const moved = structuredClone(retried);
  moved.state.shas[regressedSha]!.unitFailureAt = { [overwritten!]: refusedAt }; // Recovered from the retained ledger.
  const later = patternRecord(fake("moved-carry"), ++moved.state.seq, "");
  const refusedAgainAt = tick();
  later.units[overwritten!] = "setup-refused";
  moved.state.shas[later.sha] = later;
  moved.state.carriedFailures![overwritten!]!["head-task-metadata-unavailable"] = { sha: later.sha, at: refusedAgainAt };
  assert.equal(afterFixInOrder(moved, "p".repeat(25), others).returned, false,
    "the later refusal does not make the old case disappear from revalidation");
  assert.equal(afterFixInOrder(moved, "p".repeat(25), [...others, overwritten!]).test?.kind, "sequential");

  const incomplete = structuredClone(run);
  delete incomplete.state.shas[early.sha];
  assert.equal(afterFix(incomplete, 39, 0).returned, false,
    "an older checkpoint that already pooled a contributor cannot prove recovery");

  const lateIntermediate = incidentAt({ k: 3, n: 3 }, [{ clean: 0, refused: 3 }]);
  const order = Object.keys(lateIntermediate.state.shas);
  const intermediate = shaRecord(fake("late-intermediate-refusal"), ++lateIntermediate.state.seq, 0, 1);
  lateIntermediate.state.shas[intermediate.sha] = intermediate;
  order.splice(1, 1, intermediate.sha);
  const head = Object.keys(intermediate.units)[0]!;
  const recovered = affectedHeads(lateIntermediate.state);
  assert.equal(afterFixInOrder(lateIntermediate, "p".repeat(39), recovered.filter((unit) => unit !== head), order).returned, false,
    "an intermediate SHA's late refusal requires a retest");
  assert.equal(afterFixInOrder(lateIntermediate, "p".repeat(39), recovered, order).test?.kind, "sequential");

  // The parent that opened the incident can finish its refusals after its descendant's first refusal. Code order starts at
  // their common ancestor, so the parent's heads still need a retest whichever result was recorded first.
  for (const parentLate of [false, true]) {
    const { shape: pair, parent, descendant, chain } = parentAndDescendant(parentLate);
    const state = structuredClone(pair.state);
    const fixed = fake(`fixed-after-pair-${parentLate}`);
    state.shas[fixed] = patternRecord(fixed, ++state.seq, "p", []);
    const ordered = await health.sequentialCodeOrder(state, state.incident!, fixed, chainGit([...chain, fixed]));
    assert.deepEqual(ordered, [parent.sha, descendant.sha, fixed], "the parent stays in the window");
    const parentHeads = Object.keys(parent.units), descendantHeads = Object.keys(descendant.units);
    const closesWith = (retested: string[], n: number) => {
      state.shas[fixed] = patternRecord(fixed, state.shas[fixed]!.seq, "p".repeat(n), retested);
      return health.returnedToBaseline(state, state.incident!, fixed, ordered).test?.kind;
    };
    const n = Array.from({ length: 400 }, (_, i) => i + 1).find((m) => closesWith([...parentHeads, ...descendantHeads], m) === "sequential");
    assert.ok(n !== undefined, "it closes once every head is retested");
    for (const m of [n, n * 4]) {
      assert.notEqual(closesWith(descendantHeads, m), "sequential", `the parent's untested heads keep it open at ${m} (parent late: ${parentLate})`);
    }
  }

  // The second burst's 4 of 5 run pools an older SHA's two late refusals, though that SHA's own sample never read regressed.
  // It is a code ancestor of the opening SHA, so the window starts there and its heads need a retest too.
  // A retry that posts the older SHA's heads again on that same SHA moves their completion times past the burst, but
  // their first trials still pooled into the run, and a post on the original SHA is no retest on later code.
  for (const retried of [false, true]) {
    const { shape: pooledShape, older, opening, lull, burst, chain } = pooledAncestor(retried);
    const state = structuredClone(pooledShape.state);
    const fixed = fake(`fixed-after-pooled-ancestor-${retried}`);
    state.shas[fixed] = patternRecord(fixed, ++state.seq, "p", []);
    const ordered = await health.sequentialCodeOrder(state, state.incident!, fixed, chainGit([...chain, fixed]));
    assert.deepEqual(ordered, [older.sha, opening.sha, lull.sha, burst.sha, fixed], "the pooled ancestor starts the window");
    const olderHeads = Object.keys(older.units);
    const otherHeads = affectedHeads(state).filter((unit) => !olderHeads.includes(unit));
    const closesWith = (retested: string[], m: number) => {
      state.shas[fixed] = patternRecord(fixed, state.shas[fixed]!.seq, "p".repeat(m), retested);
      return health.returnedToBaseline(state, state.incident!, fixed, ordered).test?.kind;
    };
    const n = Array.from({ length: 400 }, (_, i) => i + 1).find((m) => closesWith([...olderHeads, ...otherHeads], m) === "sequential");
    assert.ok(n !== undefined, "it closes once every head is retested");
    for (const m of [n, n * 4]) {
      assert.notEqual(closesWith(otherHeads, m), "sequential", `the pooled ancestor's untested heads keep it open at ${m} (retried: ${retried})`);
    }
  }

  // A commit between the bursts can post before the opening SHA's first result, so it is recorded before onset, and then
  // refuse another head between the bursts. It is on the incident's code path, so that head needs a retest.
  const bursts = incidentAt({ k: 3, n: 3 }, [{ clean: 0, refused: 3 }]);
  const [onsetSha, , burstSha] = Object.keys(bursts.state.shas);
  const between = bursts.state.shas[Object.keys(bursts.state.shas)[1]!]!;
  const recordedEarly = patternRecord(fake("posted-before-onset"), bursts.state.shas[onsetSha!]!.seq - 1, "pr");
  delete bursts.state.shas[between.sha];
  bursts.state.shas[recordedEarly.sha] = recordedEarly;
  const refusedBetween = Object.keys(recordedEarly.units).find((unit) => recordedEarly.units[unit] === "setup-refused")!;
  const fixedAfterBursts = fake("fixed-after-early-intermediate");
  const pathRun = structuredClone(bursts.state);
  pathRun.shas[fixedAfterBursts] = patternRecord(fixedAfterBursts, ++pathRun.seq, "p", []);
  const path = await health.sequentialCodeOrder(pathRun, pathRun.incident!, fixedAfterBursts,
    chainGit([fake("before-bursts"), onsetSha!, recordedEarly.sha, burstSha!, fixedAfterBursts]));
  assert.deepEqual(path, [onsetSha, recordedEarly.sha, burstSha, fixedAfterBursts], "a commit recorded before onset stays on the path");
  const burstHeads = affectedHeads(pathRun).filter((unit) => unit !== refusedBetween);
  const closesOn = (retested: string[], m: number) => {
    pathRun.shas[fixedAfterBursts] = patternRecord(fixedAfterBursts, pathRun.shas[fixedAfterBursts]!.seq, "p".repeat(m), retested);
    return health.returnedToBaseline(pathRun, pathRun.incident!, fixedAfterBursts, path).test?.kind;
  };
  const m = Array.from({ length: 400 }, (_, i) => i + 1).find((c) => closesOn([...burstHeads, refusedBetween], c) === "sequential");
  assert.ok(m !== undefined, "it closes once the head refused between the bursts is retested");
  assert.notEqual(closesOn(burstHeads, m), "sequential", "and not before");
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
  // Replay a late refusal on the older reviewer SHA after a newer SHA has already posted twice.
  const state = structuredClone(shape.state);
  const older = fake("older-shadow");
  const newer = fake("newer-shadow");
  const retested = affectedHeads(state);
  const shadowOutcome = (sha: string, unit: string, failed = false) => {
    const [pr_url, head_sha] = unit.split("#");
    return { ts: tick(), reviewer_code_sha: sha, pr_url, head_sha,
      step: failed ? "shadow.review.semantic_setup_refused" : "shadow.review.shadow_verdict" };
  };
  const fresh = (i: number): string => `${PULL}/${80_000 + i}#${fake(`shadow-${i}`)}`;
  health.ingestReviewerHealthRows(state, [
    shadowOutcome(older, retested[0]!),
    shadowOutcome(newer, retested[1]!),
    shadowOutcome(older, fresh(0), true),
    ...retested.slice(2).map((unit) => shadowOutcome(newer, unit)),
    ...Array.from({ length: 6 }, (_, i) => shadowOutcome(newer, fresh(i + 1))),
  ]);
  assert.ok(health.sequentialCloseEvidence(1, 27, level).closes);
  assert.equal(health.returnedToBaseline(state, state.incident!, newer).returned, false, "the late refusal leaves a clean stretch of only 24");
  health.ingestReviewerHealthRows(state, [shadowOutcome(newer, fresh(8))]);
  assert.equal(health.returnedToBaseline(state, state.incident!, newer).test?.kind, "sequential");

  // A later refusal can also complete on the regressed SHA itself. It cannot supply newer-code
  // rate evidence, but neither side of that refusal should be joined into one clean stretch.
  const late = structuredClone(shape.state);
  late.pooled = { k: 16, n: 5267, shas: 147_500 }; // Leave room for the sequential close after a fresh stretch.
  const regressed = late.incident!.regressedSha;
  health.ingestReviewerHealthRows(late, [
    ...retested.slice(0, 12).map((unit) => shadowOutcome(newer, unit)),
    shadowOutcome(regressed, retested[12]!, true),
    ...retested.slice(12).map((unit) => shadowOutcome(newer, unit)),
    ...Array.from({ length: 5 }, (_, i) => shadowOutcome(newer, fresh(i))),
  ]);
  assert.equal(health.returnedToBaseline(late, late.incident!, newer).returned, false, "twelve plus thirteen are separate");
  health.ingestReviewerHealthRows(late, Array.from({ length: 12 }, (_, i) => shadowOutcome(newer, fresh(i + 5))));
  assert.equal(health.returnedToBaseline(late, late.incident!, newer).test?.kind, "sequential");

  const carried = structuredClone(shape.state);
  const previous = shaRecord(fake("previous-carried-refusal"), shape.incident.regressedSeq - 1, 0, 0);
  carried.shas[previous.sha] = previous;
  const unresolved = retested[12]!;
  carried.carriedFailures = { [unresolved]: { "head-task-metadata-unavailable": {
    sha: carried.incident!.regressedSha, at: carried.shas[carried.incident!.regressedSha]!.unitOutcomeAt![unresolved]!,
  } } };
  health.ingestReviewerHealthRows(carried, [
    ...retested.slice(0, 12).map((unit) => shadowOutcome(newer, unit)),
    { ...shadowOutcome(previous.sha, unresolved, true), reason: "head-task-metadata-unavailable" },
    ...retested.slice(12).map((unit) => shadowOutcome(newer, unit)),
    ...Array.from({ length: 5 }, (_, i) => shadowOutcome(newer, fresh(i))),
  ]);
  assert.equal(carried.shas[previous.sha]?.units[unresolved], "carried");
  assert.equal(health.returnedToBaseline(carried, carried.incident!, newer).returned, false,
    "a carried refusal still interrupted the stretch on the older code");

  // A later rated refusal must not replace the first interruption on the same older SHA.
  const twoRefusals = structuredClone(shape.state);
  health.ingestReviewerHealthRows(twoRefusals, [
    shadowOutcome(older, retested[0]!),
    ...retested.slice(1, 12).map((unit) => shadowOutcome(newer, unit)),
    shadowOutcome(older, retested[0]!, true),
    ...retested.slice(12).map((unit) => shadowOutcome(newer, unit)),
    ...Array.from({ length: 5 }, (_, i) => shadowOutcome(newer, fresh(i))),
  ]);
  assert.equal(health.returnedToBaseline(twoRefusals, twoRefusals.incident!, newer).returned, false);
  health.ingestReviewerHealthRows(twoRefusals, [shadowOutcome(older, fresh(20), true)]);
  assert.equal(health.returnedToBaseline(twoRefusals, twoRefusals.incident!, newer).returned, false,
    "a second refusal does not join the two earlier clean stretches");
  const back = afterFix(shape, 25, 0);
  assert.equal(back.returned, true, "25 unbroken");
  assert.equal(back.test?.kind, "sequential");
});

test("a storm that came and went is measured at the rate across the whole incident", async () => {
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
  // Two partial bursts: the lower window bound must still lengthen the clean stretch when the sample floor dominates.
  const partial = { k: 20, n: 25 };
  const gaplessPartial = incidentAt(partial, [{ clean: 0, refused: 20, burstClean: 5 }]);
  const intermittentPartial = incidentAt(partial, [{ clean: 8, refused: 20, burstClean: 5 }]);
  // A larger comparison family (more SHAs, the same background rate) delays the independent interval test in both replays.
  for (const shape of [gaplessPartial, intermittentPartial]) {
    shape.state.pooled = { k: 16, n: 5267, shas: 14_750_000 };
  }
  const partialClose = sequentialAt(gaplessPartial);
  const intermittentClose = sequentialAt(intermittentPartial);
  assert.ok(partialClose && intermittentClose && intermittentClose.n > partialClose.n,
    "the lower bound lengthens the clean stretch after every affected head is verified");

  // The required look can tie after rounding even when the bounds differ. Five posts between two 3/3
  // bursts still distinguish the closes.
  const twoBursts = incidentAt({ k: 3, n: 3 }, [{ clean: 0, refused: 3 }]);
  const fiveBetween = incidentAt({ k: 3, n: 3 }, [{ clean: 5, refused: 3 }]);
  const gaplessLook = sequentialAt(twoBursts)!;
  const withGap = sequentialAt(fiveBetween)!;
  assert.equal(gaplessLook.n, 39);
  assert.ok(withGap.n > gaplessLook.n);
  // The same five posts on the first regressed SHA, after its own burst, lower the window's bound just as much
  // (6 of 11), so they take the extra look too.
  const postsOnFirst = incidentAt({ k: 3, n: 8 }, [{ clean: 0, refused: 3 }]);
  assert.equal(sequentialAt(postsOnFirst)!.n, withGap.n);

  // Both window bounds can already be lower than the newest burst's bound. A single post
  // between those partial bursts still has to make the recovery strictly later.
  const partialGapless = incidentAt({ k: 4, n: 8 }, [{ clean: 0, refused: 12, burstClean: 5 }]);
  const partialGap = incidentAt({ k: 4, n: 8 }, [{ clean: 1, refused: 12, burstClean: 5 }]);
  const withoutLull = sequentialAt(partialGapless);
  const withLull = sequentialAt(partialGap);
  assert.ok(withoutLull && withLull && withLull.n > withoutLull.n);

  const actualPath = Object.keys(partialGap.state.shas);
  const lateGap = partialGap.state.shas[actualPath[1]!]!;
  lateGap.seq = ++partialGap.state.seq;
  assert.equal(afterFixInOrder(partialGap, "p".repeat(withoutLull.n), affectedHeads(partialGap.state), actualPath).returned, false,
    "an intervening post belongs to the window even if it first records its SHA after the burst");
  assert.equal(afterFixInOrder(partialGap, "p".repeat(withLull.n), affectedHeads(partialGap.state), actualPath).test?.kind, "sequential");

  // A post on the newest burst SHA also lengthens the clean requirement. The older burst had
  // an ordinary post too, so both cases must measure their whole windows.
  const newerWithout = incidentAt({ k: 3, n: 4 }, [{ clean: 0, refused: 9 }]);
  const newerWith = incidentAt({ k: 3, n: 4 }, [{ clean: 0, refused: 9, burstClean: 1 }]);
  const withoutNewestLull = sequentialAt(newerWithout);
  const withNewestLull = sequentialAt(newerWith);
  assert.ok(withoutNewestLull && withNewestLull && withNewestLull.n > withoutNewestLull.n);

  // The opening SHA's 2 of 2 can finish after its descendant's first refusal. Measured in code order from their common
  // ancestor, the window and its bound are the same as when the results arrive in code order.
  const measured = await Promise.all([false, true].map(async (parentLate) => {
    const { shape: pair, parent, descendant, chain } = parentAndDescendant(parentLate, { posted: 0, refused: 2 }, { posted: 4, refused: 4 });
    const state = structuredClone(pair.state);
    const fixed = fake(`fixed-after-storm-${parentLate}`);
    state.shas[fixed] = patternRecord(fixed, ++state.seq, "p", []);
    const ordered = (await health.sequentialCodeOrder(state, state.incident!, fixed, chainGit([...chain, fixed])))!;
    assert.deepEqual(ordered, [parent.sha, descendant.sha, fixed]);
    const heads = affectedHeads(state);
    const at = (path: string[]) => {
      for (let n = 1; n <= 2_000; n++) {
        state.shas[fixed] = patternRecord(fixed, state.shas[fixed]!.seq, "p".repeat(n), heads);
        const back = health.returnedToBaseline(state, state.incident!, fixed, path);
        if (back.test?.kind === "sequential") return { n, levelLower: back.test.levelLower };
      }
      return null;
    };
    return { inOrder: at(ordered), withoutParent: at([descendant.sha, fixed]) };
  }));
  assert.ok(measured[0]!.inOrder !== null);
  assert.deepEqual(measured[1]!.inOrder, measured[0]!.inOrder, "a late parent is measured as if it had arrived in code order");
  assert.notDeepEqual(measured[1]!.withoutParent, measured[0]!.inOrder, "dropping the parent would measure a different window");

  // The post between the 4 of 8 and 12 of 17 bursts can finish before the opening SHA's first result, so it is recorded
  // before onset. It is still on the code path between the bursts and lowers the window's bound, as in the in-order run.
  const postedFirst = incidentAt({ k: 4, n: 8 }, [{ clean: 1, refused: 12, burstClean: 5 }]);
  const [opening, lullSha, secondBurst] = Object.keys(postedFirst.state.shas);
  postedFirst.state.shas[lullSha!]!.seq = postedFirst.state.shas[opening!]!.seq - 1;
  const fixedAfterLull = fake("fixed-after-early-lull");
  const lullState = structuredClone(postedFirst.state);
  lullState.shas[fixedAfterLull] = patternRecord(fixedAfterLull, ++lullState.seq, "p", []);
  const lullPath = (await health.sequentialCodeOrder(lullState, lullState.incident!, fixedAfterLull,
    chainGit([fake("before-lull"), opening!, lullSha!, secondBurst!, fixedAfterLull])))!;
  assert.deepEqual(lullPath, [opening, lullSha, secondBurst, fixedAfterLull]);
  const lullHeads = affectedHeads(lullState);
  let lullClose: number | undefined;
  for (let n = 1; n <= 2_000 && lullClose === undefined; n++) {
    lullState.shas[fixedAfterLull] = patternRecord(fixedAfterLull, lullState.shas[fixedAfterLull]!.seq, "p".repeat(n), lullHeads);
    if (health.returnedToBaseline(lullState, lullState.incident!, fixedAfterLull, lullPath).test?.kind === "sequential") lullClose = n;
  }
  assert.equal(lullClose, withLull.n, "the early post lengthens the clean stretch just as the in-order post does");
  assert.ok(lullClose > withoutLull.n);

  // An older SHA's two late refusals pooled into the second burst's 4 of 5 run, so its sample is part of the incident's
  // window although its own 2 of 2 never read regressed. The bound is the lower of the newest level's and that whole window's.
  const { shape: pooledShape, older, opening: pooledOpening, lull: pooledLull, burst, chain: pooledChain } = pooledAncestor();
  const pooledState = structuredClone(pooledShape.state);
  const fixedAfterPooled = fake("fixed-after-pooled-storm");
  pooledState.shas[fixedAfterPooled] = patternRecord(fixedAfterPooled, ++pooledState.seq, "p", []);
  const pooledPath = (await health.sequentialCodeOrder(pooledState, pooledState.incident!, fixedAfterPooled,
    chainGit([...pooledChain, fixedAfterPooled])))!;
  assert.deepEqual(pooledPath, [older.sha, pooledOpening.sha, pooledLull.sha, burst.sha, fixedAfterPooled]);
  const pooledHeads = affectedHeads(pooledState);
  const pooledAt = (path: string[]) => {
    for (let n = 1; n <= 2_000; n++) {
      pooledState.shas[fixedAfterPooled] = patternRecord(fixedAfterPooled, pooledState.shas[fixedAfterPooled]!.seq, "p".repeat(n), pooledHeads);
      const back = health.returnedToBaseline(pooledState, pooledState.incident!, fixedAfterPooled, path);
      if (back.test?.kind === "sequential") return { n, levelLower: back.test.levelLower };
    }
    return null;
  };
  const wholeWindow = Math.min(health.sequentialCloseEvidence(0, 1, { k: 8, n: 14 }).levelLower,
    health.sequentialCloseEvidence(0, 1, { k: 4, n: 5 }).levelLower);
  const pooledMeasured = pooledAt(pooledPath);
  assert.equal(pooledMeasured?.levelLower, wholeWindow, "the pooled SHA's 2 of 2 is in the window's 8 of 14");
  assert.notDeepEqual(pooledAt(pooledPath.slice(1)), pooledMeasured, "dropping the pooled SHA would measure a different window");

  // A setup refusal on a retried head is carried, so it counts 0 of 0. One that finishes late on a code ancestor of the
  // opening SHA, inside the second burst's run, supplied nothing to that run. It must not start the window and pull the
  // healthy posts recorded before onset into the window's bound.
  const carriedShape = pooledAncestor();
  const carriedState = structuredClone(carriedShape.shape.state);
  const preIncident = shaRecord(fake("pre-incident-posts"), carriedShape.opening.seq - 1, 3, 0);
  const lateCarried = patternRecord(fake("late-carried-ancestor"), carriedState.shas[carriedShape.burst.sha]!.seq, "");
  const carriedUnit = `${PULL}/39999#${lateCarried.sha}`;
  lateCarried.units[carriedUnit] = "carried";
  lateCarried.unitOutcomeAt![carriedUnit] = tick();
  carriedState.shas[carriedShape.burst.sha]!.seq += 1;
  carriedState.seq = carriedState.shas[carriedShape.burst.sha]!.seq;
  for (const rec of [preIncident, lateCarried]) carriedState.shas[rec.sha] = rec;
  const fixedAfterCarried = fake("fixed-after-late-carried");
  carriedState.shas[fixedAfterCarried] = patternRecord(fixedAfterCarried, ++carriedState.seq, "p", []);
  const carriedPath = (await health.sequentialCodeOrder(carriedState, carriedState.incident!, fixedAfterCarried,
    chainGit([fake("before-carried"), lateCarried.sha, preIncident.sha, ...carriedShape.chain.slice(1), fixedAfterCarried])))!;
  assert.deepEqual(carriedPath, [carriedShape.older.sha, carriedShape.opening.sha, carriedShape.lull.sha, carriedShape.burst.sha,
    fixedAfterCarried], "a SHA that supplied 0 of 0 to the run does not start the window");
  const carriedHeads = affectedHeads(carriedState);
  let carriedClose: { n: number; levelLower: number } | undefined;
  for (let n = 1; n <= 2_000 && carriedClose === undefined; n++) {
    carriedState.shas[fixedAfterCarried] = patternRecord(fixedAfterCarried, carriedState.shas[fixedAfterCarried]!.seq, "p".repeat(n), carriedHeads);
    const back = health.returnedToBaseline(carriedState, carriedState.incident!, fixedAfterCarried, carriedPath);
    if (back.test?.kind === "sequential") carriedClose = { n, levelLower: back.test.levelLower };
  }
  assert.equal(carriedClose?.levelLower, wholeWindow, "the healthy pre-incident posts stay out of the window's 8 of 14");

  // A routine retry posts the older SHA's refused heads again on that same SHA after the burst was judged. Their first
  // trials pooled into the burst's run, so the older SHA still starts the window and its sample stays in the bound.
  const retriedShape = pooledAncestor(true);
  const retriedState = structuredClone(retriedShape.shape.state);
  const fixedAfterRetry = fake("fixed-after-pooled-retry");
  retriedState.shas[fixedAfterRetry] = patternRecord(fixedAfterRetry, ++retriedState.seq, "p", []);
  const retriedPath = (await health.sequentialCodeOrder(retriedState, retriedState.incident!, fixedAfterRetry,
    chainGit([...retriedShape.chain, fixedAfterRetry])))!;
  assert.deepEqual(retriedPath, [retriedShape.older.sha, retriedShape.opening.sha, retriedShape.lull.sha, retriedShape.burst.sha,
    fixedAfterRetry], "a retry on the same SHA does not drop a SHA whose first trials pooled into the run");
  const retriedWindow = [retriedShape.older, retriedShape.opening, retriedShape.lull, retriedShape.burst]
    .map((rec) => health.shaCounts(retriedState.shas[rec.sha]!))
    .reduce((sum, c) => ({ k: sum.k + c.k, n: sum.n + c.n }), { k: 0, n: 0 });
  const retriedHeads = [...affectedHeads(retriedState), ...Object.keys(retriedShape.older.units)];
  let retriedClose: number | undefined;
  for (let n = 1; n <= 2_000 && retriedClose === undefined; n++) {
    retriedState.shas[fixedAfterRetry] = patternRecord(fixedAfterRetry, retriedState.shas[fixedAfterRetry]!.seq, "p".repeat(n), retriedHeads);
    const back = health.returnedToBaseline(retriedState, retriedState.incident!, fixedAfterRetry, retriedPath);
    if (back.test?.kind === "sequential") {
      retriedClose = n;
      assert.equal(back.test.levelLower, Math.min(health.sequentialCloseEvidence(0, 1, retriedWindow).levelLower,
        health.sequentialCloseEvidence(0, 1, { k: 4, n: 5 }).levelLower), `the window's ${retriedWindow.k} of ${retriedWindow.n}`);
    }
  }
  assert.ok(retriedClose !== undefined, "it closes once every head is retested");
  // An older checkpoint kept no first trials. The retry's completion and failure times are not the run's, so such a SHA
  // still counts as pooled rather than being dropped on a moved time.
  const legacyRetried = structuredClone(retriedState);
  delete legacyRetried.shas[retriedShape.older.sha]!.unitFirstCounted;
  assert.deepEqual(await health.sequentialCodeOrder(legacyRetried, legacyRetried.incident!, fixedAfterRetry,
    chainGit([...retriedShape.chain, fixedAfterRetry])), retriedPath, "a checkpoint without first trials keeps the pooled SHA");

});

test("the sequential window starts at the shas that fed each run when it was judged", async () => {
  // A refusal on a retried head is carried (0 of 0). Ingestion freezes its first trial before the carry is classified,
  // so when a later post replaces it the outcome reads as counted from that earlier time. The run named its
  // contributors when it was judged, so that sha did not feed the run and must not start the window.
  const shape = pooledAncestor();
  const state = structuredClone(shape.shape.state);
  const burst = state.shas[shape.burst.sha]!;
  burst.regressedRun = { ...burst.regressedRun!, pooled: [shape.older.sha] };
  const preIncident = shaRecord(fake("named-pre-incident-posts"), shape.opening.seq - 1, 3, 0);
  const carriedThenPosted = patternRecord(fake("carried-then-posted"), burst.seq, "p");
  const [unit] = Object.keys(carriedThenPosted.units);
  carriedThenPosted.unitFirstCounted![unit!] = { at: shape.older.unitOutcomeAt![Object.keys(shape.older.units)[0]!]!, failed: true };
  burst.seq += 1;
  state.seq = burst.seq;
  for (const rec of [preIncident, carriedThenPosted]) state.shas[rec.sha] = rec;
  const fixed = fake("fixed-after-named-run");
  state.shas[fixed] = patternRecord(fixed, ++state.seq, "p", []);
  const git = chainGit([fake("before-named"), carriedThenPosted.sha, preIncident.sha, ...shape.chain.slice(1), fixed]);
  const inCodeOrder = [shape.older.sha, shape.opening.sha, shape.lull.sha, shape.burst.sha, fixed];
  assert.deepEqual(await health.sequentialCodeOrder(state, state.incident!, fixed, git), inCodeOrder,
    "a sha the run did not name does not start the window, whatever its outcome times read now");

  // A named contributor stays a root whatever its times read now: its heads posted again on the same sha after the
  // judgment, and this checkpoint kept no first trials.
  const retried = structuredClone(state);
  const older = retried.shas[shape.older.sha]!;
  delete older.unitFirstCounted;
  for (const head of Object.keys(older.units)) {
    older.units[head] = "posted";
    older.unitOutcomeAt![head] = tick();
  }
  assert.deepEqual(await health.sequentialCodeOrder(retried, retried.incident!, fixed, git), inCodeOrder,
    "a sha the run named starts the window");

  // A contributor the checkpoint already pooled away cannot be placed in code order, so no sequential close is proved.
  const pruned = structuredClone(state);
  delete pruned.shas[shape.older.sha];
  assert.equal(await health.sequentialCodeOrder(pruned, pruned.incident!, fixed, git), undefined);

  // A run judged before contributors were named keeps reading the outcomes it could have counted by its judgment time.
  const unnamed = structuredClone(state);
  delete unnamed.shas[shape.burst.sha]!.regressedRun!.pooled;
  assert.deepEqual(await health.sequentialCodeOrder(unnamed, unnamed.incident!, fixed, git),
    [carriedThenPosted.sha, preIncident.sha, ...inCodeOrder], "an unnamed run falls back to the first trials");

  // A review that spans a main advance can record a late refusal on SHA B after SHA C, recorded later, has opened the
  // incident. B's run then reads regressed, names its code ancestor A and extends the incident. B and A are both on the
  // code path before C, so the window starts at A, not at C.
  const late = structuredClone(incidentAt({ k: 4, n: 8 }).state);
  const lateOpening = late.shas[late.incident!.regressedSha]!;
  const beforeLate = shaRecord(fake("late-regressed-pre-incident"), lateOpening.seq - 3, 3, 0);
  const lateAncestor = shaRecord(fake("late-regressed-ancestor"), lateOpening.seq - 2, 0, 2);
  const lateRegressed = shaRecord(fake("late-regressed"), lateOpening.seq - 1, 0, 2, tick());
  assert.ok(lateRegressed.regressedAt! > late.incident!.openedAt, "B regressed after the incident opened");
  lateRegressed.regressedRun = { k: 4, n: 4, shas: 2, since: beforeLate.sha, pooled: [lateAncestor.sha] };
  for (const rec of [beforeLate, lateAncestor, lateRegressed]) late.shas[rec.sha] = rec;
  const lateFixed = fake("fixed-after-late-regressed");
  late.shas[lateFixed] = patternRecord(lateFixed, ++late.seq, "p", []);
  const lateGit = chainGit([fake("before-late-regressed"), beforeLate.sha, lateAncestor.sha, lateRegressed.sha, lateOpening.sha, lateFixed]);
  assert.deepEqual(await health.sequentialCodeOrder(late, late.incident!, lateFixed, lateGit),
    [lateAncestor.sha, lateRegressed.sha, lateOpening.sha, lateFixed],
    "a sha recorded before the opening that regresses after it, and the ancestor its run named, start the window");
  // The same SHA regressed in an earlier incident, before this one opened, belongs to that incident.
  const earlier = structuredClone(late);
  earlier.shas[lateRegressed.sha]!.regressedAt = "2026-11-30T00:00:00.000Z";
  assert.deepEqual(await health.sequentialCodeOrder(earlier, earlier.incident!, lateFixed, lateGit), [lateOpening.sha, lateFixed],
    "a sha an earlier incident regressed does not start this incident's window");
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
