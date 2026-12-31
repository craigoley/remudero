import type { FindingCapture } from "./review-findings.js";

export type FindingRoute = {
  route: "same-pr-fix" | "follow-up" | "unknown";
  reason: string; next_action: string;
  task_id: string; pr_url: string; head_sha: string;
  finding_id: string; lineage_key: string; review_decision_digest: string;
  mechanism: string; path: string; line: number;
};
type Row = Readonly<Record<string, unknown>>;
const key = (row: Row) => JSON.stringify([row.finding_id, row.head_sha, row.review_decision_digest]);

/** Anchor verification proves provenance only; criterion membership decides the advisory destination. */
export function routeReviewFindingNextActions(
  capture: FindingCapture, verdict: { criteria: readonly { met: boolean }[]; cannotEvaluate?: boolean } | null,
  ctx: { taskId: string; prUrl: string; headSha: string; decisionDigest: string }, priorRoutes: readonly Row[],
): FindingRoute[] {
  const result: FindingRoute[] = [];
  for (const finding of capture.findings) {
    const criterion = verdict?.criteria?.[finding.criterion - 1];
    const supported = capture.state === "captured" && finding.anchor?.status === "verified" &&
      /^[a-f0-9]{40,64}$/.test(ctx.headSha) && /^[a-f0-9]{64}$/.test(finding.id) &&
      /^[a-f0-9]{64}$/.test(finding.lineageKey) && /^[a-f0-9]{64}$/.test(finding.anchor.evidenceDigest) &&
      typeof finding.mechanism === "string" && !!finding.mechanism.trim() &&
      typeof finding.anchor.path === "string" && !!finding.anchor.path && finding.anchor.path.length <= 240 &&
      !finding.anchor.path.startsWith("/") && !/[\\\x00-\x1f]/.test(finding.anchor.path) && !finding.anchor.path.split("/").includes("..") &&
      ["changed", "dependency"].includes(finding.anchor.kind) && Number.isInteger(finding.anchor.line) && finding.anchor.line > 0;
    const joined = verdict?.cannotEvaluate !== true && Number.isInteger(finding.criterion) && finding.criterion > 0 && typeof criterion?.met === "boolean";
    const row: FindingRoute = {
      task_id: ctx.taskId, pr_url: ctx.prUrl, head_sha: ctx.headSha,
      finding_id: finding.id, lineage_key: finding.lineageKey, review_decision_digest: ctx.decisionDigest,
      mechanism: String(finding.mechanism ?? "").slice(0, 500), path: finding.anchor?.path ?? "", line: finding.anchor?.line ?? 0,
      route: !supported || !joined ? "unknown" : criterion.met ? "follow-up" : "same-pr-fix",
      reason: !supported ? "unsupported-or-incomplete-capture" : !joined ? "unreadable-criterion" : "criterion-joined",
      next_action: !supported ? "re-review at the current head" : !joined ? "inspect the receipt" : criterion.met ? "harvest an evidence-linked follow-up" : "repair in the source PR",
    };
    const prior = [...priorRoutes, ...result].filter(r => r.pr_url === ctx.prUrl && key(r) === key(row));
    if (prior.some(r => r.route !== row.route)) {
      row.route = "unknown"; row.reason = "contradictory"; row.next_action = "inspect the receipt";
      if (prior.some(r => r.route === "unknown" && r.reason === "contradictory")) continue;
    } else if (prior.length) continue;
    result.push(row);
  }
  return result;
}

/** The source retains ownership; a loaded plan origin is the only linking evidence. */
export function findingNextActionStates(rows: readonly Row[], planOrigins: readonly { id: string; origin?: string }[]): (Row & { state: string; linkedTaskId?: string })[] {
  const latest = new Map<string, Row>();
  for (const row of rows) if (row.step === "review.finding_routed" || row.route) latest.set(key(row), row);
  return [...latest.values()].filter(row => row.route === "follow-up" || row.route === "unknown").map(row => {
    const linked = row.route === "follow-up" ? planOrigins.find(task => task.origin === `followup:finding:${row.finding_id}`) : undefined;
    return { ...row, state: row.route === "unknown" ? "unknown" : linked ? "follow-up-linked" : "follow-up-pending", ...(linked ? { linkedTaskId: linked.id } : {}) };
  });
}
