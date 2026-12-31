import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { SELF_SYNC_GUARD_ENV } from "#src/lib/self-sync.js";

const exec = promisify(execFile);
const childSource = `
  import { existsSync, writeFileSync } from "node:fs";
  import { setTimeout as delay } from "node:timers/promises";
  import { checkCliFreshness } from "#src/lib/self-sync.js";
  if (process.env.SYNC_START) {
    writeFileSync(process.env.SYNC_START + "." + process.env.SYNC_SLOT, "");
    while (!existsSync(process.env.SYNC_START)) await delay(5);
  }
  let reexecs = 0;
  const result = checkCliFreshness(process.env.SYNC_FIXTURE, {}, {
    say: () => {},
    reexec: () => reexecs++,
  });
  console.log(JSON.stringify({ ...result, reexecs }));
`;

function fixture(scope: TestContext) {
  const origin = gitRepo({ scope });
  const local = gitRepo({ scope, cloneFrom: origin.dir });
  const oldSha = local.git("rev-parse", "HEAD");
  writeFileSync(join(origin.dir, "incoming.txt"), "published\n");
  origin.git("add", "incoming.txt");
  origin.git("commit", "-m", "publish");
  const newSha = origin.git("rev-parse", "HEAD");
  local.git("fetch", "origin");
  const gitDir = join(local.dir, ".git");
  return { local, oldSha, newSha, gitDir, lock: join(gitDir, "rmd-self-sync.lock") };
}

async function runFreshness(dir: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const { stdout } = await exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", childSource], {
    cwd: REPO_ROOT,
    timeout: 15_000,
    env: {
      ...process.env,
      [SELF_SYNC_GUARD_ENV]: "",
      SYNC_FIXTURE: dir,
      ...extraEnv,
    },
  });
  return JSON.parse(stdout);
}

test("test/daemon/concurrent-rmd-runs-in-one-checkout-self-sync-once.test.ts", async (t) => {
  const { local, newSha, gitDir, lock } = fixture(t);
  const indexLock = join(gitDir, "index.lock");
  const trace = join(gitDir, "self-sync-git-trace");
  const start = join(gitDir, "start-self-sync");
  const slots = [0, 1, 2, 3];
  // Model a prior slow fast-forward so the deliberate index hold can outlast child startup.
  const timing = join(gitDir, "rmd-self-sync-duration-ms");
  writeFileSync(timing, "1000");
  writeFileSync(indexLock, "", { flag: "wx" });
  const runs = Promise.allSettled(slots.map(slot => runFreshness(local.dir, {
    GIT_TRACE: trace, SYNC_START: start, SYNC_SLOT: String(slot),
  })));

  let allContending = false;
  try {
    for (let attempt = 0; attempt < 500 && !slots.every(slot => existsSync(`${start}.${slot}`)); attempt++) {
      await delay(10);
    }
    writeFileSync(start, "");
    // The holder's recheck plus all four initial HEAD reads must precede the first merge.
    for (let attempt = 0; attempt < 500; attempt++) {
      const initialReads = existsSync(trace) ? readFileSync(trace, "utf8").match(/built-in: git .*rev-parse origin\/main$/gm)?.length ?? 0 : 0;
      if (initialReads >= slots.length + 1 && existsSync(lock)) {
        allContending = true;
        break;
      }
      await delay(10);
    }
  } finally {
    unlinkSync(indexLock);
  }

  const results = (await runs).map((run) => {
    if (run.status === "rejected") throw run.reason;
    return run.value;
  });
  assert.deepEqual(results.map(result => result.status).sort(), ["current", "current", "current", "synced"]);
  assert.ok(allContending, "every caller saw the behind checkout while the first sync held the lock");
  for (const result of results) assert.equal(result.reexecs, result.status === "synced" ? 1 : 0);
  assert.equal(readFileSync(trace, "utf8").match(/built-in: git .*merge --ff-only origin\/main$/gm)?.length, 1);
  assert.equal(local.git("rev-parse", "HEAD"), newSha);
  const measured = readFileSync(timing, "utf8");
  assert.ok(Number(measured) > 0);
  assert.notEqual(measured, "1000");
  assert.equal(existsSync(lock), false);
});

test("W1-T11147 criterion 2: a held lock or failed fast-forward returns a named degradation", async (t) => {
  const { local, oldSha, newSha, gitDir, lock } = fixture(t);
  // A live holder in another process cannot be reclaimed. A prior measurement bounds the wait.
  writeFileSync(join(gitDir, "rmd-self-sync-duration-ms"), "10");
  writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString() }));
  const busy = await runFreshness(local.dir);
  assert.equal(busy.status, "degraded");
  assert.match(busy.reason, /self-sync lock timeout/);
  assert.equal(busy.reexecs, 0);
  assert.equal(existsSync(lock), true);
  unlinkSync(lock);

  const indexLock = join(gitDir, "index.lock");
  writeFileSync(indexLock, "", { flag: "wx" });
  const indexBusy = await runFreshness(local.dir);
  assert.equal(indexBusy.status, "degraded");
  assert.match(indexBusy.reason, /index.lock timeout/);
  assert.equal(indexBusy.reexecs, 0);
  assert.equal(existsSync(indexLock), true);
  unlinkSync(indexLock);

  // The native Git diagnostic for an unfinished merge is unrelated to lock contention.
  writeFileSync(join(gitDir, "MERGE_HEAD"), newSha + "\n");
  const failed = await runFreshness(local.dir);
  assert.equal(failed.status, "degraded");
  assert.match(failed.reason, /self-sync fast-forward failed.*[\s\S]*MERGE_HEAD/);
  assert.equal(failed.reexecs, 0);
  assert.equal(local.git("rev-parse", "HEAD"), oldSha);
  assert.equal(existsSync(lock), false);
});

test("W1-T20250 criterion 5: a self-sync lock whose holder exited is reclaimed and the sync fast-forwards", async (t) => {
  const { local, newSha, lock } = fixture(t);
  const startedAt = new Date().toISOString();
  const exited = exec(process.execPath, ["-e", ""]);
  const pid = exited.child.pid;
  await exited;
  assert.ok(pid);
  writeFileSync(lock, JSON.stringify({ pid, host: hostname(), startedAt }));

  const result = await runFreshness(local.dir);
  assert.equal(result.status, "synced");
  assert.equal(result.newSha, newSha);
  assert.equal(result.reexecs, 1);
  assert.equal(existsSync(lock), false);
});

for (const [description, bytes] of [
  ["W1-T20250 criterion 1: an empty self-sync lock older than the grace window is reclaimed and the sync fast-forwards", ""],
  ["W1-T20250 criterion 2: a torn self-sync holder record older than the grace window is reclaimed and the sync fast-forwards", '{"pid":'],
] as const) {
  test(description, async (t) => {
    const { local, newSha, gitDir, lock } = fixture(t);
    writeFileSync(join(gitDir, "rmd-self-sync-duration-ms"), "10");
    writeFileSync(lock, bytes);
    const aged = new Date(Date.now() - 60_000);
    utimesSync(lock, aged, aged);
    const result = await runFreshness(local.dir);
    assert.equal(result.status, "synced");
    assert.equal(result.newSha, newSha);
    assert.equal(result.reexecs, 1);
    assert.equal(local.git("rev-parse", "HEAD"), newSha);
    assert.equal(existsSync(lock), false);
  });
}

for (const [description, live] of [
  ["W1-T20250 criterion 3: an empty self-sync lock still inside the grace window is not reclaimed", false],
  ["W1-T20250 criterion 4: a self-sync lock held by a live pid is not reclaimed", true],
] as const) {
  test(description, async (t) => {
    const { local, oldSha, gitDir, lock } = fixture(t);
    writeFileSync(join(gitDir, "rmd-self-sync-duration-ms"), "10");
    const bytes = live ? JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString() }) : "";
    writeFileSync(lock, bytes);
    const stamp = new Date(Date.now() + (live ? -60_000 : 3_600_000));
    utimesSync(lock, stamp, stamp);
    const result = await runFreshness(local.dir);
    assert.equal(result.status, "degraded");
    assert.match(result.reason, /self-sync lock timeout/);
    assert.equal(result.reexecs, 0);
    assert.equal(local.git("rev-parse", "HEAD"), oldSha);
    assert.equal(readFileSync(lock, "utf8"), bytes);
  });
}
