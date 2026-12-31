import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function snapshot(path: string): unknown {
  const stat = lstatSync(path);
  if (stat.isDirectory()) return [stat.mtimeMs, readdirSync(path).sort().map((name) => [name, snapshot(join(path, name))])];
  if (stat.isSymbolicLink()) return stat.mtimeMs;
  return [stat.mtimeMs, readFileSync(path)];
}

test("W1-T17606 criterion 2: test/deploy/mac-janitor-checkout-health.test.ts logs checkout warnings with evidence and preserves the fixtures", (t) => {
  const root = realpathSync(ownedFixtureDir(t, "janitor-checkout-health").dir);
  const home = join(root, "account");
  const repos = join(home, "Remudero", "repos");
  const logs = join(root, "logs");
  const bin = join(root, "bin");
  const scratch = join(root, "scratch");
  for (const path of [repos, logs, bin, scratch]) mkdirSync(path, { recursive: true });
  const clone = (name: string) => originWithClone(join(repos, name), { scope: t, seed: { "local.txt": "base" } }).clone;
  const healthy = clone("healthy");
  const missing = clone("missing");
  unlinkSync(join(missing.dir, ".git", "index"));
  const empty = clone("empty");
  empty.git("read-tree", "--empty");
  const outside = gitRepo({ scope: t });
  const external = join(realpathSync(outside.dir), ".git", "objects");
  const borrower = join(repos, "borrower");
  outside.git("clone", "--quiet", "--shared", outside.dir, borrower);
  const alias = join(home, "external store");
  symlinkSync(external, alias);
  const alt = join(borrower, ".git", "objects", "info", "alternates");
  writeFileSync(alt, JSON.stringify(relative(dirname(dirname(alt)), alias)) + "\n");
  assert.equal(outside.git("-C", borrower, "cat-file", "-t", "HEAD"), "commit");
  const base = healthy.git("rev-parse", "HEAD");
  const blocked = healthy.addWorktree(join(healthy.dir, ".git", "operator-plan-workspaces", "blocked"), "blocked", base);
  const unrelated = healthy.addWorktree(join(home, "Remudero", "worktrees", "unrelated"), "unrelated", base);
  writeFileSync(join(blocked.dir, "local.txt"), "save my work");
  writeFileSync(join(unrelated.dir, "extra.txt"), "unrelated local work");
  writeFileSync(join(healthy.dir, "local.txt"), "incoming");
  healthy.git("add", "local.txt");
  healthy.git("commit", "-qm", "incoming");
  const upstream = healthy.git("rev-parse", "HEAD");
  healthy.git("update-ref", "refs/remotes/origin/main", upstream);
  const now = Number(healthy.git("show", "-s", "--format=%ct", upstream)) + 86_401;
  const native = (name: "git" | "date") => execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
  const calls = join(logs, "git.calls");
  writeFileSync(join(bin, "git"), `#!/bin/sh
printf '%s\\n' "$*" >> "${calls}"
exec "${native("git")}" "$@"
`, { mode: 0o755 });
  writeFileSync(join(bin, "date"), `#!/bin/sh
if [ "$*" = "+%s" ]; then echo ${now}; else exec "${native("date")}" "$@"; fi
`, { mode: 0o755 });
  const log = join(logs, "janitor.log");
  const before = [snapshot(repos), snapshot(unrelated.dir), snapshot(external)];
  const run = spawnSync("bash", [join(REPO_ROOT, "deploy", "mac", "remudero-janitor.sh"), "--dry-run"], {
    env: {
      ...process.env, HOME: home, PATH: bin + ":" + process.env.PATH, TMPDIR: scratch,
      REMUDERO_JANITOR_ACCOUNT_HOME: home, REMUDERO_JANITOR_SCAN_ROOTS: scratch,
      REMUDERO_JANITOR_DIRECTORY_ROOTS: scratch, REMUDERO_JANITOR_LOG: log,
      REMUDERO_JANITOR_DECISION_LOG: join(logs, "decisions.tsv"), REMUDERO_JANITOR_NESTED_ROOT: scratch,
    },
    encoding: "utf8", timeout: 60_000,
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr + run.stdout);
  const warningLines = readFileSync(log, "utf8").split("\n").filter((line) => line.includes("WARN checkout-"));
  const warning = (kind: string, path: string) => warningLines.find((line) => line.includes(`WARN checkout-${kind} ${path}:`)) ?? "";
  assert.match(warning("index", missing.dir), /index is missing with a populated HEAD.*tracked edits.*index-only reset to HEAD/);
  assert.match(warning("index", empty.dir), /index has zero entries with a populated HEAD/);
  const borrowing = warning("alternate", borrower);
  assert.ok(borrowing.includes(external), warningLines.join("\n"));
  assert.match(borrowing, /outside the approved owner boundary.*repack -a.*only after verifying local connectivity independently/);
  const stale = warning("update-blocked", blocked.dir);
  assert.ok(stale.includes(upstream), warningLines.join("\n"));
  assert.match(stale, /86401s.*predicted overwrite conflict.*local\.txt.*Preserve the local work.*before retrying/);
  assert.equal(warningLines.length, 4, warningLines.join("\n"));
  assert.doesNotMatch(readFileSync(calls, "utf8"), /(?:^| )(?:pull|fetch|reset|repack|update-index|update-ref)(?: |$)/m);
  assert.deepEqual([snapshot(repos), snapshot(unrelated.dir), snapshot(external)], before);
});
