import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function round(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "rmd-negative-precheck-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const save = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const gate = "test/negative-reachability-ratchet.test.ts";
  const baseBlobs = { [gate]: readFileSync(join(REPO_ROOT, gate), "utf8") };
  save(gate, baseBlobs[gate]);
  const source = "src/lib/new-validator.ts";
  save(source, 'export const NEW_VALIDATOR_RE = /^valid$/;\n');
  save("snapshot.json", JSON.stringify({
    version: 1, root, headSha: "head", mainSha: "base", mergeBase: "base",
    headPaths: [gate, source], listedPaths: [gate, source], basePaths: [gate], baseBlobs, mainBlobs: {},
  }));
  return {
    save,
    check() {
      const result = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/census-precheck.mjs"),
        "--root", root, "--counts-only"], {
        encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: "", RMD_CENSUS_SNAPSHOT: join(root, "snapshot.json") },
      });
      assert.ifError(result.error);
      return { status: result.status, output: result.stdout + result.stderr };
    },
  };
}

test("W1-T19405: preopen:negative-reachability-census is prevented, not retried", (t) => {
  const replay = round(t);
  const red = replay.check();
  assert.equal(red.status, 1, red.output);
  assert.match(red.output, /negative-reachability: src\/lib\/new-validator.ts: 1 fixture-less/);
  assert.match(red.output, /add fixtures driving the unhealthy and healthy arms/);
  replay.save("src/lib/new-validator.ts", 'export const validate = (s: string) => s === "valid";\n');
  const green = replay.check();
  assert.equal(green.status, 0, green.output);
  assert.match(green.output, /counts OK/);
});

test("W1-T19405: a failure the remedy does not heal still goes back to the worker", (t) => {
  const replay = round(t);
  replay.save("src/lib/new-validator.ts", 'export const validate = (s: string) => s === "valid";\n');
  replay.save("scripts/deps-interface-baseline.json", JSON.stringify({ depsInterfaceCount: 0, inlineSeamCount: 0, aliasedSeamCount: 0 }));
  // This file is already listed in the snapshot, so changing its content is visible to every count.
  replay.save("src/lib/new-validator.ts", "export interface ExampleDeps { value: string }\n");
  const red = replay.check();
  assert.equal(red.status, 1, red.output);
  assert.match(red.output, /deps-interface: declarations 1 > baseline 0/);
  assert.doesNotMatch(red.output, /counts OK/);
});
