/**
 * W1-T18629 — a short CI run also takes the suites that EXECUTED the changed code, wherever few suites did.
 *
 * PR #23679 changed a function that a sweep suite reaches several calls deep. The short selection takes the suites
 * naming a changed symbol or one of its direct callers, so that suite was not picked, the PR was green, and main broke.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { parse as parseYaml } from "yaml";

import { selectAffectedSuites } from "#src/lib/affected-suites.js";
import { EXECUTED_SUITE_LIMIT, executedSuites, IMPACT_MAP_FORMAT, readExecutedSuites, type ImpactMap } from "#src/lib/test-impact-map.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error -- plain .mjs script, no type declarations
import * as script from "#scripts/select-executed-suites.mjs";
// @ts-expect-error -- plain .mjs script, no type declarations
import * as tiers from "#scripts/test-tier-manifest.mjs";

const owned: string[] = [];
after(() => { for (const path of owned) rmSync(path, { recursive: true, force: true }); });
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}executed-suites-`));
  owned.push(dir);
  return dir;
};

const DEEP = "test/deep.test.ts";
const LOADS = "test/loads.test.ts";
const GONE = "test/gone.test.ts";
/** rare() is lines 1-3, common() lines 5-7. */
const SOURCE = ["export function rare() {", "  return 1;", "}", "", "export function common() {", "  return 2;", "}", ""];
const many = Array.from({ length: EXECUTED_SUITE_LIMIT + 1 }, (_, i) => `test/many-${i}.test.ts`);
const suites = [DEEP, LOADS, GONE, ...many];
const all = suites.map((_, i) => i);
const mapAt = (sha: string): ImpactMap => ({
  format: IMPACT_MAP_FORMAT, sha, suites, orphanReports: 0,
  files: { "src/a.ts": { loadedBy: all, functions: [[1, 3, 0, 2], [5, 7, ...all]] }, "src/small.ts": { loadedBy: [1], functions: [] } },
});
const text = { base: () => undefined, head: () => undefined };
const edit = (path: string, hunk: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${hunk}\n-x\n+y\n`;

test("W1-T18629 criterion 1: a changed function picks the suites that executed it, and one that more suites ran than the limit picks none", () => {
  const map = mapAt("s");
  assert.deepEqual(executedSuites(edit("src/a.ts", "@@ -2 +2 @@"), map, text), [DEEP, GONE]);
  assert.deepEqual(executedSuites(edit("src/a.ts", "@@ -6 +6 @@"), map, text), []);
  assert.equal(executedSuites(edit("src/a.ts", "@@ -6 +6 @@"), map, text, suites.length).length, suites.length, "the limit alone withheld them");
  assert.deepEqual(executedSuites(edit("src/small.ts", "@@ -9 +9 @@"), map, text), [LOADS], "outside every function: the module's loaders");
  assert.deepEqual(executedSuites(edit("src/a.ts", "@@ -4 +4 @@"), map, text), [], "a module every suite loads says nothing");
  assert.deepEqual(executedSuites(edit("src/unseen.ts", "@@ -1 +1 @@"), map, text), []);
});

/** A repo whose first commit the map describes; main then moved the function down, and HEAD edits it. */
function movedSource() {
  const repo = gitRepo({ kind: "executed-suites" });
  owned.push(repo.dir);
  const write = (path: string, body: string) => { mkdirSync(join(repo.dir, path, ".."), { recursive: true }); writeFileSync(join(repo.dir, path), body); };
  const commit = (message: string) => { repo.git("add", "-A"); repo.git("commit", "-qm", message); return repo.git("rev-parse", "HEAD").trim(); };
  write("src/a.ts", SOURCE.join("\n"));
  for (const s of [DEEP, LOADS]) write(s, "export {};\n");
  const sha = commit("mapped");
  write("src/a.ts", ["// one", "// two", "// three", "// four", ...SOURCE].join("\n"));
  commit("main moved it");
  write("src/a.ts", ["// one", "// two", "// three", "// four", ...SOURCE].join("\n").replace("return 1", "return 10"));
  commit("the change");
  const out = scratch();
  writeFileSync(join(out, "map.json"), JSON.stringify(mapAt(sha)));
  writeFileSync(join(out, "changed.txt"), "src/a.ts\n");
  writeFileSync(join(out, "selected.txt"), `${LOADS}\n`);
  return { dir: repo.dir, out, map: join(out, "map.json") };
}

test("W1-T18629 criterion 2: a file that main moved after the map was taken is still placed on the map's own lines", () => {
  const { dir, map, out } = movedSource();
  assert.deepEqual(readExecutedSuites(dir, map, ["src/a.ts"]), { suites: [DEEP, GONE] });
  assert.deepEqual(readExecutedSuites(dir, map, ["docs/x.md", "src/new.ts"]), { suites: [] }, "nothing the map knows changed");
  assert.match(readExecutedSuites(dir, join(out, "absent.json"), ["src/a.ts"]).problem!, /no impact map at/);
  writeFileSync(map, JSON.stringify(mapAt("0".repeat(40))));
  const lost = readExecutedSuites(dir, map, ["src/a.ts"]);
  assert.deepEqual(lost.suites, []);
  assert.match(lost.problem!, /git could not compare HEAD/);
});

test("a comment edited in a source over 1 MiB, as src/run-task.ts is, picks nothing", () => {
  const repo = gitRepo({ kind: "executed-suites-big" });
  owned.push(repo.dir);
  const big = (note: string) => `export function rare() {\n  // ${note}\n  return 1;\n}\n${"// filler line\n".repeat(90_000)}`;
  mkdirSync(join(repo.dir, "src"));
  const commit = (note: string) => {
    writeFileSync(join(repo.dir, "src/big.ts"), big(note));
    repo.git("add", "-A");
    repo.git("commit", "-qm", note);
    return repo.git("rev-parse", "HEAD").trim();
  };
  const map = join(scratch(), "map.json");
  writeFileSync(map, JSON.stringify({ ...mapAt(commit("before")), files: { "src/big.ts": { loadedBy: [0], functions: [[1, 4, 0]] } } }));
  commit("after");
  assert.deepEqual(readExecutedSuites(repo.dir, map, ["src/big.ts"]), { suites: [] });
});

test("W1-T18629 criterion 4: each added suite runs in exactly one shard, and a selected or deleted one is not added", () => {
  const { dir, out, map } = movedSource();
  const run = (over: Record<string, string> = {}) => {
    const printed: string[] = [];
    const said: string[] = [];
    const flags = { "changed-files": join(out, "changed.txt"), selected: join(out, "selected.txt"), "impact-map": map, ...over };
    const status = script.main(Object.entries(flags).flatMap(([k, v]) => [`--${k}`, v]), { root: dir, out: (s: string) => printed.push(s), err: (s: string) => said.push(s) });
    return { status, printed, said: said.join("\n") };
  };
  const first = run();
  assert.deepEqual(first.printed, [DEEP], "the deleted suite runs nowhere");
  const placed = [1, 2, 3].flatMap((index) => tiers.selectPlanReadingShard(`${LOADS}\n`, [DEEP, LOADS], { thresholdMs: 1, files: {} },
    { index, count: 3 }, { workers: 3, alsoText: `${first.printed.join("\n")}\n` }).files as string[]);
  assert.deepEqual(placed.sort(), [DEEP, LOADS], "one shard runs it");
  assert.match(first.said, /EXECUTED-SUITES: \{"added":1/);
  writeFileSync(join(out, "selected.txt"), `${DEEP}\n`);
  assert.deepEqual(run().printed, [], "a suite the short run already takes");
  const none = run({ "impact-map": join(out, "absent.json") });
  assert.equal(none.status, 0);
  assert.deepEqual(none.printed, []);
  assert.match(none.said, /"problem":"no impact map at/);
  assert.equal(run({ selected: "" }).status, 2);
});

test("W1-T18629 criterion 3: the coverage shard adds the executed suites to its short selection, and keeps that selection when they cannot be read", () => {
  const doc = parseYaml(readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8")) as { jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }> };
  const step = doc.jobs["coverage-ratchet"]!.steps.find((s) => s.name?.startsWith("Test with coverage"))!.run!;
  const from = step.indexOf(": > coverage-executed-suites.txt");
  const block = step.slice(from, step.indexOf('echo "$SELECTION" > coverage-selection.txt')).replace(/\nfi\s*$/, "\n").replaceAll("${{ matrix.shard }}", "7");
  const drive = (map: boolean, answer: string) => {
    const dir = scratch();
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "impact-map"));
    if (map) writeFileSync(join(dir, "impact-map/test-impact-map.json"), "{}");
    writeFileSync(join(dir, "coverage-narrow-suites.txt"), "test/short.test.ts\n");
    writeFileSync(join(dir, "bin/node"), `#!/usr/bin/env bash\ncase "$*" in\n  *--select-candidates*--shard\\ 7/24*--also\\ coverage-executed-suites.txt*) echo test/short.test.ts; cat coverage-executed-suites.txt ;;\n  *select-executed-suites.mjs*) ${answer} ;;\nesac\n`);
    chmodSync(join(dir, "bin/node"), 0o755);
    const r = spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", `SELECTION=all\n${block}\necho "SELECTION=$SELECTION"`], {
      cwd: dir, encoding: "utf8", env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, RUNNER_TEMP: dir },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /SELECTION=narrow/);
    return { files: readFileSync(join(dir, "coverage-test-files.txt"), "utf8"), out: r.stdout };
  };
  assert.equal(drive(true, `echo ${DEEP}`).files, `test/short.test.ts\n${DEEP}\n`);
  assert.equal(drive(false, `echo ${DEEP}`).files, "test/short.test.ts\n", "no map, no additions");
  const failed = drive(true, "exit 1");
  assert.equal(failed.files, "test/short.test.ts\n");
  assert.match(failed.out, /runs its short selection alone/);
});

test("the shadow record counts an executed suite as picked by the short run", () => {
  const files = new Map([["src/a.ts", SOURCE.join("\n")], [DEEP, "export {};\n"], [LOADS, "export {};\n"]]);
  const pick = (executed: string[]) => selectAffectedSuites(["src/a.ts"], { files, pathReaders: [], symbolSuites: [LOADS], executed }).narrow;
  assert.deepEqual(pick([]), [LOADS]);
  assert.deepEqual(pick([DEEP]), [DEEP, LOADS]);
});
