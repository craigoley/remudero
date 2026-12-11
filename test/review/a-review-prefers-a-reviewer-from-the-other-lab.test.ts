import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import {
  CROSS_LAB_REVIEWER_STEP, crossLabReviewerPreference, headProviderClaimsOf, labOfCoAuthor, labOfProvider, readPrCoAuthors,
} from "#src/lib/review-cross-lab.js";
import type { ReviewProviderProvenance } from "#src/lib/review-provider-provenance.js";
import { reviewCommand, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { spawnWorker } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const PR = "https://github.com/craigoley/remudero/pull/77";
const UNKNOWN: ReviewProviderProvenance = { state: "unknown", reason: "no-exact-claim" };
const CLAUDE_TRAILER = "Claude Opus 5.5 <noreply@anthropic.com>";

const claim = (overrides: Partial<LedgerLine> = {}): LedgerLine => ({
  run_id: "run-1", task_id: "W1-T1", step: "pr.head_provider", pr_url: PR, head_sha: "a".repeat(40),
  provider: "codex", source: "implement", availability: "known", ...overrides,
});

test("cross-lab: a lab is named only for a subscription provider or a lab's own co-author address", () => {
  assert.equal(labOfProvider("claude"), "anthropic");
  assert.equal(labOfProvider("codex"), "openai");
  assert.equal(labOfProvider("cash"), undefined, "cash serves more than one lab");
  assert.equal(labOfProvider(undefined), undefined);
  assert.equal(labOfCoAuthor(CLAUDE_TRAILER), "anthropic");
  assert.equal(labOfCoAuthor("Codex <noreply@OpenAI.com>"), "openai");
  assert.equal(labOfCoAuthor("remudero-fleet[bot] <318611788+remudero-fleet[bot]@users.noreply.github.com>"), undefined);
  assert.equal(labOfCoAuthor("Claude"), undefined, "a name with no address names no lab");
});

test("cross-lab: a Claude-written pull request prefers a reviewer that is not claude", () => {
  const pref = crossLabReviewerPreference({ exactHead: UNKNOWN, prClaims: [], coAuthors: [CLAUDE_TRAILER], callerExclusion: undefined });
  assert.deepEqual(pref.excludeProviders, ["claude"]);
  assert.deepEqual(pref.authorLabs, ["anthropic"]);
  assert.deepEqual(pref.sources, ["co-author"]);
  assert.match(pref.reason, /anthropic wrote this pull request/);
});

test("cross-lab: a Codex-written head prefers a reviewer that is not codex", () => {
  const exactHead: ReviewProviderProvenance = { state: "known", provider: "codex", claimCount: 1 };
  const pref = crossLabReviewerPreference({ exactHead, prClaims: ["codex"], coAuthors: [], callerExclusion: [] });
  assert.deepEqual(pref.excludeProviders, ["codex"]);
  assert.deepEqual(pref.sources, ["exact-head", "head-claim"]);
});

test("cross-lab: writers from both labs, an unknown writer, or a caller's exclusion add no preference", () => {
  const both = crossLabReviewerPreference({ exactHead: UNKNOWN, prClaims: ["codex"], coAuthors: [CLAUDE_TRAILER], callerExclusion: undefined });
  assert.deepEqual(both.excludeProviders, []);
  assert.match(both.reason, /anthropic and openai both wrote/);
  const ambiguous = crossLabReviewerPreference({
    exactHead: { state: "ambiguous", providers: ["claude", "codex"], claimCount: 2 }, prClaims: [], coAuthors: [], callerExclusion: undefined,
  });
  assert.deepEqual(ambiguous.excludeProviders, []);
  const unknown = crossLabReviewerPreference({ exactHead: UNKNOWN, prClaims: [], coAuthors: [], callerExclusion: undefined });
  assert.equal(unknown.reason, "no writer of this pull request is known");
  const unread = crossLabReviewerPreference({ exactHead: UNKNOWN, prClaims: [], coAuthors: undefined, callerExclusion: undefined });
  assert.match(unread.reason, /commits are unread/);
  const sticky = crossLabReviewerPreference({ exactHead: UNKNOWN, prClaims: [], coAuthors: [CLAUDE_TRAILER], callerExclusion: ["codex"] });
  assert.deepEqual(sticky.excludeProviders, []);
  assert.deepEqual(sticky.authorLabs, ["anthropic"], "the row still names the writer it set aside");
  assert.match(sticky.reason, /keeps the caller's exclusion \(codex\)/);
});

test("cross-lab: head claims are this pull request's known claims on any head", () => {
  const lines = [claim(), claim({ head_sha: "b".repeat(40), provider: "claude", source: "fix" }), claim({ pr_url: `${PR}0`, provider: "claude" }),
    claim({ provider: undefined, availability: "unavailable" }), claim({ provider: "cash" }), { step: "review.posted", pr_url: PR }];
  assert.deepEqual(headProviderClaimsOf(lines, PR), ["claude", "codex"]);
});

test("cross-lab: the default reader shells out to git for the pull request's own commits, and rejects when git cannot", async () => {
  const repo = gitRepo({ kind: "cross-lab" });
  try {
    repo.git("commit", "--quiet", "--allow-empty", "-m", "main's commit\n\nCo-authored-by: Other <noreply@openai.com>");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(repo.dir, "f.txt"), "pr\n");
    repo.git("add", "f.txt");
    repo.git("commit", "--quiet", "-m", "pr commit\n\nCo-authored-by: Claude Opus 5.5 <noreply@anthropic.com>");
    assert.deepEqual(await readPrCoAuthors(repo.dir, repo.git("rev-parse", "HEAD")), [CLAUDE_TRAILER], "main's own commits are left out");
    await assert.rejects(() => readPrCoAuthors(repo.dir, "f".repeat(40)));
  } finally {
    repo.cleanup();
  }
});

function unexpected(): never { throw new Error("unexpected review fixture dependency"); }
const host: ReviewCommandHost = {
  GIT_UNTRACKED_FILES_ALL: "--untracked-files=all",
  JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
  acceptedReviewAttemptId: (value) => typeof value === "string" ? value : undefined,
  attributeWorkerStreamEvent: (event) => event,
  ledgeredNonDispatchSpawn: (_lane, raw) => raw ?? spawnWorker,
  lintPlanForReview: unexpected,
  liveWorkerRunIds: new Set<string>(),
  materializeReviewWorktree: unexpected,
  readHeadShaRest: unexpected,
  readMainPlanTreeSha: unexpected,
  realDeps: () => ({ reviewWorktree: { fetch: () => {} } }) as unknown as ReturnType<ReviewCommandHost["realDeps"]>,
  reviewPostedDescription: (verdict) => verdict.summary,
  reviewWorkerLockId: (runId) => runId,
  reviewerClockBoundMs: () => 60_000,
  reviewSubjectGit: unexpected,
};

async function reviewRows(args: string[], readCoAuthors: (repoDir: string, headSha: string) => Promise<string[]>): Promise<Array<Record<string, unknown>>> {
  const root = mkdtempSync(join(tmpdir(), "rmd-cross-lab-review-"));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const sentinel = "stop-after-cross-lab";
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  try {
    appendLedger(ledgerPath, claim({ head_sha: head, provider: "claude" }), { ceilingBytes: Number.MAX_SAFE_INTEGER });
    await assert.rejects(() => reviewCommand(host, "cross-lab-branch", ["--repo", "craigoley/remudero", ...args], {
      fetchView: () => ({ headRefOid: head, headRefName: "cross-lab-branch", body: "Remudero-Task: W1-T1", url: PR, number: 77 }),
      fetchHead: () => {},
      loadConfig: () => ({ root }) as Config,
      postReviewPending: (() => {}) as never,
      readCoAuthors,
      materialize: (() => { throw new Error(sentinel); }) as never,
    }), (error: Error) => error.message === sentinel);
    return readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("cross-lab: the production review command ledgers its cross-lab choice for the head it reviews", async () => {
  const rows = await reviewRows([], async () => [CLAUDE_TRAILER]);
  const row = rows.find((line) => line.step === CROSS_LAB_REVIEWER_STEP);
  assert.deepEqual(row && { labs: row.author_labs, sources: row.sources, exclude: row.exclude_providers,
    reviewer: row.reviewer_exclude_providers, pr: row.pr_url },
  { labs: ["anthropic"], sources: ["co-author", "exact-head", "head-claim"], exclude: ["claude"], reviewer: ["claude"], pr: PR });
});

test("cross-lab: the review command keeps a caller's exclusion and names unread commits", async () => {
  const rows = await reviewRows(["--exclude-provider", "codex"], async () => { throw new Error("git exploded"); });
  const row = rows.find((line) => line.step === CROSS_LAB_REVIEWER_STEP);
  assert.deepEqual(row?.exclude_providers, []);
  assert.deepEqual(row?.reviewer_exclude_providers, ["codex"]);
  assert.match(String(row?.reason), /keeps the caller's exclusion \(codex\)/);
  assert.equal(row?.co_authors_unread, "git exploded");
});

test("W1-T16623 criterion 3: only the cross-lab preference's own exclusion is marked for the codex-credits lane", async () => {
  const crossLab = (await reviewRows([], async () => [CLAUDE_TRAILER])).find((line) => line.step === CROSS_LAB_REVIEWER_STEP);
  assert.equal(crossLab?.reviewer_credits_lane, true);
  const caller = (await reviewRows(["--exclude-provider", "claude"], async () => [CLAUDE_TRAILER]))
    .find((line) => line.step === CROSS_LAB_REVIEWER_STEP);
  assert.deepEqual(caller?.reviewer_exclude_providers, ["claude"]);
  assert.equal(caller?.reviewer_credits_lane, false, "a caller's exclusion keeps subscriptions before credits");
});
