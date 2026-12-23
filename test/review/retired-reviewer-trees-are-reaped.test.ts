import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { ReviewerWorktreeLeasedError, withReviewerWorktreeLease } from "#src/lib/reviewer-worktree-lease.js";
import { DEFAULT_WORKTREE_REAP_GRACE_MS, worktreeRemoveAsync } from "#src/lib/worker.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { opendirWithoutProcessTable } from "#test/helpers/no-process-table.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// check-proof runs this file against main, where the reaper does not exist: that is a failing assertion, not a crash.
const reaperModule = existsSync(join(REPO_ROOT, "src", "lib", "reviewer-tree-reaper.ts"))
  ? await import("#src/lib/reviewer-tree-reaper.js") : undefined;
type Reap = typeof import("#src/lib/reviewer-tree-reaper.js").reapRetiredReviewerTreesAsync;
// W1-T14886: the reaper also walks the cut directory beside the code checkout; a fixture names its own code root so
// a pass never reads the real checkout's neighbours. A hosted runner has processes the census may not read, which
// keep every tree, so a pass here sees no process in any tree unless its test supplies a census (or asks for the real one).
const reap: Reap = (config, log, opts = {}) => {
  assert.ok(reaperModule, "the production reviewer tree reaper must exist");
  return reaperModule.reapRetiredReviewerTreesAsync(config, log, { codeRoot: join(config.root, "code"),
    processCwdCensus: () => ({ state: "clear", scanned: 1 }), ...opts });
};

interface Row { step: string; extra?: Record<string, unknown> }
interface Reaped { roots: string[]; unreadable_roots: { root: string; error: string }[]; removed: { name: string; bytes: number }[]; bytes_freed: number;
  kept: { name: string; reason: string }[] }

const OLD_MS = DEFAULT_WORKTREE_REAP_GRACE_MS * 2;

/** A scratch repo with two commits, an origin whose main is the second, and a config root of its own. */
function fixture(t: TestContext, opts: { origin?: boolean } = {}) {
  const repo = gitRepo({ scope: t, kind: "t14148-repo" });
  writeFileSync(join(repo.dir, "a.txt"), "one\n".repeat(2000));
  repo.git("add", "a.txt"); repo.git("commit", "--quiet", "-m", "one");
  const oldSha = repo.git("rev-parse", "HEAD");
  writeFileSync(join(repo.dir, "a.txt"), "two\n");
  repo.git("commit", "--quiet", "-am", "two");
  const mainSha = repo.git("rev-parse", "HEAD");
  if (opts.origin !== false) {
    const origin = gitRepo({ scope: t, kind: "t14148-origin", bare: true });
    repo.addRemote("origin", origin.dir);
    repo.git("push", "--quiet", "origin", "main");
    repo.git("fetch", "--quiet", "origin");
  }
  const root = ownedFixtureDir(t, "t14148-root").dir;
  const trees = join(root, "state", "engines", "worktrees");
  mkdirSync(trees, { recursive: true });
  const rows: Row[] = [];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ step, extra }); };
  return { repo, oldSha, mainSha, trees, rows, log, config: { root } as Config };
}

function cut(repo: GitRepo, trees: string, name: string, sha: string): string {
  const path = join(trees, name);
  repo.git("worktree", "add", "--quiet", "--detach", path, sha);
  return path;
}

function age(path: string, ms = OLD_MS): void {
  const when = (Date.now() - ms) / 1000;
  utimesSync(path, when, when);
}

function reapedRows(rows: Row[]): Reaped[] {
  return rows.filter((r) => r.step === "reviewer_tree.reaped").map((r) => r.extra as unknown as Reaped);
}

function sha12(sha: string): string { return sha.slice(0, 12); }

test("W1-T14148 criterion 1: a tree leased by a live child pid, or borrowed by this process, is kept", async (t) => {
  const f = fixture(t);
  const held = cut(f.repo, f.trees, `reviewer-${sha12(f.oldSha)}`, f.oldSha); age(held);
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => { child.kill("SIGKILL"); });
  assert.ok(child.pid);
  writeFileSync(`${held}.lock`, JSON.stringify({ version: "reviewer-worktree-lease-v1", pid: child.pid,
    host: hostname(), startedAt: new Date().toISOString(), run_id: "a-spawned-reviewer" }));
  const first = await reap(f.config, f.log);
  assert.deepEqual(first.kept, [{ name: `reviewer-${sha12(f.oldSha)}`, reason: "leased" }]);
  assert.equal(existsSync(held), true, "a live holder's tree survives the pass");

  const borrowed = cut(f.repo, f.trees, `reviewer-${sha12(f.oldSha)}-4242-0badcafe`, f.oldSha); age(borrowed);
  const inside = await withReviewerWorktreeLease(borrowed, () => reap(f.config, f.log));
  assert.ok(inside.kept.some((k) => k.name === `reviewer-${sha12(f.oldSha)}-4242-0badcafe` && k.reason === "leased"));
  assert.equal(inside.removed.length, 0);
  assert.equal(existsSync(borrowed), true, "this process's own borrow survives the pass");
  assert.equal(reapedRows(f.rows).length, 0, "a pass that only keeps leased trees writes no row");
});

test("W1-T14148 criterion 2: an idle tree at an old sha is removed through git and its bytes are ledgered", async (t) => {
  const f = fixture(t);
  const name = `reviewer-${sha12(f.oldSha)}`;
  const tree = cut(f.repo, f.trees, name, f.oldSha); age(tree);
  const summary = await reap(f.config, f.log);
  assert.equal(existsSync(tree), false, "the directory is gone");
  assert.doesNotMatch(f.repo.git("worktree", "list", "--porcelain"), new RegExp(name), "git no longer lists it");
  const rows = reapedRows(f.rows);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].removed.map((r) => r.name), [name]);
  assert.ok(rows[0].removed[0].bytes > 0, "the tree's own bytes are measured");
  assert.equal(rows[0].bytes_freed, rows[0].removed.reduce((sum, r) => sum + r.bytes, 0));
  assert.ok(rows[0].bytes_freed > 0);
  assert.ok(rows[0].roots.includes(f.trees), "the legacy engines/worktrees root is still walked");
  assert.deepEqual(summary.removed, rows[0].removed);
  assert.equal(existsSync(`${tree}.lock`), false, "the pass releases its own claim");
});

test("W1-T14148 criterion 3: the tree at the registering repo's origin/main is kept however old it is", async (t) => {
  const f = fixture(t);
  const tree = cut(f.repo, f.trees, `reviewer-${sha12(f.mainSha)}`, f.mainSha); age(tree, OLD_MS * 100);
  const summary = await reap(f.config, f.log);
  assert.deepEqual(summary.kept, [{ name: `reviewer-${sha12(f.mainSha)}`, reason: "current-main" }]);
  assert.equal(existsSync(tree), true);
  assert.equal(reapedRows(f.rows).length, 0);
});

test("W1-T14148 criterion 4: a tree touched within the worktree-reaper grace is kept as recent activity", async (t) => {
  const f = fixture(t);
  const tree = cut(f.repo, f.trees, `reviewer-${sha12(f.oldSha)}`, f.oldSha);
  age(tree, 9 * 60_000);
  const summary = await reap(f.config, f.log);
  assert.deepEqual(summary.kept, [{ name: `reviewer-${sha12(f.oldSha)}`, reason: "recent-activity" }]);
  assert.equal(existsSync(tree), true);
});

test("W1-T14148 criterion 5: an unparseable lock keeps the tree as lease-unknown and the pass writes a row", async (t) => {
  const f = fixture(t);
  const name = `reviewer-${sha12(f.oldSha)}`;
  const tree = cut(f.repo, f.trees, name, f.oldSha); age(tree);
  writeFileSync(`${tree}.lock`, "{not a lease");
  const summary = await reap(f.config, f.log);
  assert.deepEqual(summary.kept, [{ name, reason: "lease-unknown" }]);
  assert.equal(existsSync(tree), true, "an unknown lease is never treated as free");
  assert.equal(readFileSync(`${tree}.lock`, "utf8"), "{not a lease", "the corrupt lock is preserved");
  const rows = reapedRows(f.rows);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].removed.length, 0);
  assert.deepEqual(rows[0].kept, [{ name, reason: "lease-unknown" }]);
});

test("W1-T14148 criterion 6: a per-attempt tree is removed and other names and lock files are untouched", async (t) => {
  const f = fixture(t);
  const attempt = `reviewer-${sha12(f.oldSha)}-31337-abcdef12`;
  const perAttempt = cut(f.repo, f.trees, attempt, f.oldSha); age(perAttempt);
  const approve = cut(f.repo, f.trees, `approve-${sha12(f.oldSha)}-1-abcdef12`, f.oldSha); age(approve);
  const notes = join(f.trees, "reviewer-notes"); mkdirSync(notes); age(notes);
  const orphanLock = join(f.trees, `reviewer-${sha12(f.oldSha)}.lock`);
  writeFileSync(orphanLock, "kept as is");
  const summary = await reap(f.config, f.log);
  assert.deepEqual(summary.removed.map((r) => r.name), [attempt]);
  assert.equal(existsSync(perAttempt), false);
  assert.equal(existsSync(approve), true);
  assert.equal(existsSync(notes), true);
  assert.equal(readFileSync(orphanLock, "utf8"), "kept as is");
  assert.equal(summary.kept.length, 0, "names outside both shapes are never candidates");
});

test("W1-T14148 criterion 7: while the pass removes a tree, a borrow of that tree is refused", async (t) => {
  const f = fixture(t);
  const tree = cut(f.repo, f.trees, `reviewer-${sha12(f.oldSha)}`, f.oldSha); age(tree);
  let entered!: () => void; const removing = new Promise<void>((done) => { entered = done; });
  let open!: () => void; const gate = new Promise<void>((done) => { open = done; });
  const pass = reap(f.config, f.log, { removeWorktree: async (repoDir, path) => {
    entered(); await gate; await worktreeRemoveAsync(repoDir, path);
  } });
  await removing;
  let ran = false;
  try {
    await assert.rejects(withReviewerWorktreeLease(tree, async () => { ran = true; }), ReviewerWorktreeLeasedError);
    assert.equal(ran, false, "the borrow never runs its action");
  } finally { open(); }
  const summary = await pass;
  assert.equal(summary.removed.length, 1);
  assert.equal(existsSync(`${tree}.lock`), false, "the pass's claim is gone once it settles");
});

test("W1-T14148: a removal that loses its own claim keeps the tree as removal-failed", async (t) => {
  const f = fixture(t);
  const name = `reviewer-${sha12(f.oldSha)}`;
  const tree = cut(f.repo, f.trees, name, f.oldSha); age(tree);
  const foreign = JSON.stringify({ version: "reviewer-worktree-lease-v1", pid: process.pid, host: hostname(),
    startedAt: new Date().toISOString(), run_id: "someone-else" });
  const summary = await reap(f.config, f.log, { removeWorktree: async () => { writeFileSync(`${tree}.lock`, foreign); } });
  assert.deepEqual(summary.kept, [{ name, reason: "removal-failed" }]);
  assert.equal(readFileSync(`${tree}.lock`, "utf8"), foreign, "another owner's lease is never removed");
  assert.equal(reapedRows(f.rows).length, 1);
});

test("W1-T14148: unregistered trees, an unreadable origin/main and stray files are kept or skipped", async (t) => {
  const f = fixture(t, { origin: false });
  const tree = cut(f.repo, f.trees, `reviewer-${sha12(f.oldSha)}`, f.oldSha); age(tree);
  const bare = join(f.trees, "reviewer-0123456789ab"); mkdirSync(bare); age(bare);
  const dangling = join(f.trees, "reviewer-ba9876543210"); mkdirSync(dangling); age(dangling);
  writeFileSync(join(dangling, ".git"), "gitdir: ../nowhere/.git/worktrees/x\n");
  writeFileSync(join(f.trees, "reviewer-aaaaaaaaaaaa"), "a file, not a tree");
  const summary = await reap(f.config, f.log);
  assert.deepEqual([...summary.kept].sort((a, b) => a.name.localeCompare(b.name)), [
    { name: "reviewer-0123456789ab", reason: "unregistered" },
    { name: `reviewer-${sha12(f.oldSha)}`, reason: "main-unreadable" },
    { name: "reviewer-ba9876543210", reason: "unregistered" },
  ].sort((a, b) => a.name.localeCompare(b.name)));
  assert.equal(existsSync(tree), true);
  assert.equal(reapedRows(f.rows).length, 1);
});

test("W1-T14148: a missing or unreadable root is an empty pass, and one pass runs at a time", async (t) => {
  const missing = ownedFixtureDir(t, "t14148-missing").dir;
  const rows: Row[] = [];
  const log = (step: string, extra?: Record<string, unknown>) => { rows.push({ step, extra }); };
  assert.deepEqual((await reap({ root: missing } as Config, log)).removed, []);
  const fileRoot = ownedFixtureDir(t, "t14148-file-root").dir;
  mkdirSync(join(fileRoot, "state", "engines"), { recursive: true });
  writeFileSync(join(fileRoot, "state", "engines", "worktrees"), "not a directory");
  assert.equal(rows.length, 0, "a missing root writes no row");
  const unreadable = await reap({ root: fileRoot } as Config, log);
  assert.deepEqual(unreadable.kept, []);
  // W1-T14886: a root that exists but cannot be listed is reported, never skipped silently.
  assert.deepEqual(unreadable.unreadable_roots.map((u) => u.root), [join(fileRoot, "state", "engines", "worktrees")]);
  assert.equal(reapedRows(rows).length, 1);
  rows.length = 0;
  const a = reap({ root: missing } as Config, log);
  const b = reap({ root: missing } as Config, log);
  assert.equal(a, b, "a second caller gets the pass already running");
  await a;
});

/** W1-T14886: a fixture whose code checkout sits at `<root>/slots/a`, so reviews cut trees in `<root>/slots/worktrees`. */
function slotFixture(t: TestContext) {
  const f = fixture(t);
  const codeRoot = join(f.config.root, "slots", "a");
  mkdirSync(codeRoot, { recursive: true });
  const slotTrees = join(f.config.root, "slots", "worktrees");
  mkdirSync(slotTrees, { recursive: true });
  return { ...f, codeRoot, slotTrees };
}

test("W1-T14886 a retired reviewer tree in the slots worktrees directory is reaped", async (t) => {
  const f = slotFixture(t);
  const name = `reviewer-${sha12(f.oldSha)}`;
  const tree = cut(f.repo, f.slotTrees, name, f.oldSha); age(tree);
  const summary = await reap(f.config, f.log, { codeRoot: f.codeRoot });
  assert.equal(existsSync(tree), false, "the retired tree in the cut directory is gone");
  assert.doesNotMatch(f.repo.git("worktree", "list", "--porcelain"), new RegExp(name), "git no longer lists it");
  assert.deepEqual(summary.removed.map((r) => r.name), [name]);
  assert.ok(summary.removed[0].bytes > 0 && summary.bytes_freed === summary.removed[0].bytes, "its bytes are reported");
  const rows = reapedRows(f.rows);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].bytes_freed, summary.bytes_freed, "the ledger row carries the bytes freed");
});

test("W1-T14886 the current-main and leased reviewer trees are kept", async (t) => {
  const f = slotFixture(t);
  const current = cut(f.repo, f.slotTrees, `reviewer-${sha12(f.mainSha)}`, f.mainSha); age(current, OLD_MS * 100);
  const leased = cut(f.repo, f.slotTrees, `reviewer-${sha12(f.oldSha)}-4242-0badcafe`, f.oldSha); age(leased);
  const summary = await withReviewerWorktreeLease(leased, () => reap(f.config, f.log, { codeRoot: f.codeRoot }));
  assert.deepEqual([...summary.kept].sort((a, b) => a.name.localeCompare(b.name)), [
    { name: `reviewer-${sha12(f.mainSha)}`, reason: "current-main" },
    { name: `reviewer-${sha12(f.oldSha)}-4242-0badcafe`, reason: "leased" },
  ].sort((a, b) => a.name.localeCompare(b.name)));
  assert.equal(summary.removed.length, 0);
  assert.equal(existsSync(current), true, "the tree at origin/main survives");
  assert.equal(existsSync(leased), true, "a leased tree survives");
});

test("W1-T14886 the reaper walks the directory a reviewer tree is cut in", async (t) => {
  assert.ok(reaperModule, "the production reviewer tree reaper must exist");
  const { reviewerTreeCutRoot } = reaperModule;
  assert.equal(typeof reviewerTreeCutRoot, "function", "the cut directory is named by one exported function");
  const f = slotFixture(t);
  assert.equal(reviewerTreeCutRoot(f.codeRoot), join(f.codeRoot, "..", "worktrees"));
  const summary = await reap(f.config, f.log, { codeRoot: f.codeRoot });
  assert.equal(summary.roots[0], resolve(reviewerTreeCutRoot(f.codeRoot)), "the cut directory is the first root walked");
  assert.ok(summary.roots.includes(resolve(f.trees)), "the legacy engines/worktrees root is walked as well");
});

test("W1-T17932 a tree of a past main commit is removed 11 minutes after its last touch", async (t) => {
  const f = fixture(t);
  const name = `reviewer-${sha12(f.oldSha)}`;
  const tree = cut(f.repo, f.trees, name, f.oldSha); age(tree, 11 * 60_000);
  const during = await withReviewerWorktreeLease(tree, () => reap(f.config, f.log));
  assert.deepEqual(during.kept, [{ name, reason: "leased" }], "a review still using the tree keeps it");
  const summary = await reap(f.config, f.log);
  assert.deepEqual(summary.removed.map((r) => r.name), [name]);
  assert.equal(existsSync(tree), false, "the tree's disk space is free again");
});

test("W1-T17932 a leased tree and the current main's tree are kept past the shorter grace", async (t) => {
  const f = fixture(t);
  const current = cut(f.repo, f.trees, `reviewer-${sha12(f.mainSha)}`, f.mainSha); age(current, 11 * 60_000);
  const used = cut(f.repo, f.trees, `reviewer-${sha12(f.oldSha)}`, f.oldSha); age(used, 11 * 60_000);
  const during = await withReviewerWorktreeLease(used, () => reap(f.config, f.log));
  assert.deepEqual(during.removed, []);
  assert.deepEqual(during.kept.map((k) => k.name).sort(), [sha12(f.mainSha), sha12(f.oldSha)].map((sha) => `reviewer-${sha}`).sort());
  assert.equal(readFileSync(join(used, "a.txt"), "utf8").startsWith("one"), true, "the review still reads its own commit");
  assert.equal(existsSync(current), true);
});

test("W1-T17985: a daemon on the main checkout reaps the trees a slot daemon left, and the other way round", async (t) => {
  for (const [codeRoot, left] of [[["remudero"], ["state", "daemon-slots", "worktrees"]], [["state", "daemon-slots", "b"], ["worktrees"]]]) {
    const f = fixture(t);
    const trees = join(f.config.root, ...left);
    mkdirSync(trees, { recursive: true });
    const name = `reviewer-${sha12(f.oldSha)}`;
    const tree = cut(f.repo, trees, name, f.oldSha); age(tree);
    const current = cut(f.repo, trees, `reviewer-${sha12(f.mainSha)}`, f.mainSha); age(current);
    const summary = await reap(f.config, f.log, { codeRoot: join(f.config.root, ...codeRoot) });
    assert.deepEqual(summary.removed.map((r) => r.name), [name], `${codeRoot.join("/")} reads ${left.join("/")}`);
    assert.equal(existsSync(tree), false);
    assert.equal(existsSync(current), true, "the tree at origin/main survives there too");
    assert.equal(reapedRows(f.rows).length, 1);
  }
});

test("W1-T17985: a review tree leased by another slot or just cut is kept", async (t) => {
  const f = fixture(t);
  const slotTrees = join(f.config.root, "state", "daemon-slots", "worktrees");
  mkdirSync(slotTrees, { recursive: true });
  const base = `reviewer-${sha12(f.oldSha)}`;
  const used = cut(f.repo, slotTrees, base, f.oldSha); age(used);
  const other = spawn("sleep", ["60"], { stdio: "ignore" });
  t.after(() => { other.kill("SIGKILL"); });
  assert.ok(other.pid);
  writeFileSync(`${used}.lock`, JSON.stringify({ version: "reviewer-worktree-lease-v1", pid: other.pid,
    host: hostname(), startedAt: new Date().toISOString(), run_id: "the-other-slot" }));
  const justCut = cut(f.repo, slotTrees, `${base}-4242-0badcafe`, f.oldSha);
  const ended = cut(f.repo, slotTrees, `${base}-4243-0badcafe`, f.oldSha); age(ended);
  const summary = await reap(f.config, f.log, { codeRoot: join(f.config.root, "remudero") });
  assert.deepEqual(summary.kept.map((k) => [k.name, k.reason]).sort(), [[base, "leased"], [`${base}-4242-0badcafe`, "recent-activity"]]);
  assert.deepEqual(summary.removed.map((r) => r.name), [`${base}-4243-0badcafe`], "the pass did read that directory");
  assert.equal(existsSync(used) && existsSync(justCut), true);
});

test("W1-T17985: a tree a review child still works in is kept after the daemon that leased it is gone", async (t) => {
  const f = fixture(t);
  const slotTrees = join(f.config.root, "state", "daemon-slots", "worktrees");
  mkdirSync(slotTrees, { recursive: true });
  const name = `reviewer-${sha12(f.oldSha)}`;
  const tree = cut(f.repo, slotTrees, name, f.oldSha); age(tree);
  writeFileSync(`${tree}.lock`, JSON.stringify({ version: "reviewer-worktree-lease-v1", pid: 2 ** 22 + 7,
    host: hostname(), startedAt: new Date().toISOString(), run_id: "a-daemon-that-exited" }));
  const opts = { codeRoot: join(f.config.root, "remudero") };
  const seen: string[] = [];
  const during = await reap(f.config, f.log, { ...opts, processCwdCensus: (path) => { seen.push(path); return { state: "occupied", scanned: 1, pid: 1 }; } });
  assert.deepEqual(during.kept, [{ name, reason: "live-cwd" }]);
  assert.deepEqual(seen, [realpathSync(tree)], "the census is asked about the tree's real path");
  const unread = await reap(f.config, f.log, { ...opts, processCwdCensus: () => ({ state: "unknown", scanned: 0, reason: "proc_unavailable" }) });
  assert.deepEqual(unread.kept, [{ name, reason: "cwd-unknown" }], "an unread process table proves nothing");
  const absent = await reap(f.config, f.log, { ...opts, processCwdCensus: () => ({ state: "unknown", scanned: 0, reason: "proc_absent" }) });
  assert.deepEqual(absent.kept, [{ name, reason: "cwd-unknown" }], "a host with no process table proves nothing either");
  assert.equal(existsSync(tree), true);

  // A host without /proc (macOS) asks lsof. The answers a run of it can give, on the listing format lsof prints.
  const census = reaperModule!.reviewerTreeCwdCensus;
  const at = realpathSync(tree);
  const self = `p${process.pid}\nfcwd\nn/\n`;
  const noProc = t.mock.method(fs, "opendirSync", opendirWithoutProcessTable);
  syncBuiltinESMExports();
  t.after(() => { noProc.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(await census(at, async () => `${self}p77\nfcwd\nn${at}/test\n`), { state: "occupied", scanned: 2, pid: 77 });
  assert.deepEqual(await census(at, async () => `${self}p77\nfcwd\nn${at}-other\n`), { state: "clear", scanned: 2 });
  const unknown = { state: "unknown", scanned: 0, reason: "proc_absent" };
  assert.deepEqual(await census(at, async () => "p77\nfcwd\nn/\n"), unknown, "a listing without this process saw too little");
  assert.deepEqual(await census(at, async () => undefined), unknown, "lsof that did not run proves nothing");
  assert.deepEqual(await census(`${at}/\u00e9`, async () => self), unknown, "lsof escapes this path");

  const child = spawn("sleep", ["60"], { cwd: tree, stdio: "ignore" });
  t.after(() => { child.kill("SIGKILL"); });
  await once(child, "spawn");
  // The real lsof on a host without /proc: it names the child, or it cannot run or list. The tree stays either way.
  const listed = await reap(f.config, f.log, { ...opts, processCwdCensus: undefined });
  assert.deepEqual(listed.removed, []);
  assert.match(listed.kept.map((k) => `${k.name} ${k.reason}`).join(), new RegExp(`^${name} (live-cwd|cwd-unknown)$`));
  noProc.mock.restore(); syncBuiltinESMExports();
  if (process.platform === "linux") {
    // The real census: it finds the child, or meets a process it may not read first. The tree stays either way.
    const real = await reap(f.config, f.log, { ...opts, processCwdCensus: undefined });
    assert.deepEqual(real.removed, []);
    assert.match(real.kept.map((k) => `${k.name} ${k.reason}`).join(), new RegExp(`^${name} (live-cwd|cwd-unknown)$`));
  }
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.deepEqual((await reap(f.config, f.log, opts)).removed.map((r) => r.name), [name], "it goes once the child has ended");
});

/** W1-T17986: an old approval checkout in the slots' directory, leased by a daemon that stopped before it ended. */
function approval(f: ReturnType<typeof fixture>, suffix: string, dir = ["state", "daemon-slots", "worktrees"]) {
  const trees = join(f.config.root, ...dir);
  mkdirSync(trees, { recursive: true });
  const name = `approve-${sha12(f.oldSha)}-${suffix}`;
  const tree = cut(f.repo, trees, name, f.oldSha);
  writeFileSync(`${tree}.lock`, JSON.stringify({ version: "reviewer-worktree-lease-v1", pid: 2 ** 22 + 7,
    host: hostname(), startedAt: new Date().toISOString(), run_id: "a-daemon-that-stopped" }));
  age(tree);
  return { name, tree };
}

test("W1-T17986: a stopped daemon's approval checkout is removed from the slots directory", async (t) => {
  const f = fixture(t);
  const old = approval(f, "4242-0badcafe");
  const young = approval(f, "4243-0badcafe"); age(young.tree, 60_000);
  const summary = await reap(f.config, f.log);
  assert.deepEqual(summary.removed.map((r) => r.name), [old.name]);
  assert.deepEqual(summary.kept, [{ name: young.name, reason: "recent-activity" }]);
  assert.equal(existsSync(old.tree) || existsSync(`${old.tree}.lock`), false, "the checkout and its lease file are gone");
});

test("W1-T17986: an approval checkout with work main does not have is kept", async (t) => {
  const f = fixture(t);
  const edited = approval(f, "1-0badcafe"); writeFileSync(join(edited.tree, "a.txt"), "edited\n"); age(edited.tree);
  const added = approval(f, "2-0badcafe"); writeFileSync(join(added.tree, "new.txt"), "new\n"); age(added.tree);
  const committed = approval(f, "3-0badcafe");
  f.repo.git("-C", committed.tree, "commit", "--quiet", "--allow-empty", "-m", "not on main"); age(committed.tree);
  const unread = approval(f, "4-0badcafe");
  writeFileSync(join(f.repo.dir, ".git", "worktrees", unread.name, "HEAD"), "ref: refs/heads/gone\n");
  const clean = approval(f, "5-0badcafe");
  const summary = await reap(f.config, f.log);
  const reasons = Object.fromEntries(summary.kept.map((k) => [k.name, k.reason]));
  assert.equal(reasons[edited.name], "unfinished-work");
  assert.equal(reasons[added.name], "unfinished-work");
  assert.equal(reasons[committed.name], "unfinished-work");
  assert.ok(["unfinished-work", "work-unknown"].includes(reasons[unread.name]), `an unreadable commit keeps it: ${reasons[unread.name]}`);
  assert.deepEqual(summary.removed.map((r) => r.name), [clean.name], "the clean one beside them goes");
  assert.equal(readFileSync(join(edited.tree, "a.txt"), "utf8"), "edited\n");
});

test("W1-T17986: the same kept trees write one row", async (t) => {
  const f = fixture(t);
  const edited = approval(f, "1-0badcafe"); writeFileSync(join(edited.tree, "a.txt"), "edited\n"); age(edited.tree);
  await reap(f.config, f.log);
  await reap(f.config, f.log);
  assert.equal(reapedRows(f.rows).length, 1);
  const second = approval(f, "2-0badcafe"); writeFileSync(join(second.tree, "a.txt"), "edited\n"); age(second.tree);
  await reap(f.config, f.log);
  assert.equal(reapedRows(f.rows).length, 2, "a newly kept tree writes the next row");
});

test("W1-T17986: an approval checkout in the main worktrees directory is left to the general cleanup", async (t) => {
  const f = fixture(t);
  const general = approval(f, "4242-0badcafe", ["worktrees"]);
  const summary = await reap(f.config, f.log);
  assert.deepEqual([summary.removed, summary.kept], [[], []]);
  assert.equal(existsSync(general.tree), true);
});

test("W1-T18105: each removal is in the ledger before the next one starts", async (t) => {
  const f = fixture(t);
  const first = approval(f, "1-0badcafe"), second = approval(f, "2-0badcafe");
  const edited = approval(f, "3-0badcafe"); writeFileSync(join(edited.tree, "a.txt"), "edited\n"); age(edited.tree);
  const recorded: string[][] = [];
  const names = () => reapedRows(f.rows).flatMap((r) => r.removed.map((x) => x.name));
  const summary = await reap(f.config, f.log, { listEntries: async (dir) =>
    dir.endsWith(join("daemon-slots", "worktrees")) ? [first.name, second.name, edited.name] : [],
  removeWorktree: async (repoDir, path) => { recorded.push(names()); await worktreeRemoveAsync(repoDir, path); } });
  assert.deepEqual(recorded, [[], [first.name]], "the first removal is recorded when the second begins");
  assert.deepEqual(names(), [first.name, second.name], "each removal is recorded once");
  const rows = reapedRows(f.rows);
  assert.equal(rows.reduce((sum, r) => sum + r.bytes_freed, 0), summary.bytes_freed, "the rows add up to the bytes freed");
  assert.deepEqual(rows.at(-1)!.kept, [{ name: edited.name, reason: "unfinished-work" }], "the last row names what stayed");
});

test("W1-T18105: a pass that fails is recorded, and a second start joins the pass that runs", async (t) => {
  const f = fixture(t);
  assert.ok(reaperModule && "startReviewerTreeReap" in reaperModule, "the start that does not wait must exist");
  let recorded: () => void = () => {};
  const failure = new Promise<void>((done) => { recorded = done; });
  let passes = 0;
  const log = (step: string, extra?: Record<string, unknown>) => { f.log(step, extra); recorded(); };
  const opts = { codeRoot: join(f.config.root, "code"), listEntries: async () => { passes++; throw new Error("no listing"); } };
  reaperModule.startReviewerTreeReap(f.config, log, opts);
  reaperModule.startReviewerTreeReap(f.config, log, opts);
  await failure;
  assert.equal(passes, 1);
  assert.deepEqual(f.rows, [{ step: "daemon.review_worktree_sweep.error", extra: { error: "no listing" } }]);
});
