// W1-T16029: the remote review runner asks for a reviewer from the other lab than the pull request's writer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { Config, WorkerProviderId } from "#src/lib/config.js";
import {
  AZURE_POST_TARGET, chooseReviewer, hostReviewerLane, initialRemoteReviewRunnerState, remoteReviewTick,
  type CommandResult, type ReviewCandidate, type ReviewerLane, type RunCommand,
} from "#src/lib/remote-review-runner.js";
import { reviewCommand, type ReviewCommandHost } from "#src/cli/commands/review.js";
import { recordHeadProviderAfterPush } from "#src/lib/review-provider-provenance.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { spawnWorker } from "#src/lib/worker.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const SHA = "a".repeat(40);
const CLAUDE = "fix: a thing\n\nCo-Authored-By: Claude Sonnet 5.6 <noreply@anthropic.com>";
const CODEX = "fix: a thing\n\nCo-authored-by: Codex <noreply@openai.com>";
const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const CANDIDATE: ReviewCandidate = { owner: "o", repo: "r", number: 7, headSha: SHA, createdAt: "t" };

const PR_URL = "https://github.com/o/r/pull/7";

/** The ledger line a worker push writes, produced by the writer itself. The commit carries no trailer. */
function pushRow(provider: WorkerProviderId): string {
  let line = "";
  recordHeadProviderAfterPush(
    { taskId: "T", prUrl: PR_URL, source: "implement", worker: { provider }, workerHeadCreatedLocally: true },
    { readProducedHeadSha: () => SHA, readHeadSha: () => SHA, log: (step, fields) => { line = JSON.stringify({ step, ...fields }); } },
  );
  return line;
}

/** One tick of the runner over one open PR whose commits carry `messages`. `posting` answers the posting host's ledger
 *  read. Returns the review command and its rows. */
async function reviewOne(messages: string[], lane: (provider: WorkerProviderId) => Promise<ReviewerLane>,
  posting: CommandResult = { code: 1, stdout: "", stderr: "" }, localLedger?: string) {
  let review: readonly string[] = [];
  const ledgerReads: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const run: RunCommand = async (file, args) => {
    if (file === "gh" && args[2]?.includes("/commits?")) return ok(messages.map((message) => JSON.stringify(message)).join("\n"));
    if (file === "gh" && args[2]?.includes("/pulls?")) return ok(JSON.stringify({ number: 7, created_at: "t", head: { sha: SHA } }));
    if (file === "ssh" && args.includes("grep")) { ledgerReads.push(args.join(" ")); return posting; }
    if (file === "/usr/bin/time") review = args;
    return ok();
  };
  const { started } = await remoteReviewTick(initialRemoteReviewRunnerState(), {
    repos: [{ owner: "o", repo: "r" }], checkout: "/co", rmd: ["./bin/rmd"], localSpoolDir: "/spool", target: AZURE_POST_TARGET, env: {},
    run, git: async () => ok(), lane, localLedger, nowMs: () => 0, log: (step, extra = {}) => { rows.push({ step, ...extra }); },
  });
  await Promise.all(started);
  return { review, ledgerReads, row: rows.find((row) => row.step === "review.cross_lab_reviewer")! };
}

const excluded = (review: readonly string[]): string | undefined =>
  review.includes("--exclude-providers") ? review[review.indexOf("--exclude-providers") + 1] : undefined;
const available = async (): Promise<ReviewerLane> => ({ available: true });

test("W1-T16029 criterion 1: a Claude-authored PR gets the Codex reviewer", async () => {
  const asked: WorkerProviderId[] = [];
  const { review, row } = await reviewOne([CLAUDE], async (provider) => { asked.push(provider); return { available: true }; });
  assert.ok(review.includes("--record-only"));
  assert.equal(excluded(review), "claude");
  assert.deepEqual(asked, ["codex"]);
  assert.equal(row.reviewer, "codex");
  assert.deepEqual(row.author_labs, ["anthropic"]);
  assert.equal(row.fallback_reason, undefined);

  const pushed = await reviewOne(["plain"], available, ok(pushRow("claude")));
  assert.equal(excluded(pushed.review), "claude");
  assert.deepEqual(pushed.row.sources, ["head-claim"]);
  assert.deepEqual(pushed.ledgerReads, [`remudero docker exec remudero-daemon grep -hF -- ${PR_URL} /home/node/Remudero/state/ledger.ndjson`]);
});

test("W1-T16029 criterion 2: a Codex-authored PR gets the Sonnet reviewer", async () => {
  const { review, row } = await reviewOne([CODEX], available);
  assert.equal(excluded(review), "codex");
  assert.equal(row.reviewer, "claude");
  assert.deepEqual(row.author_labs, ["openai"]);

  const pushed = await reviewOne(["plain"], available, ok(pushRow("codex")));
  assert.equal(excluded(pushed.review), "codex");
  assert.equal(pushed.row.reviewer, "claude");
  assert.deepEqual(pushed.row.sources, ["head-claim"]);
});

test("W1-T16029 criterion 3: an unavailable preferred lane falls back and records the reason", async () => {
  for (const [writer, message, preferred, other] of [["claude", CLAUDE, "codex", "claude"], ["codex", CODEX, "claude", "codex"]] as const) {
    const unavailable = async (): Promise<ReviewerLane> => ({ available: false, reason: `${preferred} is below-reserve` });
    for (const { review, row } of [await reviewOne([message], unavailable), await reviewOne(["plain"], unavailable, ok(pushRow(writer)))]) {
      assert.equal(excluded(review), preferred);
      assert.equal(row.reviewer, other);
      assert.equal(row.fallback_reason, `${preferred} is below-reserve`);
      assert.deepEqual(row.reviewer_exclude_providers, [preferred]);
    }
  }
});

test("W1-T16029 this host's ledger names a writer too, and an unreadable ledger is named on the row", async () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16029-`));
  try {
    const ledger = join(dir, "ledger.ndjson");
    writeFileSync(ledger, `${pushRow("codex")}\n`);
    const local = await reviewOne(["plain"], available, undefined, ledger);
    assert.equal(excluded(local.review), "codex");
    assert.equal(local.row.writer_ledger_unread, undefined);

    // A directory where the ledger should be cannot be read; the other ledger still answers.
    const down = await reviewOne(["plain"], available, { code: 255, stdout: "", stderr: "ssh: no route\n" }, dir);
    assert.equal(excluded(down.review), undefined);
    const unread = down.row.writer_ledger_unread as string[];
    assert.equal(unread[0], "posting host ledger: ssh: no route");
    assert.match(unread[1]!, /^local ledger: .*EISDIR/);

    const torn = await reviewOne(["plain"], available, ok(`{"step":"pr.head_provider"\n${pushRow("claude")}\n{"step":"other"}`));
    assert.equal(excluded(torn.review), "claude");
    assert.match((torn.row.writer_ledger_unread as string[])[0]!, /^posting host ledger row: /);

    // Writers from both labs, one in each ledger, get no preference.
    const both = await reviewOne(["plain"], available, ok(pushRow("claude")), ledger);
    assert.equal(excluded(both.review), undefined);
    assert.deepEqual(both.row.author_labs, ["anthropic", "openai"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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

/** The real review command over the arguments the runner passed, stopped once it has chosen its reviewer. */
async function reviewCommandRow(root: string, args: readonly string[]): Promise<Record<string, unknown>> {
  const sentinel = "stop-after-cross-lab";
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  await assert.rejects(() => reviewCommand(host, "branch", args.slice(args.indexOf("review") + 2), {
    fetchView: () => ({ headRefOid: head, headRefName: "branch", body: "Remudero-Task: W1-T1", url: PR_URL, number: 7 }),
    fetchHead: () => {},
    loadConfig: () => ({ root }) as Config,
    postReviewPending: (() => {}) as never,
    readCoAuthors: async () => [],
    materialize: (() => { throw new Error(sentinel); }) as never,
  }), (error: Error) => error.message === sentinel);
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return rows.find((row) => row.step === "shadow.review.cross_lab_reviewer")!;
}

test("W1-T16029 a codex lane with only credits still gets the Codex reviewer, through the review command", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16029-credits-`));
  try {
    const credits = async (): Promise<ReviewerLane> => ({ available: true, creditsOnly: true });
    const ledger = join(root, "state", "ledger.ndjson");
    const runner = await reviewOne(["plain"], credits, ok(pushRow("claude")), ledger);
    assert.equal(excluded(runner.review), undefined);
    assert.equal(runner.row.reviewer, "codex");
    // The writer row is only on the posting host, so the review command here sees it because the runner copied it.
    const chosen = await reviewCommandRow(root, runner.review);
    assert.deepEqual(chosen.reviewer_exclude_providers, ["claude"]);
    assert.equal(chosen.reviewer_credits_lane, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T16029 a credits-only lane falls back when the review cannot be shown the writer", async () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t16029-unshared-`));
  try {
    const credits = async (): Promise<ReviewerLane> => ({ available: true, creditsOnly: true });
    // No ledger named.
    const unnamed = await reviewOne(["plain"], credits, ok(pushRow("claude")), undefined);
    assert.equal(excluded(unnamed.review), "codex");
    assert.equal(unnamed.row.reviewer, "claude");
    assert.match(String(unnamed.row.fallback_reason), /^codex has only prepaid credits and the writer rows could not be shared: /);
    assert.match(String(unnamed.row.fallback_reason), /this host's ledger is not named$/);
    // A directory where the ledger should be.
    const unwritable = await reviewOne(["plain"], credits, ok(pushRow("claude")), dir);
    assert.equal(excluded(unwritable.review), "codex");
    assert.equal(unwritable.row.reviewer, "claude");
    assert.match(String(unwritable.row.fallback_reason), /^codex has only prepaid credits and the writer rows could not be shared: /);
    assert.match(String(unwritable.row.fallback_reason), /EISDIR/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T16029 no known writer, or writers from both labs, passes no exclusion", async () => {
  // A trailer quoted above the last paragraph is prose, not a trailer.
  for (const messages of [["plain"], [`${CLAUDE}\n\nplain last paragraph`], [CLAUDE, CODEX]]) {
    const { review, row } = await reviewOne(messages, async () => { throw new Error("no lane is asked"); });
    assert.equal(excluded(review), undefined);
    assert.ok(review.includes("--record-only"));
    assert.deepEqual(row.reviewer_exclude_providers, []);
  }
});

test("W1-T16029 unread commits, an unread lane and a credits-only lane are each named on the row", async () => {
  const unread = await chooseReviewer({ candidate: CANDIDATE, target: AZURE_POST_TARGET, run: async () => ({ code: 1, stdout: "", stderr: "502\n" }), lane: available });
  assert.deepEqual(unread.excludeProviders, []);
  assert.equal(unread.row.co_authors_unread, "502");
  const garbled = await chooseReviewer({ candidate: CANDIDATE, target: AZURE_POST_TARGET, run: async () => ok("not json"), lane: available });
  assert.deepEqual(garbled.excludeProviders, []);
  assert.match(String(garbled.row.co_authors_unread), /JSON/);
  const run: RunCommand = async (file) => file === "gh" ? ok(JSON.stringify(CLAUDE)) : ok();
  const thrown = await chooseReviewer({ candidate: CANDIDATE, target: AZURE_POST_TARGET, run, lane: async () => { throw new Error("bad config"); } });
  assert.deepEqual(thrown.excludeProviders, ["claude"]);
  assert.equal(thrown.row.availability_unread, "codex availability unread: bad config");
  // Credits are reached only by the review's own preference, so the runner passes no exclusion over it.
  const credits = await chooseReviewer({ candidate: CANDIDATE, target: AZURE_POST_TARGET, run, lane: async () => ({ available: true, creditsOnly: true }) });
  assert.deepEqual(credits.excludeProviders, []);
  assert.equal(credits.row.reviewer, "codex");
});

test("W1-T16029 the host lane reader answers from the enabled providers and each provider's capacity", async () => {
  const host = (...enabled: WorkerProviderId[]) => () => ({ root: "/nonexistent-w1-t16029", workerProviders: { enabled } }) as unknown as Config;
  const window = (provider: WorkerProviderId, usedPercent: number): ProviderCapacity =>
    ({ provider, readable: true, windows: [{ name: "weekly", usedPercent }] }) as unknown as ProviderCapacity;
  const unreadable = (provider: WorkerProviderId): ProviderCapacity => ({ provider, readable: false, windows: [], detail: "no sign-in" });
  const both = host("claude", "codex");
  const reads = (capacity: ProviderCapacity) => async () => capacity;
  assert.deepEqual(await hostReviewerLane("codex", host("claude")), { available: false, reason: "codex is not enabled for routing on this host" });
  assert.deepEqual(await hostReviewerLane("claude", host("claude")), { available: true });
  assert.deepEqual(await hostReviewerLane("codex", both, reads(window("codex", 10))), { available: true });
  assert.deepEqual(await hostReviewerLane("codex", both, reads(window("codex", 100))), { available: false, reason: "codex is below-reserve" });
  assert.deepEqual(await hostReviewerLane("codex", both, reads({ ...window("codex", 100), credits: { hasCredits: true, unlimited: true, balance: null } })),
    { available: true, creditsOnly: true });
  assert.deepEqual(await hostReviewerLane("codex", both, reads(unreadable("codex"))), { available: false, reason: "codex is unreadable (no sign-in)" });
  assert.deepEqual(await hostReviewerLane("claude", both, reads(unreadable("claude"))), { available: true, unread: "claude is unreadable (no sign-in)" });
});

test("W1-T16029 the default capacity reader reports a codex executable that is not there", async () => {
  const config = () => ({ root: "/nonexistent-w1-t16029", workerProviders: { enabled: ["claude", "codex"], codexBin: "/nonexistent/codex" } }) as unknown as Config;
  assert.deepEqual(await hostReviewerLane("codex", config),
    { available: false, reason: "codex is unreadable (Codex executable is absent or not executable: /nonexistent/codex)" });
});
