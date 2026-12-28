import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { isDependencyDeclarationPath } from "#src/lib/dep-review.js";
import { repoRoot } from "#test/helpers/repo-root.js";

const root = repoRoot();
const read = (path: string): string => readFileSync(join(root, path), "utf8");
const sha256 = (path: string): string => createHash("sha256").update(readFileSync(join(root, path))).digest("hex");

test("W1-T12956 criterion 2 in test/review/semgrep-dependency-bumps-14094.test.ts: W1-T12492 admits only reviewed setuptools wheels and refuses the incompatible OpenTelemetry move", () => {
  const build = read(".github/semgrep/build-requirements.txt");
  const runtime = read(".github/semgrep/requirements.txt");
  const auditor = read(".github/semgrep/runtime-compatibility-audit.py");
  const qualifier = read(".github/semgrep/source-runtime-qualification.py");
  const workflow = read(".github/workflows/semgrep-runtime-compatibility.yml");

  const buildPins = [...build.matchAll(/^setuptools==([^\s]+) --hash=sha256:([a-f0-9]+)$/gm)];
  assert.deepEqual(buildPins.map(([, version, digest]) => [version, digest]),
    [["84.1.0", "5231689c6ac8156cd155cfb98c3fd6fb252c3e7e9bd3d78b64d3c55f132624c9"]],
    "the lock pins exactly one setuptools wheel: the reviewed 84.1.0 exact pair that the auditor admits");
  assert.match(auditor, /"setuptools": frozenset\(\{\s*\("84\.0\.0", "51a52592b3b99e102b609654876bd65f19f999935166d1352678931132b0c670"\),\s*\("84\.1\.0", "5231689c6ac8156cd155cfb98c3fd6fb252c3e7e9bd3d78b64d3c55f132624c9"\),/);
  assert.match(auditor, /APPROVED_SPECIAL_MEMBER_ALIASES = \{[\s\S]*"84\.1\.0", "5231689c6ac8156cd155cfb98c3fd6fb252c3e7e9bd3d78b64d3c55f132624c9"\)[\s\S]*"84\.0\.0", "51a52592b3b99e102b609654876bd65f19f999935166d1352678931132b0c670"\)/);
  // W1-T19446: Semgrep 1.181 held OpenTelemetry at ~=1.37.0, so 1.45 was refused then. The 1.190 source asks for
  // ~=1.45.2, and the SDK takes only an API of its own version: the two pins and the source move together.
  assert.match(runtime, /^opentelemetry-api==1\.45\.3 --hash=sha256:7b9fcabfdfda5167446caa86641f085915fc1eb7ea9cbd23038c861f6a3c02bf$/m);
  assert.match(runtime, /^opentelemetry-sdk==1\.45\.3 --hash=sha256:0d6b4bbcdbc9ef2c1bda5dfcbdd7a57e9a7d2ed36318e31ac7df48bfb46f235d$/m);
  const sourcePolicy = JSON.parse(read(".github/semgrep/source-build-policy-1.190.json"));
  assert.deepEqual([sourcePolicy.source.name, sourcePolicy.source.sha256],
    ["semgrep-1.190.0.tar.gz", "fd5ce38bb72040db2abd2c90345342120084f121de451f1a18dc91bda112a699"]);
  assert.equal(isDependencyDeclarationPath(".github/semgrep/build-requirements.txt", () => "{}"), false,
    "do not widen Dependabot's general dependency-file allowlist for this reviewed repair");

  const digest = sha256(".github/semgrep/runtime-compatibility-audit.py");
  assert.ok(qualifier.includes(`"runtime-compatibility-audit.py": "${digest}"`));
  assert.ok(workflow.includes(`AUDITOR_SHA256: ${digest}`));
  assert.match(workflow, /AUDIT_PHASE/);
  assert.match(workflow, /pip.*check|check.*pip/s);
});

test("W1-T12492 lock validator admits the reviewed 84.1.0 wheel and rejects other identities", () => {
  const source = join(root, ".github/semgrep/runtime-compatibility-audit.py");
  const runtime = join(root, ".github/semgrep/requirements.txt");
  const scratch = mkdtempSync(join(tmpdir(), "rmd-semgrep-lock-validator-"));
  const script = [
    "import importlib.util, pathlib, sys",
    "source, root, runtime, version, digest = sys.argv[1:]",
    "spec = importlib.util.spec_from_file_location('auditor', source)",
    "auditor = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(auditor)",
    "root = pathlib.Path(root)",
    "import re",
    "text, count = re.subn(r'^setuptools==\\S+ --hash=sha256:[0-9a-f]{64}$', f'setuptools=={version} --hash=sha256:{digest}', pathlib.Path(source).with_name('build-requirements.txt').read_text(), flags=re.M)",
    "assert count == 1, 'the lock must carry exactly one setuptools pin'",
    "(root / 'build-requirements.txt').write_text(text)",
    "(root / 'requirements.txt').write_bytes(pathlib.Path(runtime).read_bytes())",
    "pins = dict(auditor.APPROVED_TOOLS)",
    "pins['setuptools'] = (version, digest)",
    "assert auditor.approved_build_tool_pins(pins)",
    "print(auditor._locked_inputs(root)[2]['setuptools'])",
  ].join("\n");
  const run = (version: string, digest: string) => spawnSync("python3", [
    "-I", "-S", "-B", "-c", script, source, scratch, runtime, version, digest,
  ], { encoding: "utf8" });

  try {
    const old = run("84.0.0", "51a52592b3b99e102b609654876bd65f19f999935166d1352678931132b0c670");
    assert.equal(old.status, 0, old.stderr);
    assert.equal(old.stdout.trim(),
      "('84.0.0', '51a52592b3b99e102b609654876bd65f19f999935166d1352678931132b0c670')",
      "the previous reviewed wheel stays an admitted exact pair after the lock moves");
    const reviewed = run("84.1.0", "5231689c6ac8156cd155cfb98c3fd6fb252c3e7e9bd3d78b64d3c55f132624c9");
    assert.equal(reviewed.status, 0, reviewed.stderr);
    assert.equal(reviewed.stdout.trim(),
      "('84.1.0', '5231689c6ac8156cd155cfb98c3fd6fb252c3e7e9bd3d78b64d3c55f132624c9')");
    assert.notEqual(run("84.1.0", "0".repeat(64)).status, 0);
    assert.notEqual(run("84.2.0", "0".repeat(64)).status, 0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
