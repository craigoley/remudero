// W1-T16320 — a CI read is evidence about one head. The plan-PR arm re-reads the required checks at the head it
// judged; the merge it admits must land on that head, never on one pushed since.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { armAutoMergeDetailedAsync, fixRebaseMergeFactsFromRest, logArmAttribution, realArmDeps, realArmDepsAsync, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { ghShim } from "#test/helpers/gh-shim.js";

const PR_URL = "https://github.com/craigoley/remudero/pull/16320";
const TASK = "PR-16320";
const HEAD = "1".repeat(40);
const MOVED = "2".repeat(40);
const CLEAN_STATUS = "GraphQL: Pull request Pull request is in clean status (enablePullRequestAutoMerge)";

test("W1-T19864 criterion 1: the synchronous real merge dependency forwards the expected head", (t) => {
  const shim = ghShim([
    { when: "/files?", stdout: JSON.stringify([{ filename: "docs/fixture.md" }]) },
    { when: "api repos/craigoley/remudero/pulls/16320", stdout: JSON.stringify({
      state: "open", head: { sha: HEAD }, changed_files: 1,
      base: { sha: "3".repeat(40), ref: "main", repo: { full_name: "craigoley/remudero" } },
    }) },
  ]);
  const priorPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${priorPath ?? ""}`;
  t.after(() => {
    if (priorPath === undefined) delete process.env.PATH;
    else process.env.PATH = priorPath;
    rmSync(shim.dir, { recursive: true, force: true });
  });
  mkdirSync(join(shim.dir, "state"));
  writeFileSync(join(shim.dir, "state", "ledger.ndjson"), "");
  const deps = realArmDeps(() => ({ root: shim.dir } as Config));
  const writes = () => shim.calls().filter(call => call.includes("--method PUT"));
  withLiveWritesAllowed(() => {
    deps.mergeDirect(PR_URL, HEAD);
    assert.deepEqual(writes(), [
      `api --method PUT repos/craigoley/remudero/pulls/16320/merge -f merge_method=squash -f sha=${HEAD}`,
    ]);
    assert.throws(() => deps.mergeDirect(PR_URL, MOVED), /security merge unknown/);
  });
  assert.equal(writes().length, 1, "a stale judged head never reaches the REST write");
});

const REVIEW_PASSED = {
  ts: new Date(Date.now() - 1_000).toISOString(),
  run_id: "review-PR16320-1",
  task_id: TASK,
  step: "review.posted",
  lane: "review",
  state: "success",
  head_sha: HEAD,
  pr_url: PR_URL,
  capped: false,
};

/** A passed PR whose live head is whatever `live` holds when it is asked. `calls` keeps the order of the reads and writes. */
function scene(over: Partial<ArmDeps<true>> = {}) {
  const calls: string[] = [];
  const said: string[] = [];
  const live = { head: HEAD };
  const deps = {
    headSha: (_url: string, opts?: { fresh?: true }) => {
      calls.push(opts?.fresh ? "head:asked-github" : "head");
      return live.head;
    },
    ledgerLines: () => [REVIEW_PASSED],
    armAuto: () => void calls.push("armAuto"),
    mergeDirect: (_url: string, expectedHead?: string) => void calls.push(`merge:${expectedHead ?? "unpinned"}`),
    disableAuto: () => {},
    isMerged: () => false,
    readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 0, mergeableState: "blocked" }),
    updateBranch: () => {
      calls.push("updateBranch");
      return { ok: true };
    },
    readPlanTouch: () => "touched" as const,
    readChecksGreenReviewed: (_url: string, sha: string) => {
      calls.push(`checks:${sha}`);
      return true;
    },
    sleep: () => {},
    say: (msg: string) => void said.push(msg),
    ...over,
  } as unknown as ArmDeps<true>;
  return { deps, calls, said, live };
}

const merges = (calls: string[]) => calls.filter((call) => call.startsWith("merge:"));
const admitted = (msg: string) => msg.includes("automerge.direct_merge_settled");

/** A code PR GitHub refuses to arm because it can merge now: the direct REST fallback. */
const codePr = (refusal: string): Partial<ArmDeps<true>> => ({
  readPlanTouch: () => "untouched",
  readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 0, mergeableState: "clean" }),
  armAuto: () => {
    throw new Error(refusal);
  },
});

test("an armed merge never proceeds on checks read at a different head", async () => {
  // The pull row the merge facts come from names its head, on the arm path and on both direct REST paths.
  const movedFacts = () => fixRebaseMergeFactsFromRest("craigoley", "remudero", 16320, (args) =>
    args[1]!.includes("/compare/") ? { behind_by: 0 } : { base: { ref: "main" }, head: { sha: MOVED }, mergeable: true, mergeable_state: "clean" });
  const own = { prFiles: ["src/a.ts"], mainFiles: { files: [], truncated: false } };
  const arm = scene({ ...codePr(CLEAN_STATUS), armAuto: () => assert.fail("a moved head is never armed"),
    readMergeFacts: movedFacts, readOwnFiles: () => own });
  const clean = scene({ ...codePr(CLEAN_STATUS), readMergeFacts: movedFacts });
  const quota = scene({ ...codePr("API rate limit exceeded"), readMergeFacts: movedFacts });
  for (const [kind, s] of [["arm", arm], ["clean status", clean], ["quota", quota]] as const) {
    const refused = await armAutoMergeDetailedAsync(PR_URL, TASK, s.deps);
    assert.equal(refused.outcome, "direct-merge-preflight-refused", kind);
    assert.equal(refused.directMergePreflight?.remedy, "retry-later", kind);
    assert.match(String(refused.directMergePreflight?.error), new RegExp(`head moved from ${HEAD} to ${MOVED}`), kind);
    assert.deepEqual(merges(s.calls), [], kind);
  }

  // Every direct REST write names the head it was judged on, so GitHub refuses a push that lands after the last read.
  for (const refusal of [CLEAN_STATUS, "API rate limit exceeded"]) {
    const same = scene(codePr(refusal));
    assert.equal((await armAutoMergeDetailedAsync(PR_URL, TASK, same.deps)).outcome, "direct-merged", refusal);
    assert.deepEqual(merges(same.calls), [`merge:${HEAD}`], refusal);
  }
});

test("the daemon's merge-facts reader names the head of the pull row it read, and the arm refuses a different one", async (t) => {
  const shim = ghShim([
    { when: "compare/", stdout: JSON.stringify({ behind_by: 0 }) },
    { when: "pulls/16320", stdout: JSON.stringify({ base: { ref: "main" }, head: { sha: MOVED }, mergeable: true, mergeable_state: "clean" }) },
  ]);
  const priorPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${priorPath ?? ""}`;
  t.after(() => {
    process.env.PATH = priorPath;
    rmSync(shim.dir, { recursive: true, force: true });
  });
  const reader = realArmDepsAsync().readMergeFacts!;
  const s = scene({ ...codePr(CLEAN_STATUS), readMergeFacts: reader });
  const refused = await armAutoMergeDetailedAsync(PR_URL, TASK, s.deps);
  assert.equal(refused.outcome, "direct-merge-preflight-refused");
  assert.match(String(refused.directMergePreflight?.error), new RegExp(`head moved from ${HEAD} to ${MOVED}`));
  assert.deepEqual(merges(s.calls), []);
  assert.ok(shim.calls().some((call) => call.includes("pulls/16320")), "positive control: the facts came through gh");
});

test("a direct merge retried after GitHub refused it still names the head it was judged on", async () => {
  for (const refusal of [CLEAN_STATUS, "API rate limit exceeded"]) {
    let writes = 0;
    const s = scene(codePr(refusal));
    s.deps.mergeDirect = (_url: string, expectedHead?: string) => {
      s.calls.push(`merge:${expectedHead ?? "unpinned"}`);
      if (writes++ === 0) throw new Error("gh: Base branch was modified. Review and try the merge again. (HTTP 405)");
    };
    assert.equal((await armAutoMergeDetailedAsync(PR_URL, TASK, s.deps)).outcome, "direct-merged", refusal);
    assert.deepEqual(merges(s.calls), [`merge:${HEAD}`, `merge:${HEAD}`], refusal);
  }
});

test("a green re-read at the snapshot head reads the live head before it admits a merge", async () => {
  const s = scene();
  assert.equal((await armAutoMergeDetailedAsync(PR_URL, TASK, s.deps)).outcome, "direct-merged");
  // Asked once before the merge is admitted, and again before the write.
  assert.deepEqual(s.calls.slice(s.calls.indexOf(`checks:${HEAD}`)),
    [`checks:${HEAD}`, "head:asked-github", "head:asked-github", `merge:${HEAD}`]);
  assert.ok(s.said.some(admitted), "positive control: an admitted merge says it settled");

  const moved = scene();
  moved.deps.readChecksGreenReviewed = () => {
    moved.live.head = MOVED;
    return true;
  };
  await armAutoMergeDetailedAsync(PR_URL, TASK, moved.deps);
  assert.ok(!moved.said.some(admitted), "a head that moved during the re-read is never admitted");
});

test("a branch whose head moved is refused for the next pass, never updated", async () => {
  const behind = () => ({ mergeable: "MERGEABLE", behindBy: 2, mergeableState: "blocked" });
  const crossing = { verdict: "crossing" as const, rows: [], counted: [], uncounted: [], mainSha: "3".repeat(40), headSha: HEAD, reason: "over" };
  /** Each case names the read during which the push lands; `push` is a no-op for the unmoved control. */
  const cases: Array<[string, (push: () => void) => Partial<ArmDeps<true>>]> = [
    ["during the green re-read", (push) => ({ readMergeFacts: behind, readChecksGreenReviewed: () => (push(), true) })],
    ["after the merge is admitted", (push) => {
      let reads = 0;
      return { readMergeFacts: behind, readChecksGreenReviewed: () => (++reads === 2 && push(), true) };
    }],
    ["while main's ratchets are counted", (push) => ({ readPlanTouch: () => "untouched", readMergeFacts: behind,
      readMergedRatchets: () => (push(), crossing) })],
  ];
  for (const [kind, over] of cases) {
    const same = scene(over(() => {}));
    assert.equal((await armAutoMergeDetailedAsync(PR_URL, TASK, same.deps)).outcome, "direct-merge-updated", `${kind}: control`);
    assert.ok(same.calls.includes("updateBranch"), `${kind}: control`);

    const moved = scene();
    Object.assign(moved.deps, over(() => void (moved.live.head = MOVED)));
    const refused = await armAutoMergeDetailedAsync(PR_URL, TASK, moved.deps);
    assert.equal(refused.outcome, "direct-merge-preflight-refused", kind);
    assert.equal(refused.directMergePreflight?.remedy, "retry-later", kind);
    assert.match(String(refused.directMergePreflight?.error), new RegExp(`head moved from ${HEAD} to ${MOVED}`), kind);
    assert.ok(!moved.calls.includes("updateBranch"), kind);
    assert.deepEqual(merges(moved.calls), [], kind);
  }
});

test("every arm, enqueue and merge write of a reviewed head reads the live head first, whatever GitHub reports", async () => {
  const state = (mergeableState: string, behindBy = 0) => () => ({ mergeable: "MERGEABLE", behindBy, mergeableState });
  const cases: Array<[string, Partial<ArmDeps<true>>, string]> = [
    ["clean plan PR", { readMergeFacts: state("clean") }, `merge:${HEAD}`],
    ["unstable plan PR", { readMergeFacts: state("unstable") }, `merge:${HEAD}`],
    ["clean code PR", codePr(CLEAN_STATUS), `merge:${HEAD}`],
    ["quota fallback", codePr("API rate limit exceeded"), `merge:${HEAD}`],
    ["auto-merge arm", { readPlanTouch: () => "untouched", readMergeFacts: state("blocked") }, "armAuto"],
    ["merge-queue arm", { mergeQueue: () => true }, "armAuto"],
  ];
  for (const [kind, over, write] of cases) {
    const same = scene(over);
    await armAutoMergeDetailedAsync(PR_URL, TASK, same.deps);
    assert.ok(same.calls.includes("head:asked-github"), `${kind}: the live head is asked of GitHub`);
    if (write.startsWith("merge:")) assert.deepEqual(merges(same.calls), [write], kind);

    // The push lands after the snapshot read, and the facts name no head: only a read of the live head can see it.
    const moved = scene(over);
    let reads = 0;
    moved.deps.headSha = () => (reads++ === 0 ? HEAD : MOVED);
    const refused = await armAutoMergeDetailedAsync(PR_URL, TASK, moved.deps);
    assert.equal(refused.outcome, "direct-merge-preflight-refused", kind);
    assert.match(String(refused.directMergePreflight?.error), new RegExp(`head moved from ${HEAD} to ${MOVED}`), kind);
    assert.deepEqual(merges(moved.calls), [], kind);
  }
});

test("an unreadable live head admits no write and is asked again on a later pass", async () => {
  const s = scene({ readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 0, mergeableState: "clean" }) });
  let reads = 0;
  s.deps.headSha = () => {
    if (reads++ > 0) throw new Error("HTTP 502");
    return HEAD;
  };
  const refused = await armAutoMergeDetailedAsync(PR_URL, TASK, s.deps);
  assert.equal(refused.outcome, "direct-merge-preflight-refused");
  assert.deepEqual(refused.directMergePreflight, { priorHeadSha: HEAD, remedy: "retry-later", error: "HTTP 502" });
  assert.deepEqual(merges(s.calls), []);
});

test("a head that moved between the snapshot and the green re-read is refused for the next pass, naming both heads", async () => {
  const s = scene();
  s.deps.readChecksGreenReviewed = () => {
    s.live.head = MOVED;
    return true;
  };
  const result = await armAutoMergeDetailedAsync(PR_URL, TASK, s.deps);
  assert.equal(result.outcome, "direct-merge-preflight-refused");
  assert.equal(result.directMergePreflight?.remedy, "retry-later");
  assert.deepEqual(merges(s.calls), []);
  assert.ok(!s.calls.includes("updateBranch"), "the refused PR is left as it is");

  const rows: Array<Record<string, unknown>> = [];
  logArmAttribution((step, extra) => void rows.push({ step, ...extra }), result.outcome, PR_URL, TASK, "sweep", {}, undefined,
    result.directMergePreflight);
  const row = rows.find((r) => r.step === "automerge.direct_merge_preflight_refused");
  assert.equal(row?.prior_head_sha, HEAD);
  assert.equal(row?.remedy, "retry-later");
  assert.equal(row?.remedy_error, `head moved from ${HEAD} to ${MOVED} before the merge`);

  // The next pass judges the new head, which no review has passed yet.
  assert.equal((await armAutoMergeDetailedAsync(PR_URL, TASK, s.deps)).outcome, "ledger-refused");
  assert.deepEqual(merges(s.calls), []);
});

test("a plan PR green at its unchanged head still arms directly through the green re-read", async () => {
  const s = scene();
  const result = await armAutoMergeDetailedAsync(PR_URL, TASK, s.deps);
  assert.equal(result.outcome, "direct-merged");
  assert.equal(result.directMergePreflight?.priorHeadSha, HEAD);
  assert.deepEqual(merges(s.calls), [`merge:${HEAD}`]);
  assert.ok(!s.calls.includes("armAuto"), "a plan PR is never armed for auto-merge");
});
