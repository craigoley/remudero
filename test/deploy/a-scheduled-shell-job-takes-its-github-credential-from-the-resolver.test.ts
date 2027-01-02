import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { fixture, git, repos, run } from "#test/helpers/host-cleanup-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const repo = "fixture/product";
const token = "fixture-scheduled-credential";
const legacy = "fixture-legacy-credential";
const missingLine = "rmd gh with-credential: no GitHub credential; sources tried: repo-reference, remudero-reference, ambient-env, gh-login";

function isolatedEnv(home: string) {
  return {
    HOME: home, GH_CONFIG_DIR: join(home, "gh"), GH_TOKEN: "", GITHUB_TOKEN: "",
    GH_APP_ID: "", GH_APP_INSTALLATION_ID: "", GH_APP_PRIVATE_KEY_PATH: "",
  };
}

async function references(state: string) {
  mkdirSync(state, { recursive: true });
  const file = join(state, "test-token");
  await writeFile(file, token + "\n", { mode: 0o600 });
  await writeFile(join(state, "github-credential-references.json"),
    JSON.stringify({ references: [{ scope: repo, kind: "file", name: file }] }));
}

async function probeFixture(t: TestContext, withReference: boolean) {
  const root = mkdtempSync(join(tmpdir(), "rmd-scheduled-probe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  const marker = join(state, "idle-starved.marker");
  mkdirSync(state);
  await writeFile(marker, "");
  if (withReference) await references(state);
  const date = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const head = "a".repeat(40);
  return withGhShim([
    { when: "/pulls?", stdout: JSON.stringify([{ number: 7, head: { sha: head }, created_at: date }]) },
    { when: "/files?", stdout: '[{"filename":"plan/task.yaml"}]' },
    { when: "/check-runs?", stdout: '{"check_runs":[]}' },
    { when: "/status?", stdout: '{"state":"pending"}' },
    { when: "/actions/runs?", stdout: '{"workflow_runs":[]}' },
  ], (shim) => {
    const out = spawnSync("bash", [
      join(REPO_ROOT, "deploy/idle-starved-probe.sh"), repo, root, head, state,
      date.replace(/Z$/, ".000Z"), marker, REPO_ROOT, "pr-board",
    ], {
      encoding: "utf8", timeout: 90_000,
      env: {
        ...process.env, ...isolatedEnv(root),
        ...(withReference ? { GH_APP_ID: "1", GH_APP_INSTALLATION_ID: "1", GH_APP_PRIVATE_KEY_PATH: join(root, "absent.pem") } : {}),
      },
    });
    return { out, calls: shim.calls() };
  }, { parent: root });
}

async function cleanupFixture(t: TestContext, withReference: boolean) {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const { main, addWorktree } = repos(fx);
  const first = addWorktree("first", "first");
  const second = addWorktree("second", "second");
  const origin = git(main, "remote", "get-url", "origin").trim();
  git(main, "remote", "set-url", "origin", `https://github.com/${repo}.git`);
  git(main, "config", `url.file://${origin}.insteadOf`, `https://github.com/${repo}.git`);
  await writeFile(join(fx.home, ".gh-token"), legacy + "\n");
  const inheritedToken = join(fx.root, "inherited-token");
  const df = fx.env.RMD_CLEANUP_DF!;
  await writeFile(df, readFileSync(df, "utf8").replace("#!/usr/bin/env bash\n",
    "#!/usr/bin/env bash\n[ -z \"$GH_TOKEN\" ] || touch \"$INHERITED_TOKEN\"\n"));
  if (withReference) await references(join(fx.home, "Remudero/state"));
  return withGhShim([{ when: `repos/${repo}/commits/`, exit: 1 }], (shim) => {
    const out = run(fx, {
      ...isolatedEnv(fx.home), RMD_STATE_DIR: "", RMD_CLEANUP_LIVE_CHECKOUTS: "",
      RMD_CLEANUP_AGENT_SCRATCH: "", RMD_CLEANUP_DUMP_ROOTS: "", RMD_CLEANUP_PRESERVE_ROOTS: "",
      RMD_CLEANUP_LOG_ROTATE_PATHS: "", INHERITED_TOKEN: inheritedToken,
    });
    assert.equal(out.status, 0, out.stderr + out.stdout);
    assert.ok(existsSync(first) && existsSync(second), out.stdout);
    return { out, calls: shim.calls(), inheritedToken };
  }, { parent: fx.root });
}

test("W1-T12170 criterion 1: the command reports the source and delivers its credential only in the child environment", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-scheduled-credential-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  await references(root);
  const child = join(root, "child");
  await writeFile(child, `#!/bin/bash
[ "$GH_TOKEN" = "${token}" ] && [ "$#" = 2 ] && [ "$1" = --help ] && [ "$2" = "two words" ] || exit 23
printf 'child output\\n'
exit 7
`, { mode: 0o755 });
  const out = spawnSync(join(REPO_ROOT, "bin/rmd"), [
    "gh", "with-credential", repo, `--state-dir=${root}`, "--", child, "--help", "two words",
  ], { encoding: "utf8", env: { ...process.env, ...isolatedEnv(root), GH_TOKEN: "lower-priority-token" } });
  assert.equal(out.status, 7, out.stderr);
  assert.equal(out.stdout, "child output\n");
  assert.match(out.stderr, /GitHub credential source: repo-reference/);
  assert.equal((out.stdout + out.stderr).includes(token), false);
});

test("W1-T12170 criterion 2: cleanup publication checks use the resolver and ignore the former default token file", async (t) => {
  const { out, calls, inheritedToken } = await cleanupFixture(t, true);
  assert.equal(existsSync(inheritedToken), false, "cleanup must not export the legacy token before running its checks");
  assert.match(out.stderr, /GitHub credential source: repo-reference/);
  assert.match(calls.join("\n"), /^api repos\/fixture\/product\/commits\/[a-f0-9]+\/pulls/m);
  assert.equal((out.stdout + out.stderr).includes(legacy), false);
});

test("W1-T12170 criterion 3: every idle PR probe read gets the credential from the resolver", async (t) => {
  const { out, calls } = await probeFixture(t, true);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(calls.map((argv) => argv.split("?")[0]?.split("/").at(-1)),
    ["pulls", "files", "check-runs", "status", "runs"]);
  assert.equal(out.stderr.match(/GitHub credential source: repo-reference/g)?.length, 5);
});

test("W1-T12170 criterion 4: each job names all missing sources once and keeps its credentialless behavior", async (t) => {
  const cleanup = await cleanupFixture(t, false);
  assert.equal(cleanup.out.stderr.split("\n").filter((line) => line === missingLine).length, 1);
  assert.ok(cleanup.calls.length >= 2, "cleanup still asks GitHub without a token");

  const probe = await probeFixture(t, false);
  assert.equal(probe.out.status, 2, probe.out.stderr);
  assert.equal(probe.out.stderr.split("\n").filter((line) => line === "idle-starved-probe: no GitHub credential in the environment (GH_TOKEN or GH_APP_*); exiting 2 so the daemon judges").length, 1);
  assert.deepEqual(probe.calls, []);
});
