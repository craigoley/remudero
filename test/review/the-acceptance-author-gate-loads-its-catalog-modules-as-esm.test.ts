import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/**
 * The gate's default catalog loader used a createRequire()-made `require` of src/lib/*.ts. In any process that holds
 * the src graph as ESM, that compiles the graph a second time as CommonJS, and tsx substitutes `import.meta` with a
 * define esbuild names `<define:import.meta>` — under coverage, `SF:src/lib/<define:import.meta>` (W1-T421, #11757).
 * The default loader now `import()`s the same modules, so every read here runs in a child process whose coverage
 * report this suite inspects.
 */

const taskId = "W1-T900977";
const GATE_URL = new URL(`file://${join(REPO_ROOT, "scripts", "acceptance-author-gate.mjs")}`).href;
const REVIEW_PATH = join(REPO_ROOT, "src", "cli", "commands", "review.ts");

/** A child that reads one ops record through the gate: `default` takes the gate's own loader, `linked` is the
 *  `rmd review` path (readOpsScopeForReview, which hands the gate the modules review.ts links statically). */
const PROBE = `import { createHash } from "node:crypto";
import { readOpsScopeAtMergeBase } from ${JSON.stringify(GATE_URL)};
import { readOpsScopeForReview } from ${JSON.stringify(REVIEW_PATH)};
const [mode, kind, root, mergeBase, stateDir, taskId] = JSON.parse(process.argv[2]);
const prefix = "repos/fixture/ops";
const commit = "a".repeat(40), rootTree = "b".repeat(40), planTree = "c".repeat(40), shardTree = "d".repeat(40);
const responses = new Map();
const tree = (path, sha) => ({ path, sha, type: "tree", mode: "040000" });
const blob = (path, value) => {
  const bytes = Buffer.from(value);
  const sha = createHash("sha1").update("blob " + bytes.length + "\\0").update(bytes).digest("hex");
  responses.set(prefix + "/git/blobs/" + sha, { sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
  return { path, sha, type: "blob", mode: "100644" };
};
const record = (id) => "- id: " + id + "\\n  title: Fixture implementation\\n  repo: remudero\\n  type: implement\\n  status: queued\\n" +
  "  verify: auto\\n  risk: low\\n  depends_on: []\\n  files: [a]\\n";
const shard = kind === "found" ? record(taskId) : record("W1-T900001");
responses.set(prefix, { id: 14831, full_name: "fixture/ops", default_branch: "main" });
responses.set(prefix + "/git/commits/" + commit, { sha: commit, tree: { sha: rootTree } });
responses.set(prefix + "/git/trees/" + rootTree, { sha: rootTree, truncated: false, tree: [tree("plan", planTree)] });
responses.set(prefix + "/git/trees/" + planTree, { sha: planTree, truncated: false,
  tree: [blob("tasks.yaml", "[]\\n"), tree("tasks.d", shardTree)] });
responses.set(prefix + "/git/trees/" + shardTree, { sha: shardTree, truncated: false, tree: [blob("W1-T900001-fixture.yaml", shard)] });
const api = async (path) => {
  if (path === prefix + "/git/ref/heads/main") return { object: { type: "commit", sha: commit } };
  // An unreadable record: the ops history at the merge base is unavailable.
  if (path.startsWith(prefix + "/commits?")) return kind === "unreadable" ? [] : [{ sha: commit }];
  if (!responses.has(path)) throw new Error("unexpected read " + path);
  return responses.get(path);
};
const scope = mode === "default"
  ? await readOpsScopeAtMergeBase(taskId, mergeBase, root, stateDir, api)
  : await readOpsScopeForReview(taskId, mergeBase, root, stateDir, api);
console.log("SCOPE " + JSON.stringify(scope));
`;

type Scope = { outcome: string; files?: string[] };

/** One merge base in a throwaway repository and a state dir naming the fixture ops destination. */
function fixture(t: TestContext) {
  const repo = gitRepo({ scope: t, seedCommit: true });
  const stateDir = join(repo.dir, "state");
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: "fixture/ops", kinds: ["task"] }));
  const { dir } = ownedFixtureDir(t, "w16377-probe");
  const probe = join(dir, "probe.mjs");
  writeFileSync(probe, PROBE);
  return { root: repo.dir, stateDir, mergeBase: repo.git("rev-parse", "HEAD"), probe, dir };
}

/** Run the probe under `node --import tsx`; `coverage` set means NODE_V8_COVERAGE collects it, "" blanks the session's. */
function run(f: ReturnType<typeof fixture>, mode: "default" | "linked", kind: string, coverage: string) {
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const child = spawnSync(process.execPath, ["--enable-source-maps", "--import", "tsx", f.probe,
    JSON.stringify([mode, kind, f.root, f.mergeBase, f.stateDir, taskId])],
  { cwd: REPO_ROOT, env: { ...env, NODE_V8_COVERAGE: coverage }, encoding: "utf8", timeout: 120_000 });
  assert.equal(child.status, 0, child.stderr.slice(-1000));
  const line = child.stdout.split("\n").find((l) => l.startsWith("SCOPE "));
  assert.ok(line, `the probe answered: ${child.stdout.slice(-400)}`);
  return JSON.parse(line.slice("SCOPE ".length)) as Scope;
}

test("W1-T16377 criterion 1: the gate's default catalog loader plants no <define:import.meta> coverage record and still maps task-lookup", (t) => {
  const f = fixture(t);
  const coverage = join(f.dir, "coverage");
  assert.deepEqual(run(f, "default", "found", coverage), { outcome: "found", files: ["a"] });
  const mapped: string[] = [];
  const sources: string[] = [];
  for (const name of readdirSync(coverage)) {
    const report = JSON.parse(readFileSync(join(coverage, name), "utf8")) as
      { "source-map-cache"?: Record<string, { data?: { sources?: string[] } }> };
    for (const [url, entry] of Object.entries(report["source-map-cache"] ?? {})) {
      if (url.includes("src/lib/task-lookup.ts")) mapped.push(url);
      sources.push(...(entry.data?.sources ?? []));
    }
  }
  // The positive control: the report did map the module the default loader reads, so an empty `define` list is a finding.
  assert.ok(mapped.length > 0, "the coverage report mapped src/lib/task-lookup.ts, or this check saw nothing");
  assert.deepEqual(sources.filter((source) => source.includes("define:import.meta")), [],
    "the default loader must not compile the src graph as CommonJS");
});

test("W1-T16377 criterion 2: the default loader returns the scope the statically linked modules return, for found, absent and unreadable", (t) => {
  const f = fixture(t);
  const expected: Record<string, Scope> = {
    found: { outcome: "found", files: ["a"] },
    absent: { outcome: "absent" },
    unreadable: { outcome: "unreadable" },
  };
  for (const [kind, scope] of Object.entries(expected)) {
    const linked = run(f, "linked", kind, "");
    assert.deepEqual(linked, scope, `${kind}: the linked path answers the fixture's scope`);
    assert.deepEqual(run(f, "default", kind, ""), linked, `${kind}: the default loader answers the same`);
  }
});
