import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveProjectPreflight, runProjectPreflight } from "#src/lib/ci-project-preflight.js";
import type { PreflightSpawn } from "#src/lib/commit-message.js";
import { unwrapLowPriority, type TestSlotOptions } from "#src/lib/test-slot.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const scripts = { typecheck: "tsc --noEmit", "test:unit": "vitest run tests/unit" };
const declaredRuns = ["npm run typecheck", "npm run test:unit"];

/** A sandbox checkout that satisfies its profile, except for what `shape` takes away. */
function sandbox(t: TestContext, shape: { manifest?: Record<string, string> | null; ciRuns?: string[] } = {}) {
  const f = gitRepo({ kind: "project-preflight" });
  t.after(() => f.cleanup());
  f.addRemote("origin", "https://github.com/craigoley/remudero-sandbox.git");
  const put = (path: string, text: string) => {
    mkdirSync(join(f.dir, path, ".."), { recursive: true });
    writeFileSync(join(f.dir, path), text);
  };
  const manifest = shape.manifest === undefined ? scripts : shape.manifest;
  if (manifest !== null) put("package.json", JSON.stringify({ scripts: manifest }));
  put("tsconfig.json", "{}");
  const runs = shape.ciRuns ?? declaredRuns;
  put(".github/workflows/ci.yml", `jobs:\n  quality:\n    steps:\n${runs.map((run) => `      - run: ${run}`).join("\n")}\n`);
  for (const tool of ["tsc", "vitest"]) {
    put(`node_modules/.bin/${tool}`, "");
    chmodSync(join(f.dir, "node_modules/.bin", tool), 0o755);
  }
  const testSlot: TestSlotOptions = {
    dir: join(f.dir, "slots"), slots: 1, memoryBytes: 512 * 1024 ** 2,
    memoryHeadroom: () => 4 * 1024 ** 3, load: () => ({ cores: 1, load1: 0 }), waitBoundMs: 0,
  };
  return { dir: f.dir, testSlot };
}

/** The refusal of a registered target: it names what is missing, not the absence of a profile. */
function refusal(dir: string): string {
  const result = resolveProjectPreflight(dir);
  if (result.kind !== "unavailable") assert.fail(`expected unavailable, got ${result.kind}`);
  assert.doesNotMatch(result.reason, /unregistered quality profile/);
  return result.reason;
}

test("remudero-sandbox consumer preflight runs its declared typecheck and unit commands", (t) => {
  const { dir, testSlot } = sandbox(t);
  const profile = resolveProjectPreflight(dir);
  if (profile.kind !== "consumer") assert.fail(JSON.stringify(profile));
  assert.equal(profile.repository, "craigoley/remudero-sandbox");
  const calls: string[] = [];
  const spawn: PreflightSpawn = (file, args, opts) => {
    assert.equal(opts?.cwd, dir);
    const command = unwrapLowPriority(file, args);
    calls.push([command.file, ...command.args].join(" "));
    return { status: 0, stdout: "", stderr: "" };
  };
  const result = runProjectPreflight(profile, { testSlot, spawn });
  assert.equal(result.ok, true, JSON.stringify(result.steps));
  assert.deepEqual(calls.filter((call) => call.startsWith("npm ")), declaredRuns);
});

test("remudero-sandbox without a CI declaration for its unit command stays unavailable", (t) => {
  const { dir } = sandbox(t, { ciRuns: ["npm run typecheck"] });
  assert.match(refusal(dir), /CI declaration missing: npm run test:unit/);
});

test("remudero-sandbox without a package manifest stays unavailable", (t) => {
  const { dir, testSlot } = sandbox(t, { manifest: null });
  assert.match(refusal(dir), /package\.json/);
  const calls: string[] = [];
  const result = runProjectPreflight(resolveProjectPreflight(dir), {
    testSlot,
    spawn: (file) => {
      calls.push(file);
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.steps.map((step) => step.name), ["project:unavailable"]);
  assert.deepEqual(calls, []);
});

test("remudero-sandbox with a missing declared script stays unavailable", (t) => {
  for (const [kept, missing] of [["typecheck", "test:unit"], ["test:unit", "typecheck"]] as const) {
    const { dir } = sandbox(t, { manifest: { [kept]: scripts[kept] } });
    assert.match(refusal(dir), new RegExp(`missing or changed target script: ${missing}`));
  }
});
