import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { defaultMergeProbeGit, EARLY_MERGED_TYPECHECK_MAX_AGE_MS, fixPushTypecheckVerdict, mergedHeadTypechecks, RepairPlace, startEarlyMergedTypecheck,
  typecheckPartialRepair, type MergedTypecheckPorts, type TypecheckRun } from "#src/lib/merge-probe.js";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import { installedTypescriptVersion, TYPECHECK_BUILDINFO_NAME } from "#src/lib/typecheck-buildinfo.js";
import { runRound } from "#test/helpers/fix-preflight-round.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const passes: TypecheckRun = { status: 0, output: "", timedOut: false };
const fails: TypecheckRun = { status: 2, output: "b.ts(1,1): error TS2300: Duplicate identifier 'b'.", timedOut: false };
const NOW = Date.parse("2027-01-01T12:00:00.000Z");

/** A repair's worktree whose commit is behind main and merges with it cleanly. */
function lane(t: TestContext) {
  const repo = gitRepo({ kind: "t20609-early", scope: t });
  const wt = repo.addWorktree(join(repo.dir, "lane"), "lane", "main");
  const add = (at: typeof repo, file: string, text: string) => {
    writeFileSync(join(at.dir, file), text);
    at.git("add", file);
    at.git("commit", "-qm", file);
    return at.git("rev-parse", "HEAD").trim();
  };
  add(repo, "tsconfig.json", JSON.stringify({ compilerOptions: { types: [], noEmit: true }, include: ["*.ts"] }));
  wt.git("merge", "-q", "--ff-only", "main");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"));
  symlinkSync(join(repo.dir, "node_modules"), join(wt.dir, "node_modules"));
  const head = add(wt, "b.ts", "export const b = 1;\n");
  add(repo, "c.ts", "export const c = 1;\n");
  return { repo, wt, head, add };
}

/** Starts the early check with `early`'s answer, then asks at the push, whose own compiles all answer `atPush`. */
async function pushAfter(fx: ReturnType<typeof lane>, early: () => Promise<TypecheckRun>, atPush: TypecheckRun, laterMs = 0) {
  startEarlyMergedTypecheck(fx.wt.dir, fx.head, { mainRef: "main", place: new RepairPlace(), clock: fixedClock(NOW), typecheck: early });
  return () => {
    let compiles = 0;
    const result = mergedHeadTypechecks(fx.wt.dir, { mainRef: "main", clock: fixedClock(NOW + laterMs), fixRound: { startSha: fx.head },
      typecheck: async () => { compiles++; return atPush; } });
    return result.then(answer => ({ answer, compiles }));
  };
}

test("W1-T20609 criterion 1: a push finds the early pass of its merge with main and compiles nothing again", async t => {
  const fx = lane(t);
  const push = await pushAfter(fx, async () => passes, fails, 60_000);
  const { answer, compiles } = await push();
  assert.deepEqual([answer.outcome, compiles], ["passes", 0]);
  assert.deepEqual(fixPushTypecheckVerdict(answer), { row: { outcome: "passes", main_age_ms: 60_000, main_read_ms: 0 } });
  assert.equal((await push()).compiles > 0, true, "an answer is used once");
});

test("W1-T20780 criterion 1: the early pass row reports the read's latency beside its age", async t => {
  const fx = lane(t);
  let now = NOW;
  const clock: Clock = { ...fixedClock(NOW), now: () => now };
  const git = defaultMergeProbeGit(fx.wt.dir);
  startEarlyMergedTypecheck(fx.wt.dir, fx.head, { mainRef: "main", place: new RepairPlace(), clock,
    git: args => {
      if (args.length === 2 && args[0] === "rev-parse" && args[1] === "main") now += 12_000;
      return git(args);
    }, typecheck: async () => { now += 60_000; return passes; } });
  let compiles = 0;
  const answer = await mergedHeadTypechecks(fx.wt.dir, { mainRef: "main", clock, fixRound: { startSha: fx.head },
    typecheck: async () => { compiles++; return fails; } });
  assert.deepEqual(fixPushTypecheckVerdict(answer), { row: { outcome: "passes", main_age_ms: 72_000, main_read_ms: 12_000 } });
  assert.equal(compiles, 0);
});

test("W1-T20780 criterion 2: a slow read of main counts from its issue, so the backstop refuses a push 46 minutes after the early check started", async t => {
  const fx = lane(t);
  const startSha = fx.wt.git("rev-parse", "HEAD^");
  let now = NOW;
  const clock: Clock = { ...fixedClock(NOW), now: () => now };
  const git = defaultMergeProbeGit(fx.wt.dir);
  startEarlyMergedTypecheck(fx.wt.dir, fx.head, { mainRef: "main", place: new RepairPlace(), clock,
    git: args => {
      if (args.length === 2 && args[0] === "rev-parse" && args[1] === "main") now += 46 * 60_000;
      return git(args);
    }, typecheck: async () => passes });
  let compiles = 0;
  const answer = await mergedHeadTypechecks(fx.wt.dir, { mainRef: "main", clock, fixRound: { startSha },
    typecheck: async dir => { compiles++; return readdirSync(dir).includes("b.ts") ? fails : passes; } });
  assert.equal(answer.outcome, "head_fails");
  assert.ok(compiles > 0);
  const verdict = fixPushTypecheckVerdict(answer);
  assert.ok(verdict !== undefined && "refuse" in verdict);
  assert.equal(verdict.refuse.check, "head-typecheck");
});

test("W1-T20609 criterion 1: a repair starts that check once its own typecheck passed, beside its suites", { timeout: 120_000 }, async t => {
  const compiled: boolean[] = [];
  const edit: Parameters<typeof runRound>[1][number] = fx => {
    fx.repo.git("checkout", "-q", "--detach", "HEAD");
    fx.write("docs.md", "main moved\n");
    fx.repo.git("add", "docs.md");
    fx.repo.git("commit", "-qm", "docs: main moves");
    fx.repo.git("push", "-q", "origin", "HEAD:refs/heads/main");
    fx.repo.git("checkout", "-q", "-");
    fx.writeSource("stored", 1);
  };
  const run = await runRound(t, [edit], { typecheck: async dir => { compiled.push(readdirSync(dir).includes("docs.md")); return passes; } });
  assert.equal(run.pushes.length, 1);
  assert.deepEqual(compiled, [false, true], "the head alone, then the head merged with main");
});

test("W1-T20609 criterion 2: a commit made after the early check started is checked anew", async t => {
  const fx = lane(t);
  const push = await pushAfter(fx, async () => passes, fails);
  fx.add(fx.wt, "d.ts", "export const d = 1;\n");
  const { answer, compiles } = await push();
  assert.equal(answer.outcome, "head_fails");
  assert.ok(compiles > 0);
});

test("W1-T20609 criterion 3: an early pass counts for 45 minutes from its reading of main, and not a moment longer", async t => {
  assert.equal(EARLY_MERGED_TYPECHECK_MAX_AGE_MS, 45 * 60_000);
  const inTime = lane(t);
  assert.equal((await (await pushAfter(inTime, async () => passes, fails, 45 * 60_000))()).answer.outcome, "passes");
  const late = lane(t);
  const { answer, compiles } = await (await pushAfter(late, async () => passes, fails, 45 * 60_000 + 1))();
  assert.equal(answer.outcome, "head_fails");
  assert.ok(compiles > 0);
});

test("W1-T20609 criterion 4: a stopped, late, failed or unreadable early check is no pass, and the push checks for itself", async t => {
  const answers: Array<() => Promise<TypecheckRun>> = [
    async () => ({ status: null, output: "", timedOut: false }),
    async () => ({ status: 0, output: "", timedOut: true }),
    async () => fails,
    async () => { throw new Error("the compiler was killed"); },
  ];
  t.mock.method(console, "error", () => {});
  for (const early of answers) {
    const { answer, compiles } = await (await pushAfter(lane(t), early, fails))();
    assert.equal(answer.outcome, "head_fails");
    assert.ok(compiles > 0);
  }
});

test("W1-T20609 criterion 5: both checks share one memory place at ordinary priority, and it is given back", async t => {
  const fx = lane(t);
  writeFileSync(join(fx.repo.dir, ".git", TYPECHECK_BUILDINFO_NAME), JSON.stringify({
    version: installedTypescriptVersion(REPO_ROOT), fileNames: ["./b.ts"], fileInfos: ["hash"] }));
  const dir = join(fx.repo.dir, "slots");
  mkdirSync(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const held = () => readdirSync(dir).filter(name => /^(slot|static)-.*\.json$/.test(name))
    .map(name => ({ name, ...JSON.parse(readFileSync(join(dir, name), "utf8")) as { holdsMerge?: true } }));
  const during: ReturnType<typeof held>[] = [];
  const place = new RepairPlace();
  const ports: MergedTypecheckPorts & { place: RepairPlace } = { mainRef: "main", place,
    spawn: (file, args, options) => { during.push(held()); return spawn(file, args, options); },
    testSlot: { dir, memoryHeadroom: () => 64 * 1024 ** 3, pollMs: 1, log: () => {} } };
  assert.deepEqual(await typecheckPartialRepair(fx.wt.dir, fx.head, ports), { outcome: "passes" });
  startEarlyMergedTypecheck(fx.wt.dir, fx.head, ports);
  assert.equal((await mergedHeadTypechecks(fx.wt.dir, { mainRef: "main", fixRound: { startSha: fx.head } })).outcome, "passes");
  assert.equal(during.length, 2);
  assert.deepEqual(during.map(records => records.length), [1, 1]);
  assert.equal(during[0]![0]!.name, during[1]![0]!.name, "the second check takes the place of the first");
  assert.ok(during.flat().every(record => record.holdsMerge === undefined), "no priority over reviews or other repairs");
  assert.deepEqual(held(), []);
});
