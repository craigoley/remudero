// W1-T16029: the remote review runner asks for a reviewer from the other lab than the pull request's writer.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Config, WorkerProviderId } from "#src/lib/config.js";
import {
  AZURE_POST_TARGET, chooseReviewer, hostReviewerLane, initialRemoteReviewRunnerState, remoteReviewTick,
  type CommandResult, type ReviewCandidate, type ReviewerLane, type RunCommand,
} from "#src/lib/remote-review-runner.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";

const SHA = "a".repeat(40);
const CLAUDE = "fix: a thing\n\nCo-Authored-By: Claude Sonnet 5.6 <noreply@anthropic.com>";
const CODEX = "fix: a thing\n\nCo-authored-by: Codex <noreply@openai.com>";
const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const CANDIDATE: ReviewCandidate = { owner: "o", repo: "r", number: 7, headSha: SHA, createdAt: "t" };

/** One tick of the runner over one open PR whose commits carry `messages`. Returns the review command and its rows. */
async function reviewOne(messages: string[], lane: (provider: WorkerProviderId) => Promise<ReviewerLane>) {
  let review: readonly string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const run: RunCommand = async (file, args) => {
    if (file === "gh" && args[2]?.includes("/commits?")) return ok(messages.map((message) => JSON.stringify(message)).join("\n"));
    if (file === "gh" && args[2]?.includes("/pulls?")) return ok(JSON.stringify({ number: 7, created_at: "t", head: { sha: SHA } }));
    if (file === "/usr/bin/time") review = args;
    return ok();
  };
  const { started } = await remoteReviewTick(initialRemoteReviewRunnerState(), {
    repos: [{ owner: "o", repo: "r" }], checkout: "/co", rmd: ["./bin/rmd"], localSpoolDir: "/spool", target: AZURE_POST_TARGET, env: {},
    run, git: async () => ok(), lane, nowMs: () => 0, log: (step, extra = {}) => { rows.push({ step, ...extra }); },
  });
  await Promise.all(started);
  return { review, row: rows.find((row) => row.step === "review.cross_lab_reviewer")! };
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
});

test("W1-T16029 criterion 2: a Codex-authored PR gets the Sonnet reviewer", async () => {
  const { review, row } = await reviewOne([CODEX], available);
  assert.equal(excluded(review), "codex");
  assert.equal(row.reviewer, "claude");
  assert.deepEqual(row.author_labs, ["openai"]);
});

test("W1-T16029 criterion 3: an unavailable preferred lane falls back and records the reason", async () => {
  for (const [message, preferred, other] of [[CLAUDE, "codex", "claude"], [CODEX, "claude", "codex"]] as const) {
    const { review, row } = await reviewOne([message], async () => ({ available: false, reason: `${preferred} is below-reserve` }));
    assert.equal(excluded(review), preferred);
    assert.equal(row.reviewer, other);
    assert.equal(row.fallback_reason, `${preferred} is below-reserve`);
    assert.deepEqual(row.reviewer_exclude_providers, [preferred]);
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
  const unread = await chooseReviewer({ candidate: CANDIDATE, run: async () => ({ code: 1, stdout: "", stderr: "502\n" }), lane: available });
  assert.deepEqual(unread.excludeProviders, []);
  assert.equal(unread.row.co_authors_unread, "502");
  const garbled = await chooseReviewer({ candidate: CANDIDATE, run: async () => ok("not json"), lane: available });
  assert.deepEqual(garbled.excludeProviders, []);
  assert.match(String(garbled.row.co_authors_unread), /JSON/);
  const run: RunCommand = async () => ok(JSON.stringify(CLAUDE));
  const thrown = await chooseReviewer({ candidate: CANDIDATE, run, lane: async () => { throw new Error("bad config"); } });
  assert.deepEqual(thrown.excludeProviders, ["claude"]);
  assert.equal(thrown.row.availability_unread, "codex availability unread: bad config");
  // Credits are reached only by the review's own preference, so the runner passes no exclusion over it.
  const credits = await chooseReviewer({ candidate: CANDIDATE, run, lane: async () => ({ available: true, creditsOnly: true }) });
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
