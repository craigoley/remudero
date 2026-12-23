/**
 * The expiring-fixture census asks who planted a stamp. It reads the commit where the branch left
 * main, not main's newest tip. When main had just repaired a stamp, the tip no longer held it, so
 * every open branch that still carried the old test was charged with planting it (core #23385).
 *
 * Each case is a real git history. Only the policy read and the file list are supplied.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// `scripts/**` is outside tsconfig's include, so the real module is loaded through a dynamic specifier.
const { main } = (await import(pathToFileURL(join(REPO_ROOT, "scripts", "expiring-fixture-census.mjs")).href)) as {
  main: (o: Record<string, unknown>) => Promise<number>;
};

const DAY = 86_400_000;
const NOW = Date.parse("2026-10-05T06:00:00Z");
const STALE_DAYS = 14;
const stamped = (ageDays: number) => `  lastActivityAt: "${new Date(NOW - ageDays * DAY).toISOString()}",\n`;
/** Goes red in one day and a half: inside the 7-day margin, outside the 24-hour proof tier. */
const CROSSING = stamped(12.5);
const REPAIRED = "  lastActivityAt: new Date().toISOString(),\n";
const OLD_TEST = "test/an-old-case.test.ts";
const NEW_TEST = "test/a-new-case.test.ts";

function commit(repo: GitRepo, files: Record<string, string>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", "-A");
  repo.git("commit", "-qm", "change");
}

/** Main holds the crossing stamp and `branch` leaves there; then main repairs the stamp. */
function repairedMain(t: TestContext): GitRepo {
  const repo = gitRepo({ scope: t, kind: "census-base" });
  commit(repo, { [OLD_TEST]: CROSSING });
  repo.git("checkout", "-qb", "branch");
  commit(repo, { "notes.md": "the branch's own change\n" });
  repo.git("checkout", "-q", "main");
  commit(repo, { [OLD_TEST]: REPAIRED });
  repo.git("update-ref", "refs/remotes/origin/main", "main");
  repo.git("checkout", "-q", "branch");
  return repo;
}

async function census(repo: GitRepo): Promise<{ code: number; report: string }> {
  const output: string[] = [];
  const code = await main({
    execFile: (cmd: string, args: string[]) =>
      cmd === "node" ? JSON.stringify({ staleDays: STALE_DAYS }) : repo.git(...args),
    readFile: (path: string) => readFileSync(join(repo.dir, path), "utf8"),
    listJsonFixtures: () => [],
    now: () => NOW,
    log: (line: string) => output.push(line),
    assertAged: () => undefined,
    assertComplete: () => undefined,
    recordedPopulationByFile: {},
    env: {},
  });
  return { code, report: output.join("\n") };
}

test("a date that main has just repaired is not charged to a branch that left main before the repair", async (t) => {
  const repo = repairedMain(t);
  const onBranch = await census(repo);
  assert.equal(onBranch.code, 0, onBranch.report);
  assert.match(onBranch.report, /an-old-case\.test\.ts:1 .*\[inherited from the base -- NOT this diff\]/);

  // CI checks out a merge of the branch into main as it was when the job was made.
  repo.git("checkout", "-q", "--detach", "main~1");
  repo.git("merge", "-q", "--no-ff", "-m", "the job's merge commit", "branch");
  const inCi = await census(repo);
  assert.equal(inCi.code, 0, inCi.report);
  assert.match(inCi.report, /inherited from the base/);
});

test("a date that the branch adds is still charged, also when another file on main holds the same date", async (t) => {
  const repo = repairedMain(t);
  commit(repo, { [NEW_TEST]: CROSSING });
  const { code, report } = await census(repo);
  assert.equal(code, 1, report);
  assert.match(report, /BLOCKED/);
  const row = (file: string) => report.split("\n").find((line) => line.includes(`${file}:1 `)) ?? "";
  assert.doesNotMatch(row(NEW_TEST), /inherited/, "the branch planted this one");
  assert.match(row(NEW_TEST), /goes red/);
  assert.match(row(OLD_TEST), /inherited/, "control: main's own date is still main's");
});

test("a branch that shares no history with main is compared with main's tip", async (t) => {
  const repo = repairedMain(t);
  repo.git("checkout", "-q", "--orphan", "unrelated");
  commit(repo, { [OLD_TEST]: CROSSING });
  assert.throws(() => repo.git("merge-base", "origin/main", "HEAD"), "control: there is no common commit");
  const repaired = await census(repo);
  assert.equal(repaired.code, 1, "main's tip no longer holds the date, so it is charged");

  repo.git("update-ref", "refs/remotes/origin/main", "main~1");
  const held = await census(repo);
  assert.equal(held.code, 0, held.report);
});
