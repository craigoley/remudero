import { fixedClock } from "./clock.js";
import { completedFixLineageRows, fixLineagePairs } from "./fix-lineage-replay.js";
import { decisionModelsSiteId } from "./field-trials-decision-models.js";
import { fingerprintLedgerLine, openLedgerUnion } from "./ledger-union.js";
import { namesWithheldModel } from "./withheld-models.js";

type Row = Record<string, unknown>;
const ARMS = ["A", "B", "C", "D"] as const;
/** PRIMARY CONTROL: withhold a public row with fewer than ten cases. */
export const FIX_LINEAGE_MIN_CASES = 10;
export const SITE_FIX_LINEAGE_FILE = "data/fix-lineage.json";
const STEPS = ["fix.lineage_replay", "fix.lineage_replay.case"];
const measured = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
const median = (values: number[]): number | null => {
  values.sort((a, b) => a - b);
  return values.length ? (values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) / 2 : null;
};

// Error details can contain private paths and prompts. Only the producer's bounded reason class leaves core.
function skipReason(reason: string): string {
  const known = ["builder-model-unavailable", "reviewer-model-unavailable", "failed-review-criteria-unavailable",
    "other-lab-fix-model-unavailable", "builder-provider-is-not-claude", "builder-transcript-absent", "fix-worker-incomplete",
    "fixer-off-pin", "builder-fork-unconfirmed", "fresh-handoff-unconfirmed", "fix-head-unavailable",
    "case-setup", "shadow-or-teardown", "fix-attempt"];
  const cls = reason.split(":")[0]!;
  if (known.includes(cls)) return cls;
  if (["claude", "codex", "cash"].includes(cls)) {
    const capacity = reason.slice(cls.length + 1);
    if (["capacity-unread", "below-reserve", "unreadable"].includes(capacity)) return `${cls}:${capacity}`;
    return `${cls}:capacity-unavailable`;
  }
  return "other-unavailable";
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
  const rows = [...pools.values()].flatMap(pool => {
    if (pool.length < FIX_LINEAGE_MIN_CASES) { withheldRows++; return []; }
    const inputs = pool.flatMap(r => {
      const tokens = r.tokens as Row | null;
      // Input is provider-reported input, not total tokens (which would include output).
      return tokens && measured(tokens.input) ? [tokens.input] : [];
    });
    return [{ arm: pool[0]!.arm as string, fixerModel: decisionModelsSiteId(pool[0]!.fixer_model as string), cases: pool.length,
      nextReviewPasses: pool.filter(r => r.shadow_verdict === "pass").length,
      regressedCriteriaCases: pool.filter(r => Array.isArray(r.regressed_criteria) && r.regressed_criteria.length > 0).length,
      medianInputTokens: median(inputs), medianWallMinutes: median(pool.flatMap(r => measured(r.wall_ms) ? [r.wall_ms / 60_000] : [])) }];
  }).sort((a, b) => a.arm.localeCompare(b.arm) || a.fixerModel.localeCompare(b.fixerModel));
  const skips = new Map<string, { arm: string; reason: string; cases: number }>();
  for (const r of eligible) {
    if (typeof r.skipped_reason !== "string") continue;
    const reason = skipReason(r.skipped_reason), key = JSON.stringify([r.arm, reason]);
    const count = skips.get(key) ?? { arm: r.arm as string, reason, cases: 0 };
    count.cases++;
    skips.set(key, count);
  }
  const skipped = [...skips.values()].filter(r => { if (r.cases >= FIX_LINEAGE_MIN_CASES) return true; withheldRows++; return false; })
    .sort((a, b) => a.arm.localeCompare(b.arm) || a.reason.localeCompare(b.reason));
  const pairs = fixLineagePairs(graded).filter(p => {
    if (p.pairs >= FIX_LINEAGE_MIN_CASES) return true;
    if (p.pairs > 0) withheldRows++;
    return false;
  });
  if (rows.length === 0 && skipped.length === 0) return { state: "withheld" as const, reason: "no-row-reaches-the-case-minimum" };
  const times = replay.map(r => fixedClock(Date.parse(r.ts as string)).iso()).sort();
  return { state: "derived" as const, input: { asOf: times.at(-1)!, windowStart: times[0]!, rows, pairs, skipped }, withheldRows };
}
export type FixLineageDerivation = ReturnType<typeof deriveFixLineageInput>;

export async function readFixLineageLines(stateDir: string): Promise<Row[]> {
  const rows: Row[] = [], seen = new Set<string>();
  let digest = "";
  const fields = ["step", "ts", "run_id", "case_key", "arm", "fixer_model", "skipped_reason", "shadow_verdict", "regressed_criteria", "tokens", "wall_ms"];
  for await (const row of openLedgerUnion(stateDir, { step: STEPS, dedupe: false,
    onAcceptedRecord: (_row, raw) => { digest = fingerprintLedgerLine(raw); } })) {
    if (seen.has(digest)) continue;
    seen.add(digest);
    rows.push(Object.fromEntries(fields.filter(f => row[f] !== undefined).map(f => [f, row[f]])));
  }
  return rows;
}
