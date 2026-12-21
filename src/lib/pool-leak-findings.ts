import { mutationVerdictArtifactZipRestArgs, zipTextMembers } from "./mutation-verdict-pull.js";
import { pullsForCommitRestArgs } from "./fold-debt-pull.js";

// ── W1-T17737: a leak that a passed shard found reaches the CI-friction gardener ─────────────────
//
// A ci-shard whose pure-test pool failed while every pooled file passes isolated has PASSED, and
// .github/workflows/pool-leak-search.yml names the leaking file afterwards (W1-T17701). No red check
// carries that finding, so no fix round ever prices it: this module is the reader. The gardener lists one
// artifact name per pass, reads each search run once, and keeps what it read as a ledger row, which the
// round pricing reads like any other cost.

export const POOL_LEAK_FINDINGS_ARTIFACT = "pool-leak-findings";
/** One row per search run read, keyed by `workflow_run_id`: a run with one is never read again. */
export const POOL_LEAK_READ_STEP = "ci-friction.pool_leaks_read";
/** The listing or one run could not be read. That run has no row, so the next pass reads it again. */
export const POOL_LEAK_UNREAD_STEP = "ci-friction.pool_leaks_unread";

const TEST_FILE = /^test\/(?:[\w.-]+\/)*[\w.-]+\.test\.ts$/;
const isTestFile = (value: unknown): value is string => typeof value === "string" && TEST_FILE.test(value) && !value.includes("..");

export interface PoolLeak {
  shard: string;
  leaker: string;
  victim: string;
  /** What the leak cost the shard: the failed pooled run, whose files all ran again isolated. */
  minutes: number;
}

export function poolLeakArtifactsRestArgs(owner: string, repo: string): string[] {
  return ["api", `repos/${owner}/${repo}/actions/artifacts?name=${POOL_LEAK_FINDINGS_ARTIFACT}&per_page=100`];
}

/** One finding file: the leak it names, `null` when its search named no file, or why it is unusable. */
export function poolLeakFromFinding(text: string): { leak: PoolLeak | null; headSha: string } | { reason: string } {
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(text) as Record<string, unknown>;
  } catch (e) {
    return { reason: `unparseable: ${String((e as Error)?.message ?? e)}` };
  }
  const headSha = doc?.headSha;
  if (typeof headSha !== "string" || !/^[0-9a-f]{40}$/.test(headSha)) return { reason: "names no commit" };
  if (doc.leaker === null) return { leak: null, headSha };
  if (!isTestFile(doc.leaker) || !isTestFile(doc.victim)) return { reason: "its leaker or victim is not a test file path" };
  if (typeof doc.poolMs !== "number" || !Number.isFinite(doc.poolMs) || doc.poolMs <= 0) return { reason: "poolMs is not a positive number" };
  const shard = typeof doc.label === "string" ? doc.label.replace(/[^\w /()-]/g, "").slice(0, 40) : "ci-shard";
  return { headSha, leak: { shard, leaker: doc.leaker, victim: doc.victim, minutes: Math.round(doc.poolMs / 6_000) / 10 } };
}

interface ListedArtifact {
  id?: unknown; name?: unknown; expired?: unknown; created_at?: unknown;
  workflow_run?: { id?: unknown; head_branch?: unknown; repository_id?: unknown; head_repository_id?: unknown };
}

export interface PoolLeakReadInput {
  owner: string;
  repo: string;
  /** Rows already on the ledger: their runs are not read again. */
  records: readonly Record<string, unknown>[];
  /** A `gh` read, as bytes. */
  read: (args: string[]) => Buffer | string;
  log: (step: string, fields: Record<string, unknown>) => void;
}

/** Reads every search run no row names yet, logs one row for each, and returns those rows for this pass.
 *  Any workflow run can upload an artifact under this name, so only one from this repository's own `main`
 *  counts: a pull request's run never prices a cause. A failed read is logged and never thrown, because the
 *  other causes still price without it. */
export function readPoolLeakFindings(input: PoolLeakReadInput): Record<string, unknown>[] {
  const { owner, repo, read, log } = input;
  const known = new Set(input.records.filter((r) => r.step === POOL_LEAK_READ_STEP).map((r) => String(r.workflow_run_id)));
  const json = (args: string[]): unknown => JSON.parse(read(args).toString());
  const rows: Record<string, unknown>[] = [];
  let artifacts: ListedArtifact[];
  try {
    const listing = (json(poolLeakArtifactsRestArgs(owner, repo)) as { artifacts?: unknown } | null)?.artifacts;
    if (!Array.isArray(listing)) throw new Error("the artifact listing holds no list");
    artifacts = listing as ListedArtifact[];
  } catch (e) {
    log(POOL_LEAK_UNREAD_STEP, { phase: "list", reason: String((e as Error)?.message ?? e) });
    return rows;
  }
  for (const a of artifacts) {
    const run = a.workflow_run;
    if (a.name !== POOL_LEAK_FINDINGS_ARTIFACT || a.expired === true || typeof a.id !== "number" || typeof run?.id !== "number") continue;
    if (run.head_branch !== "main" || run.repository_id === undefined || run.repository_id !== run.head_repository_id) continue;
    const runId = String(run.id);
    if (known.has(runId)) continue;
    known.add(runId);
    try {
      const leaks: PoolLeak[] = [];
      const refused: Array<{ name: string; reason: string }> = [];
      let headSha: string | undefined;
      for (const member of zipTextMembers(Buffer.from(read(mutationVerdictArtifactZipRestArgs(owner, repo, a.id))))) {
        const finding = poolLeakFromFinding(member.text);
        if ("reason" in finding) refused.push({ name: member.name, reason: finding.reason });
        else {
          headSha = finding.headSha;
          if (finding.leak) leaks.push(finding.leak);
        }
      }
      // The cost is a merged pull request's main run; a run with no leak needs no name for who paid.
      let pr: number | undefined;
      if (leaks.length > 0) {
        const pulls = json(pullsForCommitRestArgs(owner, repo, headSha!));
        const merged = (Array.isArray(pulls) ? pulls : []).find((p: { merged_at?: unknown }) => typeof p?.merged_at === "string") as { number?: unknown } | undefined;
        if (typeof merged?.number !== "number") throw new Error(`no merged pull request is associated with ${headSha}`);
        pr = merged.number;
      }
      const row = { workflow_run_id: runId, at: a.created_at, leaks, refused, ...(headSha === undefined ? {} : { head_sha: headSha }), ...(pr === undefined ? {} : { pr_number: pr }) };
      log(POOL_LEAK_READ_STEP, row);
      rows.push({ step: POOL_LEAK_READ_STEP, ...row });
    } catch (e) {
      log(POOL_LEAK_UNREAD_STEP, { phase: "run", workflow_run_id: runId, reason: String((e as Error)?.message ?? e) });
    }
  }
  return rows;
}

/** Every leak the rows hold, as one priced cost each, keyed by the leaking file. */
export function poolLeakCosts(records: readonly Record<string, unknown>[]): Array<{ pr: number; at: string; leak: PoolLeak }> {
  const seen = new Set<string>();
  return records.flatMap((r) => {
    if (r.step !== POOL_LEAK_READ_STEP || typeof r.pr_number !== "number" || typeof r.at !== "string" || !Array.isArray(r.leaks)) return [];
    if (seen.has(String(r.workflow_run_id))) return [];
    seen.add(String(r.workflow_run_id));
    return (r.leaks as PoolLeak[]).map((leak) => ({ pr: r.pr_number as number, at: r.at as string, leak }));
  });
}
