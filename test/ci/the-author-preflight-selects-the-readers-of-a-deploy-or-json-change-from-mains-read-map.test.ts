import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  buildReadMap, isReadMappedPath, readAffectedSuitesInput, readMapCanNarrow, readMapPathProblem, readMapProblem, selectAffectedSuites,
  type AffectedSelection, type AffectedSuitesInput, type ReadMapInput,
} from "#src/lib/affected-suites.js";
import { IMPACT_MAP_STALENESS_BOUND } from "#src/lib/test-impact-map.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Fetched = { path?: string; problem?: string };
type FetchReadMap = (request: { root: string }) => Fetched;
type Child = { status: number | null; stdout?: string; stderr?: string; signal?: string; error?: Error & { code?: string } };
// @ts-expect-error The script is outside the repository's TypeScript project.
const author = (await import("#scripts/preflight-author.mjs")) as {
  main: (argv: string[], deps: { root: string; fetchReadMap?: FetchReadMap }) => number;
  authorSelection: (root: string, changed: string[], range: string, spawn?: unknown, deps?: { fetchReadMap: FetchReadMap }) => AffectedSelection;
  nightlyReadMap: (request: { root: string; testRunner?: boolean; fetch?: (request: object) => Fetched }) => Fetched;
  fetchNightlyArtifact: (request: {
    root: string; artifact: string; file: string; cacheDir?: string; boundMs?: number; spawn?: (...args: unknown[]) => Child;
  }) => Fetched;
  NIGHTLY_ARTIFACT_BOUND_MS: number;
};
// @ts-expect-error The script is outside the repository's TypeScript project.
const ciSelector = (await import("#scripts/select-affected-suites.mjs")) as { main: (argv: string[], deps: { root: string; summaryPath?: string }) => number };

const UNIT = "deploy/recycle-container.sh";
/** One import line, built from segments so this file holds no relative specifier. */
const imports = (...segments: string[]) => `import { x } from "${segments.join("/")}";\n`;

/** Each suite's text. A suite under UNKNOWN has unknown descriptor coverage in the map; test/reader.test.ts read the unit. */
const NAMING = {
  "test/unknown-path.test.ts": `run(join(ROOT, "${UNIT}"));\n`,
  "test/unknown-file.test.ts": 'run(join(DIR, "recycle-container.sh"));\n',
  "test/unknown-folder.test.ts": 'run(join(ROOT, "deploy", name));\n',
  "test/unknown-slash.test.ts": "run(`${ROOT}/deploy`);\n",
  "test/unknown-helper.test.ts": imports(".", "helpers", "unit.js"),
};
const UNKNOWN = { ...NAMING, "test/unknown-silent.test.ts": 'run("redeployed");\n' };
const KNOWN = {
  "test/reader.test.ts": "export {};\n",
  "test/known-namer.test.ts": `const prose = "${UNIT}";\n`,
  "test/leaf.test.ts": imports("..", "src", "leaf.js"),
  "test/changed.test.ts": "export {};\n",
};
const TREE: Record<string, string> = {
  "src/leaf.ts": "export const x = 1;\n",
  "test/helpers/unit.ts": 'export const x = join(ROOT, "deploy/units");\n',
  ...UNKNOWN, ...KNOWN,
};
const mapOf = (sha: string) => buildReadMap([
  ...Object.keys(UNKNOWN).map((suite) => ({ suite, reads: [], listed: [], unknownDescriptors: true })),
  ...Object.keys(KNOWN).map((suite) => ({ suite, reads: suite === "test/reader.test.ts" ? [UNIT, "settings/old.json"] : [], listed: [], unknownDescriptors: false })),
], { sha });
const SHA = "a".repeat(40);
const readMap = (over: Partial<ReadMapInput> = {}): ReadMapInput => ({ map: mapOf(SHA), drift: { distance: 1, changedSinceMap: [] }, ...over });
const select = (changed: string[], over: Partial<AffectedSuitesInput> = {}, files = TREE) =>
  selectAffectedSuites(changed, { files: new Map(Object.entries(files)), pathReaders: [], symbolSuites: [], ...over });

/** A real repository: `main` holds TREE, the branch makes `change`, and `map` writes main's map where a fetch would. */
function fixture(t: TestContext, change: (write: (path: string, text: string) => void, root: string) => void) {
  const repo = gitRepo({ kind: "author-read-map", seedCommit: false, scope: t });
  const root = repo.dir;
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  for (const [path, text] of Object.entries({ ...TREE, [UNIT]: "echo 1\n", "settings/old.json": '{"a":1,"b":2,"c":3}\n', "package.json": "{}\n",
    ".tool/settings/x.json": "{}\n", ".nvmrc": `${process.versions.node}\n`, ".gitignore": "node_modules\ncoverage\n" })) write(path, text);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  repo.git("add", ".");
  repo.git("commit", "-m", "test: baseline");
  repo.git("remote", "add", "origin", root);
  const base = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "-b", "run-unfiled-1");
  change(write, root);
  repo.git("add", "-A", ".");
  repo.git("commit", "-m", "fix: change");
  const path = join(ownedFixtureDir(t, "read-map-cache").dir, "read-map.json");
  const map = (sha = base) => { writeFileSync(path, JSON.stringify(mapOf(sha))); return path; };
  const dryRun = (fetchReadMap: FetchReadMap) => {
    const logged = t.mock.method(console, "log", () => {});
    const status = author.main(["--dry-run"], { root, fetchReadMap });
    const output = logged.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
    logged.mock.restore();
    return { status, output, receipt: JSON.parse(readFileSync(join(root, "coverage/preflight-author.json"), "utf8")) as Record<string, unknown> };
  };
  return { root, base, map, dryRun, git: repo.git };
}

test("W1-T12505 criterion 2: a changed deploy/ file makes the author read main's nightly read map from its cache file", (t) => {
  const f = fixture(t, (write) => write(UNIT, "echo 2\n"));
  const asked: string[] = [];
  const { status, receipt, output } = f.dryRun(({ root }) => { asked.push(root); return { path: f.map() }; });
  assert.equal(status, 0);
  assert.deepEqual(asked, [f.root], "the map is fetched once, for this checkout");
  assert.equal(receipt.readMapSha, f.base);
  assert.equal(receipt.readMapFallback, undefined);
  assert.match(output, new RegExp(`author read map: ${f.base} chose the suites`));

  // Only a path the map could narrow is worth a fetch: never a code, prose, root-level or dot-directory path.
  const none = () => assert.fail("no fetch for a path the map cannot narrow");
  for (const path of ["src/leaf.ts", "package.json", ".tool/settings/x.json", "scripts/table.json", ".github/workflows/ci.yml", "packages/a/b.json"]) {
    assert.equal(readMapCanNarrow(path), false, path);
    author.authorSelection(f.root, [path], `${f.base}...HEAD`, undefined, { fetchReadMap: none });
  }
  for (const path of [UNIT, "settings/old.json"]) assert.ok(isReadMappedPath(path) && readMapCanNarrow(path), path);
});

test("W1-T12505 criterion 3: a deploy/ change selects the map's readers, the unknown suites that name it, the changed tests and the modelled rest", (t) => {
  const f = fixture(t, (write) => {
    write(UNIT, "echo 2\n");
    write("src/leaf.ts", "export const x = 2;\n");
    write("test/changed.test.ts", "export const changed = 1;\n");
  });
  const { status, receipt } = f.dryRun(() => ({ path: f.map() }));
  assert.equal(status, 0);
  assert.notEqual(receipt.selection, "bounded-fallback");
  assert.equal(receipt.readMapSha, f.base);
  // The unknown suite that names nothing, and the known suite that names the file but never read it, are left out.
  assert.deepEqual(receipt.suites, [...Object.keys(NAMING), "test/reader.test.ts", "test/leaf.test.ts", "test/changed.test.ts"].sort());
  const reasons = (receipt.reasons as string[]).join("\n");
  assert.match(reasons, /test\/reader\.test\.ts: read deploy\/recycle-container\.sh \(read map\)/);
  assert.match(reasons, /test\/unknown-folder\.test\.ts: its reads are not all recorded, and it names deploy\/recycle-container\.sh/);
});

test("W1-T12505: a renamed json file still selects the suites that read it at its old path", (t) => {
  const f = fixture(t, (_write, root) => renameSync(join(root, "settings/old.json"), join(root, "settings/new.json")));
  const { receipt } = f.dryRun(() => ({ path: f.map() }));
  assert.deepEqual(receipt.changedFiles, ["settings/new.json"], "git lists a rename by its new path alone");
  assert.deepEqual(receipt.suites, ["test/reader.test.ts"]);

  // A rename out of a path no map can speak for keeps the full run.
  const g = fixture(t, (_write, root) => renameSync(join(root, "package.json"), join(root, "settings/package.json")));
  const moved = g.dryRun(() => ({ path: g.map() }));
  assert.equal(moved.receipt.selection, "bounded-fallback");
  assert.match(String(moved.receipt.readMapFallback), /a child tool may read package\.json/);

  // Renames that cannot be read leave the map unused.
  const unread = author.authorSelection(f.root, ["settings/new.json"], "no-such-ref...HEAD", undefined, { fetchReadMap: () => assert.fail("not asked") });
  assert.equal(unread.fullRun, true);
});

test("W1-T12505 criterion 4: a map that cannot speak gives today's selection and the receipt names why", (t) => {
  const f = fixture(t, (write) => write(UNIT, "echo 2\n"));
  const orphan = f.git("commit-tree", "HEAD^{tree}", "-m", "unrelated");
  const cases: Array<[() => Fetched, RegExp]> = [
    [() => ({ problem: "GitHub did not answer" }), /^no read map \(GitHub did not answer\)$/],
    [() => ({ path: join(f.root, "absent.json") }), /^no read map \(read map .* unreadable: .*ENOENT/],
    [() => ({ path: f.map(orphan) }), /is not an ancestor of the base/],
  ];
  for (const [fetched, why] of cases) {
    const { receipt, output } = f.dryRun(fetched);
    assert.equal(receipt.selection, "bounded-fallback");
    // W1-T12507: without a usable map the author bounds today's full run to the suites whose text names the unit.
    assert.deepEqual(receipt.suites, ["test/known-namer.test.ts", "test/unknown-path.test.ts"], "the suites naming the unit, as without a map");
    assert.match(String(receipt.readMapFallback), why);
    assert.equal(receipt.readMapSha, undefined);
    assert.match(output, /author read map: not used; /);
  }
  const stale = select([UNIT], { readMap: readMap({ drift: { distance: IMPACT_MAP_STALENESS_BOUND + 1, changedSinceMap: [] } }) });
  assert.equal(stale.fullRun, true);
  assert.match(stale.readMapFallback!, /past its bound of/);
  const unrecorded = { ...mapOf(SHA), unknownDescriptorSuites: undefined } as unknown as ReturnType<typeof mapOf>;
  assert.equal(readMapProblem(readMap({ map: unrecorded })), "read map records no descriptor coverage");

  // A root-level or dot-directory path, beside a path the map can speak for, still runs every suite.
  for (const path of ["package.json", ".tool/settings/x.json", "nested/.tool/x.json"]) {
    const full = select([UNIT, path], { readMap: readMap() });
    assert.equal(full.fullRun, true, path);
    assert.equal(full.readMapFallback, readMapPathProblem(mapOf(SHA), path));
    assert.ok(full.readMapFallback!.includes(`a child tool may read ${path} `), full.readMapFallback);
    assert.ok(full.reasons[0]!.includes(full.readMapFallback!), full.reasons[0]);
  }
  const complete = buildReadMap([{ suite: "test/reader.test.ts", reads: [], listed: [], unknownDescriptors: false }], { sha: SHA });
  assert.equal(readMapPathProblem(complete, "package.json"), undefined, "a map with no unknown suite speaks for it");
});

test("W1-T12505 criterion 5: invariant:read-map-only-narrows-the-author, CI's selector still runs every suite for the same change", (t) => {
  const f = fixture(t, (write) => write(UNIT, "echo 2\n"));
  const range = `${f.base}...HEAD`;
  const authored = author.authorSelection(f.root, [UNIT], range, undefined, { fetchReadMap: () => ({ path: f.map() }) });
  assert.equal(authored.fullRun, false, "control: the author's selection of this change is narrowed");
  const list = join(ownedFixtureDir(t, "ci-selector").dir, "changed.txt");
  writeFileSync(list, `${UNIT}\n`);
  const logged = t.mock.method(console, "log", () => {});
  assert.equal(ciSelector.main(["--changed-files", list, "--base", f.base], { root: f.root, summaryPath: undefined }), 0);
  const output = logged.mock.calls.map((call) => call.arguments.join(" ")).join("\n");
  logged.mock.restore();
  assert.match(output, /would run FULL of the suite for 1 changed file/);
  assert.match(output, /full run: deploy\/recycle-container\.sh is outside what the selector models \(the read map cannot speak for it: no read map supplied\)/);
});

test("W1-T12505 criterion 6: invariant:no-narrowing-past-unknown-reader, an unknown suite that names the path, its file name or a folder above it is selected", () => {
  const one = select([UNIT], { readMap: readMap() });
  for (const suite of Object.keys(NAMING)) {
    assert.ok(one.suites.includes(suite), `${suite} is in the floor`);
    assert.ok(one.narrow!.includes(suite), `${suite} is in the narrow arm the author runs`);
  }
  assert.ok(!one.suites.includes("test/unknown-silent.test.ts"), "a word that only contains the folder's name is no name");

  // A suite the map recorded in full is judged by its record, until it starts a child process.
  assert.ok(!one.suites.includes("test/known-namer.test.ts"));
  const spawner = { ...TREE, "test/known-namer.test.ts": `import { spawnSync } from "node:child_process";\nspawnSync("bash", ["${UNIT}"]);\n` };
  assert.ok(select([UNIT], { readMap: readMap() }, spawner).suites.includes("test/known-namer.test.ts"));

  // Each changed path is asked for itself, and every folder above a nested path counts.
  const files = { ...TREE, "test/unknown-silent.test.ts": 'run(join(ROOT, "config", "units"));\n' };
  const both = select([UNIT, "config/units/deep/a+b.json"], { readMap: readMap() }, files);
  assert.equal(both.readMapSha, SHA);
  assert.deepEqual(both.suites, [...Object.keys(UNKNOWN), "test/reader.test.ts"].sort());
});

test("W1-T12505 criterion 7: invariant:read-map-never-widens-past-the-floor, a path that forces no full run keeps today's selection", () => {
  const files = { ...TREE, "scripts/table.mjs": "export {};\n", "test/unknown-table.test.ts": 'run(join(ROOT, "scripts/table.json"));\n' };
  const map = buildReadMap([...mapOf(SHA).suites, "test/unknown-table.test.ts"].map((suite) =>
    ({ suite, reads: ["scripts/table.json", "src/leaf.ts"], listed: ["src", "scripts", "docs"], unknownDescriptors: true })), { sha: SHA });
  for (const changed of [["scripts/table.json"], ["src/leaf.ts"], ["docs/index.json"], ["test/changed.test.ts", "scripts/table.json"]]) {
    const today = select(changed, {}, files);
    const mapped = select(changed, { readMap: readMap({ map }) }, files);
    assert.equal(today.fullRun, false, changed.join());
    assert.deepEqual([mapped.suites, mapped.narrow, mapped.reasons], [today.suites, today.narrow, today.reasons], changed.join());
    assert.equal(mapped.readMapSha, undefined, "the map chose nothing");
    assert.equal(mapped.readMapFallback, "read map descriptor coverage is incomplete");
  }
  // Beside a path that does force one, the other path still adds only its floor.
  const beside = select([UNIT, "scripts/table.json"], { readMap: readMap() }, files);
  const alone = select([UNIT], { readMap: readMap() }, files);
  assert.deepEqual(beside.suites, alone.suites);
});

test("W1-T12505 criterion 8: replaying #19578 with every suite unknown selects no more than with no map", () => {
  // cb13ffce5d changed only this file: 279 suites at that commit without a map, 1,841 when the naming rule spoke for it.
  const changed = ["scripts/test-tier-manifest.json"];
  const input = readAffectedSuitesInput(REPO_ROOT, changed, { symbolSuites: [] });
  const suites = [...input.files.keys()].filter((path) => /^test\/.*\.test\.ts$/.test(path));
  const map = buildReadMap(suites.map((suite) => ({ suite, reads: [], listed: [], unknownDescriptors: true })), { sha: SHA });
  const today = selectAffectedSuites(changed, input);
  const replayed = selectAffectedSuites(changed, { ...input, readMap: { map, drift: { distance: 1, changedSinceMap: [] } } });
  assert.equal(today.fullRun, false);
  assert.ok(today.suites.length > 0 && today.suites.length < suites.length, `${today.suites.length} of ${suites.length}`);
  assert.deepEqual(replayed.suites, today.suites);
  assert.deepEqual(replayed.narrow, today.narrow);
  // Control: with the same map, a deploy/ change does select unknown suites by name.
  const deploy = selectAffectedSuites([UNIT], { ...input, readMap: { map, drift: { distance: 1, changedSinceMap: [] } } });
  assert.equal(deploy.fullRun, false);
  assert.ok(deploy.suites.length > 0 && deploy.suites.length < suites.length, `${deploy.suites.length} of ${suites.length}`);
});

/** The shared `gh` shim first on PATH: it lists run 9 then 8, and run 9 holds no artifact. */
function nightlyGh(t: TestContext) {
  const shim = ghShim([
    { when: "run list", stdout: '[{"databaseId":9},{"databaseId":8}]' },
    { when: "run download 9", stderr: "no valid artifacts found to download", exit: 1 },
  ]);
  const dir = ownedFixtureDir(t, "nightly-gh").dir;
  const before = { PATH: process.env.PATH, RMD_GH_CACHE_HOME: process.env.RMD_GH_CACHE_HOME, RMD_GH_SHARED_READ_GAP_MS: process.env.RMD_GH_SHARED_READ_GAP_MS };
  t.after(() => {
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  });
  Object.assign(process.env, { PATH: `${shim.dir}:${before.PATH}`, RMD_GH_CACHE_HOME: join(dir, "transport"), RMD_GH_SHARED_READ_GAP_MS: "0" });
  /** The real child, once the shim knows which folder this download asked for. */
  const spawn = (file: string, args: string[], opts: SpawnSyncOptionsWithStringEncoding) => {
    const request = JSON.parse(args.at(-1)!) as { args: string[] };
    if (request.args[1] === "download") {
      shim.addRoute({ when: "run download 8", writes: { path: join(request.args.at(-1)!, "read-map.json"), content: '{"run":8}' } });
    }
    return spawnSync(file, args, opts);
  };
  return { dir, calls: () => shim.calls(), spawn };
}

test("W1-T12505 criterion 9: the default nightly fetch goes through the GitHub transport and is off under the test runner", (t) => {
  const gh = nightlyGh(t);
  const f = fixture(t, (write) => write(UNIT, "echo 2\n"));
  // No fetch injected: the author falls back to today's selection, names why, and no `gh` is started.
  const off = author.authorSelection(f.root, [UNIT], `${f.base}...HEAD`);
  assert.equal(off.fullRun, true);
  assert.equal(off.readMapFallback, "no read map (the nightly read-map fetch is off under the test runner)");
  assert.deepEqual(gh.calls(), []);

  // Outside the runner the same default asks for main's read map; the fetch it calls is driven for real below.
  let request: object = {};
  assert.deepEqual(author.nightlyReadMap({ root: f.root, testRunner: false, fetch: (r) => { request = r; return { path: "p" }; } }), { path: "p" });
  assert.deepEqual(request, { root: f.root, artifact: "read-map", file: "read-map.json" });

  const cacheDir = join(gh.dir, "cache");
  mkdirSync(cacheDir);
  writeFileSync(join(cacheDir, "read-map-3-read-map.json"), "an older night's map");
  const ask = (over = {}) => author.fetchNightlyArtifact({ root: f.root, artifact: "read-map", file: "read-map.json", cacheDir, spawn: gh.spawn as never, ...over });
  const fetched = ask();
  assert.equal(readFileSync(fetched.path!, "utf8"), '{"run":8}', "the newest run that holds the artifact answers");
  assert.deepEqual(readdirSync(cacheDir), ["read-map-8-read-map.json"], "one map is kept and no download folder");
  assert.match(gh.calls()[0]!, /^run list --workflow coverage-nightly\.yml --branch main --status success /);
  // The transport stamps each read it paces; a `gh` spawned past it would leave no stamp here.
  assert.ok(readdirSync(join(gh.dir, "transport", "remudero")).some((name) => name.startsWith("gh-last-read")));
  const downloads = () => gh.calls().filter((call) => call.startsWith("run download 8")).length;
  assert.deepEqual([ask(), downloads()], [fetched, 1], "a cached map is not downloaded again");

  assert.match(ask({ artifact: "absent", file: "other.json", spawn: undefined }).problem!, /none in the newest 2 successful run\(s\) \(run 8: .*other\.json/);
});

test("W1-T12505: every way the nightly fetch fails is a named problem inside its bound", (t) => {
  const dir = ownedFixtureDir(t, "nightly-fetch").dir;
  const seen: Array<{ timeout: number; killSignal: string }> = [];
  const ask = (reply: Partial<Child>, over = {}) => author.fetchNightlyArtifact({
    root: dir, artifact: "read-map", file: "read-map.json", cacheDir: join(dir, "cache"),
    spawn: (...args) => { seen.push(args[2] as never); return { status: 0, stdout: "[]", ...reply }; }, ...over,
  });
  assert.match(ask({}).problem!, /^the nightly read-map artifact could not be fetched: none in the newest 0 successful run\(s\)$/);
  assert.equal(author.NIGHTLY_ARTIFACT_BOUND_MS, 60_000);
  assert.ok(seen[0]!.timeout > 0 && seen[0]!.timeout <= 60_000, "a read is given only the time that is left");
  assert.equal(seen[0]!.killSignal, "SIGKILL");
  assert.match(ask({ status: null, error: new Error("spawnSync node ETIMEDOUT") }).problem!, /ETIMEDOUT/);
  assert.match(ask({ status: 1, stderr: "HTTP 401" }).problem!, /HTTP 401$/);
  assert.match(ask({ status: null, stderr: "", signal: "SIGKILL" }).problem!, /ended SIGKILL$/);
  const reads = seen.length;
  assert.match(ask({}, { boundMs: 1 }).problem!, /its 1 ms bound passed$/);
  assert.equal(seen.length, reads, "nothing is started past the bound");
  symlinkSync(dir, join(dir, "link"));
  assert.match(ask({}, { cacheDir: join(dir, "link") }).problem!, /is not this account's folder$/);
});
