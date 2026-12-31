import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const { planNightFromHistory, sampleForNight, nightStartFor, loadNightlyScopeConfig } =
  // @ts-expect-error -- a plain .mjs script without a declaration file
  await import("#scripts/mutation-ratchet.mjs");

const SCRIPT = join(REPO_ROOT, "scripts/mutation-ratchet.mjs");
const START = "2030-12-29"; // crosses a year end, where the day of the year starts again at 1
const CAP = 2;
const PATTERNS = ["src/**/*.ts", "!src/**/*.test.ts"];
const DAY = 86_400_000;

/** Commit at noon UTC, `day` days after the start date: that commit is on main for the night after it. */
function commitAt(repo: GitRepo, day: number, add: string[], remove: string[] = []): string {
  for (const file of add) {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), `export const at = ${day};\n`);
  }
  for (const file of remove) rmSync(join(repo.dir, file));
  repo.git("add", "-A");
  const date = new Date(Date.parse(START) + day * DAY + DAY / 2).toISOString();
  execFileSync("git", ["-C", repo.dir, "-c", `user.name=${GIT_REPO_FIXTURE_IDENTITY.name}`,
    "-c", `user.email=${GIT_REPO_FIXTURE_IDENTITY.email}`, "commit", "--quiet", "--allow-empty", "-m", `day ${day}`],
  { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  return repo.git("rev-parse", "HEAD");
}

const dayOfYear = (night: number) => {
  const at = new Date(Date.parse(START) + night * DAY);
  return (at.getTime() - Date.UTC(at.getUTCFullYear(), 0, 1)) / DAY + 1;
};

/** Five files at first, one more before every night, and one that leaves. `heads[n]` is main at night n. */
function growingTree(t: TestContext, nights: number) {
  const repo = gitRepo({ scope: t, kind: "mutation-rotation", seedCommit: false, fresh: true });
  const heads = [commitAt(repo, -1, ["src/b.ts", "src/d.ts", "src/f.ts", "src/h.ts", "src/j.ts", "src/j.test.ts", "docs/x.ts"])];
  for (let night = 1; night < nights; night++) {
    // The new name sorts first on even nights and last on odd ones, so positions in the list move.
    heads.push(commitAt(repo, night - 1, [`src/${night % 2 ? "z" : "a"}${night}.ts`], night === 4 ? ["src/j.ts"] : []));
  }
  const filesAt = (night: number) => repo.git("ls-tree", "-r", "--name-only", heads[night]!, "src").split("\n")
    .filter((file) => !file.endsWith(".test.ts"));
  const plan = (night: number, files = filesAt(night)) => {
    repo.git("checkout", "--quiet", "--detach", heads[night]!);
    return planNightFromHistory(files, { cap: CAP, nightIndex: dayOfYear(night), patterns: PATTERNS, rotationStart: START, repoRoot: repo.dir });
  };
  return { repo, heads, filesAt, plan };
}

test("W1-T13402 criterion 1: no file has a second turn while another waits for its first", (t) => {
  const tree = growingTree(t, 12);
  const turns = new Map<string, number>();
  for (let night = 0; night < 12; night++) {
    const { sample, nights, withoutTurn } = tree.plan(night);
    const files = tree.filesAt(night);
    assert.equal(nights, night);
    assert.equal(sample.length, CAP, "a night never takes more than the limit");
    assert.equal(withoutTurn, files.filter((file) => !turns.has(file)).length, "earlier turns are the ones really taken");
    const oldestTaken = Math.max(...sample.map((file: string) => turns.get(file) ?? -1));
    for (const file of files) {
      if (!sample.includes(file)) assert.ok((turns.get(file) ?? -1) >= oldestTaken, `night ${night}: ${file} waited longer than ${sample}`);
    }
    for (const file of sample) turns.set(file, night);
  }
  assert.ok(turns.size > 10 && turns.size < 24, "control: some files had a first turn and some a second");
});

test("W1-T13402 criterion 2: the same commit and night give the same files from history alone", (t) => {
  const tree = growingTree(t, 7);
  const files = tree.filesAt(6);
  const first = tree.plan(6, files);
  assert.deepEqual(tree.plan(6, files), first);
  assert.deepEqual(tree.plan(6, [...files].reverse()), first, "the order of the list does not matter");
  const withNew = tree.plan(6, ["src/0-new.ts", ...files]);
  assert.ok(withNew.sample.includes("src/0-new.ts"), "a file without a turn is the longest wait");
  assert.equal(withNew.sample.filter((file: string) => first.sample.includes(file)).length, CAP - 1, "a new first name moves no other turn");
  const newYear = Date.UTC(2031, 0, 1);
  assert.equal(nightStartFor(1, newYear - DAY), newYear + (3 * 60 + 31) * 60_000);
  assert.equal(new Date(nightStartFor(365, newYear)!).getUTCFullYear(), 2030);
  assert.equal(new Date(nightStartFor(366, newYear)!).getUTCFullYear(), 2032, "only a leap year has a day 366");
});

test("W1-T13402 criterion 3: an unreadable history falls back to today's sample and says so", (t) => {
  const tree = growingTree(t, 3);
  const { dir } = ownedFixtureDir(t, "mutation-rotation-plan");
  const cut = gitRepo({ scope: t, kind: "mutation-rotation-cut" });
  // Git's own mark of a shallow repository: the commits whose parents were not fetched.
  writeFileSync(join(cut.dir, ".git", "shallow"), `${cut.git("rev-parse", "HEAD")}\n`);
  const files = Array.from({ length: 9 }, (_, i) => `src/w1-t13402-${i}.ts`);
  writeFileSync(join(dir, "files.txt"), files.join("\n"));
  writeFileSync(join(dir, "tests.txt"), "");
  const run = (repo: string, rotationStart: string | undefined, night: number) => {
    writeFileSync(join(dir, "scope.json"), JSON.stringify({ mutate: PATTERNS, fileCap: CAP, commandBudgetMs: 1000, rotationStart }));
    const r = spawnSync(process.execPath, [SCRIPT, "--nightly-plan", "--files", join(dir, "files.txt"), "--test-files", join(dir, "tests.txt"),
      "--scope-config", join(dir, "scope.json"), "--plan-dir", join(dir, "plan"), "--night-index", String(night), "--history-repo", repo],
    { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "" } });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return { taken: files.filter((file) => r.stdout.includes(`EXCLUDED ${file}:`)), line: r.stdout.split("\n").find((l) => l.includes("night-index"))! };
  };
  const night = dayOfYear(2);
  const older = sampleForNight(files, CAP, night);
  for (const [repo, start, index, reason] of [
    [join(dir, "nowhere"), START, night, /because git rev-parse failed: /],
    [cut.dir, START, night, /because the clone is shallow/],
    [tree.repo.dir, undefined, night, /because rotationStart is not a date/],
    [tree.repo.dir, "2031-02-01", night, /because rotationStart 2031-02-01 is after tonight/],
    [tree.repo.dir, START, 0, /because night index 0 is not a day of the year/],
  ] as const) {
    const { taken, line } = run(repo, start, index);
    assert.match(line, reason);
    assert.match(line, /the older sample/);
    assert.deepEqual(taken, sampleForNight(files, CAP, index).sample);
  }
  const read = run(tree.repo.dir, START, night);
  assert.match(read.line, /night 3 since 2030-12-29, 9 file\(s\) wait for a first turn, the longest wait is 0 night\(s\)/);
  assert.deepEqual(read.taken, files.slice(0, CAP));
  assert.notDeepEqual(read.taken, older.sample, "control: the two ways differ on this night");
});

test("W1-T13402 criterion 4: the older sample is unchanged", (t) => {
  const { dir } = ownedFixtureDir(t, "mutation-older-sample");
  const files = Array.from({ length: 32 }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`);
  writeFileSync(join(dir, "files.txt"), files.join("\n"));
  writeFileSync(join(dir, "scope.json"), JSON.stringify({ mutate: PATTERNS, fileCap: 5 }));
  for (const night of [0, 6, 7, 365]) {
    // The formula of origin/main at 2026-12-31, typed out: every seventh file, because 32 files need 7 groups of at most 5.
    const expected = files.filter((_, i) => i % 7 === night % 7);
    assert.deepEqual(sampleForNight([...files].reverse(), 5, night), { sample: expected, groupCount: 7, groupIndex: night % 7 });
    assert.ok(expected.length <= 5);
    const r = spawnSync(process.execPath, [SCRIPT, "--nightly-scope", "--files", join(dir, "files.txt"),
      "--scope-config", join(dir, "scope.json"), "--night-index", String(night)], { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "" } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`night-index ${night} -> group ${(night % 7) + 1}/7 `));
  }
  assert.equal(loadNightlyScopeConfig().fileCap, 15);
});
