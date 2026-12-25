/**
 * W1-T11314 — A RED MAIN THAT TURNS GREEN WITH NOTHING CHANGED KEEPS ITS REPAIR.
 *
 * The lane closed every open fix PR on the next green head. Of the 13 it closed that way up to 2026-12-24, six
 * had no change to the files they repaired between the red and the green, and four of those six failures came back
 * (#16608, #16730, #21366, #22915). These fixtures replay a red, its fix PR and the green that follows.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { AsyncIssueGateway } from "#src/lib/escalate.js";
import { buildMainHealthRung, keptMainRepairsFromLedger, MAIN_REPAIR_KEEP_MS, type MainRepairLane } from "#src/lib/main-health-rung.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const REPO = "repos/craigoley/remudero";
const sha = (prefix: string) => prefix.padEnd(40, "0");
const [BEFORE, RED, GREEN, LATER, LAST] = ["b0", "ed", "9e1", "9e2", "9e3"].map(sha) as [string, string, string, string, string];
const TEST_FILE = "test/serve-view-events.test.ts";
const CAUSE_FILE = "src/lib/read-model-worker.ts";
const FIX_PR = "https://github.com/craigoley/remudero/pull/10102";
const LOG = [
  `# Subtest: ${TEST_FILE}`,
  "not ok 7 - a ledger row reaches an events subscriber",
  `  location: '/home/runner/work/remudero/${TEST_FILE}:88:3'`,
].join("\n");

type Compare = { status?: string; files?: Array<{ filename: string; previous_filename?: string }> } | "unreadable";

function lab() {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t11314-`));
  const ledgerPath = join(root, "ledger.ndjson");
  let clock = Date.now();
  const state = {
    head: RED,
    ci: "failure" as "failure" | "success",
    pr: { state: "open", merged: false },
    prFiles: [CAUSE_FILE] as string[] | "unreadable",
    /** What GitHub's compare answers, by `from...to`; every other range is a plan-only one. */
    ranges: new Map<string, Compare>(),
    compared: [] as string[],
    comments: [] as string[],
    fixRuns: 0,
  };
  const fetch = ((args: string[]) => {
    const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
    if (args.includes("--method")) {
      if (args.includes("state=closed")) state.pr.state = "closed";
      else state.comments.push(args.at(-1)!);
      return {};
    }
    if (path === REPO) return { default_branch: "main" };
    if (path === `${REPO}/commits/main`) return { sha: state.head };
    if (path.endsWith("/check-runs?per_page=100")) return { check_runs: [{ name: "ci", status: "completed", conclusion: state.ci }] };
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.startsWith(`${REPO}/actions/runs?`)) {
      return { workflow_runs: [
        { id: 2, name: "ci", head_sha: state.head, status: "completed", conclusion: state.ci },
        { id: 1, name: "ci", head_sha: BEFORE, status: "completed", conclusion: "success" },
      ] };
    }
    if (/\/actions\/runs\/\d+\/jobs/.test(path)) {
      return { jobs: [{ id: 1, name: "ci", status: "completed", conclusion: path.includes("/runs/1/") ? "success" : state.ci }] };
    }
    const range = /\/compare\/(.+)$/.exec(path)?.[1];
    if (range) {
      state.compared.push(range);
      const answer = state.ranges.get(range) ?? { status: "ahead", files: [{ filename: "plan/tasks.d/W1-T1.yaml" }] };
      if (answer === "unreadable") throw new Error("HTTP 502");
      return answer;
    }
    if (path.startsWith(`${REPO}/commits/`)) return { parents: [{ sha: BEFORE }], files: [] };
    if (path === `${REPO}/pulls/10102`) return { ...state.pr, head: { sha: sha("f1") } };
    throw new Error(`unrouted gh api call: ${args.join(" ")}`);
  }) as GhApiFetcher;
  const lane: MainRepairLane = {
    openFixPr: async () => {
      state.fixRuns++;
      return FIX_PR;
    },
    openRevertPr: async () => ({ refused: "no revert in this fixture" }),
  };
  const issues: AsyncIssueGateway = {
    create: async () => "https://github.com/craigoley/remudero/issues/1",
    listOpen: async () => [],
    comment: async () => {},
    closeWithComment: async () => {},
  };
  const daemon = () => buildMainHealthRung("craigoley", "remudero", {
    fetch, issues, ledgerPath, runId: "DAEMON-T11314", log: () => {}, now: () => clock,
    readRequiredChecks: () => ["ci"],
    readCiFailures: () => [{ name: "ci", conclusion: "FAILURE", logTail: LOG }],
    readPrFiles: async () => {
      if (state.prFiles === "unreadable") throw new Error("HTTP 502");
      return state.prFiles;
    },
    mergeReader: { prMerge: () => undefined, mergeBase: () => BEFORE, prsMergedBetween: () => [] },
    repair: lane,
  });
  let rung = daemon();
  const observe = async (head: string, ci: "failure" | "success") => {
    Object.assign(state, { head, ci });
    await rung();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const rows = (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step); // ledger-read-intent: live
  return {
    state, observe, rows,
    /** A red with its fix PR open. */
    red: () => observe(RED, "failure"),
    restart: () => { rung = daemon(); },
    advance: (ms: number) => { clock += ms; },
    resolved: () => rows("main.repair.resolved"),
    kept: () => keptMainRepairsFromLedger(readLedgerLines(ledgerPath)).map((k) => k.prUrl), // ledger-read-intent: live
    done: () => rmSync(root, { recursive: true, force: true }),
  };
}

async function inLab(run: (l: ReturnType<typeof lab>) => Promise<void>): Promise<void> {
  const l = lab();
  try {
    await run(l);
  } finally {
    l.done();
  }
}

test("W1-T11314 criterion 1: a green main keeps the fix PR open when nothing since the red changed the files it repairs", () => inLab(async (l) => {
  await l.red();
  await l.observe(GREEN, "success");

  assert.equal(l.state.pr.state, "open", "the green came without a change to the repaired files, so the fix stays");
  assert.deepEqual(l.state.comments, []);
  const [row] = l.resolved();
  assert.deepEqual([row?.by, row?.closed_prs, row?.kept_pr], ["other", [], FIX_PR]);
  assert.deepEqual(row?.kept_files, [TEST_FILE, CAUSE_FILE], "the failing test files and the files the repair changes");

  await l.observe(GREEN, "success");
  assert.equal(l.resolved().length, 1, "the same green head is judged once");
  assert.deepEqual(l.state.compared, [`${RED}...${GREEN}`]);
}));

test("W1-T11314 criterion 1: the same red on a later commit takes the kept PR as its fix and starts no second fix run", () => inLab(async (l) => {
  await l.red();
  await l.observe(GREEN, "success");
  l.restart();
  await l.observe(LATER, "failure");

  assert.equal(l.state.fixRuns, 1);
  assert.deepEqual(l.rows("main.repair.fix_opened").map((row) => [row.offending_sha, row.pr_url, row.kept_from]),
    [[RED, FIX_PR, undefined], [LATER, FIX_PR, RED]]);

  l.state.pr.state = "closed";
  await l.observe(LAST, "success");
  await l.observe(RED, "failure");
  assert.equal(l.state.fixRuns, 2, "a kept PR that is no longer open is nobody's fix");
}));

for (const [what, file] of [["a failing test file", { filename: TEST_FILE }], ["a file the repair changes", { filename: CAUSE_FILE }],
  ["a renamed file the repair changes", { filename: "src/lib/moved.ts", previous_filename: CAUSE_FILE }]] as const) {
  test(`W1-T11314 criterion 2: a commit since the red that changed ${what} closes the fix PR as before`, () => inLab(async (l) => {
    l.state.ranges.set(`${RED}...${GREEN}`, { status: "ahead", files: [file] });
    await l.red();
    await l.observe(GREEN, "success");

    assert.equal(l.state.pr.state, "closed");
    assert.deepEqual(l.resolved().map((row) => [row.closed_prs, row.kept_pr]), [[[FIX_PR], undefined]]);
  }));
}

for (const [what, unreadable] of [
  ["the range fails to read", (s: ReturnType<typeof lab>["state"]) => s.ranges.set(`${RED}...${GREEN}`, "unreadable")],
  ["the range is not a plain advance", (s: ReturnType<typeof lab>["state"]) => s.ranges.set(`${RED}...${GREEN}`, { status: "diverged", files: [] })],
  ["the range is longer than GitHub lists", (s: ReturnType<typeof lab>["state"]) =>
    s.ranges.set(`${RED}...${GREEN}`, { status: "ahead", files: Array.from({ length: 300 }, (_, i) => ({ filename: `plan/${i}.yaml` })) })],
  ["the PR's files fail to read", (s: ReturnType<typeof lab>["state"]) => { s.prFiles = "unreadable"; }],
  ["the PR changes no file", (s: ReturnType<typeof lab>["state"]) => { s.prFiles = []; }],
] as const) {
  test(`W1-T11314 criterion 2: the fix PR closes as before when ${what}`, () => inLab(async (l) => {
    unreadable(l.state);
    await l.red();
    await l.observe(GREEN, "success");
    assert.equal(l.state.pr.state, "closed");
    assert.deepEqual(l.kept(), []);
  }));
}

test("W1-T11314 criterion 2: a merged fix resolves its red as before", () => inLab(async (l) => {
  await l.red();
  l.state.pr = { state: "closed", merged: true };
  await l.observe(GREEN, "success");
  assert.deepEqual(l.resolved().map((row) => [row.by, row.kept_pr]), [["fix", undefined]]);
  assert.deepEqual(l.state.compared, []);
}));

test("W1-T11314 criterion 3: a kept fix PR closes at the first green head whose commits changed its files", () => inLab(async (l) => {
  await l.red();
  await l.observe(GREEN, "success");
  await l.observe(LATER, "success");
  assert.equal(l.state.pr.state, "open", "the next commits changed only the plan");

  l.state.ranges.set(`${LATER}...${LAST}`, { status: "ahead", files: [{ filename: CAUSE_FILE }] });
  await l.observe(LAST, "success");
  assert.equal(l.state.pr.state, "closed");
  assert.match(l.state.comments[0]!, /changed the files this repair/);
  assert.equal(l.resolved().at(-1)?.kept_end, "superseded");
  assert.deepEqual(l.kept(), []);
}));

test("W1-T11314 criterion 3: a kept fix PR whose files nothing changes closes after its window, across a restart", () => inLab(async (l) => {
  await l.red();
  await l.observe(GREEN, "success");
  l.restart();
  l.state.ranges.set(`${GREEN}...${LATER}`, "unreadable");
  await l.observe(LATER, "success");
  assert.equal(l.state.pr.state, "open", "an unreadable later range closes nothing");

  l.advance(MAIN_REPAIR_KEEP_MS + 60_000);
  await l.observe(LAST, "success");
  assert.equal(l.state.pr.state, "closed");
  assert.match(l.state.comments[0]!, /stayed green for 7 days/);
  assert.equal(l.resolved().at(-1)?.kept_end, "expired");
}));

test("W1-T11314 criterion 3: a kept fix PR that its review merged or closed is recorded so and commented on by nobody", async () => {
  for (const [pr, end, by] of [[{ state: "closed", merged: true }, "merged", "fix"], [{ state: "closed", merged: false }, "closed", "other"]] as const) {
    await inLab(async (l) => {
      await l.red();
      await l.observe(GREEN, "success");
      l.state.pr = { ...pr };
      await l.observe(LATER, "success");
      assert.deepEqual([l.resolved().at(-1)?.kept_end, l.resolved().at(-1)?.by], [end, by]);
      assert.deepEqual([l.kept(), l.state.comments], [[], []]);
    });
  }
});
