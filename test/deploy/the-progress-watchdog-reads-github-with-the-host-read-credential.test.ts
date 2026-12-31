import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { hostGithubReadToken } from "#src/lib/launcher-host-alerts.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function assertLauncherCredential(t: TestContext): void {
  const { dir } = ownedFixtureDir(t, "watchdog-read-credential");
  const state = join(dir, "state-root");
  const claude = join(dir, "claude dir");
  const revival = join(dir, "revivals.log");
  const launcherPath = join(dir, "rmd-relaunch.sh");
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GH_|RMD_GH_|HOST_ALERT_)/.test(key)));
  const install = spawnSync("bash", [join(REPO_ROOT, "deploy/install-host-units.sh"), "--install"], {
    cwd: REPO_ROOT, encoding: "utf8", env: {
      ...env,
      RMD_STATE_DIR: state,
      RMD_UNIT_DIR: join(dir, "systemd"),
      RMD_BIN_DIR: join(dir, "bin"),
      RMD_LAUNCHER_PATH: launcherPath,
      RMD_REVIVAL_LOG: revival,
      RMD_NODE_MAX_OLD_SPACE_MB: "8192",
      RMD_CASH_SECRET_DIR: join(dir, "no-secrets"),
      RMD_CLAUDE_DIR: claude,
      RMD_GH_APP_ID: "77",
      RMD_GH_APP_INSTALLATION_ID: "88",
      RMD_GH_APP_PRIVATE_KEY_PATH: "/home/node/.claude/app.pem",
    },
  });
  assert.equal(install.status, 0, install.stderr);
  const launcher = readFileSync(launcherPath, "utf8");
  const assigns = [...launcher.matchAll(/^HOST_ALERT_GH_[A-Z_]+=.*$/gm)];
  assert.equal(assigns.length, 3);
  const helper = /^host_github_cred_args\(\) \{\n[\s\S]*?\n\}$/m.exec(launcher);
  const verdictFunctions = /^watchdog_stamp\(\)[\s\S]*?\nread_progress_verdict\(\) \{\n[\s\S]*?\n\}$/m.exec(launcher);
  const firstCall = /^[^#\n]*\bread_progress_verdict\s*$/m.exec(launcher);
  assert.ok(verdictFunctions && firstCall);
  assert.ok(assigns.every((assignment) => assignment.index < firstCall.index));
  assert.ok(!helper || helper.index < firstCall.index);
  assert.match(launcher, /-e GH_APP_PRIVATE_KEY_PATH=\/home\/node\/\.claude\/app\.pem /);

  const code = join(state, "remudero");
  mkdirSync(join(code, "bin"), { recursive: true });
  const seen = join(dir, "seen");
  writeFileSync(join(code, "bin", "rmd"), `#!/usr/bin/env bash
printf '%s\n' "$@" "$GH_APP_ID" "$GH_APP_INSTALLATION_ID" "$GH_APP_PRIVATE_KEY_PATH" "$RMD_SELF_SYNC_DONE" "$RMD_REVIVAL_LOG" > "$SEEN"
echo '{"state":"progressing","action":"none"}'
`, { mode: 0o755 });
  const run = spawnSync("bash", ["-c", [
    "set -euo pipefail",
    "daemon_code_resolve() { :; }",
    ...assigns.map(([assignment]) => assignment),
    helper?.[0] ?? "",
    verdictFunctions[0],
    "read_progress_verdict",
    '[ -z "${GH_APP_ID+x}${GH_APP_INSTALLATION_ID+x}${GH_APP_PRIVATE_KEY_PATH+x}" ]',
  ].join("\n")], { encoding: "utf8", env: { ...env, STATE_DIR: state, REVIVAL_LOG: revival, SEEN: seen } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(seen, "utf8"), [
    "progress-watchdog", "--json", "--state-root", join(state, "state"),
    "77", "88", join(claude, "app.pem"), "1", revival, "",
  ].join("\n"));
  assert.ok(helper, "the rendered helper supplies the watchdog credential");
}

const ambient = "fixture-ambient-token";
const repo = "fixture-repository";
const appEnv = {
  GH_APP_ID: "77",
  GH_APP_INSTALLATION_ID: "88",
  GH_APP_PRIVATE_KEY_PATH: "/fixture/app.pem",
  GH_TOKEN: ambient,
};
const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();

function assertReadScope(): void {
  const fakeFetch = `
    import assert from 'node:assert/strict';
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://api.github.com/app/installations/88/access_tokens');
      assert.equal(options.method, 'POST');
      assert.equal(options.headers['Content-Type'], 'application/json');
      assert.ok(options.headers.Authorization.startsWith('Bearer '));
      assert.deepEqual(JSON.parse(options.body), {
        repositories: [${JSON.stringify(repo)}], permissions: { pull_requests: 'read' },
      });
      return Response.json({ token: 'fixture-read-token' }, { status: 201 });
    };
  `;
  assert.equal(hostGithubReadToken(repo, {
    env: appEnv,
    readKey: () => key,
    spawn: (file, args, options) => spawnSync(file, ["--import", `data:text/javascript,${encodeURIComponent(fakeFetch)}`, ...args], options),
  }), "fixture-read-token");
}

function assertRefusals(): void {
  const noRequest = () => assert.fail("no exchange child should start");
  for (const name of ["GH_APP_ID", "GH_APP_INSTALLATION_ID", "GH_APP_PRIVATE_KEY_PATH"]) {
    assert.throws(() => hostGithubReadToken(repo, { env: { ...appEnv, [name]: "" }, spawn: noRequest }),
      { message: "no host GitHub read credential: set GH_APP_ID, GH_APP_INSTALLATION_ID and GH_APP_PRIVATE_KEY_PATH" });
  }
  assert.throws(() => hostGithubReadToken("", { env: appEnv, spawn: noRequest }),
    { message: "no host GitHub read credential: expected a repository name" });
  assert.throws(() => hostGithubReadToken(repo, { env: { ...appEnv, GH_APP_PRIVATE_KEY_PATH: "/" }, spawn: noRequest }),
    { message: "no host GitHub read credential: the App key could not sign a JWT" });

  for (const [status, stdout, message] of [
    [1, `{"token":"${ambient}"}`, "installation token exchange failed"],
    [0, `malformed response with ${ambient}`, "invalid installation token response"],
    [0, "{}", "invalid installation token response"],
    [0, '{"token":""}', "invalid installation token response"],
    [0, '{"token":"fixture-read-token\\n"}', "invalid installation token response"],
  ] as const) {
    let calls = 0;
    const exchange = () => {
      calls += 1;
      return { pid: 1, output: [], status, signal: null, stdout, stderr: ambient };
    };
    assert.throws(() => hostGithubReadToken(repo, { env: appEnv, readKey: () => key, spawn: exchange }),
      { message: `no host GitHub read credential: ${message}` });
    assert.equal(calls, 1, "no follow-up exchange with broader permissions");
  }
}

test("W1-T11774 criterion 1: test/deploy/the-progress-watchdog-reads-github-with-the-host-read-credential.test.ts", async (t) => {
  await t.test("the rendered watchdog receives the host App credential", assertLauncherCredential);
  await t.test("the App exchange requests pull request reads on one repository", assertReadScope);
  await t.test("the read credential is refused without usable App credentials or exchange", assertRefusals);
});
