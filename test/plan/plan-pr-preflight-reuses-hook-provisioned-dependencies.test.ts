import assert from "node:assert/strict";
import fs, { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { planPrPreflightAllows, planPrPreflightAtCommit, planPrPreflightAtCommitAsync } from "#src/lib/plan-pr-emitter.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const proof = "test/plan/plan-pr-preflight-reuses-hook-provisioned-dependencies.test.ts";
const pr = { title: "chore(plan): fixture", body: "" };
const checks = { destinationStateDir: () => undefined, shardCensus: async () => ({ status: 0, output: "" }) };
const syncChecks = { ...checks, shardCensus: () => ({ status: 0, output: "" }) };
const lintScript = "scripts/lint-plan-precheck.mjs";
const taskIdScript = "scripts/task-id-existence-check.mjs";
const snapshotDependencies = `
const fs = require("node:fs");
function snapshot(tree) {
  const path = tree + "/node_modules";
  const entry = fs.lstatSync(path, { throwIfNoEntry: false });
  const contents = entry?.isSymbolicLink() ? fs.readlinkSync(path)
    : entry?.isFile() ? fs.readFileSync(path, "utf8")
    : entry?.isDirectory() ? fs.readdirSync(path).map(name => {
        const child = path + "/" + name;
        return fs.lstatSync(child).isSymbolicLink() ? [name, fs.readlinkSync(child)] : [name];
      }) : undefined;
  return { tree, inode: entry?.ino, contents };
}
`;

function put(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
}

function fixture(t: TestContext, options: { donor?: boolean; planOnly?: boolean; invalidParent?: boolean } = {}) {
  const root = realpathSync(ownedFixtureDir(t, "preflight-dependencies").dir);
  const repo = gitRepo({ scope: t });
  const unrelated = repo.addWorktree(join(root, "unrelated"), "unrelated");
  put(join(unrelated.dir, "keep"), "unrelated worktree");
  const registrations = repo.git("worktree", "list", "--porcelain").match(/^worktree .+$/gm);
  const seed = join(root, "seed", "node_modules");
  for (const pkg of ["tsx", "yaml"]) {
    put(join(seed, pkg, "package.json"), '{"type":"module","exports":"./index.js"}');
    put(join(seed, pkg, "index.js"), `export default "${pkg} from seed";\n`);
  }
  const donor = join(repo.dir, "node_modules");
  const hookTrace = join(root, "hook-trace");
  const startTrace = join(root, "check-starts");
  const checkTrace = join(root, "check-trace");
  const program = [
    "import { appendFileSync, lstatSync, readlinkSync } from 'node:fs';",
    "import { createRequire } from 'node:module';",
    "import { pathToFileURL } from 'node:url';",
    "const tree = process.cwd();",
    `appendFileSync(${JSON.stringify(startTrace)}, tree + '\\n');`,
    "const modules = tree + '/node_modules';",
    "const info = lstatSync(modules, { throwIfNoEntry: false });",
    `const row = { tree, script: process.argv[1], args: process.argv.slice(2), kind: !info ? "absent" : info.isSymbolicLink() ? "link" : "directory" };`,
    "if (row.kind === 'link') { row.target = readlinkSync(modules); row.inode = info.ino; }",
    // The default child launches from the selected code root. Resolve from the temporary tree
    // as well, to demonstrate that the hook's entries and the first parent's borrowed entries load.
    "if (info) {",
    "  const req = createRequire(tree + '/package.json');",
    "  row.loaded = await Promise.all(['tsx', 'yaml'].map(async name => (await import(pathToFileURL(req.resolve(name)).href)).default));",
    "}",
    `appendFileSync(${JSON.stringify(checkTrace)}, JSON.stringify(row) + '\\n');`,
  ].join("\n");
  const idProgram = program + `
if (process.argv.includes('--code-root') && ${!options.planOnly}) {
  console.error('task-id-existence: FAILED -- the following id(s) are cited under plan but resolve to NEITHER a reservation ref NOR a declared plan record:\\n  W1-T999');
  process.exitCode = 1;
}
`;
  put(join(repo.dir, "plan/tasks.yaml"), "[]\n");
  if (!options.planOnly) {
    put(join(repo.dir, lintScript), program);
    put(join(repo.dir, taskIdScript), idProgram);
  }
  if (options.invalidParent) put(donor, "occupied parent");
  repo.git("add", "--all");
  repo.git("commit", "-qm", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  if (options.invalidParent) repo.git("rm", "node_modules");
  put(join(repo.dir, "plan/tasks.yaml"), "# candidate\n[]\n");
  repo.git("commit", "-qam", "candidate");
  const sha = repo.git("rev-parse", "HEAD");
  if (options.donor) symlinkSync(seed, donor, "dir");

  return {
    repo, sha, seed, donor,
    codeRoot(): string {
      const code = join(root, "code");
      put(join(code, "package.json"), JSON.stringify({ scripts: { "lint-plan:fast": `node ${lintScript}` } }));
      put(join(code, lintScript), program);
      put(join(code, taskIdScript), idProgram);
      return code;
    },
    hook(layout: "packages" | "link" | "dangling" | "file" | "incomplete"): void {
      const script = `#!${process.execPath}
${snapshotDependencies}
const layout = ${JSON.stringify(layout)}, seed = ${JSON.stringify(seed)};
if (layout === "link") fs.symlinkSync(${JSON.stringify(donor)}, "node_modules", "dir");
else if (layout === "dangling") fs.symlinkSync(seed + "/missing", "node_modules", "dir");
else if (layout === "file") fs.writeFileSync("node_modules", "occupied");
else {
  fs.mkdirSync("node_modules");
  fs.symlinkSync(seed + "/tsx", "node_modules/tsx", "dir");
  if (layout === "packages") fs.symlinkSync(seed + "/yaml", "node_modules/yaml", "dir");
  else fs.mkdirSync("node_modules/yaml");
}
fs.appendFileSync(${JSON.stringify(hookTrace)}, JSON.stringify(snapshot(process.cwd())) + "\\n");
`;
      put(join(repo.dir, ".git/hooks/post-checkout"), script, 0o755);
    },
    hookEntries: (): Array<{ tree: string; inode: number }> =>
      readFileSync(hookTrace, "utf8").trim().split("\n").map(line => JSON.parse(line)),
    checkStarts: () => existsSync(startTrace) ? readFileSync(startTrace, "utf8").trim().split("\n") : [],
    observeRetirement(): () => unknown[] {
      const pathBefore = process.env.PATH ?? "";
      const trace = join(root, "retirement-trace");
      const bin = join(root, "bin");
      put(join(bin, "git"), `#!${process.execPath}
${snapshotDependencies}
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
if (args[2] === "worktree" && args[3] === "remove") {
  fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify(snapshot(args.at(-1))) + "\\n");
}
const result = spawnSync("git", args, { stdio: "inherit", env: { ...process.env, PATH: ${JSON.stringify(pathBefore)} } });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
`, 0o755);
      process.env.PATH = bin + delimiter + pathBefore;
      t.after(() => { process.env.PATH = pathBefore; });
      return () => readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
    },
    calls: (): Array<{ tree: string; kind: string; target?: string; inode?: number; loaded?: string[]; script: string }> =>
      existsSync(checkTrace) ? readFileSync(checkTrace, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [],
    assertRetired(trees: string[]): void {
      for (const tree of new Set(trees)) assert.equal(existsSync(dirname(tree)), false, tree);
      assert.deepEqual(repo.git("worktree", "list", "--porcelain").match(/^worktree .+$/gm), registrations);
      assert.equal(readFileSync(join(unrelated.dir, "keep"), "utf8"), "unrelated worktree");
      assert.equal(readFileSync(join(seed, "yaml/index.js"), "utf8"), 'export default "yaml from seed";\n');
      if (options.donor) assert.equal(readlinkSync(donor), seed);
      else assert.equal(lstatSync(donor, { throwIfNoEntry: false }), undefined);
    },
  };
}

test(`W1-T17266 criterion 1: ${proof} borrows an absent destination and preserves a dependency-free plan tree`, async t => {
  const f = fixture(t, { donor: true });
  const result = planPrPreflightAtCommit(f.repo.dir, f.sha, pr, syncChecks);
  assert.deepEqual(result, { ok: true, failures: [], unreadable: [] });
  const calls = f.calls();
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.kind, "link");
    assert.equal(call.target, f.donor);
    assert.deepEqual(call.loaded, ["tsx from seed", "yaml from seed"]);
  }
  f.assertRetired(calls.map(call => call.tree));

  const plan = fixture(t, { planOnly: true });
  const codeRoot = plan.codeRoot();
  const separate = await planPrPreflightAtCommitAsync(plan.repo.dir, plan.sha, { ...pr, codeRoot }, checks);
  assert.deepEqual(separate, { ok: true, failures: [], unreadable: [] });
  const separateCalls = plan.calls();
  assert.equal(separateCalls.length, 2);
  for (const call of separateCalls) {
    assert.equal(call.kind, "absent");
    assert.ok(call.script.startsWith(codeRoot + "/"));
  }
  plan.assertRetired(separateCalls.map(call => call.tree));
});

test(`W1-T17266 criterion 2: ${proof} uses hook-linked packages in both commit preflights and the first-parent read`, async t => {
  const f = fixture(t, { donor: true });
  f.hook("packages");
  assert.deepEqual(planPrPreflightAtCommit(f.repo.dir, f.sha, pr, syncChecks), { ok: true, failures: [], unreadable: [] });
  const codeRoot = f.codeRoot();
  const result = await planPrPreflightAtCommitAsync(f.repo.dir, f.sha, { ...pr, codeRoot }, checks);
  assert.deepEqual(result, { ok: true, failures: [], unreadable: [] });
  const [syncTree, asyncTree] = f.hookEntries().map(entry => entry.tree);
  const calls = f.calls();
  assert.equal(calls.length, 5);
  assert.deepEqual(calls.slice(0, 4).map(call => [call.tree, call.kind]), [
    [syncTree, "directory"], [syncTree, "directory"], [asyncTree, "directory"], [asyncTree, "directory"],
  ]);
  const parent = calls[4]!;
  assert.notEqual(parent.tree, asyncTree);
  assert.equal(parent.target, join(asyncTree!, "node_modules"));
  for (const call of calls) assert.deepEqual(call.loaded, ["tsx from seed", "yaml from seed"]);
  f.assertRetired(calls.map(call => call.tree));
});

test(`W1-T17266 criterion 2: ${proof} reuses a valid whole-directory link on successive preflights`, async t => {
  const f = fixture(t, { donor: true });
  f.hook("link");
  assert.equal(planPrPreflightAtCommit(f.repo.dir, f.sha, pr, syncChecks).ok, true);
  assert.equal((await planPrPreflightAtCommitAsync(f.repo.dir, f.sha, pr, checks)).ok, true);
  const calls = f.calls();
  assert.equal(calls.length, 4);
  const entries = new Map(f.hookEntries().map(entry => [entry.tree, entry.inode]));
  for (const call of calls) {
    assert.equal(call.kind, "link");
    assert.equal(call.target, f.donor);
    assert.equal(call.inode, entries.get(call.tree));
  }
  f.assertRetired([...entries.keys()]);
});

for (const [layout, reason] of [["dangling", /ENOENT/], ["file", /not a directory/], ["incomplete", /yaml/]] as const) {
  test(`W1-T17266 criterion 3: ${proof} refuses the ${layout} destination even with no donor`, async t => {
    const f = fixture(t);
    f.hook(layout);
    const retiredEntries = f.observeRetirement();
    const sync = planPrPreflightAtCommit(f.repo.dir, f.sha, pr, syncChecks);
    const awaited = await planPrPreflightAtCommitAsync(f.repo.dir, f.sha, pr, checks);
    const trees = f.hookEntries().map(entry => entry.tree);
    assert.equal(trees.length, 2);
    for (const [i, result] of [sync, awaited].entries()) {
      assert.equal(planPrPreflightAllows(result, { lane: "fixture", branch: "fixture" }), false);
      const finding = result.timedOut?.[0];
      assert.ok(finding?.couldNotRun);
      assert.ok(finding.firstLine.includes(join(trees[i]!, "node_modules")));
      assert.match(finding.firstLine, reason);
    }
    assert.deepEqual(f.checkStarts(), []);
    assert.deepEqual(retiredEntries(), f.hookEntries(), "borrowing preserves the hook's entry until Git removes the worktree");
    f.assertRetired(trees);
  });
}

test(`W1-T17266 criterion 3: ${proof} keeps the commit's red when the first parent's dependencies are invalid`, async t => {
  const f = fixture(t, { donor: true, invalidParent: true });
  f.hook("packages");
  const result = await planPrPreflightAtCommitAsync(f.repo.dir, f.sha, { ...pr, codeRoot: f.codeRoot() }, checks);
  assert.equal(result.ok, false);
  const output = result.failures[0]!.lines!.join("\n");
  assert.match(output, /W1-T999/);
  const failedParent = /preflight dependencies at (.+plan-pr-first-parent-.+\/tree)\/node_modules.*not a directory/.exec(output);
  assert.ok(failedParent, output);
  const commitTree = f.hookEntries()[0]!.tree;
  assert.deepEqual(f.checkStarts(), [commitTree, commitTree]);
  f.assertRetired([commitTree, failedParent[1]!]);
});

test(`W1-T17266 criterion 3: ${proof} validates an exclusive creation collision before reuse`, async t => {
  const f = fixture(t, { donor: true });
  const createLink = fs.symlinkSync;
  const destinations: string[] = [];
  let winnerInode: number | undefined;
  const createRacingLink: typeof createLink = (donor, destination, type) => {
    assert.equal(donor, f.donor);
    if (typeof destination !== "string") throw new Error("fixture expects a string path");
    destinations.push(destination);
    if (destinations.length === 1) {
      createLink(f.seed, destination, "dir");
      winnerInode = lstatSync(destination).ino;
    } else {
      writeFileSync(destination, "occupied", { flag: "wx" });
    }
    createLink(donor, destination, type);
  };
  const race = t.mock.method(fs, "symlinkSync", createRacingLink);
  syncBuiltinESMExports();
  try {
    const valid = planPrPreflightAtCommit(f.repo.dir, f.sha, pr, syncChecks);
    assert.deepEqual(valid, { ok: true, failures: [], unreadable: [] });
    const invalid = await planPrPreflightAtCommitAsync(f.repo.dir, f.sha, pr, checks);
    assert.equal(planPrPreflightAllows(invalid, { lane: "fixture", branch: "fixture" }), false);
    const finding = invalid.timedOut?.[0];
    assert.ok(finding);
    assert.ok(finding.firstLine.includes(destinations[1]!));
    assert.match(finding.firstLine, /not a directory/);
  } finally {
    race.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(destinations.length, 2);
  const calls = f.calls();
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.target, f.seed);
    assert.equal(call.inode, winnerInode);
  }
  assert.deepEqual(f.checkStarts(), [dirname(destinations[0]!), dirname(destinations[0]!)]);
  f.assertRetired(destinations.map(dirname));
});
