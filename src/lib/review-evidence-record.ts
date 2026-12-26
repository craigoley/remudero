import { createHash } from "node:crypto";
import { z } from "zod";
import { mergeTargetFromPrUrl } from "./arm-auto-merge.js";
import { ghJsonAsync, ghTextAsync, type GhJsonReadOptions } from "./github-transport.js";
import { reviewCodeShaFromDescription, REVIEW_CONTEXT, REVIEWER_IDENTITY_ENV, REVIEWER_TOKEN_ENV,
  type CriterionVerdict, type DowngradeClass, type ProofExecOutcome, type ProofSkipReason, type ReviewState,
  type ReviewVerdict } from "./review.js";

const MARKER = "<!-- remudero-review-evidence:v1";
const END = "\n-->";
/** `review_source` of a `review.posted` row the sweep adopted from a record on GitHub. */
export const ADOPTED_REVIEW_SOURCE = "github-comment";
const FLEET_LOGIN = "remudero-fleet[bot]";
const proofOutcomes = z.enum([
  "executed_pass", "executed_fail", "not_executable", "exec_error", "cannot_evaluate", "inconclusive_load",
  "sandbox_start_failed",
  "executed_stale", "base_unreadable", "not_yet_built", "stale_self_path",
]);
/** W1-T17984: what the sweep compares before it carries a pass over to a head that only took main, and whether the
 *  semantic review ran. Digests, a commit sha and one word: nothing here can hold a private task's text. */
const carryOverSchema = z.object({
  own_diff_digest: z.string().regex(/^[\w:-]{1,128}$/),
  merge_base_sha: z.string().regex(/^[a-f0-9]{40}$/),
  review_contract_digest: z.string().regex(/^contract-v1:[a-f0-9]{64}$/),
  reviewer_outcome: z.literal("success"),
}).partial();
const payloadSchema = z.object({
  pr_url: z.string(),
  head_sha: z.string().regex(/^[a-f0-9]{40}$/),
  review_input_digest: z.string().regex(/^v2:[a-f0-9]{64}$/),
  state: z.enum(["success", "failure"]),
  reviewer_code_sha: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  capped: z.boolean(),
  plan_only: z.boolean(),
  partially_executed: z.boolean(),
  decision_verdict: z.object({
    criteria: z.array(z.object({
      claim: z.string(), proof: z.string(), reason: z.string(), met: z.boolean(),
      proof_exec: proofOutcomes, holdout: z.literal(true).optional(),
      failure_tail: z.string().optional(),
    })),
  }),
  unmet_criteria: z.array(z.string()),
  reasons: z.array(z.string()),
}).extend(carryOverSchema.shape);
const envelopeSchema = z.object({ sha256: z.string(), evidence: z.unknown() });
const commentSchema = z.object({
  id: z.number().int().positive(), body: z.string(), created_at: z.string(), updated_at: z.string(),
  user: z.object({ login: z.string(), type: z.enum(["Bot", "User"]) }),
});
const commentPages = z.array(z.array(z.unknown()));
const statusResponseSchema = z.object({
  errors: z.never().optional(),
  data: z.object({ repository: z.object({
    nameWithOwner: z.string(),
    object: z.object({ oid: z.string(), status: z.object({ context: z.object({
      context: z.literal(REVIEW_CONTEXT), state: z.enum(["SUCCESS", "FAILURE"]),
      createdAt: z.string(), description: z.string().nullable(),
      creator: z.object({ login: z.string(), __typename: z.enum(["Bot", "User"]) }),
    }) }) }),
  }) }),
});

type ReviewEvidencePayload = z.infer<typeof payloadSchema>;
type PostedReview = Omit<ReviewEvidencePayload, "state" | "review_input_digest" | "decision_verdict" | "unmet_criteria" | "reasons" | "reviewer_outcome"> & {
  state: ReviewState;
  reviewer_outcome?: unknown;
  review_input_digest?: string;
  decision_verdict: { criteria: readonly CriterionVerdict[] };
  unmet_criteria: readonly string[];
  reasons: readonly string[];
};

const checksum = (evidence: unknown) => createHash("sha256").update(JSON.stringify(evidence)).digest("hex");

// W1-T14859: the only words an ops-catalog review may publish about an unmet criterion. Every category value is looked
// up here, never interpolated, so no record text (reason, proof output, finding, path) can reach a public surface.
const PUBLIC_PROOF_STATE: Record<ProofExecOutcome, string> = {
  executed_pass: "proof passed", executed_fail: "proof failed", not_executable: "proof not executable",
  exec_error: "proof could not run", cannot_evaluate: "proof could not be evaluated",
  inconclusive_load: "proof inconclusive under host load", sandbox_start_failed: "proof sandbox did not start",
  executed_stale: "proof stale (it also passes at the base)", base_unreadable: "proof base unreadable",
  not_yet_built: "proof names a path not yet built", stale_self_path: "proof stale (it matches only its own path)",
};
const PUBLIC_DOWNGRADE_CLASS: Record<DowngradeClass, string> = { a: "class a", b: "class b", c: "class c", unclassified: "unclassified" };
const PUBLIC_FLOOR_CLASS: Record<ProofSkipReason, string> = {
  "no-dialect": "no dialect prefix", "dialect-parse-error": "proof does not parse", "prose-no-match": "prose did not match",
  "exec-error": "execution error", "runtime-broken": "broken test runtime", "cannot-load": "proof file cannot load",
  "incomplete-run": "incomplete run", "node-refused": "node refused the run", "runner-absent": "test runner absent",
  "cwd-missing": "checkout missing", "no-exec-context": "no head checkout", "forward-reference": "forward reference",
  "proof-form": "proof form correction",
};
const fixed = <K extends string>(table: Record<K, string>, key: unknown, fallback: string): string =>
  typeof key === "string" && Object.hasOwn(table, key) ? table[key as K] : fallback;

/** W1-T14859: an ops-catalog criterion's public unmet reason — its proof state, then who judged it unmet (a semantic
 *  downgrade and its class, the mechanical floor and its class, or the reviewer), from fixed category strings only. */
export function opsPublicUnmetReason(criterion: Pick<CriterionVerdict, "proof_exec"> &
  Partial<Pick<CriterionVerdict, "floorMet" | "downgrade_class" | "proof_skip" | "reviewerUnmet">>): string {
  const state = fixed(PUBLIC_PROOF_STATE, criterion.proof_exec, "proof in an unrecognised state");
  const judged = criterion.downgrade_class !== undefined
    ? `semantic review judged it non-responsive (${fixed(PUBLIC_DOWNGRADE_CLASS, criterion.downgrade_class, "unrecognised class")})`
    // W1-T17967: a timed-out proof leaves the floor false too, but it is the reviewer's FAIL that made the criterion unmet.
    : criterion.reviewerUnmet === true ? "the reviewer judged it unmet"
      : criterion.floorMet === false
        ? `the mechanical floor judged it unmet${criterion.proof_skip === undefined ? ""
          : ` (floor class: ${fixed(PUBLIC_FLOOR_CLASS, criterion.proof_skip, "unrecognised")})`}`
        : "judged unmet";
  return `unmet: ${state}, ${judged}; detailed evidence is retained on the host`;
}

/** The carry-over facts of a row, or none of them: half of them can never carry a pass, and a malformed one must not
 *  stop the record that makes this head's own verdict count. */
function carryOverFacts(row: PostedReview): z.infer<typeof carryOverSchema> {
  const facts = carryOverSchema.required().safeParse(row);
  return facts.success ? facts.data : {};
}

export function renderReviewEvidenceRecord(row: PostedReview, catalog?: "public" | "ops"): string {
  const evidence = payloadSchema.parse({
    pr_url: row.pr_url, head_sha: row.head_sha, review_input_digest: row.review_input_digest, state: row.state,
    reviewer_code_sha: row.reviewer_code_sha,
    capped: row.capped, plan_only: row.plan_only, partially_executed: row.partially_executed,
    decision_verdict: { criteria: row.decision_verdict.criteria.map(criterion => ({
      met: criterion.met, proof_exec: criterion.proof_exec,
      claim: criterion.holdout ? "" : criterion.claim,
      proof: criterion.holdout || catalog === "ops" ? "" : criterion.proof,
      failure_tail: criterion.holdout || catalog === "ops" ? undefined : criterion.failureTail,
      // W1-T14859: an ops criterion's reason is its fixed-category public reason when unmet, never the record's text.
      reason: criterion.holdout ? "" : catalog !== "ops" ? criterion.reason
        : criterion.met || criterion.notApplicableToFiling ? "" : opsPublicUnmetReason(criterion),
      ...(criterion.holdout ? { holdout: true } : {}),
    })) },
    unmet_criteria: row.unmet_criteria,
    reasons: catalog === "ops" ? [] : row.reasons,
    ...carryOverFacts(row),
  });
  const encoded = JSON.stringify({ sha256: checksum(evidence), evidence }).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
  return `${MARKER}\n${encoded}${END}`;
}

function parseRecord(body: string): ReviewEvidencePayload | undefined {
  const prefix = MARKER + "\n";
  if (!body.startsWith(prefix) || !body.endsWith(END)) return undefined;
  let decoded: unknown;
  try {
    decoded = JSON.parse(body.slice(prefix.length, -END.length));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const envelope = envelopeSchema.safeParse(decoded);
  if (!envelope.success) return undefined;
  const payload = payloadSchema.safeParse(envelope.data.evidence);
  return payload.success && checksum(envelope.data.evidence) === envelope.data.sha256 ? payload.data : undefined;
}

export async function writeReviewEvidenceRecord(row: PostedReview, catalog?: "public" | "ops"): Promise<void> {
  if (row.state === "pending") return;
  if (row.review_input_digest === undefined) {
    throw new Error("cannot write terminal review evidence without the exact review input digest");
  }
  const target = mergeTargetFromPrUrl(row.pr_url);
  if (!target) throw new Error("review evidence needs a GitHub pull request URL");
  const token = process.env[REVIEWER_TOKEN_ENV];
  const env = token ? { ...process.env, GH_TOKEN: token, GITHUB_TOKEN: token } : undefined;
  await ghTextAsync(["api", "--method", "POST", `repos/${target.owner}/${target.repo}/issues/${target.prNumber}/comments`,
    "-f", `body=${renderReviewEvidenceRecord(row, catalog)}`], { env });
}

const permissionSchema = z.object({ permission: z.string() });

/** W1-T17913: a human who administers the repository may stand in for the fleet's reviewer, for a success only. A
 *  permission that cannot be read trusts nobody, so the fleet reviews the head itself. */
async function adminPosted(user: { login: string; type: "Bot" | "User" }, state: ReviewState | "none", repo: string,
  fetch: (args: string[]) => Promise<unknown>): Promise<boolean> {
  if (user.type !== "User" || state !== "success") return false;
  const read = permissionSchema.safeParse(await fetch(["api", `repos/${repo}/collaborators/${encodeURIComponent(user.login)}/permission`]));
  return read.success && read.data.permission === "admin";
}

interface ExpectedReview {
  prUrl: string;
  headSha: string;
  reviewInputDigest?: string;
  reviewState: ReviewState | "none";
}

export async function readReviewEvidenceRecord(
  expected: ExpectedReview,
  readJson: (args: string[], options: GhJsonReadOptions) => Promise<unknown> =
    (args, options) => ghJsonAsync(args, undefined, undefined, options),
  onReject: (reason: string) => void = () => {},
): Promise<{
  row: Omit<ReviewEvidencePayload, "decision_verdict"> & {
    decision_verdict: { criteria: CriterionVerdict[] };
    context: string; proof_exec: CriterionVerdict["proof_exec"][];
  };
  commentId: number;
} | undefined> {
  const target = mergeTargetFromPrUrl(expected.prUrl);
  if (!target || !expected.reviewInputDigest || (expected.reviewState !== "success" && expected.reviewState !== "failure")) return undefined;
  const configuredLogin = process.env[REVIEWER_IDENTITY_ENV]?.trim().toLowerCase();
  const login = configuredLogin || FLEET_LOGIN;
  const fetch = (args: string[]) => readJson(args, { fresh: true });
  const pages = commentPages.parse(await fetch(["api",
    `repos/${target.owner}/${target.repo}/issues/${target.prNumber}/comments?per_page=100`, "--paginate", "--slurp"]));
  let newest: z.infer<typeof commentSchema> | undefined;
  let newestHuman: z.infer<typeof commentSchema> | undefined;
  for (const raw of pages.flat()) {
    const comment = commentSchema.safeParse(raw);
    if (!comment.success) continue;
    const candidate = comment.data;
    if (!candidate.body.startsWith(MARKER)) continue;
    if (candidate.user.login.toLowerCase() === login) {
      if (!newest || candidate.id > newest.id) newest = candidate;
    } else if (candidate.user.type === "User" && (!newestHuman || candidate.id > newestHuman.id)) newestHuman = candidate;
  }
  const reject = (reason: string): undefined => { onReject(reason); };
  // The newest trusted record decides, whoever posted it.
  if (newestHuman && (!newest || newestHuman.id > newest.id)) {
    if (await adminPosted(newestHuman.user, expected.reviewState, `${target.owner}/${target.repo}`, fetch)) newest = newestHuman;
    else if (!newest) return reject("the record is not a success posted by a repository administrator");
  }
  if (!newest) return undefined;
  // A superseding or edited record must never cause an older verdict to be adopted.
  if (newest.updated_at !== newest.created_at) return reject("the record was edited after it was posted");
  const row = parseRecord(newest.body);
  if (!row) return reject("the record does not parse or its checksum differs");
  if (row.pr_url !== expected.prUrl) return reject("the record names another pull request");
  if (row.head_sha !== expected.headSha) return reject("the record names another head");
  if (row.review_input_digest !== expected.reviewInputDigest) return reject("the record judged another review input");
  if (row.state !== expected.reviewState) return reject("the record's state differs from the review status");

  const query = `query($owner:String!,$name:String!,$sha:GitObjectID!){
    repository(owner:$owner,name:$name){nameWithOwner object(oid:$sha){... on Commit{
      oid status{context(name:"${REVIEW_CONTEXT}"){context state createdAt description creator{login __typename}}}
    }}}
  }`;
  const response = statusResponseSchema.safeParse(await fetch(["api", "graphql", "-f", `query=${query}`,
    "-f", `owner=${target.owner}`, "-f", `name=${target.repo}`, "-f", `sha=${expected.headSha}`]));
  if (!response.success) return reject("the review status could not be read");
  const repository = response.data.data.repository;
  if (repository.nameWithOwner.toLowerCase() !== `${target.owner}/${target.repo}`.toLowerCase() ||
      repository.object.oid !== expected.headSha) return reject("the review status is for another commit");
  const entry = repository.object.status.context;
  const actor = entry.creator;
  const posterLogin = actor.__typename === "Bot" && /^[a-z0-9-]+$/i.test(actor.login) ? `${actor.login}[bot]` : actor.login;
  if (entry.state.toLowerCase() !== row.state || posterLogin.toLowerCase() !== newest.user.login.toLowerCase() || actor.__typename !== newest.user.type ||
      row.reviewer_code_sha !== reviewCodeShaFromDescription(entry.description ?? undefined) ||
      !(Date.parse(newest.created_at) >= Date.parse(entry.createdAt)))
    return reject("the review status has another state, poster or reviewer code, or is newer than the record");

  const criteria = row.decision_verdict.criteria.map(({ failure_tail, ...criterion }) => ({
    ...criterion, ...(failure_tail === undefined ? {} : { failureTail: failure_tail }),
  }));
  return { row: { ...row, decision_verdict: { criteria }, context: REVIEW_CONTEXT,
    proof_exec: criteria.map(criterion => criterion.proof_exec) },
    commentId: newest.id };
}

/** The task contract as it reads now: its digest, and the criteria that digest covers. */
export interface CurrentReviewContract {
  digest: string;
  criteria: readonly { claim: string; proof: string }[];
}

/** W1-T17984: the verdict behind a `review.posted` row, ready to be carried over. A row this fleet judged holds it whole. A
 *  row adopted from GitHub holds what the public record may say, so its verdict is rebuilt from the row's own fields, and a
 *  proof the record withheld is read from the task. INVARIANT same-contract-only: only from the contract the record judged. */
export async function verdictToCarryOver(
  row: Record<string, unknown> | undefined,
  readContract: () => Promise<CurrentReviewContract | undefined>,
): Promise<{ verdict: ReviewVerdict | undefined; refusal?: string }> {
  const recorded = row?.decision_verdict as ReviewVerdict | undefined;
  if (row?.review_source !== ADOPTED_REVIEW_SOURCE || !recorded) return { verdict: recorded };
  const facts = carryOverSchema.required().safeParse(row);
  if (!facts.success) return { verdict: undefined, refusal: "adopted-record-without-carry-over-facts" };
  let criteria = recorded.criteria;
  if (criteria.some((criterion) => !criterion.claim.trim() || !criterion.proof.trim())) {
    let contract: CurrentReviewContract | undefined;
    try {
      contract = await readContract();
    } catch (error) {
      return { verdict: undefined, refusal: `adopted-record-contract-unreadable: ${String((error as Error)?.message ?? error)}` };
    }
    if (contract === undefined) return { verdict: undefined, refusal: "adopted-record-contract-unreadable" };
    const now = contract.criteria;
    if (contract.digest !== facts.data.review_contract_digest || now.length !== criteria.length ||
        criteria.some((criterion, i) => criterion.holdout !== true && criterion.claim !== now[i]!.claim)) {
      return { verdict: undefined, refusal: "adopted-record-contract-changed" };
    }
    criteria = criteria.map((criterion, i) => ({ ...criterion, claim: now[i]!.claim, proof: now[i]!.proof }));
  }
  return { verdict: {
    ...recorded, criteria, state: row.state as ReviewVerdict["state"],
    summary: `remudero-review: PASS — ${criteria.length} criteria, judged in a review posted on GitHub`,
    capped: row.capped === true, planOnly: row.plan_only === true, partiallyExecuted: row.partially_executed === true,
    ownDiffDigest: facts.data.own_diff_digest, mergeBaseSha: facts.data.merge_base_sha,
    reviewContractDigest: facts.data.review_contract_digest,
  } };
}
