/**
 * The daemon's worktree-reap rung held the main loop for 46 s in 2.4 h (2026-12-27): each `git` call and each walk of a
 * tree's files ran on it. The rung now awaits them, through the same gates as the synchronous reaper. These tests prove the
 * loop turns while the rung waits, and that nothing which changes during a wait costs a tree.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { mock, test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import {
  holdReviewWorktree, newestActivityMs, newestActivityMsAsync, reapStaleWorktrees, reapStaleWorktreesAsync,
  releaseReviewWorktree, runLockPath, runWorktreeReapRung, writeRunLock, type AsyncWorktreeReapOpts,
} from "#src/lib/worker.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { noProcessTableCensus, opendirWithoutProcessTable } from "#test/helpers/no-process-table.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// The cwd gate is not this suite's subject, and the host's own processes must not decide it.
mock.method(fs, "opendirSync", opendirWithoutProcessTable);
syncBuiltinESMExports();

const LIVE_PID = 4242;
const opts: AsyncWorktreeReapOpts = {
  isPidAlive: (pid) => pid === LIVE_PID,
  pidNamespace: () => "pid:[1]",
  processCwdCensus: noProcessTableCensus,
};
/** Every tree is past the age gate, whatever its real mtime. */
const nextYear = () => Date.now() + 365 * 24 * 60 * 60_000;
const liveLock = { pid: LIVE_PID, run_id: "live", startedAt: "2026-07-01T00:00:00Z", pidNs: "pid:[1]" };

/** A clone with its origin, and `names` as old linked trees under the root the rung sweeps, each on a branch of its name. */
function lanes(t: TestContext, names: string[]) {
  const root = realpathSync(ownedFixtureDir(t, "reap-free").dir);
  const { origin, clone } = originWithClone(join(root, "clone"), { scope: t });
  const trees = join(root, "worktrees");
  mkdirSync(trees);
  const paths = names.map((name) => {
    const path = join(trees, name);
    clone.addWorktree(path, name);
    aged(path);
    return path;
  });
  return { root, origin, clone, trees, paths, config: { root, claudeBin: "/bin/true" } as Config };
}

function aged(path: string): void {
  if (existsSync(join(path, ".git"))) utimesSync(join(path, ".git"), 1, 1);
  utimesSync(path, 1, 1);
}

/** Put a `git` ahead of the real one: `arms` are shell `case` arms over its arguments, and every call is recorded. */
function gitAhead(t: TestContext, arms: string): { real: string; calls: () => string[] } {
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  const bin = ownedFixtureDir(t, "reap-free-bin").dir;
  const record = join(bin, "calls");
  writeFileSync(record, "");
  writeFileSync(join(bin, "git"),
    `#!/bin/sh\necho "$*" >> '${record}'\ncase " $* " in\n${arms.replaceAll("@git", real)}\nesac\nexec '${real}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; });
  return { real, calls: () => readFileSync(record, "utf8").split("\n").filter(Boolean) };
}

test("the worktree-reap rung leaves the loop free while git answers", async (t) => {
  const f = lanes(t, ["run-gone"]);
  const desk = ownedFixtureDir(t, "reap-free-desk").dir;
  // Each call waits for a file that only a timer in THIS process writes, so a held loop can never answer it.
  const wait = (step: string) => `: > '${desk}/${step}.asked'; n=0; while [ ! -e '${desk}/${step}.answered' ]; do ` +
    `n=$((n+1)); if [ $n -gt 200 ]; then : > '${desk}/${step}.gave-up'; exit 99; fi; sleep 0.05; done ;;`;
  gitAhead(t, `*" worktree list "*) ${wait("list")}\n*" ls-remote "*) ${wait("upstream")}\n*" worktree remove "*) ${wait("remove")}`);
  const answer = setInterval(() => {
    for (const name of readdirSync(desk)) {
      if (name.endsWith(".asked")) writeFileSync(join(desk, name.replace("asked", "answered")), "");
    }
  }, 5);
  let reaped: string[];
  try {
    ({ reaped } = await runWorktreeReapRung(f.config, () => {}));
  } finally {
    clearInterval(answer);
  }

  assert.deepEqual(readdirSync(desk).filter((name) => name.endsWith(".gave-up")), [], "no git call waited on a held loop");
  assert.deepEqual(readdirSync(desk).filter((name) => name.endsWith(".answered")).sort(),
    ["list.answered", "remove.answered", "upstream.answered"], "control: every kind of call was made");
  assert.deepEqual(reaped, ["run-gone"]);
  assert.equal(existsSync(f.paths[0]), false);
});

test("the awaited reaper lets the loop turn while it walks a tree's files", async (t) => {
  const root = ownedFixtureDir(t, "reap-free-walk").dir;
  mkdirSync(join(root, "debris", "src"), { recursive: true });
  let turned = false;
  let turnedBeforeRemoval = false;
  setImmediate(() => { turned = true; });
  const summary = await reapStaleWorktreesAsync(root, {
    ...opts, now: nextYear,
    processCwdCensus: () => { turnedBeforeRemoval = turned; return noProcessTableCensus(); },
  });
  assert.equal(turnedBeforeRemoval, true, "no git call runs for this tree, so only the walk can have let the loop turn");
  assert.deepEqual(summary.reaped, ["debris"]);
});

test("the awaited walk and the synchronous walk give one answer", async (t) => {
  const root = ownedFixtureDir(t, "reap-free-same").dir;
  const tree = join(root, "tree");
  mkdirSync(join(tree, "a", "b"), { recursive: true });
  mkdirSync(join(tree, "node_modules"));
  for (let i = 0; i < 150; i++) writeFileSync(join(tree, "a", `f${i}`), "");
  writeFileSync(join(tree, "a", "b", "newest"), "");
  writeFileSync(join(tree, "node_modules", "skipped"), "");
  symlinkSync("/nowhere", join(tree, "dangling"));
  utimesSync(join(tree, "a", "b", "newest"), 4_000_000_000, 4_000_000_000);
  utimesSync(join(tree, "node_modules", "skipped"), 5_000_000_000, 5_000_000_000);
  const file = join(tree, "a", "f0");
  for (const [path, walk, expected] of [
    [tree, {}, { mtimeMs: 4_000_000_000_000, complete: true }],
    [tree, { entryCap: 100 }, { complete: false }],
    [join(root, "absent"), {}, { mtimeMs: 0, complete: true }],
    [join(file, "below-a-file"), {}, { mtimeMs: 0, complete: false }],
    [file, {}, { complete: false }],
  ] as const) {
    const awaited = await newestActivityMsAsync(path, walk);
    assert.deepEqual({ ...awaited, ...expected }, awaited, path);
    assert.equal(newestActivityMs(path, walk).complete, awaited.complete, path);
    if (awaited.complete) assert.deepEqual(newestActivityMs(path, walk), awaited, path);
  }
});

test("a run lock that appears while the upstream read is awaited keeps the tree", async (t) => {
  const f = lanes(t, ["run-taken"]);
  const summary = await reapStaleWorktreesAsync(f.trees, {
    ...opts,
    branchIsLiveUpstream: async () => {
      await new Promise((turn) => setImmediate(turn));
      writeRunLock(f.paths[0], liveLock);
      return false;
    },
  });
  assert.deepEqual(summary.reaped, []);
  assert.deepEqual(summary.keptReasons, [{ name: "run-taken", reason: "live-pid" }]);
  assert.equal(existsSync(f.paths[0]), true);
  assert.equal(existsSync(runLockPath(f.paths[0])), true, "the new holder keeps its lock");
});

test("a run lock that appears after the last awaited read, as the removal is prepared, keeps the tree", async (t) => {
  const f = lanes(t, ["run-taken-late"]);
  const lock = join(f.root, "late.lock");
  writeFileSync(lock, JSON.stringify(liveLock));
  // The hardened leaf reads the clone's config first; the lock lands during that read, one step before git would remove.
  gitAhead(t, `*" config "*) cp '${lock}' '${runLockPath(f.paths[0])}' ;;`);
  const summary = await reapStaleWorktreesAsync(f.trees, { ...opts, branchIsLiveUpstream: () => false });
  assert.equal(existsSync(runLockPath(f.paths[0])), true, "control: the lock landed");
  assert.deepEqual(summary.keptReasons, [{ name: "run-taken-late", reason: "live-pid" }]);
  assert.equal(existsSync(f.paths[0]), true);
});

test("every gate that can change during an awaited read is asked again before a removal", async (t) => {
  let changed = false;
  const cases: Array<{ reason: string; change: (tree: string, git: (...args: string[]) => string) => void; extra?: AsyncWorktreeReapOpts }> = [
    { reason: "live-review", change: (tree) => { holdReviewWorktree(tree); t.after(() => releaseReviewWorktree(tree)); } },
    { reason: "recent-activity", change: (tree) => writeFileSync(join(tree, "work"), "") },
    { reason: "locked", change: (tree, git) => { git("worktree", "lock", "--reason", "held", tree); aged(tree); } },
    { reason: "inflight-lock", change: () => {}, extra: { keepReason: () => changed ? "inflight-lock" : undefined } },
    { reason: "live-cwd", change: () => {},
      extra: { processCwdCensus: () => changed ? { state: "occupied", scanned: 1, pid: 7 } as never : noProcessTableCensus() } },
  ];
  for (const { reason, change, extra } of cases) {
    const f = lanes(t, [`run-${reason}`]);
    changed = false;
    let asked = 0;
    const summary = await reapStaleWorktreesAsync(f.trees, {
      ...opts, ...extra,
      // The second question is the pass's last awaited read: every gate has already said "reap" once.
      branchIsLiveUpstream: async () => {
        if (++asked === 2) { change(f.paths[0], f.clone.git); changed = true; }
        return false;
      },
    });
    assert.equal(asked, 2, reason);
    assert.deepEqual(summary.keptReasons, [{ name: `run-${reason}`, reason }]);
    assert.equal(existsSync(f.paths[0]), true, reason);
  }
});

test("git's own lock that appears as the removal is prepared keeps the tree", async (t) => {
  const f = lanes(t, ["run-locked-late"]);
  const admin = readFileSync(join(f.paths[0], ".git"), "utf8").trim().slice("gitdir: ".length);
  gitAhead(t, `*" config "*) echo held > '${admin}/locked' ;;`);
  const summary = await reapStaleWorktreesAsync(f.trees, { ...opts, branchIsLiveUpstream: () => false });
  assert.deepEqual(summary.keptReasons, [{ name: "run-locked-late", reason: "locked" }]);
  assert.equal(existsSync(f.paths[0]), true);
});

test("a tree somebody else removes during an awaited read is neither reaped nor kept", async (t) => {
  const f = lanes(t, ["run-early", "run-late"]);
  gitAhead(t, `*" config "*) rm -rf '${f.paths[1]}' ;;`);
  let asked = 0;
  const summary = await reapStaleWorktreesAsync(f.trees, {
    ...opts,
    branchIsLiveUpstream: async () => {
      if (++asked === 2) rmSync(f.paths[0], { recursive: true });
      return false;
    },
    realpath: (path) => path,
  });
  assert.deepEqual([summary.reaped, summary.kept], [[], []]);
  assert.deepEqual(f.paths.map((path) => existsSync(path)), [false, false], "control: both trees went");
});

test("a branch pushed after the pass listed the remote keeps its tree", async (t) => {
  const f = lanes(t, ["run-pushed"]);
  const calls = gitAhead(t, `*" ls-remote --heads origin "*) @git "$@"; status=$?; ` +
    `env -i @git -C '${f.origin.dir}' update-ref refs/heads/run-pushed main; exit $status ;;`);
  const summary = await reapStaleWorktreesAsync(f.trees, opts);
  assert.deepEqual(summary.keptReasons, [{ name: "run-pushed", reason: "live-branch" }]);
  assert.equal(existsSync(f.paths[0]), true);
  assert.equal(calls.calls().filter((call) => call.includes("ls-remote")).length, 2, "the listing, then this branch by name");
});

test("one upstream listing answers for every live branch of a repository in a pass", async (t) => {
  const names = ["run-a", "run-b", "run-c"];
  const f = lanes(t, names);
  for (const name of names) f.origin.git("update-ref", `refs/heads/${name}`, "main");
  const git = gitAhead(t, "");
  const summary = await reapStaleWorktreesAsync(f.trees, opts);
  assert.deepEqual(summary.keptReasons, names.map((name) => ({ name, reason: "live-branch" })));
  assert.equal(git.calls().filter((call) => call.includes("ls-remote")).length, 1);
});

test("an upstream read that fails never lets the awaited reaper remove a tree", async (t) => {
  const failures = {
    "the listing fails": `*" ls-remote "*) exit 128 ;;`,
    "the listing is killed": `*" ls-remote "*) kill -9 $$ ;;`,
    "the question by name fails": `*" --exit-code "*) exit 128 ;;`,
    "the question by name is killed": `*" --exit-code "*) kill -9 $$ ;;`,
  };
  for (const [what, arms] of Object.entries(failures)) {
    await t.test(what, async (tt) => {
      const f = lanes(tt, ["run-unread"]);
      gitAhead(tt, arms);
      const summary = await reapStaleWorktreesAsync(f.trees, opts);
      assert.deepEqual(summary.keptReasons, [{ name: "run-unread", reason: "live-branch" }]);
      assert.equal(existsSync(f.paths[0]), true);
    });
  }
});

test("a registration read that git never finished keeps the tree, and git's own refusal still means unregistered", async (t) => {
  const f = lanes(t, ["run-registered"]);
  await t.test("killed", async (tt) => {
    gitAhead(tt, `*" worktree list "*) kill -9 $$ ;;`);
    const summary = await reapStaleWorktreesAsync(f.trees, { ...opts, branchIsLiveUpstream: () => false });
    assert.deepEqual(summary.keptReasons, [{ name: "run-registered", reason: "registration-undecidable" }]);
  });
  await t.test("refused", async () => {
    const root = ownedFixtureDir(t, "reap-free-orphan").dir;
    const orphan = join(root, "orphan");
    mkdirSync(orphan);
    writeFileSync(join(orphan, ".git"), `gitdir: ${join(root, "no-parent", ".git", "worktrees", "orphan")}\n`);
    const summary = await reapStaleWorktreesAsync(root, { ...opts, now: nextYear });
    assert.deepEqual(summary.reaped, ["orphan"]);
    assert.equal(existsSync(orphan), false);
  });
});

test("an awaited removal prunes behind an unregistered tree and names a removal git refused", async (t) => {
  await t.test("the prune is best effort", async (tt) => {
    const parent = gitRepo({ scope: tt, kind: "reap-free-parent" });
    const root = ownedFixtureDir(tt, "reap-free-stray").dir;
    const strays = ["pruned", "prune-fails"].map((name) => {
      const path = join(root, name);
      mkdirSync(path);
      writeFileSync(join(path, ".git"), `gitdir: ${join(realpathSync(parent.dir), ".git", "worktrees", name)}\n`);
      return path;
    });
    const git = gitAhead(tt, `*" worktree prune "*) [ -e '${strays[1]}' ] || exit 1 ;;`);
    const summary = await reapStaleWorktreesAsync(root, { ...opts, now: nextYear });
    assert.deepEqual(summary.reaped.sort(), ["prune-fails", "pruned"]);
    assert.equal(git.calls().filter((call) => call.includes("worktree prune")).length, 2);
  });
  await t.test("a stand-down destroys nothing", async (tt) => {
    const root = ownedFixtureDir(tt, "reap-free-held").dir;
    const debris = join(root, "debris");
    mkdirSync(debris);
    const summary = await reapStaleWorktreesAsync(root, {
      ...opts, now: nextYear, processCwdCensus: () => ({ state: "unknown", scanned: 1, reason: "cwd_unreadable" }),
    });
    assert.deepEqual(summary.keptReasons, [{ name: "debris", reason: "cwd-unknown" }]);
    assert.equal(existsSync(debris), true);
  });
  await t.test("a refused removal", async (tt) => {
    const f = lanes(tt, ["run-refused"]);
    gitAhead(tt, `*" worktree remove "*) echo 'fatal: refused here' >&2; exit 128 ;;`);
    const summary = await reapStaleWorktreesAsync(f.trees, { ...opts, branchIsLiveUpstream: () => false });
    assert.equal(summary.keptReasons?.[0]?.reason, "removal-failed");
    assert.match(summary.keptReasons?.[0]?.error ?? "", /refused here/);
    assert.equal(existsSync(f.paths[0]), true);
  });
});

test("two overlapping reap passes never both reap one tree", async (t) => {
  const f = lanes(t, ["run-one", "run-two"]);
  const awaited = { ...opts, branchIsLiveUpstream: async () => false };
  let during: ReturnType<typeof reapStaleWorktrees> | undefined;
  const passes = await Promise.all([
    reapStaleWorktreesAsync(f.trees, {
      ...awaited,
      onCandidate: () => { during ??= reapStaleWorktrees(dirname(f.paths[0]), { ...opts, dryRun: true, branchIsLiveUpstream: () => false }); },
    }),
    reapStaleWorktreesAsync(f.trees, awaited),
  ]);
  assert.deepEqual(during?.keptReasons, [{ name: "run-one", reason: "reap-in-progress" }], "a synchronous pass respects the claim too");
  const later = await reapStaleWorktreesAsync(f.trees, awaited);
  // A tree listed while the other pass was removing its neighbour may be undecidable for one pass; the next one takes it.
  assert.deepEqual([...passes, later].flatMap((pass) => pass.reaped).sort(), ["run-one", "run-two"], "each tree is reaped once");
  assert.deepEqual(passes.flatMap((pass) => pass.keptReasons ?? []).filter(({ reason }) => reason === "removal-failed"), [],
    "a pass that meets the other's tree leaves it without a failed removal");
  assert.deepEqual(later.kept, [], "no claim outlives its pass");
});

test("a pass that fails gives back its claim on the tree", async (t) => {
  const f = lanes(t, ["run-thrown"]);
  await assert.rejects(reapStaleWorktreesAsync(f.trees, { ...opts, onCandidate: () => Promise.reject(new Error("no size")) }), /no size/);
  const next = await reapStaleWorktreesAsync(f.trees, { ...opts, branchIsLiveUpstream: () => false });
  assert.deepEqual(next.reaped, ["run-thrown"]);
});
