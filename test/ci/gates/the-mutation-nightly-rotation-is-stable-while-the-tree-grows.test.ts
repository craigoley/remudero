import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @ts-expect-error The executable .mjs module has no declaration file.
import { sampleForNight, resolveMutateScope, loadNightlyScopeConfig } from "#scripts/mutation-ratchet.mjs";
const config = loadNightlyScopeConfig();
const paths = (count: number) => Array.from({ length: count }, (_, i) =>
  `src/lib/module-${String(i).padStart(3, "0")}.ts`);
type Night = { sample: string[]; groupCount: number; groupIndex: number };

function rotation(files: string[], cap: number): Night[] {
  const { groupCount } = sampleForNight(files, cap, 0);
  return Array.from({ length: groupCount }, (_, night) => sampleForNight(files, cap, night));
}

test("W1-T13402 criterion 1: a path keeps its night when other paths are added, removed or reordered", () => {
  const files = paths(10);
  const original = rotation(files, 3);
  assert.equal(original.length, 4);
  for (const file of files) {
    const assigned = original.findIndex(({ sample }) => sample.includes(file));
    const others = files.filter((path) => path !== file);
    for (const candidates of [
      [...files].reverse(),
      ["src/aaa.ts", ...files],
      [...files, "src/zzz.ts"],
      [...files.slice(0, 5), "src/lib/module-004a.ts", ...files.slice(5)],
      [file, ...others.slice(1)].reverse(),
      ["src/aaa.ts", file, ...others.slice(2), "src/zzz.ts"],
    ]) {
      const groups = rotation(candidates, 3);
      assert.equal(groups.length, original.length);
      assert.equal(groups.findIndex(({ sample }) => sample.includes(file)), assigned, file);
    }
  }
});

test("W1-T13402 criterion 2: continuously matched files are visited once while the tree grows between nights", () => {
  for (const [initialCount, cap, expectedNights] of [[45, 15, 4], [17, 4, 8]]) {
    const files = paths(initialCount);
    const visits = new Map(files.map((file) => [file, 0]));
    for (let step = 0; step < expectedNights; step++) {
      const added = Array.from({ length: step }, (_, i) => `src/added-${i}.ts`);
      const candidates = resolveMutateScope([...files, ...added].reverse(), config.mutate);
      const result: Night = sampleForNight(candidates, cap, 7 + step);
      assert.equal(result.groupCount, expectedNights, "growth within a rotation keeps its length");
      for (const file of result.sample) {
        if (visits.has(file)) visits.set(file, visits.get(file)! + 1);
      }
    }
    for (const [file, count] of visits) assert.equal(count, 1, `${file} must be visited once`);
  }
});

test("W1-T13402 criterion 3: the rotation is a repeatable true partition and an oversized group is logged without trimming", (t) => {
  const files = paths(48);
  const cap = 3;
  const groups = rotation(files, cap);
  const union = groups.flatMap(({ sample }) => sample);
  assert.deepEqual([...union].sort(), [...files].sort());
  assert.equal(new Set(union).size, union.length, "groups must be disjoint");
  assert.deepEqual(rotation([...files].reverse(), cap), groups);
  for (const group of groups) {
    assert.deepEqual(sampleForNight(files, cap, group.groupIndex + groups.length), group);
    assert.deepEqual(sampleForNight(files, cap, group.groupIndex - groups.length), group);
  }
  const oversized = groups.find(({ sample }) => sample.length > cap);
  assert.ok(oversized, "the fixture must exercise a group larger than fileCap");

  const root = mkdtempSync(join(tmpdir(), "rmd-stable-mutation-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const candidates = join(root, "candidates.txt");
  const tests = join(root, "tests.txt");
  const scope = join(root, "scope.json");
  const output = join(root, "github-output.txt");
  writeFileSync(candidates, files.join("\n"));
  writeFileSync(tests, "");
  writeFileSync(scope, JSON.stringify({ ...config, fileCap: cap }));
  for (const mode of ["--nightly-scope", "--nightly-plan"]) {
    const result: SpawnSyncReturns<string> = spawnSync(process.execPath, [
      join(REPO_ROOT, "scripts/mutation-ratchet.mjs"), mode,
      "--files", candidates, "--test-files", tests, "--scope-config", scope,
      "--night-index", String(oversized.groupIndex), "--plan-dir", join(root, "plan"),
    ], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, GITHUB_OUTPUT: output, NODE_V8_COVERAGE: "" },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(result.stdout.includes(`group ${oversized.groupIndex + 1}/${groups.length}`));
    if (mode === "--nightly-scope") {
      assert.ok(result.stdout.includes(`${oversized.sample.length} file(s) sampled from ${files.length} matched (cap ${cap})`));
      assert.equal(readFileSync(output, "utf8"), `mutate=${oversized.sample.join(",")}\n`);
    } else {
      assert.ok(result.stdout.includes(`${oversized.sample.length} sampled from ${files.length} matched (cap ${cap},`));
      const excluded = result.stdout.split("\n").filter((line) => line.startsWith("  - EXCLUDED "))
        .map((line) => line.slice("  - EXCLUDED ".length).split(":")[0]);
      assert.deepEqual(excluded, oversized.sample, "every sampled file reaches planning before importer exclusions");
    }
  }
});

test("rotation boundaries split groups and preserve empty-input and single-group behavior", () => {
  assert.deepEqual(sampleForNight([], 15, 10), { sample: [], groupCount: 0, groupIndex: 0 });
  assert.deepEqual(sampleForNight(["src/a.ts"], 0, -1), {
    sample: ["src/a.ts"], groupCount: 1, groupIndex: 0,
  });
  const files = paths(12);
  const before = rotation(files, 3);
  const grown = [...files, "src/new.ts"];
  const after = rotation(grown, 3);
  assert.equal(after.length, before.length * 2);
  for (const group of before) {
    const children = [after[group.groupIndex], after[group.groupIndex + before.length]]
      .flatMap(({ sample }) => sample).filter((file) => file !== "src/new.ts").sort();
    assert.deepEqual(children, group.sample);
  }
});
