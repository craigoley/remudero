import { fixedClock } from "./clock.js";
import { completedFixLineageRows, fixLineagePairs } from "./fix-lineage-replay.js";
import { decisionModelsSiteId } from "./field-trials-decision-models.js";
import { namesWithheldModel } from "./withheld-models.js";

type Row = Record<string, unknown>;
const ARMS = ["A", "B", "C", "D"] as const;
/** The site's name for each arm; its reader (lib/fix-lineage.ts) refuses the whole file on any other name or key. */
const SITE_ARMS = { A: "fresh", B: "fresh-notes", C: "fork", D: "other-lab" } as const;
type SiteArm = typeof SITE_ARMS[keyof typeof SITE_ARMS];
const ARM_ORDER: readonly SiteArm[] = Object.values(SITE_ARMS);
const siteArm = (arm: unknown): SiteArm => SITE_ARMS[arm as keyof typeof SITE_ARMS];
export const FIX_LINEAGE_SITE_SCHEMA = "fix-lineage-v1";
/** PRIMARY CONTROL: withhold a public row with fewer than ten cases. */
export const FIX_LINEAGE_MIN_CASES = 10;
export const SITE_FIX_LINEAGE_FILE = "data/fix-lineage.json";
const STEPS = ["fix.lineage_replay", "fix.lineage_replay.case"];
const measured = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const median = (values: number[]): number | null => {
  values.sort((a, b) => a - b);
  return values.length ? (values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) / 2 : null;
};

// Error details can contain private paths and prompts. Only the producer's bounded reason class leaves core,
// in the letters and hyphens that the site takes.
function skipReason(reason: string): string {
  const known = ["builder-model-unavailable", "reviewer-model-unavailable", "failed-review-criteria-unavailable",
    "other-lab-fix-model-unavailable", "builder-provider-is-not-claude", "builder-transcript-absent", "fix-worker-incomplete",
    "fixer-off-pin", "builder-fork-unconfirmed", "fresh-handoff-unconfirmed", "fix-head-unavailable",
    "case-setup", "shadow-or-teardown", "fix-attempt"];
  const cls = reason.split(":")[0]!;
  if (known.includes(cls)) return cls;
  if (["claude", "codex", "cash"].includes(cls)) {
    const capacity = reason.slice(cls.length + 1);
    if (["capacity-unread", "below-reserve", "unreadable"].includes(capacity)) return `${cls}-${capacity}`;
    return `${cls}-capacity-unavailable`;
  }
  return "other-unavailable";
}

interface PublicCounts {
  rows: readonly { arm: string; cases: number; passes: number }[];
  pairs: readonly { armA: string; armB: string; bothPass: number; bothFail: number; onlyA: number; onlyB: number }[];
}
/** Whether a finished file counts more cases, passes or fails of an arm in a comparison than its rows show: the rest is a withheld row. */
export function revealsWithheldCases({ rows, pairs }: PublicCounts): boolean {
  const exceeds = (arm: string, passes: number, fails: number) => {
    const own = rows.filter(r => r.arm === arm);
    return passes > own.reduce((sum, r) => sum + r.passes, 0) || fails > own.reduce((sum, r) => sum + r.cases - r.passes, 0);
  };
  return pairs.some(p => exceeds(p.armA, p.bothPass + p.onlyA, p.bothFail + p.onlyB) || exceeds(p.armB, p.bothPass + p.onlyB, p.bothFail + p.onlyA));
}

export function deriveFixLineageInput(lines: readonly Row[]) {
  const replay = lines.filter(r => r.step === STEPS[0] && typeof r.ts === "string" && Number.isFinite(Date.parse(r.ts)));
  const complete = completedFixLineageRows([...lines.filter(r => r.step === STEPS[1]), ...replay]);
  // Retries and ledger overlap must not count a case twice, even within its completed run.
  const unique = new Map<string, Row>();
  for (const row of complete) unique.set(JSON.stringify([row.case_key, row.arm]), row);
  const settled = [...unique.values()].filter(r => ARMS.includes(r.arm as typeof ARMS[number]));
  const eligible = settled.filter(r => typeof r.fixer_model !== "string" || !namesWithheldModel(r.fixer_model));
  const graded = eligible.filter(r => r.skipped_reason == null && (r.shadow_verdict === "pass" || r.shadow_verdict === "fail")
    && typeof r.fixer_model === "string" && r.fixer_model.length > 0);
  const pools = new Map<string, Row[]>();
  for (const row of graded) {
    const key = JSON.stringify([row.arm, row.fixer_model]);
    pools.set(key, [...pools.get(key) ?? [], row]);
  }
  let withheldRows = 0;
  const shown = [...pools.values()].flatMap(pool => pool.length < FIX_LINEAGE_MIN_CASES ? [] : pool);
  const rows = [...pools.values()].flatMap(pool => {
    if (pool.length < FIX_LINEAGE_MIN_CASES) { withheldRows++; return []; }
    return [{ arm: siteArm(pool[0]!.arm), fixerModel: decisionModelsSiteId(pool[0]!.fixer_model as string), cases: pool.length,
      passes: pool.filter(r => r.shadow_verdict === "pass").length,
      // List price: a replay on a subscription costs no cash, but this is what its tokens are worth.
      medianUsd: median(pool.map(r => r.notional_cost_usd).filter(measured)),
      medianMinutes: median(pool.flatMap(r => measured(r.wall_ms) ? [r.wall_ms / 60_000] : [])) }];
  }).sort((a, b) => ARM_ORDER.indexOf(a.arm) - ARM_ORDER.indexOf(b.arm) || a.fixerModel.localeCompare(b.fixerModel));
  const skips = new Map<string, { arm: SiteArm; reason: string; count: number }>();
  for (const r of eligible) {
    if (typeof r.skipped_reason !== "string") continue;
    const reason = skipReason(r.skipped_reason), key = JSON.stringify([r.arm, reason]);
    const count = skips.get(key) ?? { arm: siteArm(r.arm), reason, count: 0 };
    count.count++;
    skips.set(key, count);
  }
  const manySkips = [...skips.values()].filter(r => { if (r.count >= FIX_LINEAGE_MIN_CASES) return true; withheldRows++; return false; })
    .sort((a, b) => ARM_ORDER.indexOf(a.arm) - ARM_ORDER.indexOf(b.arm) || a.reason.localeCompare(b.reason));
  // The arms replay the same cases, so shown skip counts would give a withheld count away: all of them, or none.
  const allShown = shown.length + manySkips.reduce((sum, r) => sum + r.count, 0) === settled.length;
  const skipped = allShown ? manySkips : [];
  // Only cases of shown rows: a pair total above its row's cases would tell how many a withheld row has.
  const pairs = fixLineagePairs(shown).filter(p => {
    if (p.pairs >= FIX_LINEAGE_MIN_CASES) return true;
    if (p.pairs > 0) withheldRows++;
    return false;
  }).map(p => ({ armA: siteArm(p.left), armB: siteArm(p.right), bothPass: p.bothPass, bothFail: p.bothFail,
    onlyA: p.paidOnly, onlyB: p.controlOnly, mcnemarP: p.pValue }));
  // The site has nothing to show without a graded row, and refuses the file. A file that gives a withheld row away stays home alone.
  const refusal = rows.length === 0 ? "no-row-reaches-the-case-minimum" : revealsWithheldCases({ rows, pairs }) ? "a-comparison-reveals-a-withheld-row" : undefined;
  if (refusal) return { state: "withheld" as const, reason: refusal };
  const asOf = replay.map(r => fixedClock(Date.parse(r.ts as string)).iso()).sort().at(-1)!;
  return { state: "derived" as const, input: { asOf, rows, pairs, skipped }, withheldRows };
}
export type FixLineageDerivation = ReturnType<typeof deriveFixLineageInput>;
