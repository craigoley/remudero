/**
 * W1-T18703 — a short CI run splits its suites as evenly as a full one.
 *
 * On 2026-12-24 the slowest coverage shard of a short run took about 13 minutes and the average one 8. The short
 * selection was weighed by uninstrumented durations, added up as if one file ran at a time, and the suites that
 * executed the change were spread by a hash that knew no duration. A full run already weighed both correctly.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { after, test } from "node:test";
import { parse as parseYaml } from "yaml";

import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error -- plain .mjs script, no type declarations
import * as tiers from "#scripts/test-tier-manifest.mjs";

const owned: string[] = [];
after(() => { for (const path of owned) rmSync(path, { recursive: true, force: true }); });
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}even-split-`));
  owned.push(dir);
  return dir;
};

const SHARDS = 4;
const own = Array.from({ length: 16 }, (_, i) => `test/own-${String(i).padStart(2, "0")}.test.ts`);
const added = Array.from({ length: 6 }, (_, i) => `test/added-${i}.test.ts`);
const text = (files: string[]) => `${files.join("\n")}\n`;
/** Four suites and one added suite are slow under instrumentation; the uninstrumented manifest calls every suite equal. */
const slow = new Set([own[0], own[4], own[8], own[12], added[0]]);
const instrumented = Object.fromEntries([...own, ...added].map((f) => [f, slow.has(f) ? 90_000 : 3_000]));
const plain = { thresholdMs: 5_000, files: Object.fromEntries([...own, ...added].map((f) => [f, 1_000])) };
const pick = (index: number, over: { workers?: number; alsoText?: string } = { workers: 3 }) =>
  tiers.selectPlanReadingShard(text(own), [...own, ...added], { thresholdMs: 5_000, files: instrumented }, { index, count: SHARDS }, over) as
    { files: string[]; addedCount: number; makespansMs?: number[] };
const every = (over?: { workers?: number; alsoText?: string }) => Array.from({ length: SHARDS }, (_, i) => pick(i + 1, over).files);

/** A checkout holding the suites, the plain manifest and an instrumented ledger. */
function checkout() {
  const dir = scratch();
  for (const f of [...own, ...added]) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), ""); }
  mkdirSync(join(dir, "scripts"));
  writeFileSync(join(dir, "scripts/test-tier-manifest.json"), JSON.stringify(plain));
  writeFileSync(join(dir, "ledger.json"), JSON.stringify({ thresholdMs: 5_000, files: instrumented }));
  writeFileSync(join(dir, "own.txt"), text(own));
  writeFileSync(join(dir, "added.txt"), text(added));
  return dir;
}
const cli = (dir: string, index: number, ...flags: string[]) => {
  const r = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/test-tier-manifest.mjs"), "--select-candidates", "own.txt", "--shard", `${index}/${SHARDS}`, ...flags, "--root", dir], { cwd: dir, encoding: "utf8" });
  return { status: r.status, files: r.stdout.split("\n").filter(Boolean), said: r.stderr };
};

test("W1-T18703 criterion 1: a short run weighs its suites by their recent instrumented durations, so no shard takes two slow ones", () => {
  const dir = checkout();
  const shards = (...flags: string[]) => Array.from({ length: SHARDS }, (_, i) => cli(dir, i + 1, ...flags));
  const slowest = (runs: Array<{ files: string[] }>) => Math.max(...runs.map((r) => r.files.filter((f) => slow.has(f)).length));
  const before = shards();
  const now = shards("--instrumented-manifest", "ledger.json", "--workers", "3");
  assert.ok(slowest(before) > 1, "control: the uninstrumented weights put slow suites together");
  assert.equal(slowest(now), 1);
  for (const runs of [before, now]) assert.deepEqual(runs.flatMap((r) => r.files).sort(), own, "every suite runs once");
  assert.match(now[0]!.said, /ledger=committed:\w+ added_count=0 workers=3 predicted_makespan_ms=\d+ slowest_makespan_ms=\d+/);
  const bad = cli(dir, 1, "--workers", "none");
  assert.equal(bad.status, 1);
  assert.match(bad.said, /--workers requires a positive integer, got "none"/);
});

test("W1-T18703 criterion 2: added suites are placed by duration, each on one shard, and never move a suite of the short selection", () => {
  const alone = every();
  const both = every({ workers: 3, alsoText: text(added) });
  assert.deepEqual(both.flat().sort(), [...added, ...own].sort(), "every suite runs once");
  both.forEach((files, i) => assert.deepEqual(files.filter((f) => own.includes(f)), alone[i], `shard ${i + 1} keeps its own suites`));
  const fewer = every({ workers: 3, alsoText: text(added.slice(1)) });
  fewer.forEach((files, i) => assert.deepEqual(files.filter((f) => own.includes(f)), alone[i], "nor does another list"));
  const makespans = pick(1, { workers: 3, alsoText: text(added) }).makespansMs!;
  assert.ok(Math.max(...makespans) - Math.min(...makespans) <= 9_000, `even: ${makespans.join(", ")}`);
  assert.equal(pick(1, { workers: 3, alsoText: text(added) }).addedCount, added.length);
  assert.throws(() => pick(1, { alsoText: text(added) }), /need a worker count/);
  assert.throws(() => pick(1, { workers: 3, alsoText: text([own[1]!]) }), /duplicate plan-reading candidate/);
  const dir = checkout();
  const runs = Array.from({ length: SHARDS }, (_, i) => cli(dir, i + 1, "--also", "added.txt", "--instrumented-manifest", "ledger.json", "--workers", "3"));
  assert.deepEqual(runs.map((r) => r.files), both, "the command line gives the same split");
});

type Job = { steps: Array<{ name?: string; run?: string }> };
const jobs = (parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8")) as { jobs: Record<string, Job> }).jobs;

test("W1-T18703 criterion 3: every shard of a run reads the map of the same nightly run, or none", () => {
  const step = jobs["coverage-ratchet"]!.steps.find((s) => s.name?.startsWith("Fetch the newest nightly test impact map"))!;
  const drive = (routes: Parameters<typeof ghShim>[0]) => {
    const dir = scratch();
    const shim = ghShim(routes, { kind: "t18703-gh" });
    owned.push(shim.dir);
    const r = spawnSync("bash", ["-e", "-c", step.run!], {
      cwd: dir, encoding: "utf8",
      env: { ...process.env, PATH: `${shim.dir}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_EVENT_NAME: "pull_request", CLASS: "SOURCE", GH_REPO: "o/r", GH_TOKEN: "t", GITHUB_RUN_ID: "900" },
    });
    assert.equal(r.status, 0, r.stderr);
    return { calls: shim.calls(), downloads: shim.calls().filter((c) => c.startsWith("run download")).map((c) => c.split(" ")[2]) };
  };
  const created = { when: "actions/runs/900 ", stdout: "2026-12-24T12:00:00Z" };
  const list = { when: "run list", stdout: "111\n222\n333" };
  const missing = { when: "run download", exit: 1 };
  const found = drive([created, list, { when: "runs/111/", stdout: "0" }, { when: "runs/222/", stdout: "1" }, missing]);
  assert.ok(found.calls.find((c) => c.startsWith("run list"))!.includes('select(.updatedAt < "2026-12-24T12:00:00Z")'),
    "a nightly run that ends while the shards start is left out in all of them");
  assert.deepEqual(found.downloads, ["222", "222"], "the newest run that holds a map is tried twice, and no other");
  assert.deepEqual(drive([created, list, { when: "runs/111/", exit: 1 }, { when: "runs/222/", stdout: "1" }, missing]).downloads, [], "a failed read names no map");
  assert.deepEqual(drive([created, { when: "run list", stdout: "" }]).downloads, []);
});

test("W1-T18703 criterion 4: a short run's split takes the same weights and worker count as a full run's", () => {
  const step = jobs["coverage-ratchet"]!.steps.find((s) => s.name?.startsWith("Test with coverage"))!.run!.replaceAll("\\\n", " ");
  const call = (mode: string) => step.split("\n").find((l) => l.includes(`test-tier-manifest.mjs ${mode}`))!;
  const weights = (line: string) => ["--instrumented-manifest", "--snapshot", "--resolved-ledger", "--workers", "--shard", "--base"]
    .map((flag) => new RegExp(`${flag} (\\$\\{\\{.*?\\}\\}\\S*|\\S+)`).exec(line)?.[1]);
  const full = weights(call("--select-all"));
  assert.ok(full.every(Boolean), `control: ${full.join(" ")}`);
  assert.deepEqual(weights(call("--select-candidates")), full);
  assert.match(call("--select-candidates"), /--also coverage-executed-suites\.txt/);
});
