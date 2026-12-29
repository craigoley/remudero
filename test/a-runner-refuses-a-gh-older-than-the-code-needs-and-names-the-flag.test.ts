import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { test, type TestContext } from "node:test";
import * as transport from "#src/lib/github-transport.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const entries = [
  'ghExec(args, { encoding: "utf8" })',
  'ghExecFile("gh", args, { encoding: "utf8" })',
  'ghJson(args)',
  'ghJsonAsync(args)',
  'ghTextAsync(args)',
  'ghLinesAsync(args, () => {})',
  'ghRunForBroker(args, { maxBuffer: 4096 })',
  'ghInteractiveRead(args)',
];

function runner(t: TestContext, version: string, expressions: string[], versionExit = 0) {
  const shim = ghShim([
    { when: "--version", stdout: version, exit: versionExit },
    { when: "auth status", stdout: "{}" },
  ]);
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const script = `
    import * as transport from '#src/lib/github-transport.js';
    import { Worker, SHARE_ENV } from 'node:worker_threads';
    const args = ['auth', 'status'];
    await transport.requireGhVersion();
    await new Promise((resolve, reject) => {
      const worker = new Worker("import('#src/lib/github-transport.js').then((transport) => transport.requireGhVersion())", { eval: true, env: SHARE_ENV });
      worker.once('error', reject);
      worker.once('exit', (code) => code === 0 ? resolve() : reject(new Error('version worker exited ' + code)));
    });
    ${expressions.map((expression) => `{
      const answer = await transport.${expression};
      if (answer?.exitCode) throw new Error(answer.stderr);
    }`).join("\n")}
    console.log('runner completed');
  `;
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, PATH: `${shim.dir}:${process.env.PATH}`, GH_TOKEN: "", GITHUB_TOKEN: "", RMD_GH_TRANSPORT_FLOOR: "advisory" },
  });
  assert.ifError(result.error);
  return { ...result, calls: shim.calls() };
}

test("test/a-runner-refuses-a-gh-older-than-the-code-needs-and-names-the-flag.test.ts — W1-T11927 criterion 1: every transport refuses old gh before work and names both versions and the flag", (t) => {
  assert.deepEqual(transport.GH_MINIMUM_VERSION, { version: "2.48.0", flag: "--slurp" });
  for (const entry of entries) {
    const result = runner(t, "gh version 2.9.0 (2022-01-01)", [entry]);
    assert.equal(result.status, 1, `${entry}: ${result.stderr}`);
    assert.match(result.stderr, /gh 2\.9\.0 is too old: minimum 2\.48\.0 required for --slurp/);
    assert.deepEqual(result.calls, ["--version"]);
  }
  for (const version of ["2.45.0", "2.47.9", "1.99.99"]) {
    const result = runner(t, `gh version ${version}`, [entries[0]]);
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(result.calls, ["--version"]);
  }
});

test("W1-T11927 criterion 2: supported gh continues and unreadable or failed version reads are recorded as unknown", (t) => {
  for (const version of ["2.48.0", "2.48.1", "2.63.2", "2.100.0", "3.0.0"]) {
    const result = runner(t, `gh version ${version} (distribution build)`, entries);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /runner completed/);
    assert.doesNotMatch(result.stderr, /unknown|too old/);
    assert.equal(result.calls[0], "--version");
  }
  for (const exit of [0, 1]) {
    const result = runner(t, "unrecognised distribution version", entries, exit);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /gh version unknown: /);
    assert.doesNotMatch(result.stderr, /too old/);
    assert.equal(result.calls.filter((call) => call === "--version").length, 1);
  }
});

test("W1-T11927 criterion 3: mixed synchronous, async, broker and interactive calls share one version read per process and no extra gh calls", (t) => {
  const result = runner(t, "gh version 2.48.0", [...entries, ...entries]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.calls, ["--version", ...Array(entries.length * 2).fill("auth status")]);
});
