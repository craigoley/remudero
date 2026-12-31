/**
 * W1-T11504 — THE MERGED PLAN IS READ IN BATCHES THAT FIT ONE GIT CALL.
 *
 * One `git cat-file --batch` asked for the whole merged plan, and one call keeps at most 64 MiB of stdout. The plan
 * grows with every task, so past that size every plan PR would read as unreadable. The read is now cut by the sizes
 * `git ls-tree -l` lists. These fixtures scale the cap down, so a small real repository crosses it.
 */
import assert from "node:assert/strict";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readlinkSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runStepsAsync, runStepsSync } from "#src/lib/git-push.js";
import {
  decidePlanPrMergeSafety, planSafetyGitAsync, planSafetyGitSync, readPlanMergeSafetySteps,
  type MergedTreePlan, type PlanSafetyGit, type PlanSafetyGitResult,
} from "#src/lib/plan-pr-merge-safety.js";
import { installSpawnHelper, runDirect, type SpawnRequest, type SpawnResult } from "#src/lib/spawn-helper.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { requiresLinux } from "#test/helpers/host-requirement.js";

const TARGET = { owner: "fixture", repo: "remudero", prNumber: 7 };
const PLAN = { monolith: "plan/tasks.yaml", planDir: "plan" };
/** Holds the fixture's ls-tree listing and a few of its shards, never the whole plan. */
const CAP = 4_096;
const SHARDS = 24;

/** A shard of about 600 bytes, with characters that take more than one byte. */
function shard(id: string, extra = ""): string {
  return `- id: ${id}\n  title: "${id} ${"é".repeat(230)}"\n  repo: remudero\n  type: implement\n  status: queued\n  attempts: 0\n${extra}`;
}

const shardPath = (id: string): string => `plan/tasks.d/${id}.yaml`;

/** Main and a PR head over SHARDS base shards; `pr` and `main` are what each side then writes. */
function merge(t: TestContext, pr: Record<string, string> = {}, main: Record<string, string> = {}) {
  const repo = gitRepo({ scope: t, kind: "bounded-plan-read" });
  const commit = (files: Record<string, string>, message: string): string => {
    for (const [path, text] of Object.entries(files)) writeFileSync(join(repo.dir, path), text);
    repo.git("add", "-A");
    repo.git("commit", "-qm", message);
    return repo.git("rev-parse", "HEAD");
  };
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  const base: Record<string, string> = { [PLAN.monolith]: "[]\n" };
  for (let i = 10; i < 10 + SHARDS; i++) base[shardPath(`W1-T${i}`)] = shard(`W1-T${i}`);
  commit(base, "base");
  repo.git("checkout", "-qb", "pr");
  const head = commit({ [shardPath("W1-T90")]: shard("W1-T90"), ...pr }, "pr");
  repo.git("checkout", "-q", "main");
  const tip = commit({ [shardPath("W1-T91")]: shard("W1-T91"), ...main }, "main");
  const rest = (a: string[]) =>
    String(a[1]).endsWith(`/pulls/${TARGET.prNumber}`) ? { base: { ref: "main" }, head: { sha: head } }
      : String(a[1]).includes("compare/main") ? { base_commit: { sha: tip }, merge_base_commit: { sha: tip }, files: [{ filename: shardPath("W1-T90") }] }
      : { files: [{ filename: shardPath("W1-T91") }] };
  return { repo, rest };
}

const isBatch = (args: readonly string[]): boolean => args[0] === "cat-file" && args[1] === "--batch";

/** `real`, keeping each batch's request and answer; `answer` may change what one batch (from 1) said. */
function recording(real: PlanSafetyGit, answer: (said: PlanSafetyGitResult, nth: number) => PlanSafetyGitResult = (said) => said) {
  const calls: Array<readonly string[]> = [];
  const batches: Array<{ ids: string[]; bytes: number }> = [];
  const git: PlanSafetyGit = (args, stdin) => {
    calls.push(args);
    const said = real(args, stdin) as PlanSafetyGitResult;
    if (!isBatch(args)) return said;
    batches.push({ ids: String(stdin).split("\n").filter(Boolean), bytes: Buffer.byteLength(said.stdout) });
    return answer(said, batches.length);
  };
  return { git, calls, batches, fetches: () => calls.filter((c) => c[0] === "fetch") };
}

type Rest = ReturnType<typeof merge>["rest"];
const readSync = (rest: Rest, git: PlanSafetyGit, cap?: number) => runStepsSync(readPlanMergeSafetySteps(TARGET, rest, git, PLAN, cap)).mergedTree;

/** The reading's error, once it is shown to authorize no merge at any refresh count. */
function refusal(tree: MergedTreePlan | undefined, what: string): string {
  assert.equal(tree?.state, "unreadable", `${what}: ${JSON.stringify(tree)}`);
  for (const count of [0, 3]) {
    assert.notEqual(decidePlanPrMergeSafety({ readings: { mergedTree: tree }, refreshes: { count, heads: [] } }).action, "merge", what);
  }
  return (tree as { error: string }).error;
}

test("W1-T11504 criterion 1: a merged plan past one call's cap loads through batches that each fit it, every blob read once", async (t) => {
  const { repo, rest } = merge(t);
  const whole = recording(planSafetyGitSync(repo.dir));
  assert.deepEqual(readSync(rest, whole.git), { state: "loads" });
  assert.equal(whole.batches.length, 1, "under the default cap this plan is one read");
  const { ids, bytes: total } = whole.batches[0]!;
  assert.equal(ids.length, 1 + SHARDS + 2, "the monolith, the base shards and each side's new shard");
  assert.ok(total > 3 * CAP, `the plan's ${total} bytes cross the scaled cap`);

  const real = planSafetyGitSync(repo.dir, CAP);
  const aggregate = real(["cat-file", "--batch"], `${ids.join("\n")}\n`) as PlanSafetyGitResult;
  assert.equal(aggregate.status, null, "the control: one read of the whole plan is refused at this cap");

  const scaled = recording(real);
  assert.deepEqual(readSync(rest, scaled.git, CAP), { state: "loads" });
  assert.ok(scaled.batches.length > 3, `${scaled.batches.length} batches`);
  for (const batch of scaled.batches) assert.ok(batch.bytes <= CAP, `a batch answered ${batch.bytes} bytes`);
  assert.deepEqual(scaled.batches.flatMap((b) => b.ids), ids, "the same blobs in the same order, each asked once");
  assert.equal(scaled.batches.reduce((sum, b) => sum + b.bytes, 0), total);

  const again = recording(real);
  readSync(rest, again.git, CAP);
  assert.deepEqual(again.batches, scaled.batches, "the same tree is cut the same way");

  const asyncRead = await runStepsAsync(readPlanMergeSafetySteps(TARGET, rest, planSafetyGitAsync(repo.dir, CAP), PLAN, CAP));
  assert.deepEqual(asyncRead.mergedTree, { state: "loads" }, "the daemon's transport reads it too");

  // Headers and closing newlines count: the plan's exact answer is one batch, and one byte less is two.
  for (const [cap, count] of [[total, 1], [total - 1, 2]] as const) {
    const edge = recording(planSafetyGitSync(repo.dir, cap));
    assert.deepEqual(readSync(rest, edge.git, cap), { state: "loads" });
    assert.equal(edge.batches.length, count, `a cap of ${cap} bytes`);
  }
});

test("W1-T11504 criterion 1: an unsafe plan gives the same outcome in batches as in one read", (t) => {
  const cases: Array<[string, Record<string, string>, string]> = [
    ["a duplicate id at the far end of the plan", { [shardPath("W1-T99")]: shard("W1-T10") }, "quarantined"],
    ["a shard that is not YAML", { [shardPath("W1-T99")]: "- id: W1-T99\n  title: [unclosed\n" }, "quarantined"],
    ["a dependency no shard declares", { [shardPath("W1-T99")]: shard("W1-T99", "  depends_on: [W1-T404]\n") }, "refused"],
    ["a dependency declared in another batch", { [shardPath("W1-T99")]: shard("W1-T99", "  depends_on: [W1-T10]\n") }, "loads"],
  ];
  for (const [what, pr, state] of cases) {
    const { repo, rest } = merge(t, pr);
    const scaled = recording(planSafetyGitSync(repo.dir, CAP));
    const inBatches = readSync(rest, scaled.git, CAP);
    assert.ok(scaled.batches.length > 1, what);
    assert.equal(inBatches?.state, state, what);
    assert.deepEqual(inBatches, readSync(rest, planSafetyGitSync(repo.dir)), what);
  }
});

test("W1-T11504 criterion 2: a blob that cannot fit one call is named, and nothing is read", (t) => {
  const { repo, rest } = merge(t, { [shardPath("W1-T90")]: shard("W1-T90", `  rationale: "${"x".repeat(CAP)}"\n`) });
  const rec = recording(planSafetyGitSync(repo.dir, CAP));
  assert.match(refusal(readSync(rest, rec.git, CAP), "oversize"), /^plan\/tasks\.d\/W1-T90\.yaml takes \d+ bytes to read, past the 4096-byte cap of one git call$/);
  assert.equal(rec.batches.length, 0);
});

test("W1-T11504 criterion 2: an answer that is not exactly the asked blobs refuses the plan, in any batch", (t) => {
  const { repo, rest } = merge(t);
  const real = planSafetyGitSync(repo.dir, CAP);
  /** The answers of one batch, one per blob: every shard's text ends in a newline, and git adds one more. */
  const split = (raw: string): string[] => raw.split(/(?<=\n\n)/);
  const damage: Array<[string, (raw: string) => string, RegExp]> = [
    ["nothing", () => "", /truncated/],
    ["the last blob missing", (raw) => split(raw).slice(0, -1).join(""), /truncated/],
    ["the first blob missing", (raw) => split(raw).slice(1).join(""), /truncated/],
    ["two blobs of one size swapped", (raw) => { const [a, b, ...others] = split(raw); return [b, a, ...others].join(""); }, /answered .* listed as/],
    ["one blob twice", (raw) => { const [a, , ...others] = split(raw); return [a, a, ...others].join(""); }, /answered .* listed as/],
    ["cut inside the last blob", (raw) => raw.slice(0, -40), /truncated/],
    ["cut before the last newline", (raw) => raw.slice(0, -1), /did not end/],
    ["a header with a smaller size", (raw) => raw.replace(/ blob (\d+)\n/, (_, size) => ` blob ${Number(size) - 1}\n`), /unusable/],
    ["a header that is not a size", (raw) => raw.replace(/ blob \d+\n/, " blob many\n"), /truncated/],
    ["a header with no type", (raw) => raw.replace(/ blob \d+\n/, "\n"), /could not read/],
    ["one more blob than asked", (raw) => raw + split(raw)[0], /wrote more than/],
    ["an unasked blob reported missing", (raw) => `${"f".repeat(40)} missing\n${raw}`, /could not read/],
  ];
  for (const nth of [1, 2, 4]) {
    for (const [what, change, says] of damage) {
      const rec = recording(real, (said, n) => {
        if (n !== nth) return said;
        const stdout = change(said.stdout);
        assert.notEqual(stdout, said.stdout, `the control: ${what} changes the answer`);
        return { ...said, stdout };
      });
      assert.match(refusal(readSync(rest, rec.git, CAP), `${what}, batch ${nth}`), says, `${what}, batch ${nth}`);
      assert.equal(rec.batches.length, nth, "no batch is read after the refusal");
      assert.equal(rec.fetches().length, 0, what);
    }
    for (const failed of [
      { status: 128, stdout: "", stderr: "fatal: bad object" },
      { status: null, stdout: "", signal: "SIGTERM", stderr: "stopped at its bound" },
    ] satisfies PlanSafetyGitResult[]) {
      const rec = recording(real, (said, n) => (n === nth ? failed : said));
      assert.match(refusal(readSync(rest, rec.git, CAP), failed.stderr), new RegExp(`git cat-file --batch exited .*${failed.stderr}`));
    }
  }
});

test("W1-T11504 criterion 2: blobs the clone lacks are fetched once, then read in batches cut by their real sizes", (t) => {
  const { repo: origin, rest } = merge(t);
  const lose = () => {
    const clone = gitRepo({ scope: t, cloneFrom: origin.dir, kind: "bounded-plan-clone" });
    const ids = Array.from({ length: SHARDS }, (_, i) => origin.git("rev-parse", `HEAD:${shardPath(`W1-T${10 + i}`)}`));
    for (const id of ids) rmSync(join(clone.dir, ".git", "objects", id.slice(0, 2), id.slice(2)));
    return { ids, real: planSafetyGitSync(clone.dir, CAP) };
  };

  const found = lose();
  const rec = recording(found.real);
  assert.deepEqual(readSync(rest, rec.git, CAP), { state: "loads" });
  assert.deepEqual(rec.fetches(), [["fetch", "--no-tags", "--quiet", "origin", ...found.ids]]);
  assert.ok(rec.batches.length > 4, `${rec.batches.length} batches`);
  for (const batch of rec.batches) assert.ok(batch.bytes <= CAP, `a batch answered ${batch.bytes} bytes`);

  // A fetch that brings nothing leaves every one of them named, whichever batch asked for it.
  const lost = lose();
  const error = refusal(readSync(rest, recording((args, stdin) => (args[0] === "fetch" ? { status: 0, stdout: "" } : lost.real(args, stdin))).git, CAP), "still missing");
  for (const id of lost.ids) assert.ok(error.includes(id), error);

  // The second listing is needed for the sizes, so its failure refuses too.
  const relist = lose();
  let listings = 0;
  const unlisted = readSync(rest, recording((args, stdin) =>
    args[0] === "ls-tree" && ++listings === 2 ? { status: 128, stdout: "", stderr: "fatal: not a tree object" } : relist.real(args, stdin)).git, CAP);
  assert.equal(refusal(unlisted, "second listing"), "git ls-tree exited 128, git failed: fatal: not a tree object");
});

test("W1-T11504 criterion 2: a call past the cap is a failure even when git exits before it is stopped", (t) => {
  const { repo } = merge(t);
  const git = planSafetyGitSync(repo.dir, 1_000);
  // git wins the race with node's kill in about one call of eight, so one call would not show it.
  for (let i = 0; i < 60; i++) {
    const listing = git(["ls-tree", "-l", "HEAD", "--", "plan/tasks.d/"]) as PlanSafetyGitResult;
    assert.equal(listing.status, null, `call ${i}`);
    assert.match(String(listing.stderr), /ENOBUFS/);
  }
});

test("W1-T11504 criterion 2: a merge that conflicts stays a conflict", (t) => {
  const { repo, rest } = merge(t, { [shardPath("W1-T10")]: shard("W1-T10", "  priority: 1\n") }, { [shardPath("W1-T10")]: shard("W1-T10", "  priority: 2\n") });
  const rec = recording(planSafetyGitSync(repo.dir, CAP));
  const mergedTree = readSync(rest, rec.git, CAP);
  assert.deepEqual(mergedTree, { state: "conflict" });
  assert.equal(rec.batches.length, 0);
  assert.equal(decidePlanPrMergeSafety({ readings: { mergedTree }, refreshes: { count: 0, heads: [] } }).action, "refresh");
});

/** Descriptors this process holds on a path under one of `dirs`, removed or not. Linux names them in /proc. */
function heldUnder(dirs: readonly string[]): string[] {
  return readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const path = readlinkSync(`/proc/self/fd/${fd}`);
      return dirs.some((dir) => path.startsWith(`${dir}/`)) ? [path] : [];
    } catch (error) {
      // The descriptor readdir itself used is closed by the time it is looked up.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  });
}

/** Native git calls, each one's files kept by path; `after` may change what the child left. */
function watched(t: TestContext) {
  const seen: SpawnRequest[] = [];
  const seam: { after: (out: string, ended: SpawnResult) => SpawnResult } = { after: (_, ended) => ended };
  installSpawnHelper({ pid: undefined, unhealthy: () => undefined, noteDirect: () => assert.fail("the helper was passed over"), stop: () => undefined,
    run: async (request) => {
      seen.push(request);
      return seam.after(request.files!.out, await runDirect(request));
    } });
  t.after(() => installSpawnHelper(undefined));
  const dirs = () => seen.map((r) => dirname(r.files!.out));
  const assertClean = (what: string): void => {
    assert.ok(seen.length > 0, `the control: ${what} started git`);
    assert.deepEqual(dirs().filter((dir) => existsSync(dir)), [], `${what} left its files`);
  };
  return { seen, seam, dirs, assertClean };
}

test("W1-T11504 criterion 3: the default file transport reads the plan and leaves no file on any outcome", async (t) => {
  const { repo, rest } = merge(t);
  const { seen, seam, assertClean } = watched(t);

  const scaled = await runStepsAsync(readPlanMergeSafetySteps(TARGET, rest, planSafetyGitAsync(repo.dir, CAP), PLAN, CAP));
  assert.deepEqual(scaled.mergedTree, { state: "loads" });
  assert.ok(seen.filter((r) => isBatch(r.args ?? [])).length > 3, "each batch is its own native call");
  assertClean("a read in batches");

  const git = planSafetyGitAsync(repo.dir);
  const byDefault = await runStepsAsync(readPlanMergeSafetySteps(TARGET, rest, git));
  assert.deepEqual(byDefault.mergedTree, { state: "loads" });
  assertClean("a read with every default");

  const id = repo.git("rev-parse", `HEAD:${shardPath("W1-T10")}`);
  const size = Number(repo.git("cat-file", "-s", id));
  assert.equal((await planSafetyGitAsync(repo.dir, size)(["cat-file", "blob", id])).status, 0, "an answer of exactly the cap is kept");
  const over = await planSafetyGitAsync(repo.dir, size - 1)(["cat-file", "blob", id]);
  assert.deepEqual(over, { status: null, stdout: "", signal: null, stderr: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
  assertClean("an answer past the cap");

  assert.equal((await git(["cat-file", "blob", id], undefined, "bytes")).bytes?.byteLength, size);
  assertClean("an undecoded read");
  assert.equal((await git(["cat-file", "blob", "0".repeat(40)])).status, 128);
  assertClean("a git failure");
  assert.match(String((await planSafetyGitAsync(join(repo.dir, "gone"))(["cat-file", "--batch"], `${id}\n`)).stderr), /spawn git ENOENT/);
  assertClean("a git that could not start");

  seam.after = (_, ended) => ({ ...ended, timedOut: true });
  assert.equal((await git(["cat-file", "blob", id])).signal, "SIGTERM");
  assertClean("a git stopped at its bound");
  seam.after = (out, ended) => { rmSync(out); return ended; };
  assert.match(String((await git(["cat-file", "blob", id])).stderr), /ENOENT/);
  assertClean("an output that could not be opened");
  seam.after = () => { throw new Error("the helper ended"); };
  assert.match(String((await git(["cat-file", "blob", id])).stderr), /the helper ended/);
  assertClean("a helper that ended");

  // The file is sparse, so crossing the real cap costs no disk and no memory.
  seam.after = (out, ended) => { truncateSync(out, (1 << 26) + 1); return ended; };
  assert.equal((await git(["cat-file", "blob", id])).stderr, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
  assertClean("an answer past the default cap");
});

test("W1-T11504 criterion 3: every call that opened git's output closes it", { skip: requiresLinux("open descriptors are named in /proc") }, async (t) => {
  const { repo } = merge(t);
  const { seam, dirs } = watched(t);
  const id = repo.git("rev-parse", `HEAD:${shardPath("W1-T10")}`);
  const git = planSafetyGitAsync(repo.dir);
  let held: string[] = [];
  seam.after = (out, ended) => {
    const fd = openSync(out, "r");
    held = heldUnder(dirs());
    closeSync(fd);
    return ended;
  };
  assert.equal((await git(["cat-file", "blob", id])).status, 0);
  assert.equal(held.length, 1, "the control: an open output is seen");
  assert.deepEqual(heldUnder(dirs()), [], "a decoded read");

  seam.after = (_, ended) => ended;
  assert.equal((await git(["cat-file", "blob", id], undefined, "bytes")).status, 0);
  assert.deepEqual(heldUnder(dirs()), [], "an undecoded read");
  assert.equal((await planSafetyGitAsync(repo.dir, 10)(["cat-file", "blob", id])).status, null);
  assert.deepEqual(heldUnder(dirs()), [], "an answer past the cap");
  assert.equal((await git(["cat-file", "blob", "0".repeat(40)])).status, 128);
  assert.deepEqual(heldUnder(dirs()), [], "a git failure");
  seam.after = (_, ended) => ({ ...ended, timedOut: true });
  assert.equal((await git(["cat-file", "blob", id])).signal, "SIGTERM");
  assert.deepEqual(heldUnder(dirs()), [], "a git stopped at its bound");
});

test("W1-T11504 criterion 3: with no cap given, batches are cut at the 64 MiB one call keeps", () => {
  const tree = "a".repeat(40);
  const blob = (n: number) => String(n).repeat(40);
  const rest = (a: string[]) =>
    String(a[1]).endsWith("/pulls/7") ? { base: { ref: "main" }, head: { sha: "b".repeat(40) } }
      : { base_commit: { sha: "c".repeat(40) }, merge_base_commit: { sha: "c".repeat(40) }, files: [{ filename: shardPath("W1-T1") }] };
  /** The first batch a plan of these listed shard sizes is asked for; git then fails, so no such blob need exist. */
  const firstBatch = (sizes: number[]) => {
    const asked: string[] = [];
    const listing = [3, ...sizes].map((size, n) => `100644 blob ${blob(n)} ${String(size).padStart(7)}\t${n === 0 ? PLAN.monolith : shardPath(`W1-T${n}`)}\n`);
    const mergedTree = readSync(rest, (args, stdin) => {
      if (isBatch(args)) { asked.push(...String(stdin).split("\n").filter(Boolean)); return { status: 128, stdout: "" }; }
      return { status: 0, stdout: args[0] === "merge-tree" ? `${tree}\n` : args[0] === "ls-tree" ? listing.join("") : "" };
    });
    return { asked, error: refusal(mergedTree, "default cap") };
  };
  const MIB = 1 << 20;
  assert.deepEqual(firstBatch([30 * MIB, 30 * MIB, 30 * MIB]).asked, [blob(0), blob(1), blob(2)], "two 30 MiB shards fit beside the monolith; a third does not");
  const alone = firstBatch([64 * MIB]);
  assert.deepEqual(alone.asked, []);
  assert.match(alone.error, /^plan\/tasks\.d\/W1-T1\.yaml takes \d+ bytes to read, past the 67108864-byte cap/);
});
