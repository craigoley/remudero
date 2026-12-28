import assert from "node:assert/strict";
import { chmodSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { attemptArmAsync, logArmAttribution, mergedHeadDeps, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import { judgeMergedHead, mergedHeadMoved, registerMergedTreeTypecheck, rulesUnseenByCi, type MergedHeadPorts, type MergedHeadTarget } from "#src/lib/merged-head-check.js";
import type { loadConfig } from "#src/lib/config.js";
import type { OwnFilesReadings } from "#src/lib/plan-pr-merge-safety.js";
import { ruleVerdict } from "#src/lib/unseen-rules.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Files = Record<string, string>;
const PR_URL = "https://github.com/o/r/pull/7";
const RULE = "test/no-source-says-forbidden.test.ts";

/** A rule in the shape the repository's own have: it walks src and names the file it objects to. */
const rule = (word = "forbidden"): string => `import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
test("no source says ${word}", () => {
  const found = globSync("src/**/*.ts").filter((path) => readFileSync(path, "utf8").includes("${word}"));
  assert.deepEqual(found, [], "these files say it: " + found.join(", "));
});
`;
const START: Files = {
  "package.json": `${JSON.stringify({ name: "fixture", type: "module" })}\n`,
  "package-lock.json": "{}\n",
  "test/setup/tmp-hygiene.ts": "export {};\n",
  "src/old.ts": "export const old = 1;\n",
};
const CLEAN: Files = { "src/mine.ts": "export const mine = 1;\n" };
const DIRTY: Files = { "src/mine.ts": "export const mine = \"forbidden\";\n" };

function commit(repo: GitRepo, files: Files, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", "--", path);
  }
  repo.git("commit", "-q", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

interface World { clone: string; origin: GitRepo; target: MergedHeadTarget; mainSha: string; own: OwnFilesReadings; lock: string; ports: MergedHeadPorts; sandboxAsked: () => number }

/** An origin whose main and pull request each moved on from one base, the managed clone, and a sandbox that runs what follows its `--`. */
function world(t: TestContext, side: { start?: Files; pr: Files; main: Files }): World {
  const root = ownedFixtureDir(t, "t19764").dir;
  const origin = gitRepo({ kind: "t19764-origin" });
  t.after(() => origin.cleanup());
  const base = commit(origin, { ...START, ...side.start }, "base");
  const cloned = gitRepo({ cloneFrom: origin.dir, kind: "t19764-clone" });
  const clone = join(root, "clone");
  renameSync(cloned.dir, clone);
  mkdirSync(join(clone, "node_modules"));
  symlinkSync(realpathSync(join(REPO_ROOT, "node_modules", "tsx")), join(clone, "node_modules", "tsx"));
  origin.git("checkout", "-q", "-b", "pr", base);
  const headSha = commit(origin, side.pr, "pr");
  origin.git("update-ref", "refs/pull/7/head", headSha);
  origin.git("checkout", "-q", "main");
  const mainSha = commit(origin, side.main, "main moved");
  const binary = join(root, "sandbox");
  writeFileSync(binary, "#!/bin/sh\nwhile [ \"$1\" != \"--\" ]; do shift; done\nshift\nexec \"$@\"\n");
  chmodSync(binary, 0o755);
  let asked = 0;
  // The rules are all there is to judge here, so no type check may start.
  registerMergedTreeTypecheck(async () => { throw new Error("the type check was asked for"); });
  return { clone, origin, mainSha, target: { prNumber: 7, baseRef: "main", headSha }, lock: join(root, "check.lock"),
    own: { prFiles: Object.keys(side.pr), mainFiles: { files: Object.keys(side.main), truncated: false } },
    ports: { sandbox: () => { asked++; return { mode: "bwrap", binary }; } }, sandboxAsked: () => asked };
}

type Row = Record<string, unknown>;
interface Pass { outcome: string; calls: string[]; said: string; row: Row; check: Row }

/** One merge try of the pull request with the real check; GitHub is the only stand-in. */
async function merge(w: World, over: Partial<ArmDeps<true>> = {}): Promise<Pass> {
  const calls: string[] = [], said: string[] = [];
  const deps = {
    armAuto: async () => { calls.push("armAuto"); throw Object.assign(new Error("boom"), { stderr: "Pull request is in clean status" }); },
    mergeDirect: async (_: string, sha: string) => void calls.push(`merge ${sha}`),
    disableAuto: async () => {},
    isMerged: async () => false,
    headSha: async () => w.target.headSha,
    readMergeFacts: async () => ({ mergeable: "MERGEABLE", behindBy: 1, mergeableState: "clean" }),
    updateBranch: async () => { calls.push("update"); return { ok: true }; },
    readPlanTouch: async () => "untouched",
    readOwnFiles: async () => w.own,
    readChecksGreenReviewed: async () => true,
    judgeMergedHead: (_: string, headSha: string, wait: boolean) => { calls.push("check"); return judgeMergedHead(w.clone, { ...w.target, headSha }, w.lock, wait, w.ports); },
    mergedHeadMoved: (_: string, judged: { mainSha?: string }) => mergedHeadMoved(w.clone, w.target, judged.mainSha),
    rulesUnseenByCi: () => rulesUnseenByCi(w.clone, w.target),
    say: (line: string) => void said.push(line),
    ...over,
  } as unknown as ArmDeps<true>;
  const result = await attemptArmAsync(PR_URL, deps, w.target.headSha);
  const rows: Row[] = [];
  logArmAttribution((step, extra) => { rows.push({ step, ...extra }); }, result.outcome, PR_URL, "W1-T4242", "sweep", {}, undefined, result.directMergePreflight, result.ratchetJudge);
  const row = rows.find((r) => r.merged_head_check !== undefined) ?? {};
  return { outcome: result.outcome, calls: calls.filter((c) => c !== "armAuto"), said: said.join("\n"), row, check: (row.merged_head_check ?? {}) as Row };
}

test("W1-T19764: a pull request that breaks a rule main added since its tests ran is sent back, and the row names the rule and the line", async (t) => {
  const w = world(t, { pr: DIRTY, main: { [RULE]: rule() } });
  const p = await merge(w);
  assert.deepEqual([p.outcome, p.calls], ["direct-merge-updated", ["check", "update"]], p.said);
  assert.equal(p.row.own_files_cause, "new-rule");
  assert.equal(p.check.verdict, "refused");
  assert.match(String(p.check.reason), /breaks the rule test\/no-source-says-forbidden\.test\.ts: no source says forbidden: .*src\/mine\.ts/);
});

test("W1-T19764: a pull request that adds a rule main's newer code breaks is sent back too", async (t) => {
  const w = world(t, { pr: { [RULE]: rule() }, main: DIRTY });
  const p = await merge(w);
  assert.deepEqual([p.outcome, p.calls, p.check.verdict], ["direct-merge-updated", ["check", "update"], "refused"], p.said);
  assert.match(String(p.check.reason), /src\/mine\.ts/);
});

test("W1-T19764: a merge that keeps the new rule goes ahead at its exact head with no branch update and no type check", async (t) => {
  const w = world(t, { pr: CLEAN, main: { [RULE]: rule() } });
  const p = await merge(w);
  assert.deepEqual([p.outcome, p.calls], ["direct-merged", ["check", `merge ${w.target.headSha}`]], p.said);
  assert.deepEqual([p.check.verdict, p.check.rules], ["pass", [RULE]]);
});

test("W1-T19764: a merge with no new rule over its files is not checked", async (t) => {
  const elsewhere = rule().replace("src/**/*.ts", "docs/**/*.md");
  const plain = "import { test } from \"node:test\";\ntest(\"adds\", () => {});\n";
  for (const [name, text] of [["a rule that walks other files", elsewhere], ["an ordinary test", plain]] as const) await t.test(name, async (sub) => {
    const w = world(sub, { pr: DIRTY, main: { [RULE]: text } });
    const p = await merge(w);
    assert.deepEqual([p.outcome, p.calls], ["direct-merged", [`merge ${w.target.headSha}`]], p.said);
  });
});

test("W1-T19764: a check that cannot run is tried again and then holds nothing back", async (t) => {
  await t.test("no sandbox", async (sub) => {
    const w = world(sub, { pr: DIRTY, main: { [RULE]: rule() } });
    let asked = 0;
    w.ports = { sandbox: () => { asked++; return { mode: "unavailable", reason: "none here" }; } };
    const p = await merge(w);
    assert.deepEqual([p.outcome, p.calls, asked], ["direct-merged", ["check", `merge ${w.target.headSha}`], 2], p.said);
    assert.deepEqual(p.check.rules_unanswered, [RULE]);
  });
  await t.test("no install", async (sub) => {
    const w = world(sub, { pr: DIRTY, main: { [RULE]: rule() } });
    writeFileSync(join(w.clone, "package-lock.json"), "{ }\n");
    let installs = 0;
    w.ports = { ...w.ports, install: async () => { installs++; return false; } };
    const p = await merge(w);
    assert.deepEqual([p.outcome, new Set(p.calls)], ["direct-merged", new Set(["check", `merge ${w.target.headSha}`])], p.said);
    assert.equal(installs, 2 * p.calls.filter((call) => call === "check").length, "each check had its second try");
    assert.match(p.said, /new_rules_unanswered/);
  });
  await t.test("a rule whose run is killed", async (sub) => {
    const w = world(sub, { pr: DIRTY, main: { [RULE]: `${rule()}process.kill(process.pid, "SIGKILL");\n` } });
    const p = await merge(w);
    assert.equal(p.outcome, "direct-merged", p.said);
    assert.deepEqual(p.check.rules_unanswered, [RULE]);
  });
  await t.test("the list of new rules is unread", async (sub) => {
    const w = world(sub, { pr: DIRTY, main: { [RULE]: rule() } });
    const p = await merge(w, { rulesUnseenByCi: async () => { throw new Error("no answer from origin"); } });
    assert.deepEqual([p.outcome, p.calls], ["direct-merged", [`merge ${w.target.headSha}`]]);
    assert.match(p.said, /new_rules_unread .*no answer from origin/);
  });
});

test("W1-T19764: a rule that main's own tree breaks is not held against the pull request", async (t) => {
  const w = world(t, { pr: CLEAN, main: { [RULE]: rule(), "src/theirs.ts": "export const theirs = \"forbidden\";\n" } });
  const p = await merge(w);
  assert.deepEqual([p.outcome, p.check.verdict, p.check.rules], ["direct-merged", "pass", [RULE]], p.said);
  assert.equal(w.sandboxAsked(), 2, "the merged tree, then main's own");
});

test("W1-T19764: a rule main adds after the check passed sends the check round again, and a plain merge does not", async (t) => {
  const w = world(t, { pr: DIRTY, main: { "src/theirs.ts": "export const theirs = 1;\n" } });
  assert.deepEqual(await rulesUnseenByCi(w.clone, w.target), []);
  commit(w.origin, { "src/theirs.ts": "export const theirs = 2;\n" }, "a plain merge");
  assert.equal(await mergedHeadMoved(w.clone, w.target, w.mainSha), undefined);
  commit(w.origin, { [RULE]: rule() }, "a new rule");
  const moved = await mergedHeadMoved(w.clone, w.target, w.mainSha);
  assert.equal(moved?.again, true);
  assert.match(moved!.reason, new RegExp(`adding the rule ${RULE}`));
});

test("W1-T19764: the merge step's own reader names the new rules from the managed clone", async (t) => {
  const w = world(t, { pr: DIRTY, main: { [RULE]: rule() } });
  const root = dirname(w.clone);
  mkdirSync(join(root, "repos"));
  symlinkSync(w.clone, join(root, "repos", "r"));
  const old = process.env.RMD_GH_CACHE_HOME;
  process.env.RMD_GH_CACHE_HOME = join(root, "gh-cache");
  try {
    const deps = mergedHeadDeps((() => ({ root })) as unknown as typeof loadConfig, w.ports);
    const rules = await withGhShim([{ when: "/pulls/7", stdout: JSON.stringify({ number: 7, state: "open", base: { ref: "main" } }) }],
      () => deps.rulesUnseenByCi(PR_URL, w.target.headSha));
    assert.deepEqual(rules, [RULE]);
  } finally {
    if (old === undefined) delete process.env.RMD_GH_CACHE_HOME; else process.env.RMD_GH_CACHE_HOME = old;
  }
});

test("W1-T19764: the new-rule check waits for the pull request's own checks", async (t) => {
  const w = world(t, { pr: DIRTY, main: { [RULE]: rule() } });
  const p = await merge(w, { readChecksGreenReviewed: async () => false });
  assert.deepEqual([p.outcome, p.calls], ["direct-merge-preflight-refused", []], p.said);
});

test("W1-T19764: a rule's own output is read test by test, and output without a test is no answer", () => {
  assert.equal(ruleVerdict("TAP version 13\n# Subtest: x\n"), undefined);
  assert.equal(ruleVerdict("ok 1 - a\n# pass 1\n# fail 0\n")?.size, 0);
  assert.equal(ruleVerdict("not ok 1 - a\n  ---\n  signal: 'SIGKILL'\n  error: 'test failed'\n  ...\n# pass 0\n# fail 1\n"), undefined, "a killed run");
  const nested = "    not ok 1 - inner\n      ---\n      error: 'said so'\n      code: 'E'\n      ...\nnot ok 1 - outer\n  ---\n  failureType: 'subtestsFailed'\n  error: '1 subtest failed'\n  code: 'E'\n  ...\n# pass 0\n# fail 1\n";
  assert.deepEqual([...ruleVerdict(nested)!], [["inner", "'said so'"]]);
});
