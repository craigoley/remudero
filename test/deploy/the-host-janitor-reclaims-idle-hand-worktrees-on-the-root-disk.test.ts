/**
 * W1-T13396: the host janitor derives hand worktrees on the root disk from the worktree lists of the checkouts it
 * knows. Unswitched it only reports what it would reclaim; with RMD_CLEANUP_DERIVED_WORKTREES_ACT=1 it judges them
 * with the worktree rules, dependencies first. Driven as the real deploy/rmd-host-cleanup.sh and installer against
 * fixture roots only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { age, fixture, git, run, type Fixture } from "#test/helpers/host-cleanup-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SWITCH = "RMD_CLEANUP_DERIVED_WORKTREES_ACT";
const INSTALLER = join(REPO_ROOT, "deploy", "install-host-units.sh");

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
function file(path: string, body = "payload\n") { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, body); return path; }
function executable(path: string, body: string) { file(path, `#!/usr/bin/env bash\n${body}\n`); chmodSync(path, 0o755); return path; }

interface Rig { fx: Fixture; repo: string; hand: string }

/** A repository with its own bare origin. The default one is a PROTECTED checkout, as ~/rmd-serve-repo is. */
function repository(fx: Fixture, checkout: string, origin = join(fx.root, "origin.git")): string {
  git(fx.root, "init", "-q", "--bare", "-b", "main", origin);
  git(fx.root, "clone", "-q", origin, checkout);
  file(join(checkout, "README"), "published\n");
  file(join(checkout, ".gitignore"), "node_modules\ncoverage\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "-q", "-m", "base");
  git(checkout, "push", "-q", "origin", "HEAD:main");
  return checkout;
}

function rig(): Rig {
  const fx = fixture();
  fx.root = realpathSync(fx.root);
  fx.home = realpathSync(fx.home);
  const repo = repository(fx, join(fx.home, "rmd-serve-repo"));
  const hand = join(fx.root, "hand-trees");
  mkdirSync(hand);
  return { fx, repo, hand };
}
const drop = (r: Rig) => rmSync(r.fx.root, { recursive: true, force: true });

/** A linked worktree with real installed dependencies and coverage. */
function tree(r: Rig, name: string, opts: { repo?: string; dir?: string; deps?: boolean } = {}): string {
  const wt = join(opts.dir ?? r.hand, name);
  git(opts.repo ?? r.repo, "worktree", "add", "-q", "-b", name, wt, "main");
  if (opts.deps !== false) {
    file(join(wt, "node_modules", "dep", "index.js"), "installed\n");
    file(join(wt, "coverage", "lcov.info"), "report\n");
  }
  return wt;
}
function commit(wt: string, name = "feature.txt") {
  file(join(wt, name), `unpublished in ${wt}\n`);
  git(wt, "add", name);
  git(wt, "commit", "-q", "-m", "unpublished");
}

function pass(r: Rig, extra: Record<string, string> = {}) {
  const out = run(r.fx, {
    // The real filesystem ids: every fixture path shares the root filesystem's device.
    RMD_CLEANUP_FSID: "", RMD_CLEANUP_TMP_ROOTS: "", RMD_CLEANUP_AGENT_SCRATCH: "",
    RMD_CLEANUP_LIVE_CHECKOUTS: "", RMD_CLEANUP_PROTECTED_WORKTREE_ROOTS: r.repo,
    RMD_CLEANUP_GH_TOKEN_FILE: join(r.fx.root, "no-token"), [SWITCH]: "", ...extra,
  });
  assert.equal(out.status, 0, out.stderr + out.stdout);
  return out.stdout;
}
const registered = (repo: string, wt: string) => git(repo, "worktree", "list", "--porcelain").includes(`worktree ${wt}\n`);
const has = (out: string, line: string) => assert.match(out, new RegExp(`^${escape(line)}`, "m"), out);

/** Every path under `root` with its type, size and mtime: equal snapshots mean nothing was written or removed. */
function snapshot(root: string): string[] {
  const rows: string[] = [];
  const walk = (p: string) => {
    const st = lstatSync(p);
    rows.push(`${p} ${st.mode} ${st.isDirectory() ? "" : st.size} ${st.mtimeMs}`);
    if (st.isDirectory()) for (const e of readdirSync(p).sort()) walk(join(p, e));
  };
  walk(root);
  return rows;
}
function assertDepsKept(wt: string, out: string) {
  assert.equal(existsSync(join(wt, "node_modules", "dep", "index.js")), true, `${wt} keeps node_modules:\n${out}`);
  assert.equal(existsSync(join(wt, "coverage", "lcov.info")), true, `${wt} keeps coverage:\n${out}`);
}

test("W1-T13396 criterion 1: with the switch unset a derived worktree is reported with what it would free and left untouched", () => {
  const r = rig();
  try {
    const held = tree(r, "wt-dirty");
    file(join(held, "README"), "edited\n");
    const finished = tree(r, "wt-clean");
    // A second repository, known only through its worktree under a configured root.
    const other = repository(r.fx, join(r.fx.root, "other"), join(r.fx.root, "other.git"));
    const roots = join(r.fx.root, "roots");
    mkdirSync(roots);
    tree(r, "wt-in-root", { repo: other, dir: roots, deps: false });
    const found = tree(r, "wt-through-root", { repo: other });
    file(join(found, "README"), "edited\n");
    // The tree under the root stays recent, so it is still there to name its repository on the second pass.
    for (const p of [held, finished, found]) age(p);

    for (const value of ["", "0"]) {
      const before = [held, finished, found].flatMap(snapshot);
      const listing = git(r.repo, "worktree", "list", "--porcelain");
      const out = pass(r, { [SWITCH]: value, RMD_CLEANUP_WORKTREE_ROOTS: roots });

      has(out, `derived-worktrees: 3 tree(s) under ${r.hand} from 2 checkout(s)`);
      has(out, `KEEP ${held}: uncommitted changes`);
      for (const wt of [held, finished, found]) {
        for (const name of ["node_modules", "coverage"]) {
          assert.match(out, new RegExp(`^DRYRUN would: PRUNE ${escape(join(wt, name))}: [1-9][0-9]* bytes`, "m"), out);
          has(out, `DRYRUN would: rm -rf -- ${join(wt, name)}`);
        }
      }
      has(out, `DRYRUN would: git worktree remove ${finished}`);
      assert.match(out, new RegExp(`reclaim-total prune ${escape(r.hand)}: would reclaim .*\\([1-9][0-9]* bytes\\) in 6 entries`), out);
      assert.match(out, new RegExp(`reclaim-total sweep ${escape(r.hand)}: would reclaim `), out);
      assert.doesNotMatch(out, new RegExp(`^(PRUNE|REMOVE) ${escape(r.hand)}`, "m"));
      assert.doesNotMatch(out, new RegExp(`reclaim-total \\w+ ${escape(r.hand)}: reclaimed`));
      assert.doesNotMatch(out, /regenerable trees from kept/, "a report counts nothing as pruned");
      assert.deepEqual([held, finished, found].flatMap(snapshot), before, "no file or directory of a derived tree changes");
      assert.equal(git(r.repo, "worktree", "list", "--porcelain"), listing, "no registration changes");
      assert.deepEqual(readdirSync(r.hand).sort(), ["wt-clean", "wt-dirty", "wt-through-root"], "nothing is written beside them");
    }
  } finally { drop(r); }
});

test("W1-T13396 criterion 2: with the switch on an idle derived worktree loses its dependencies first, each named by a PRUNE line", () => {
  const r = rig();
  try {
    const held = tree(r, "wt-dirty");
    file(join(held, "README"), "edited\n");
    const finished = tree(r, "wt-clean");
    for (const p of [held, finished]) age(p);

    const out = pass(r, { [SWITCH]: "1" });
    for (const wt of [held, finished]) {
      for (const name of ["node_modules", "coverage"]) {
        assert.match(out, new RegExp(`^PRUNE ${escape(join(wt, name))}: [1-9][0-9]* bytes`, "m"), out);
        assert.equal(existsSync(join(wt, name)), false, out);
      }
    }
    assert.equal(readFileSync(join(held, "README"), "utf8"), "edited\n", "the held tree's work stays");
    assert.equal(registered(r.repo, held), true);
    // The clean, published tree then leaves through Git; its branch stays.
    assert.ok(out.indexOf(`PRUNE ${finished}/node_modules`) < out.indexOf(`REMOVE ${finished} (linked worktree)`), out);
    assert.equal(existsSync(finished), false, out);
    assert.equal(registered(r.repo, finished), false);
    assert.match(git(r.repo, "branch", "--list", "wt-clean"), /wt-clean/);
    assert.match(out, new RegExp(`reclaim-total prune ${escape(r.hand)}: reclaimed `), out);
  } finally { drop(r); }
});

test("W1-T13396 criterion 3: a derived worktree whose head the remote does not hold, or cannot be proven to hold, keeps its tree", () => {
  const r = rig();
  try {
    const unpublished = tree(r, "wt-unpublished");
    commit(unpublished);
    const offline = repository(r.fx, join(r.fx.root, "offline"), join(r.fx.root, "offline.git"));
    const unproven = tree(r, "wt-unproven", { repo: offline });
    git(offline, "remote", "set-url", "origin", join(r.fx.root, "gone.git"));
    for (const p of [unpublished, unproven]) age(p, 24 * 30);

    const out = pass(r, { [SWITCH]: "1", RMD_CLEANUP_PROTECTED_WORKTREE_ROOTS: `${r.repo}:${offline}` });
    has(out, `KEEP ${unpublished}: not-proven-published HEAD=${git(unpublished, "rev-parse", "HEAD").trim()}`);
    has(out, `KEEP ${unproven}: publication-unverified HEAD=`);
    for (const [repo, wt] of [[r.repo, unpublished], [offline, unproven]] as const) {
      assert.equal(existsSync(join(wt, "README")), true, out);
      assert.equal(existsSync(join(wt, ".git")), true, out);
      assert.equal(registered(repo, wt), true, out);
      assert.equal(existsSync(join(wt, "node_modules")), false, "its dependencies are still reclaimed");
    }
    assert.equal(existsSync(join(unpublished, "feature.txt")), true, out);
    assert.doesNotMatch(out, new RegExp(`^REMOVE ${escape(r.hand)}`, "m"));
  } finally { drop(r); }
});

test("W1-T13396 criterion 4: with the switch on every doubt keeps the directory with a KEEP line, and DRY_RUN=1 writes nothing", () => {
  const r = rig();
  const shim = ghShim();
  try {
    // A GitHub origin whose pull requests are all finished: the six-hour wait must still hold for a derived tree.
    const github = "https://github.com/craigoley/remudero.git";
    git(r.repo, "remote", "set-url", "origin", github);
    git(r.repo, "config", `url.file://${join(r.fx.root, "origin.git")}.insteadOf`, github);
    shim.addRoute({ when: "--jq length", exit: 1 });
    shim.addRoute({ when: "select(.state", stdout: "1 1" });

    const recent = tree(r, "wt-recent");
    const open = tree(r, "wt-open");
    const mounted = tree(r, "wt-mounted");
    const linked = tree(r, "wt-linked", { deps: false });
    const elsewhere = join(r.fx.root, "elsewhere");
    file(join(elsewhere, "dep.js"));
    symlinkSync(elsewhere, join(linked, "node_modules"));
    const seed = tree(r, "wt-seed");
    file(join(seed, "node_modules", ".rmd-dependency-seed-root.json"), "{}\n");
    const lender = tree(r, "wt-lender");
    const borrower = tree(r, "wt-borrower", { deps: false });
    symlinkSync(join(lender, "node_modules"), join(borrower, "node_modules"));
    const bundled = tree(r, "wt-bundle");
    file(join(bundled, "node_modules", "dep", "history.bundle"));
    const nested = tree(r, "wt-nested");
    mkdirSync(join(nested, "node_modules", "dep", ".git"));
    const foreign = tree(r, "wt-other-disk");
    const all = [recent, open, mounted, linked, seed, lender, borrower, bundled, nested, foreign];
    for (const p of all) age(p);
    // age() follows a link; a link's own mtime has to be pushed back too.
    const then = new Date(Date.now() - 13 * 3600_000);
    for (const p of [linked, borrower]) { lutimesSync(join(p, "node_modules"), then, then); age(p); }
    file(join(recent, "coverage", "lcov.info"), "written just now\n");
    writeFileSync(r.fx.lsofList, `${open}\n`);

    // Two checkouts whose worktree list fails or is not a worktree list.
    const failing = repository(r.fx, join(r.fx.root, "failing"), join(r.fx.root, "failing.git"));
    const unlisted = tree(r, "wt-unlisted", { repo: failing });
    const garbled = repository(r.fx, join(r.fx.root, "garbled"), join(r.fx.root, "garbled.git"));
    const misread = tree(r, "wt-misread", { repo: garbled });
    for (const p of [unlisted, misread]) age(p);
    const bin = join(r.fx.root, "shims");
    const realGit = execFileSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    executable(join(bin, "git"), `case "$*" in
  *"-C ${failing} worktree list"*) exit 128 ;;
  *"-C ${garbled} worktree list"*) printf 'worktree ${garbled}\\nHEAD 0\\n\\nworktree ${misread}\\nsurprise\\n'; exit 0 ;;
esac
exec ${realGit} "$@"`);
    const docker = executable(join(bin, "docker"), `case "$1" in ps) echo c1 ;; inspect) echo '${mounted}' ;; esac`);
    const fsid = executable(join(bin, "fsid"), `case "$1" in '${foreign}'*) echo 2 ;; *) echo 1 ;; esac`);
    const env = {
      [SWITCH]: "1", RMD_CLEANUP_PROTECTED_WORKTREE_ROOTS: `${r.repo}:${failing}:${garbled}`,
      RMD_CLEANUP_DOCKER: docker, RMD_CLEANUP_FSID: fsid, GH_TOKEN: "fixture-token",
      PATH: `${bin}:${shim.dir}:${process.env.PATH}`,
    };

    const trees = [...all, unlisted, misread];
    const before = trees.flatMap(snapshot);
    const dry = pass(r, { ...env, DRY_RUN: "1" });
    has(dry, "derived-worktrees: 9 tree(s)");
    assert.deepEqual(trees.flatMap(snapshot), before, "DRY_RUN=1 writes nothing with the switch on");

    const out = pass(r, env);
    has(out, `KEEP ${recent}: written within 360 min`);
    has(out, `KEEP ${open}: held open by a process`);
    has(out, `KEEP ${mounted}: Docker mount`);
    has(out, `KEEP ${linked}: node_modules is a link`);
    has(out, `KEEP ${borrower}: node_modules is a link`);
    has(out, `KEEP ${seed}: node_modules is a dependency seed`);
    has(out, `KEEP ${lender}: held unit linked from ${borrower}/node_modules`);
    has(out, `KEEP ${bundled}: nested repository or bundle found`);
    has(out, `KEEP ${nested}: nested repository or bundle found`);
    has(out, `KEEP ${foreign}: not on the filesystem of`);
    has(out, `KEEP ${failing}: worktree list unreadable; no derived worktrees taken from it`);
    has(out, `KEEP ${garbled}: worktree list malformed; no derived worktrees taken from it`);
    assert.deepEqual(trees.flatMap(snapshot), before, `every doubted tree is left as it was:\n${out}`);
  } finally { drop(r); rmSync(shim.dir, { recursive: true, force: true }); }
});

/** The janitor cron line the real installer writes into a fake crontab. */
function installedCronLine(extra: Record<string, string>): { line: string; cleanup: string } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}derived-switch-`));
  try {
    const table = join(root, "crontab.txt");
    const crontab = executable(join(root, "fake-crontab"), `case "$1" in -l) [ -f '${table}' ] && cat '${table}' || exit 1 ;; -) cat > '${table}' ;; esac`);
    const cleanup = join(root, "home", "rmd-host-cleanup.sh");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      RMD_UNIT_DIR: join(root, "systemd"), RMD_BIN_DIR: join(root, "bin"),
      RMD_LAUNCHER_PATH: join(root, "rmd-relaunch.sh"), RMD_REVIVAL_LOG: join(root, "revivals.log"),
      RMD_NODE_MAX_OLD_SPACE_MB: "8192", RMD_SERVICE_UID: "42424", RMD_SERVICE_USER: "fixture-user",
      RMD_MEMINFO_PATH: file(join(root, "meminfo"), "MemTotal:       16371996 kB\n"),
      RMD_CLEANUP_PATH: cleanup, RMD_CRONTAB_CMD: crontab, [SWITCH]: undefined, ...extra,
    };
    const out = spawnSync("bash", [INSTALLER, "--install"], { encoding: "utf8", env });
    assert.equal(out.status, 0, out.stderr + out.stdout);
    const lines = readFileSync(table, "utf8").split("\n").filter(l => l.includes(cleanup));
    assert.equal(lines.length, 1, lines.join("\n"));
    return { line: lines[0]!.replaceAll(root, "<root>"), cleanup };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("W1-T13396 criterion 5: covered, home-clone, live and protected trees are never derived and the unswitched cron line is unchanged", () => {
  const r = rig();
  try {
    const today = "7 */6 * * * RMD_CLEANUP_WORKTREE_ROOTS=/mnt/scratch/worktrees:/home/fixture-user/rmd-work:/mnt/scratch/rmd/hand "
      + "RMD_CLEANUP_LIVE_CHECKOUTS=/home/fixture-user/rmd-mint:/home/fixture-user/rmd-op:/mnt/scratch/rmd/hand/wt-reserve "
      + "<root>/home/rmd-host-cleanup.sh >> <root>/home/host-cleanup.log 2>&1";
    for (const extra of [{}, { [SWITCH]: "" }, { [SWITCH]: "0" }] as Record<string, string>[]) {
      assert.equal(installedCronLine(extra).line, today);
    }
    assert.equal(installedCronLine({ [SWITCH]: "1" }).line,
      today.replace("wt-reserve ", `wt-reserve ${SWITCH}=1 `));

    const roots = join(r.fx.root, "roots");
    const claude = join(r.fx.home, "agent", ".claude", "worktrees");
    mkdirSync(roots);
    mkdirSync(claude, { recursive: true });
    const underRoot = tree(r, "wt-under-root", { dir: roots });
    const underClaude = tree(r, "wt-under-claude", { dir: claude });
    const live = tree(r, "wt-live");
    const guarded = tree(r, "wt-protected");
    const home = repository(r.fx, join(r.fx.home, "rmd-op"), join(r.fx.root, "home.git"));
    const homeTree = tree(r, "wt-of-home-clone", { repo: home });
    const covered = [underRoot, underClaude];
    for (const p of covered) { file(join(p, "README"), "edited\n"); }
    for (const p of [...covered, live, guarded, homeTree]) age(p);
    const env = {
      RMD_CLEANUP_WORKTREE_ROOTS: roots, RMD_CLEANUP_LIVE_CHECKOUTS: `${home}:${live}`,
      RMD_CLEANUP_PROTECTED_WORKTREE_ROOTS: `${r.repo}:${guarded}`, DRY_RUN: "1",
    };
    const about = (out: string) => out.split("\n").filter(l => [...covered, live, guarded, homeTree].some(p => l.includes(p)));

    const off = pass(r, env);
    const on = pass(r, { ...env, [SWITCH]: "1" });
    has(off, "derived-worktrees: 0 tree(s) under none from 0 checkout(s)");
    has(on, "derived-worktrees: 0 tree(s) under none from 0 checkout(s)");
    assert.deepEqual(about(on), about(off), "the switch changes nothing about a tree the janitor covers today");
    for (const p of covered) {
      assert.equal(off.split("\n").filter(l => l === `KEEP ${p}: uncommitted changes`).length, 1, `judged once:\n${off}`);
      assert.equal(off.split("\n").filter(l => l.startsWith(`PRUNE ${p}/node_modules:`)).length, 1, `judged once:\n${off}`);
    }

    const refused = run(r.fx, { [SWITCH]: "yes" });
    assert.equal(refused.status, 2, refused.stdout);
    assert.match(refused.stderr, new RegExp(`FATAL ${SWITCH} must be 0 or 1`));
  } finally { drop(r); }
});

/**
 * W1-T16476: the fleet links a derived node_modules from scratch folders under tmpdir (fix preflight, merge probe), so
 * the link scan reads the configured temporary roots too. A planted folder under the fixture root stands for one.
 */
function temporaryRoot(r: Rig, name = "tmp-folder"): string {
  const root = join(r.fx.root, name);
  mkdirSync(root);
  return root;
}
/** A GitHub origin whose pull requests are all finished, as criterion 4 of W1-T13396 plants it. */
function finishedOrigin(r: Rig, shim: ReturnType<typeof ghShim>) {
  const github = "https://github.com/craigoley/remudero.git";
  git(r.repo, "remote", "set-url", "origin", github);
  git(r.repo, "config", `url.file://${join(r.fx.root, "origin.git")}.insteadOf`, github);
  shim.addRoute({ when: "--jq length", exit: 1 });
  shim.addRoute({ when: "select(.state", stdout: "1 1" });
}
const temporaryEnv = (shim: ReturnType<typeof ghShim>, root: string, extra: Record<string, string> = {}) => ({
  [SWITCH]: "1", RMD_CLEANUP_TMP_ROOTS: root, GH_TOKEN: "fixture-token", PATH: `${shim.dir}:${process.env.PATH}`, ...extra,
});

test("W1-T16476 criterion 1: a link in a temporary root keeps the derived tree it points into, with a KEEP line naming the link", () => {
  const r = rig();
  const shim = ghShim();
  try {
    finishedOrigin(r, shim);
    const lent = tree(r, "wt-lent");
    age(lent);
    const root = temporaryRoot(r);
    const link = join(root, "rmd-fix-preflight-abc", "node_modules");
    mkdirSync(dirname(link));
    symlinkSync(join(lent, "node_modules"), link);

    const out = pass(r, temporaryEnv(shim, root));
    has(out, `KEEP ${lent}: held unit linked from ${link}`);
    assertDepsKept(lent, out);
    assert.equal(registered(r.repo, lent), true, out);
  } finally { drop(r); rmSync(shim.dir, { recursive: true, force: true }); }
});

test("W1-T16476 criterion 2: an unreadable temporary root keeps every derived tree", () => {
  const r = rig();
  const shim = ghShim();
  try {
    finishedOrigin(r, shim);
    const first = tree(r, "wt-first");
    const second = tree(r, "wt-second");
    for (const p of [first, second]) age(p);
    const root = temporaryRoot(r);
    // The link walk of the planted root fails as a find on an unreadable folder does; every other walk is the real one.
    const find = executable(join(r.fx.root, "shims", "find-unreadable"), `case "$*" in
  *"${root}"*"-type l"*) echo "find: '${root}': Input/output error" >&2; exit 1 ;;
esac
args=(); for arg; do if [ "$arg" = -cmin ]; then args+=(-mmin); else args+=("$arg"); fi; done
exec find "\${args[@]}"`);

    const out = pass(r, temporaryEnv(shim, root, { RMD_CLEANUP_FIND: find }));
    for (const wt of [first, second]) {
      has(out, `KEEP ${wt}: linked consumer scan failed (unknown)`);
      assertDepsKept(wt, out);
      assert.equal(registered(r.repo, wt), true, out);
    }
  } finally { drop(r); rmSync(shim.dir, { recursive: true, force: true }); }
});

test("W1-T16476 criterion 3: the temporary-root scan keeps only the tree a link names and still reclaims the idle tree it does not", () => {
  const r = rig();
  const shim = ghShim();
  try {
    finishedOrigin(r, shim);
    const lent = tree(r, "wt-lent");
    const idle = tree(r, "wt-idle");
    for (const p of [lent, idle]) age(p);
    const root = temporaryRoot(r);
    const link = join(root, "rmd-merged-typecheck-xyz", "node_modules");
    mkdirSync(dirname(link));
    symlinkSync(join(lent, "node_modules"), link);

    const out = pass(r, temporaryEnv(shim, root));
    has(out, `KEEP ${lent}: held unit linked from ${link}`);
    assertDepsKept(lent, out);
    assert.equal(registered(r.repo, lent), true, out);
    has(out, `PRUNE ${join(idle, "node_modules")}: `);
    assert.equal(existsSync(join(idle, "node_modules")), false, out);
    assert.equal(existsSync(idle), false, out);
    assert.equal(registered(r.repo, idle), false, out);
  } finally { drop(r); rmSync(shim.dir, { recursive: true, force: true }); }
});
