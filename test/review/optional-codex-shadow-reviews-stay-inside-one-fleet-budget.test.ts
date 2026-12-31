// W1-T20384 — OBSERVED 2026-12-31 on the core daemon: every live review was shadowed on Codex whenever Codex had headroom, so
// optional comparisons took a large part of the subscription that builds and fixes also need.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { recordChildAdmissionReading, resetPrecedenceReadings } from "#src/lib/review-precedence.js";
import {
  BUDGET_WINDOW_MS, fleetShadowBudgetPath, liveShadowBudget, parseReviewShadowBudget, readReviewShadowBudget, REVIEW_SHADOW_BUDGET_FILE,
  sampleShadowHead, takeShadowBudgetPlace, type BudgetPlace, type ReviewShadowBudget,
} from "#src/lib/review-shadow-budget.js";
import { liveShadowPairPorts, pairingRowOf, pairLiveReview, REVIEW_SHADOW_PAIR_STEP, type ShadowPairPorts } from "#src/lib/review-shadow-pairs.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-12-31T14:00:00.000Z");
const PR_URL = "https://github.com/acme/remudero/pull/41";
const HEAD = "a".repeat(40);
const LIVE_MODEL = "claude-sonnet-5-5";
const every = (share: number): ReviewShadowBudget["shares"] => ({ low: { "*": share }, medium: { "*": share }, high: { "*": share }, unknown: { "*": share } });
const policy = (over: Partial<ReviewShadowBudget> = {}): ReviewShadowBudget => ({ mode: "enforce", maxPer24h: 5, shares: every(1), ...over });

const posted = (provider: string, model: string, head: string, ts: string, more: Row = {}): Row => ({ step: "review.posted", ts, pr_url: PR_URL, head_sha: head,
  state: "success", evaluator_provenance: { provider, requestedModel: model }, decision_verdict: { criteria: [{ claim: "it holds", met: true }] }, ...more });

/** One instance's pairing of a live review; `live` is the provider that wrote it. */
function instance(t: TestContext, budget: ReviewShadowBudget, take: (head: { prUrl: string; headSha: string }, nowMs: number) => BudgetPlace,
  over: Partial<ShadowPairPorts> = {}, live: "claude" | "codex" = "claude") {
  resetPrecedenceReadings();
  t.after(resetPrecedenceReadings);
  const rows = [posted("codex", "gpt-6.2-sol", "c".repeat(40), "2026-12-30T10:00:00.000Z"), posted("claude", LIVE_MODEL, "d".repeat(40), "2026-12-30T10:00:00.000Z"),
    posted(live, live === "claude" ? LIVE_MODEL : "gpt-6.2-sol", HEAD, "2026-12-31T13:50:00.000Z", { task_risk: "high" })];
  const logged: Row[] = [];
  let runs = 0;
  let taken = 0;
  const ports: ShadowPairPorts = {
    readRows: async () => [...rows, ...logged], reservePercent: 5, clock: fixedClock(NOW), log: (row) => logged.push(row), prState: async () => "open",
    capacity: async (provider) => ({ provider, readable: true, windows: [{ name: "weekly", usedPercent: 10 }] }),
    runShadow: async () => { runs++; return { verdict: "PASS", criteria: [{ claim: "it holds", met: true }], costUsd: null }; },
    budget: () => ({ policy: budget, take: (...args) => { taken++; return take(...args); } }), ...over,
  };
  return { pair: () => pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), runs: () => runs, taken: () => taken,
    row: () => logged.find((r) => r.step === REVIEW_SHADOW_PAIR_STEP) as Row & { review_budget?: Row } };
}
const statePath = (t: TestContext): string => join(ownedFixtureDir(t, "shadow-budget-").dir, "budget.sqlite");
const onFile = (path: string, limit = 5) => (head: { prUrl: string; headSha: string }, nowMs: number) => takeShadowBudgetPlace(path, head, nowMs, limit);

const ROUNDS = 25;
test("instances that ask for the last places at the same moment admit exactly the budget between them", async (t) => {
  const path = statePath(t);
  const module = pathToFileURL(join(REPO_ROOT, "src/lib/review-shadow-budget.ts")).href;
  // Each child is one instance's process. It loads, says so and waits for one line, so that all four ask at the same moment.
  // One round is one budget file, and only the asks at its last place can collide, so there are many rounds.
  const script = `const { takeShadowBudgetPlace } = await import(${JSON.stringify(module)});
    const [path, cell] = process.argv.slice(1);
    // On a loaded host the wait for the lock can run out. That ask took no place, so it asks again.
    const ask = (round, headSha) => {
      try { return takeShadowBudgetPlace(path + round, { prUrl: "https://github.com/acme/x/pull/1", headSha }, Date.now(), 3).decision; }
      catch (error) { if ((error.errcode & 255) === 5) return ask(round, headSha); throw error; }
    };
    console.log("ready");
    process.stdin.once("data", () => {
      console.log(JSON.stringify(Array.from({ length: ${ROUNDS} }, (_, round) => ({ shared: ask(round, "shared"), own: [1, 2].map((n) => ask(round, cell + "-" + n)) }))));
      process.exit(0);
    });`;
  const children = ["core", "site", "console", "ops"].map((cell) =>
    spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, path, cell], { cwd: REPO_ROOT, stdio: ["pipe", "pipe", "inherit"] }));
  const lines = children.map((child) => createInterface({ input: child.stdout })[Symbol.asyncIterator]());
  for (const line of lines) assert.equal((await line.next()).value, "ready");
  for (const child of children) child.stdin.write("go\n");
  const cells = await Promise.all(lines.map(async (line) => JSON.parse(String((await line.next()).value)) as { shared: string; own: string[] }[]));
  for (let round = 0; round < ROUNDS; round++) {
    const asked = cells.map((cell) => cell[round]!);
    const all = asked.flatMap((cell) => [cell.shared, ...cell.own]);
    assert.equal(all.length, 12);
    assert.equal(all.filter((d) => d === "admitted").length, 3, `round ${round}: the budget is one count, not one for each instance`);
    assert.ok(asked.filter((cell) => cell.shared === "admitted").length <= 1, "one head is admitted once at most");
    assert.equal(all.filter((d) => d !== "admitted" && d !== "spent" && d !== "duplicate").length, 0);
  }
});

test("a head that another process already admitted gets no second shadow review", async (t) => {
  const path = statePath(t);
  assert.equal(takeShadowBudgetPlace(path, { prUrl: PR_URL, headSha: HEAD }, NOW - 1, 5).decision, "admitted");
  const second = instance(t, policy(), onFile(path));
  assert.equal(await second.pair(), "skipped");
  assert.equal(second.runs(), 0);
  assert.equal(second.row().short_resource, "budget-duplicate");
  assert.equal(second.row().review_budget?.used, 1, "the refused head takes no second place");
});

test("a spent shadow budget skips the head, says so on its row, and opens again as the 24 hours pass", async (t) => {
  const path = statePath(t);
  for (const n of [1, 2]) takeShadowBudgetPlace(path, { prUrl: PR_URL, headSha: `head-${n}` }, NOW - n * 60_000, 2);
  const h = instance(t, policy({ maxPer24h: 2 }), onFile(path, 2));
  assert.equal(await h.pair(), "skipped");
  assert.equal(h.runs(), 0);
  assert.equal(h.row().short_resource, "budget-spent");
  assert.match(String(h.row().reason), /2 of 2 in 24 hours/);
  assert.deepEqual({ ...h.row().review_budget, draw: undefined }, { mode: "enforce", risk: "high", live_model: LIVE_MODEL, share: 1, draw: undefined,
    sampled: true, limit: 2, decision: "spent", used: 2 });
  assert.equal(takeShadowBudgetPlace(path, { prUrl: PR_URL, headSha: HEAD }, NOW - 60_000 + BUDGET_WINDOW_MS, 2).decision, "admitted");
});

test("the shadow sample is the same on every ask, keeps each stratum's share, and cannot see the verdict", () => {
  const budget = { shares: { ...every(0.25), high: { "*": 0.5, "claude-opus-5-6": 1 } } };
  const taken = (taskRisk: string | undefined, model: string): number => Array.from({ length: 4_000 }, (_, n) =>
    sampleShadowHead(budget, { prUrl: PR_URL, headSha: `head-${n}`, model, ...(taskRisk === undefined ? {} : { taskRisk }) })).filter((s) => s.sampled).length / 4_000;
  assert.ok(Math.abs(taken("low", LIVE_MODEL) - 0.25) < 0.03);
  assert.ok(Math.abs(taken("high", LIVE_MODEL) - 0.5) < 0.03);
  assert.equal(taken("high", "claude-opus-5-6"), 1);
  assert.equal(sampleShadowHead(budget, { prUrl: PR_URL, headSha: HEAD, model: LIVE_MODEL }).risk, "unknown");
  const head = { prUrl: PR_URL, headSha: HEAD, model: LIVE_MODEL, taskRisk: "low" };
  assert.deepEqual(sampleShadowHead(budget, { ...head, verdict: "FAIL" } as typeof head), sampleShadowHead(budget, { ...head, verdict: "PASS" } as typeof head));
});

test("a head outside the shadow sample is skipped before any capacity is read, and takes no place", async (t) => {
  let reads = 0;
  const h = instance(t, policy({ shares: every(0) }), onFile(statePath(t)), { capacity: async () => { reads++; return undefined; } });
  assert.equal(await h.pair(), "skipped");
  assert.equal(h.row().short_resource, "budget-sample");
  assert.deepEqual([h.runs(), h.taken(), reads], [0, 0, 0]);
});

/** Another green pull request waits for its review. */
function reviewWaits(): void {
  recordChildAdmissionReading(NOW - 60_000, [{ ts: new Date(NOW - 3_600_000).toISOString(), step: "sweep.disposed", pr_number: 97, head_sha: "h97",
    blocker: "awaiting-review", blocker_since: new Date(NOW - 3_600_000).toISOString() }], [{ prNumber: 97, headSha: "h97", checksState: "green" }]);
}

test("a waiting live review goes before a shadow review, and the shadow budget keeps its place", async (t) => {
  const before = instance(t, policy(), onFile(statePath(t)));
  reviewWaits();
  assert.equal(await before.pair(), "skipped");
  assert.equal(before.row().short_resource, "reviews-waiting");
  assert.equal(before.taken(), 0);
  // The review begins to wait while the pairing reads GitHub.
  const during = instance(t, policy(), onFile(statePath(t)), { prState: async () => { reviewWaits(); return "open"; } });
  assert.equal(await during.pair(), "skipped");
  assert.equal(during.row().short_resource, "reviews-waiting");
  assert.deepEqual([during.runs(), during.taken()], [0, 0]);
});

test("Codex capacity that cannot be read starts no shadow review and takes no place in the shadow budget", async (t) => {
  for (const capacity of [async () => undefined, async () => { throw new Error("no reading"); },
    async () => ({ provider: "codex" as const, readable: false, windows: [] })] as ShadowPairPorts["capacity"][]) {
    const h = instance(t, policy(), onFile(statePath(t)), { capacity });
    assert.equal(await h.pair(), "skipped");
    assert.equal(h.row().short_resource, "capacity-unread");
    assert.deepEqual([h.runs(), h.taken()], [0, 0]);
  }
});

test("a shadow budget whose shared count cannot be read admits nothing while it is enforced", async (t) => {
  const config = { root: ownedFixtureDir(t, "shadow-budget-").dir } as Config;
  assert.equal(fleetShadowBudgetPath(config), undefined);
  const damaged = statePath(t);
  writeFileSync(damaged, "this is not a database, and it is long enough to be read as a damaged one".repeat(20));
  const noDirectory = () => { throw new Error("this instance has no shared allowance directory"); };
  for (const take of [onFile(damaged), noDirectory]) {
    const h = instance(t, policy(), take);
    assert.equal(await h.pair(), "skipped");
    assert.equal(h.runs(), 0);
    assert.equal(h.row().short_resource, "budget-unread");
  }
});

test("an observed shadow budget records its decision and holds no shadow review back", async (t) => {
  const refusals: [ReviewShadowBudget, (head: { prUrl: string; headSha: string }, nowMs: number) => BudgetPlace, Row][] = [
    [policy({ mode: "observe", shares: every(0) }), onFile(statePath(t)), { sampled: false }],
    [policy({ mode: "observe" }), onFile(statePath(t), 0), { sampled: true, decision: "spent" }],
    [policy({ mode: "observe" }), () => { throw new Error("no file"); }, { sampled: true, decision: "unread", error: "no file" }],
  ];
  for (const [budget, take, expected] of refusals) {
    const h = instance(t, budget, take);
    assert.equal(await h.pair(), "paired");
    assert.equal(h.runs(), 1);
    assert.equal(h.row().outcome, "paired");
    for (const [field, value] of Object.entries(expected)) assert.equal(h.row().review_budget?.[field], value);
  }
});

test("a shadow review on Claude is outside the Codex shadow budget", async (t) => {
  const h = instance(t, policy({ shares: every(0), maxPer24h: 0 }), onFile(statePath(t)), {}, "codex");
  assert.equal(await h.pair(), "paired");
  assert.equal(h.row().review_budget, undefined);
});

test("the live pairing reads the shadow budget of its own build and counts beside the shared cash allowance", (t) => {
  const root = ownedFixtureDir(t, "shadow-budget-").dir;
  const shared = join(root, "shared");
  mkdirSync(shared);
  const config = { root, workerProviders: { fleetCashAllowancePath: join(shared, "allowance.json") } } as Config;
  assert.equal(fleetShadowBudgetPath(config), join(shared, "review-shadow-budget.sqlite"));
  const file = join(root, ".remudero", REVIEW_SHADOW_BUDGET_FILE);
  mkdirSync(join(root, ".remudero"));
  assert.equal(liveShadowBudget(config, root), undefined, "a build without a declaration has no budget");
  const declare = (mode: string): void => writeFileSync(file, JSON.stringify({ version: "review-shadow-budget-v1", mode, maxPer24h: 1, shares: every(1) }));
  declare("off");
  assert.equal(liveShadowBudget(config, root), undefined);
  declare("enforce");
  const budget = liveShadowBudget(config, root)!;
  assert.deepEqual(budget.take({ prUrl: PR_URL, headSha: HEAD }, NOW), { decision: "admitted", used: 1 });
  assert.deepEqual(budget.take({ prUrl: PR_URL, headSha: "b".repeat(40) }, NOW), { decision: "spent", used: 1 });
  assert.throws(() => liveShadowBudget({ root } as Config, root)!.take({ prUrl: PR_URL, headSha: HEAD }, NOW), /no shared allowance directory/);
  const ports = liveShadowPairPorts({ config, ledgerPath: join(root, "state", "ledger.ndjson"), owner: "acme", repo: "remudero", runId: "t20384", reviewCommand: async () => 0 });
  assert.equal(ports.budget?.()?.policy.mode, readReviewShadowBudget()?.mode, "the port reads the running build's own file");
  assert.equal(pairingRowOf(posted("claude", LIVE_MODEL, HEAD, "2026-12-31T13:50:00.000Z", { task_risk: "low" })).task_risk, "low");
});

test("a shadow budget that is not written in full is refused by name", () => {
  const written = JSON.parse(readFileSync(join(REPO_ROOT, ".remudero", REVIEW_SHADOW_BUDGET_FILE), "utf8")) as Row & { shares: Record<string, Row> };
  assert.notEqual(parseReviewShadowBudget(JSON.stringify(written)).mode, "off");
  const bad: [Row, RegExp][] = [[{ version: "v0" }, /version/], [{ mode: "on" }, /mode/], [{ maxPer24h: 1.5 }, /maxPer24h/],
    [{ shares: { ...written.shares, low: {} } }, /shares\.low has no "\*"/], [{ shares: { ...written.shares, high: { "*": 2 } } }, /shares\.high\.\* is not between/]];
  for (const [over, reason] of bad) assert.throws(() => parseReviewShadowBudget(JSON.stringify({ ...written, ...over })), reason);
});
