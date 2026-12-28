import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = new URL("../.github/semgrep/", import.meta.url);
// Both approved Semgrep releases have their own assembler and policy; the lock picks one of the two.
const releases = [["1.181.0", ""], ["1.190.0", "-1.190"]] as const;
const sourceHashes = (names: readonly string[]) => Object.fromEntries(names.map(name => [name,
  createHash("sha256").update(readFileSync(new URL(name, root))).digest("hex")]));
const pythonCandidates = ["python3", "python3.14", "python3.13", "python3.12", "python3.11"];

function tomllibPython(candidates: readonly string[] = pythonCandidates): string | undefined {
  return candidates.find(candidate => spawnSync(candidate, [
    "-I", "-B", "-S", "-c", "import sys, tomllib; sys.exit(sys.version_info < (3, 11))",
  ], { timeout: 5_000 }).status === 0);
}

test("W1-T15652 criterion 1: the source-build fixture selects a Python that can import tomllib", (t) => {
  const python = tomllibPython();
  if (python === undefined) return t.skip("Python 3.11+ with tomllib is unavailable");
  assert.equal(tomllibPython([process.execPath, python]), python);
});

for (const [release, suffix] of releases) test(`Semgrep ${release} source assembly preserves original engine and source while requiring the security-fixed MCP`, (t) => {
  const names = [`prepare-source-build${suffix}.py`, "test_prepare_source_build.py", `source-build-policy${suffix}.json`];
  const python = tomllibPython();
  if (python === undefined) return t.skip("Python 3.11+ with tomllib is unavailable");
  const path = fileURLToPath(new URL("test_prepare_source_build.py", root));
  const source = readFileSync(path, "utf8");
  const expected = [...source.matchAll(/^    def (test_[a-z0-9_]+)\(self\):$/gm)]
    .map(match => `__main__.SourceAssemblyTests.${match[1]}`).sort();
  assert.equal(expected.length, 32, "update the explicit native case population when adding controls");
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "rmd-source-assembly-controls-")));
  const before = sourceHashes(names);
  try {
    const receipt = join(scratch, "controls.json");
    const run = spawnSync(python, ["-I", "-B", "-S", path, "--receipt", receipt, "--release", release],
      { encoding: "utf8", timeout: 60_000, maxBuffer: 2 << 20, env: { ...process.env, TMPDIR: scratch } });
    assert.equal(run.error, undefined); assert.equal(run.signal, null);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /Ran 32 tests in /); assert.match(run.stderr, /\nOK\n/);
    const result = JSON.parse(readFileSync(receipt, "utf8"));
    assert.equal(result.schema, "rmd-semgrep-source-assembly-controls/v1");
    assert.equal(result.successful, true);
    for (const key of ["selected", "executed", "pass"]) assert.equal(result[key], expected.length);
    for (const key of ["fail", "error", "skipped", "unrun"]) assert.equal(result[key], 0);
    assert.deepEqual(result.literalInventory, expected);
    assert.deepEqual(result.sourceHashes, before); assert.deepEqual(sourceHashes(names), before);
    assert.equal(result.sourceUnchanged, true);
    for (const key of ["runtimeQualified", "dependencyClosureQualified", "runnerQualified", "candidateExecution"])
      assert.equal(result[key], false, "unit fixtures cannot become runtime evidence");
    assert.equal(result.pilotDefaultOff, true);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

for (const [release, suffix] of releases) test(`Semgrep ${release} source build CLI refuses site-enabled startup before opening any candidate input`, (t) => {
  const python = tomllibPython();
  if (python === undefined) return t.skip("Python 3.11+ with tomllib is unavailable");
  const path = fileURLToPath(new URL(`prepare-source-build${suffix}.py`, root));
  const run = spawnSync(python, ["-I", "-B", path, "--source-archive", "/definitely-not-an-input/source",
    "--engine-donor", "/definitely-not-an-input/donor", "--output-dir", "/definitely-not-an-output"],
    { encoding: "utf8", timeout: 10_000, maxBuffer: 1 << 20 });
  assert.equal(run.error, undefined); assert.equal(run.signal, null);
  assert.notEqual(run.status, 0); assert.match(run.stderr, /ISOLATED_STARTUP_REQUIRED/);
  assert.doesNotMatch(run.stderr, /FileNotFoundError/);
});
