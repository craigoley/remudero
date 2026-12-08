import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { boundOpsShard } from "#src/lib/parked-pr-remedy.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { extractRefusal } from "#src/lib/refusal-amendment.js";
import { buildSweepEffects, type BuildSweepEffectsDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { buildFixturePlanPrBody } from "#test/helpers/plan-pr-body-fixture.js";

const ID = "W1-T900215", ABSENT = "W1-T900216", OPS = "fixture-private/ops";
const SHARD = `plan/tasks.d/${ID}-fixture.yaml`;
const EXCERPT = "REFUSED:\n1. [premise-rotted] fixture premise moved";
const yaml = (where: string) => `- id: ${ID}\n  title: ${where} fixture\n  repo: remudero\n  depends_on: []\n  type: implement\n  risk: high\n  verify: auto\n  status: queued\n  attempts: 0\n  acceptance:\n    - claim: fixture behavior\n      proof: "unit test: missing fixture"\n`;

/** Commit `files` in `repo` and return the commit. */
function commit(repo: GitRepo, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "fixture record");
  return repo.git("rev-parse", "HEAD").trim();
}

/** The GitHub git-data reads of the ops catalog, answered from the real objects of `repo` with `head()` as main. */
function opsApi(repo: GitRepo, head: () => string): (path: string) => unknown {
  const run = (...args: string[]) => execFileSync("git", ["-C", repo.dir, ...args], { stdio: "pipe" });
  return (path) => {
    const base = `repos/${OPS}`;
    if (path === base) return { id: 215, full_name: OPS, default_branch: "main" };
    if (path === `${base}/git/ref/heads/main`) return { object: { type: "commit", sha: head() } };
    const [, kind, sha] = /\/git\/(commits|trees|blobs)\/([0-9a-f]{40})$/.exec(path) ?? [];
    assert.ok(sha, `unexpected API read ${path}`);
    if (kind === "commits") return { sha, tree: { sha: String(run("rev-parse", `${sha}^{tree}`)).trim() } };
    if (kind === "trees") {
      return { sha, truncated: false, tree: String(run("ls-tree", sha)).trim().split("\n").map((line) => {
        const [, mode, type, entry, name] = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/.exec(line)!;
        return { path: name, mode, type, sha: entry };
      }) };
    }
    const bytes = run("cat-file", "blob", sha);
    return { sha, encoding: "base64", size: bytes.length, content: bytes.toString("base64") };
  };
}

/**
 * The host shape: an ops checkout whose working tree stays at its clone commit, with no plan/, and never fetched. The
 * ops main then gains the task file at `bound`. `served.commit` is the commit the ops snapshot is bound to.
 */
function host(t: TestContext, publicRecord = false) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}bound-ops-shard-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const publicDir = join(root, "repos", "remudero"), opsDir = join(root, "repos", "ops");
  mkdirSync(dirname(publicDir), { recursive: true });
  const pub = originWithClone(publicDir, { scope: t, ...(publicRecord ? { seed: { [SHARD]: yaml("public") } } : {}) });
  const ops = originWithClone(opsDir, { scope: t });
  const writer = gitRepo({ scope: t, cloneFrom: ops.origin.dir });
  const bound = commit(writer, { "plan/tasks.yaml": "[]\n", [SHARD]: yaml("bound") });
  writer.git("push", "--quiet", "origin", "HEAD:main");
  const served = { commit: bound };
  const advanceMain = (files: Record<string, string>) => {
    commit(writer, files);
    writer.git("push", "--quiet", "origin", "HEAD:main");
  };
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: OPS, kinds: [] }));
  const git: string[][] = [];
  const options = { failShow: false };
  const publicPlan = mergePlanBlobs([{ label: `tasks.d/${ID}-fixture.yaml`, text: publicRecord ? yaml("public") : "[]" }]);
  const api = opsApi(writer, () => served.commit);
  const deps: BuildSweepEffectsDeps = {
    owner: "fixture", repo: "remudero", repoRoot: publicDir,
    config: { root, claudeBin: "/bin/true" } as Config,
    ledgerPath: join(root, "state", "ledger.ndjson"), runId: "fixture-sweep", plan: publicPlan,
    reloadPlanForFixImpl: () => publicPlan,
    log: () => {},
    readJsonImpl: async (args) => api(args[1]!),
    planRepairGitImpl: (file, args) => {
      git.push([...args]);
      if (args.includes("push")) return "";
      if (options.failShow && args.includes("show")) throw new Error("fixture show failure");
      return execFileSync(file, [...args], { encoding: "utf8", stdio: "pipe" });
    },
    ghJsonImpl: (args) => {
      assert.ok(args.includes("list") || args.some((arg) => arg.includes("pulls?")), `no GitHub write: ${args.join(" ")}`);
      return [];
    },
    worktreeAddImpl: () => assert.fail("reading a task file cuts no worktree"),
    worktreeRemoveImpl: () => {},
    gitPushRunBranchImpl: () => {},
    buildPlanPrBodyImpl: buildFixturePlanPrBody,
    planPrPreflightImpl: () => ({ ok: true, failures: [], unreadable: [] }),
  };
  const effects = buildSweepEffects(deps);
  const read = (taskId = ID) => effects.parkedPr!.readTaskShard(taskId);
  const amend = () => withLiveWritesAllowed(() => effects.draftRefusalAmendments!([
    { taskId: ID, runId: "refused-run", reportExcerpt: EXCERPT, refusals: extractRefusal(EXCERPT) },
  ]));
  const staged = join(root, "state", "task-files-landing-pending", SHARD);
  const shows = () => git.filter((args) => args.includes("show") && args.at(-1)!.endsWith(`:${SHARD}`)).map((args) => args.at(-1));
  return { root, publicDir, opsDir, pub, ops, writer, bound, served, advanceMain, git, options, effects, read, amend, staged, shows };
}

/** A commit with the same record that the ops origin never receives, so no fetch brings it to the checkout. */
function unpushed(h: ReturnType<typeof host>): string {
  return commit(h.writer, { [SHARD]: yaml("never pushed") });
}

test("W1-T14215 criterion 1: an ops task file is read at the snapshot's bound commit, not the working tree", async (t) => {
  const h = host(t);
  // Main moves after the snapshot bound its commit, so main's bytes and the bound commit's bytes differ.
  h.advanceMain({ [SHARD]: yaml("later main") });
  const before = h.ops.clone.git("rev-parse", "HEAD");
  assert.equal(existsSync(join(h.opsDir, "plan")), false, "the stale working tree has no plan/");

  const read = await h.read();
  assert.ok(read.outcome === "read", JSON.stringify(read));
  assert.deepEqual(read.shard, { relPath: SHARD, text: yaml("bound") });
  assert.equal(read.target.checkoutDir, h.opsDir);
  assert.deepEqual(h.shows(), [`${h.bound}:${SHARD}`]);

  assert.equal(h.ops.clone.git("rev-parse", "HEAD"), before, "the working tree is not reset");
  assert.equal(existsSync(join(h.opsDir, "plan")), false, "the working tree is not written");
});

test("W1-T14215 criterion 2: the refusal amendment reads the ops task file at the bound commit", async (t) => {
  const h = host(t);
  const [result] = await h.amend();
  assert.ok(result?.outcome === "drafted" || result?.outcome === "waiting", JSON.stringify(result));
  assert.ok(h.shows().length > 0 && h.shows().every((ref) => ref === `${h.bound}:${SHARD}`), JSON.stringify(h.shows()));
  assert.equal(readFileSync(h.staged, "utf8").replace(/^\s*# .*\n/gm, ""), yaml("bound"));
});

test("W1-T14215 criterion 2: an amendment built on the bound commit does not land over a newer ops main", async (t) => {
  const h = host(t);
  h.advanceMain({ [SHARD]: yaml("later main") });
  const [result] = await h.amend();
  assert.equal(result?.outcome, "error", JSON.stringify(result));
  assert.match(String(result.error), new RegExp(`ops main changed ${SHARD} after the commit this edit was built on`));
  assert.deepEqual(h.shows().at(0), `${h.bound}:${SHARD}`, "the read itself is at the bound commit");
  assert.equal(existsSync(h.staged), false);
});

test("W1-T14215 criterion 2: a parked remedy edit of a task file ops main changed since the read does not land", async (t) => {
  const h = host(t);
  const read = await h.read();
  assert.ok(read.outcome === "read", JSON.stringify(read));
  h.advanceMain({ [SHARD]: yaml("later main") });
  const landed = await withLiveWritesAllowed(() => h.effects.parkedPr!.landTaskFiles(
    [{ relPath: SHARD, content: yaml("edited"), claim: "fixture claim", proof: "unit test: fixture" }], read.target));
  assert.match(String(landed.error), /ops main changed .* after the commit this edit was built on/);
  assert.deepEqual([landed.staged, landed.refused], [[], []]);
  assert.equal(existsSync(h.staged), false);
});

test("W1-T14215 criterion 2: a bound commit the ops checkout does not hold refuses both reads by name", async (t) => {
  const h = host(t);
  h.served.commit = unpushed(h);

  const read = await h.read();
  assert.ok(read.outcome === "refused", JSON.stringify(read));
  assert.ok(read.reason.startsWith(`the task file cannot be read at ops commit ${h.served.commit} in ${OPS}: `), read.reason);
  assert.match(read.reason, /the ops checkout cannot read the bound commit/);
  assert.equal(read.target?.checkoutDir, h.opsDir);

  const [result] = await h.amend();
  assert.equal(result?.outcome, "lookup_unreadable", JSON.stringify(result));
  assert.equal(result.code, "ops-shard-unreadable");
  assert.match(String(result.error), new RegExp(`cannot read the bound commit ${h.served.commit}`));
  assert.equal(existsSync(h.staged), false);
});

test("W1-T14215 criterion 2: a failed git read of the bound commit refuses both reads by name", async (t) => {
  const h = host(t);
  h.options.failShow = true;
  const read = await h.read();
  assert.ok(read.outcome === "refused", JSON.stringify(read));
  assert.ok(read.reason.startsWith(`the task file cannot be read at ops commit ${h.bound} in ${OPS}: `), read.reason);
  assert.match(read.reason, /fixture show failure/);
  const [result] = await h.amend();
  assert.equal(result?.outcome, "lookup_unreadable", JSON.stringify(result));
  assert.match(String(result.error), /fixture show failure/);
  assert.equal(existsSync(h.staged), false);
});

test("W1-T14215 criterion 2: a last good snapshot or a record outside a task file binds no commit", () => {
  const task = { sourcePath: `tasks.d/${ID}-fixture.yaml` };
  const commit = "a".repeat(40);
  assert.deepEqual(boundOpsShard({ commit, task }), { commit, relPath: SHARD });
  // A last good snapshot is older than main, and an edit built on its bytes would land over main's newer ones.
  assert.equal(boundOpsShard({ commit, task, lastGood: { refusal: "ops-stale" } }), undefined);
  assert.equal(boundOpsShard({ commit, task: { sourcePath: "tasks.yaml" } }), undefined);
  assert.equal(boundOpsShard({ commit, task: {} }), undefined);
  assert.equal(boundOpsShard({ task }), undefined);
});

test("W1-T14215 criterion 3: a public task file is read from the public working tree and an unknown task is absent", async (t) => {
  const h = host(t, true);
  // An edit that no commit holds: only a working-tree read returns it.
  writeFileSync(join(h.publicDir, SHARD), yaml("public working tree"));
  const read = await h.read();
  assert.ok(read.outcome === "read", JSON.stringify(read));
  assert.deepEqual(read.shard, { relPath: SHARD, text: yaml("public working tree") });
  assert.equal(read.target.checkoutDir, h.publicDir);
  assert.deepEqual(h.git, [], "a public read runs no git");

  assert.deepEqual(await h.read(ABSENT), { outcome: "refused", reason: "task-absent" });
  assert.deepEqual(h.git, []);
});
