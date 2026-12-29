import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { GH_MINIMUM_VERSION } from "#src/lib/github-transport.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const calls = [
  'ghExec(args, { encoding: "utf8" })',
  'ghExecFile("gh", args, { encoding: "utf8" })',
  'ghJson(args)',
  'ghJsonAsync(args)',
  'ghTextAsync(args)',
  'ghLinesAsync(args, () => {})',
  'ghRunForBroker(args, { maxBuffer: 4096 })',
  'ghInteractiveRead(args)',
];

/** One child process whose `gh` answers `version`. */
function child(t: TestContext, version: string, args: string[], versionExit = 0) {
  const shim = ghShim([
    { when: "--version", stdout: version, exit: versionExit },
    { when: "auth status", stdout: "{}" },
  ]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ["--import", "tsx", ...args], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000,
    env: { ...process.env, PATH: `${shim.dir}:${process.env.PATH}`, HOME: ownedFixtureDir(t, "gh-version-home").dir, GH_TOKEN: "",
      GITHUB_TOKEN: "", RMD_GH_TRANSPORT_FLOOR: "advisory", RMD_SELF_SYNC_DONE: "1" },
  });
  assert.ifError(result.error);
  return { ...result, calls: shim.calls() };
}

/** A process that checks the version `checks` times and then makes each call. */
const program = (t: TestContext, version: string, checks: number, made: string[], versionExit = 0) => child(t, version, ["--input-type=module", "-e", `
  import * as transport from '#src/lib/github-transport.js';
  const args = ['auth', 'status'];
  await Promise.all(Array.from({ length: ${checks} }, () => transport.requireGhVersion()));
  ${made.map(call => `{
    const answer = await transport.${call};
    if (answer?.exitCode) throw new Error(answer.stderr);
  }`).join("\n")}
  console.log('completed');
`], versionExit);

test("test/a-runner-refuses-a-gh-older-than-the-code-needs-and-names-the-flag.test.ts — W1-T11927 criterion 1: each runner refuses an old gh before its first gh call and names both versions and the flag", t => {
  assert.deepEqual(GH_MINIMUM_VERSION, { version: "2.48.0", flag: "--slurp" });
  for (const runner of [["daemon", "--dry-run"], ["serve", "--port", "0"], ["sweep", "--dry-run"], ["fix", "1"]]) {
    const result = child(t, "gh version 2.9.0 (2022-01-01)", [join(REPO_ROOT, "src", "run-task.ts"), ...runner]);
    assert.notEqual(result.status, 0, runner[0]);
    assert.match(result.stderr, /gh 2\.9\.0 is too old: minimum 2\.48\.0 required for --slurp/, runner[0]);
    assert.deepEqual(result.calls, ["--version"], `${runner[0]}: no other gh call was made`);
  }
  for (const version of ["2.45.0", "2.47.9", "1.99.99"]) {
    const result = program(t, `gh version ${version}`, 1, [calls[0]!]);
    assert.notEqual(result.status, 0, version);
    assert.deepEqual(result.calls, ["--version"], version);
  }
});

test("W1-T11927 criterion 2: a supported gh continues, and an unreadable or failed version read is recorded as unknown", t => {
  for (const version of ["2.48.0", "2.48.1", "2.100.0", "3.0.0"]) {
    const result = program(t, `gh version ${version} (distribution build)`, 1, calls);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /completed/);
    assert.doesNotMatch(result.stderr, /unknown|too old/);
  }
  for (const exit of [0, 1]) {
    const result = program(t, "unrecognised distribution version", 2, calls, exit);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.match(/gh version unknown: /g)?.length, 1, "recorded once");
    assert.doesNotMatch(result.stderr, /too old/);
  }
});

test("W1-T11927 criterion 3: several checks in one process read the version once and add no other gh call", t => {
  const result = program(t, "gh version 2.48.0", 3, calls);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, ["--version", ...calls.map(() => "auth status")]);
});

test("W1-T11927 criterion 4: a gh call in a process that never read the version works as before", t => {
  const result = program(t, "gh version 2.9.0", 0, calls);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, calls.map(() => "auth status"));
});
