import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import "#src/cli/commands/sweep.js"; // registers the merged tree's type check, as every rmd process does
import * as arm from "#src/lib/arm-auto-merge.js";
import type { loadConfig } from "#src/lib/config.js";
import { startPostedPassLane } from "#src/lib/daemon.js";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
// The namespace form, so this suite still loads (and reddens on behaviour) against a source without the new entries.
import * as check from "#src/lib/merged-head-check.js";
import { mergedHeadTypechecks } from "#src/lib/merge-probe.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Files = Record<string, string>;
const PR = 7;
const PR_URL = `https://github.com/acme/widget/pull/${PR}`;
const shared = (first: string, last: string): string =>
  `export const limit = (): number => ${first};\n${Array.from({ length: 12 }, (_, i) => `// line ${i}`).join("\n")}\nexport const label = (): string => ${last};\n`;

function commit(repo: GitRepo, files: Files, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", "--", path);
  }
  repo.git("commit", "-q", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

const NEXT = 8;
interface World { root: string; clone: string; lock: string; targets: [check.MergedHeadTarget, check.MergedHeadTarget]; checked: string[];
  ask: (which: 0 | 1, wait: boolean, ports?: check.MergedHeadPorts) => Promise<check.MergedHeadJudgement> }

/** Two pull requests and a main that all edit src/shared.ts, in a clone with an install. `conflicts` makes each merge with main
 *  conflict. `checked` holds the head of each type check that started, and `gate` is awaited as each one starts. */
function world(t: TestContext, options: { conflicts?: boolean; gate?: () => Promise<void> } = {}): World {
  const root = makeTempDir("t18348");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = gitRepo({ kind: "t18348-origin" });
  t.after(() => origin.cleanup());
  const base = commit(origin, {
    "package.json": `${JSON.stringify({ name: "fixture", type: "module" })}\n`, "package-lock.json": "{}\n",
    "tsconfig.json": `${JSON.stringify({ compilerOptions: { module: "nodenext", target: "es2022", strict: true, skipLibCheck: true, types: ["node"] }, include: ["src", "test"] })}\n`,
    "src/shared.ts": shared("1", "\"a\""), "test/s.test.ts": "export {};\n",
  }, "base");
  mkdirSync(join(root, "repos"), { recursive: true });
  const clone = join(root, "repos", "widget");
  renameSync(gitRepo({ cloneFrom: origin.dir, kind: "t18348-clone" }).dir, clone);
  mkdirSync(join(clone, "node_modules", "@types"), { recursive: true });
  symlinkSync(realpathSync(join(REPO_ROOT, "node_modules", "@types/node")), join(clone, "node_modules", "@types", "node"));
  const targets = [PR, NEXT].map((prNumber): check.MergedHeadTarget => {
    origin.git("checkout", "-q", "-b", `pr-${prNumber}`, base);
    const headSha = commit(origin, { "src/shared.ts": shared(String(prNumber), "\"a\"") }, `pr ${prNumber}`);
    origin.git("update-ref", `refs/pull/${prNumber}/head`, headSha);
    return { prNumber, baseRef: "main", headSha };
  }) as World["targets"];
  origin.git("checkout", "-q", "main");
  commit(origin, { "src/shared.ts": options.conflicts ? shared("3", "\"a\"") : shared("1", "\"b\"") }, "main moved");
  const checked: string[] = [];
  check.registerMergedTreeTypecheck(async (wt, ports) => {
    checked.push(origin.git("-C", wt, "rev-parse", "HEAD"));
    await options.gate?.();
    return mergedHeadTypechecks(wt, ports);
  });
  t.after(() => check.registerMergedTreeTypecheck(mergedHeadTypechecks));
  const lock = join(root, "state", "merged-head-check.lock");
  return { root, clone, lock, targets, checked, ask: (which, wait, ports = {}) => check.judgeMergedHead(clone, targets[which], lock, wait, ports) };
}

function assertClean(w: World): void {
  assert.equal(existsSync(w.lock), false, "the lock is free");
  assert.deepEqual(existsSync(join(w.clone, ".git", "worktrees")) ? readdirSync(join(w.clone, ".git", "worktrees")) : [], []);
}

test("W1-T18362 criterion 2: checks asked for in one pass run one after another, and each is answered without being asked for again", async (t) => {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  const w = world(t, { gate: () => gate });
  for (const which of [0, 1] as const) {
    const judged = await w.ask(which, false);
    assert.deepEqual([judged.verdict, judged.reason], ["running", "the merge with main is being checked"]);
  }
  for (let i = 0; i < 400 && w.checked.length === 0; i++) await new Promise((done) => setTimeout(done, 25));
  assert.deepEqual(w.checked, [w.targets[0].headSha], "one check runs at a time");
  open();
  const [first, second] = await Promise.all([w.ask(0, true), w.ask(1, true)]);
  assert.deepEqual([first.verdict, second.verdict], ["pass", "pass"], `${first.reason} ${second.reason}`);
  assert.deepEqual(w.checked, w.targets.map((target) => target.headSha));
  assertClean(w);
  assert.equal((await w.ask(0, true)).verdict, "pass", "a check asked for after the line has ended starts anew");
  assert.equal(w.checked.length, 3);
});

test("W1-T18362 criterion 2: another process's check is not waited for", async (t) => {
  const w = world(t);
  mkdirSync(join(w.root, "state"), { recursive: true });
  const held = acquireDrainLock(w.lock);
  const judged = await w.ask(0, true);
  assert.deepEqual([judged.verdict, judged.reason], ["running", "another pull request's merge is being checked"]);
  held.release();
  assert.equal((await w.ask(0, true)).verdict, "pass");
});

test("W1-T18721 criterion 1: a check asked for while another process holds the lock keeps its place and runs when the lock is free", async (t) => {
  const w = world(t);
  mkdirSync(join(w.root, "state"), { recursive: true });
  const held = acquireDrainLock(w.lock);
  let polls = 0;
  const sleep = async (): Promise<void> => { if (++polls === 3) held.release(); await new Promise((done) => setTimeout(done, 1)); };
  for (const which of [0, 1] as const) {
    const judged = await w.ask(which, false, { sleep });
    assert.deepEqual([judged.verdict, judged.reason], ["running", "the merge with main is being checked"]);
  }
  assert.deepEqual(w.checked, [], "nothing runs while the other process holds the lock");
  const [first, second] = await Promise.all([w.ask(0, true), w.ask(1, true)]);
  assert.deepEqual([first.verdict, second.verdict], ["pass", "pass"], `${first.reason} ${second.reason}`);
  assert.equal(polls, 3, "the line looked again until the lock was free");
  assert.deepEqual(w.checked, w.targets.map((target) => target.headSha), "in the order asked, one at a time");
  assertClean(w);
});

test("W1-T18721: a pull request that ends while its check waits for the lock leaves the line", async (t) => {
  const w = world(t);
  mkdirSync(join(w.root, "state"), { recursive: true });
  const held = acquireDrainLock(w.lock);
  const ports = { sleep: async () => {}, pullRequestEnded: async () => true };
  assert.equal((await w.ask(0, false, ports)).verdict, "running");
  assert.equal((await w.ask(0, true, ports)).ended, true);
  held.release();
  assert.deepEqual(w.checked, []);
  assertClean(w);
});

test("W1-T18721 criterion 2: a head whose check passes gets its own merge pass at once, and one that is refused does not", async (t) => {
  for (const conflicts of [false, true]) {
    const w = world(t, { conflicts });
    const tried: Array<string | undefined> = [];
    const lane = startPostedPassLane({ watchPostedPasses: check.watchMergedHeadPasses, sweepLight: async (scope) => { tried.push(scope?.postedHead); },
      checkStop: () => undefined, checkPause: () => undefined }, () => undefined, () => {});
    assert.equal((await w.ask(0, false)).verdict, "running");
    assert.equal((await w.ask(0, true)).verdict, conflicts ? "refused" : "pass");
    await lane.settled();
    assert.deepEqual(tried, conflicts ? [] : [w.targets[0].headSha]);
    lane.stop();
    await w.ask(1, true);
    assert.equal(tried.includes(w.targets[1].headSha), false, "a stopped lane hears of no more passes");
  }
});

test("W1-T18362 criterion 3: a pull request that ended while its check waited is not checked, and one that ended during its check is not sent back", async (t) => {
  const assertEnded = (judged: check.MergedHeadJudgement): void => {
    assert.deepEqual([judged.verdict, judged.ended], ["cannot-run", true], judged.reason);
    assert.match(judged.reason!, /the pull request has ended/);
  };
  await t.test("while it waited", async (sub) => {
    const w = world(sub);
    const [first, second] = await Promise.all([w.ask(0, true), w.ask(1, true, { pullRequestEnded: async () => true })]);
    assert.equal(first.verdict, "pass", first.reason);
    assertEnded(second);
    assert.deepEqual(w.checked, [w.targets[0].headSha], "its type check never started");
    assertClean(w);
  });
  await t.test("during its check, through the merge step's own read of the pull request", async (sub) => {
    const w = world(sub, { conflicts: true });
    const deps = arm.mergedHeadDeps((() => ({ root: w.root })) as unknown as typeof loadConfig);
    const old = process.env.RMD_GH_CACHE_HOME;
    process.env.RMD_GH_CACHE_HOME = join(w.root, "gh-cache");
    try {
      assertEnded(await withGhShim([{ when: `/pulls/${PR}`, stdout: JSON.stringify({ number: PR, state: "closed", merged: true, base: { ref: "main" } }) }],
        () => deps.judgeMergedHead(PR_URL, w.targets[0].headSha, true)));
    } finally {
      if (old === undefined) delete process.env.RMD_GH_CACHE_HOME; else process.env.RMD_GH_CACHE_HOME = old;
    }
    assertClean(w);
  });
  for (const [name, ports] of [["open", { pullRequestEnded: async () => false }], ["unreadable", { pullRequestEnded: async () => { throw new Error("read timed out"); } }], ["no reader", {}]] as Array<[string, check.MergedHeadPorts]>) {
    await t.test(`${name}: its own answer stands`, async (sub) => {
      const w = world(sub, { conflicts: true });
      const [first, second] = await Promise.all([w.ask(0, true, ports), w.ask(1, true, ports)]);
      for (const judged of [first, second]) assert.deepEqual([judged.verdict, judged.ended, judged.reason], ["refused", undefined, "the merge with main conflicts"]);
    });
  }
});

test("W1-T18348 criterion 2: the answer says the pull request has ended, and the branch is not updated", async (t) => {
  const HEAD = "a".repeat(40);
  /** One arm whose check answers that the pull request ended; `mergedAfter` is what GitHub says once it has. */
  const armed = async (mergedAfter: boolean, sweep: boolean) => {
    const calls = { updates: 0, writes: 0 };
    let checked = false;
    const deps = {
      armAuto: () => { calls.writes++; }, mergeDirect: () => { calls.writes++; }, updateBranch: () => { calls.updates++; return { ok: true }; },
      isMerged: () => checked && mergedAfter, headSha: () => HEAD, readMergeFacts: () => ({ mergeable: "MERGEABLE", behindBy: 3, mergeableState: "clean" }),
      readOwnFiles: () => ({ prFiles: ["src/a.ts"], mainFiles: { files: ["src/a.ts"] } }), checksGreenReviewed: sweep, readChecksGreenReviewed: () => true,
      judgeMergedHead: () => { checked = true; return { verdict: "cannot-run", headSha: HEAD, ended: true, reason: "the pull request has ended, so its merge needs no check" }; },
      mergedHeadMoved: () => undefined, say: () => {},
    } as unknown as arm.ArmDeps<true>;
    return { result: await arm.attemptArmAsync(PR_URL, deps, HEAD), calls };
  };
  for (const sweep of [true, false]) {
    await t.test(`merged, ${sweep ? "sweep" : "other caller"}`, async () => {
      const { result, calls } = await armed(true, sweep);
      assert.equal(result.outcome, "direct-merged");
      assert.deepEqual(calls, { updates: 0, writes: 0 });
    });
    await t.test(`closed unmerged, ${sweep ? "sweep" : "other caller"}`, async () => {
      const { result, calls } = await armed(false, sweep);
      assert.equal(result.outcome, "direct-merge-preflight-refused");
      assert.match(String(result.directMergePreflight?.mergedHead?.reason), /has ended/);
      assert.deepEqual(calls, { updates: 0, writes: 0 });
    });
  }
});
