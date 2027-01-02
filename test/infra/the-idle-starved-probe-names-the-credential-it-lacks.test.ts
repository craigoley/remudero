import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const BASE = "a".repeat(40);
const MISSING = "idle-starved-probe: no GitHub credential in the environment (GH_TOKEN or GH_APP_*); exiting 2 so the daemon judges\n";

function probe(t: TestContext, storedLogin = false) {
  const root = ownedFixtureDir(t, "tokenless-probe").dir;
  const state = join(root, "state");
  const config = ownedFixtureDir(t, "gh").dir;
  mkdirSync(state);
  const marker = join(state, "idle-starved.marker");
  writeFileSync(marker, "");
  if (storedLogin) writeFileSync(join(config, "hosts.yml"), "github.com:\n  user: stored-operator\n");
  const github = ghShim([
    { when: "/pulls?", stdout: "[]" },
    { when: "/actions/runs?", stdout: '{"workflow_runs":[]}' },
    { when: "/alerts?", stdout: "[]" },
  ], { parent: root });
  const git = ghShim([{ when: "ls-remote", stdout: `${BASE}\trefs/heads/main` }], { parent: root, command: "git" });
  const ambient = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(GH_APP_|GH_TOKEN$|GITHUB_TOKEN$|RMD_)/.test(name)));
  return {
    github, git,
    run(mode: "pr-board" | "full", token?: string, engine = REPO_ROOT) {
      const since = new Date().toISOString().replace(/\.[0-9]{3}Z$/, ".000Z");
      const out = spawnSync("bash", [join(REPO_ROOT, "deploy/idle-starved-probe.sh"),
        "fixture/product", root, BASE, state, since, marker, engine, mode], {
        encoding: "utf8", timeout: 60_000,
        env: { ...ambient, HOME: root, GH_CONFIG_DIR: config, GH_TOKEN: token, RMD_SELF_SYNC_DONE: "1",
          PATH: `${github.dir}:${git.dir}:${process.env.PATH ?? ""}`, NODE_V8_COVERAGE: undefined },
      });
      assert.equal(out.error, undefined, String(out.error));
      assert.equal(out.signal, null, out.stderr);
      return out;
    },
  };
}

test("W1-T20800 criterion 1: a tokenless probe names the missing credential on stderr", (t) => {
  const p = probe(t);
  for (const mode of ["pr-board", "full"] as const) for (const token of [undefined, ""]) {
    assert.equal(p.run(mode, token).stderr, MISSING);
  }
});

test("W1-T20800 criterion 2: a tokenless probe never invokes gh", (t) => {
  const p = probe(t, true);
  for (const mode of ["pr-board", "full"] as const) for (const token of [undefined, ""]) {
    p.run(mode, token);
    assert.deepEqual(p.github.calls(), [], "a stored operator login must not allow any gh invocation");
    assert.deepEqual(p.git.calls(), [], "a tokenless probe must not read the GitHub git origin either");
  }
  // Only the call-log control bypasses resolver startup; tokenless cases use the real engine.
  const engine = ownedFixtureDir(t, "probe-engine").dir;
  mkdirSync(join(engine, "bin"));
  writeFileSync(join(engine, "bin/rmd"), `#!/bin/sh
[ "$1 $2" = "gh with-credential" ] || exit 2
while [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done
[ "$#" -gt 0 ] || exit 2
shift
exec "$@"
`, { mode: 0o755 });
  const authenticated = p.run("full", "fixture-token", engine);
  assert.equal(authenticated.status, 0, authenticated.stderr);
  assert.ok(p.github.calls().some((call) => call.includes("/pulls?")), "positive control: a supplied token permits the PR read");
  assert.ok(p.git.calls().some((call) => call.includes("ls-remote")), "positive control: full mode reads the origin");
});

test("W1-T20800 criterion 3: a tokenless probe still exits with status 2", (t) => {
  const p = probe(t, true);
  for (const mode of ["pr-board", "full"] as const) for (const token of [undefined, ""]) {
    const out = p.run(mode, token);
    assert.equal(out.status, 2, out.stderr);
    assert.equal(out.stdout, "");
  }
});
