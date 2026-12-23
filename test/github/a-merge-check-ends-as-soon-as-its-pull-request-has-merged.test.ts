import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import "#src/cli/commands/sweep.js"; // registers the merged tree's type check, as every rmd process does
import * as arm from "#src/lib/arm-auto-merge.js";
import type { loadConfig } from "#src/lib/config.js";
// The namespace form, so this suite still loads (and reddens on behaviour) against a source without the new entries.
import * as check from "#src/lib/merged-head-check.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Files = Record<string, string>;
const PR = 7;
const PR_URL = `https://github.com/acme/widget/pull/${PR}`;
/** Split, so the fixture's own import does not read as this suite's. */
const UP = "..";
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

interface World { root: string; origin: GitRepo; clone: string; lock: string; target: check.MergedHeadTarget; ports: check.MergedHeadPorts; released: () => number;
  advance: () => string; ask: (ports?: check.MergedHeadPorts) => Promise<check.MergedHeadJudgement> }

/** A pull request and a main that both edit src/shared.ts, whose one suite takes `waitMs`, in a clone with an install. */
function world(t: TestContext, waitMs: number): World {
  const root = makeTempDir("t18348");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = gitRepo({ kind: "t18348-origin" });
  t.after(() => origin.cleanup());
  const base = commit(origin, {
    "package.json": `${JSON.stringify({ name: "fixture", type: "module" })}\n`, "package-lock.json": "{}\n",
    "tsconfig.json": `${JSON.stringify({ compilerOptions: { module: "nodenext", target: "es2022", strict: true, skipLibCheck: true, types: ["node"] }, include: ["src", "test"] })}\n`,
    "scripts/test-tier-manifest.json": `${JSON.stringify({ thresholdMs: 300_000, files: {} })}\n`,
    "src/shared.ts": shared("1", "\"a\""), "test/setup/tmp-hygiene.ts": "export {};\n",
    "test/s.test.ts": `import { test } from "node:test";\nimport { limit } from "${UP}/src/shared.js";\n` +
      `test("s", async () => { limit(); await new Promise((done) => setTimeout(done, ${waitMs})); });\n`,
  }, "base");
  mkdirSync(join(root, "repos"));
  mkdirSync(join(root, "state"));
  const clone = join(root, "repos", "widget");
  renameSync(gitRepo({ cloneFrom: origin.dir, kind: "t18348-clone" }).dir, clone);
  mkdirSync(join(clone, "node_modules", "@types"), { recursive: true });
  for (const name of ["tsx", "@types/node"]) symlinkSync(realpathSync(join(REPO_ROOT, "node_modules", name)), join(clone, "node_modules", name));
  origin.git("checkout", "-q", "-b", "pr", base);
  const headSha = commit(origin, { "src/shared.ts": shared("2", "\"a\"") }, "pr");
  origin.git("update-ref", `refs/pull/${PR}/head`, headSha);
  origin.git("checkout", "-q", "main");
  commit(origin, { "src/shared.ts": shared("1", "\"b\"") }, "main moved");
  const binary = join(root, "sandbox");
  writeFileSync(binary, "#!/bin/sh\nwhile [ \"$1\" != \"--\" ]; do shift; done\nshift\nexec \"$@\"\n");
  chmodSync(binary, 0o755);
  let released = 0;
  let commits = 0;
  const advance = (): string => commit(origin, { "src/other.ts": `export const other = ${++commits};\n` }, "main moved again");
  const lock = join(root, "state", "merged-head-check.lock");
  const target = { prNumber: PR, baseRef: "main", headSha };
  // Main moves after the check read its tip and before the suites start, as a merge during the type check does.
  const ports: check.MergedHeadPorts = { sandbox: () => { advance(); return { mode: "bwrap", binary }; }, mainReadMs: 100,
    slot: async () => ({ outcome: "acquired", concurrency: 1, waitedMs: 0, note: "", refresh: () => {}, release: () => { released++; } }) };
  return { root, origin, clone, lock, target, ports, released: () => released, advance,
    ask: (over = {}) => check.judgeMergedHead(clone, target, lock, true, { ...ports, ...over }) };
}

/** Far longer than a check that stops early needs, and never waited out by a passing test. */
const LONG_MS = 120_000;
function assertStopped(w: World, judged: check.MergedHeadJudgement): void {
  assert.deepEqual([judged.verdict, judged.ended], ["cannot-run", true], judged.reason);
  assert.match(judged.reason!, /the pull request has ended/);
  assert.ok(judged.elapsedMs! < LONG_MS, `answered before the suite would have ended: ${judged.elapsedMs}`);
  assert.equal(existsSync(w.lock), false, "the lock is free");
  assert.deepEqual(existsSync(join(w.clone, ".git", "worktrees")) ? readdirSync(join(w.clone, ".git", "worktrees")) : [], []);
}

test("W1-T18348 criterion 1: a check whose pull request merges mid-run is stopped and frees its lock and test slot", async (t) => {
  await t.test("the check itself", async (sub) => {
    const w = world(sub, LONG_MS);
    assertStopped(w, await w.ask({ pullRequestEnded: async () => true }));
    assert.equal(w.released(), 1, "the test slot is free");
  });
  await t.test("through the merge step's own read of the pull request", async (sub) => {
    const w = world(sub, LONG_MS);
    const deps = arm.mergedHeadDeps((() => ({ root: w.root })) as unknown as typeof loadConfig, w.ports);
    const old = process.env.RMD_GH_CACHE_HOME;
    process.env.RMD_GH_CACHE_HOME = join(w.root, "gh-cache");
    try {
      const judged = await withGhShim([{ when: `/pulls/${PR}`, stdout: JSON.stringify({ number: PR, state: "closed", merged: true, base: { ref: "main" } }) }],
        () => deps.judgeMergedHead(PR_URL, w.target.headSha, true));
      assertStopped(w, judged);
    } finally {
      if (old === undefined) delete process.env.RMD_GH_CACHE_HOME; else process.env.RMD_GH_CACHE_HOME = old;
    }
  });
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

test("W1-T18348 criterion 3: invariant:open-check-runs-on — an open or unreadable pull request keeps its check running", async (t) => {
  const cases: Array<[string, check.MergedHeadPorts]> = [
    ["open", { pullRequestEnded: async () => false }],
    ["unreadable", { pullRequestEnded: async () => { throw new Error("read timed out"); } }],
    ["no reader", {}],
  ];
  for (const [name, ports] of cases) {
    await t.test(name, async (sub) => {
      const judged = await world(sub, 500).ask(ports);
      assert.deepEqual([judged.verdict, judged.ended, judged.suites], ["pass", undefined, 1], judged.reason);
    });
  }
});

test("W1-T18348 criterion 4: Each new main head costs at most one pull request read", async (t) => {
  const w = world(t, 4_000);
  const heads: string[] = [];
  const judged = await w.ask({ pullRequestEnded: async () => {
    heads.push(w.origin.git("rev-parse", "main"));
    if (heads.length === 1) w.advance();
    return false;
  } });
  assert.equal(judged.verdict, "pass", judged.reason);
  assert.equal(heads.length, 2, "two new heads over a run of about forty reads of main");
  assert.equal(new Set(heads).size, 2);
});
