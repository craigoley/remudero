import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ghBrokerDir } from "#src/lib/gh-read-broker-client.js";
import { ghReadCadenceStampPath } from "#src/lib/github-transport.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T18895 criterion 1: an empty RMD_GH_CACHE_HOME resolves the read stamp to the file the hook writes", (t) => {
  const home = mkdtempSync(join(tmpdir(), "rmd-empty-gh-cache-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, RMD_GH_CACHE_HOME: "" };
  const hook = spawnSync("bash", [join(REPO_ROOT, "hooks", "deny-floor.sh")], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "gh pr view 1" } }),
    encoding: "utf8",
    env: { PATH: process.env.PATH, ...env },
  });
  assert.ifError(hook.error);
  assert.equal(hook.status, 0, hook.stderr);

  const cache = join(home, ".cache", "remudero");
  const stamp = join(cache, "gh-last-read");
  assert.ok(statSync(stamp).isFile(), "the hook stamps the first read");
  assert.equal(ghReadCadenceStampPath(env), stamp);
  assert.equal(ghBrokerDir(env), join(cache, "gh-broker"));
});

test("W1-T18895 criterion 2: an empty XDG_CACHE_HOME falls through to HOME/.cache in both resolvers", () => {
  const env = { HOME: "/home/operator", XDG_CACHE_HOME: "" };
  assert.equal(ghReadCadenceStampPath(env), "/home/operator/.cache/remudero/gh-last-read");
  assert.equal(ghBrokerDir(env), "/home/operator/.cache/remudero/gh-broker");
});

test("W1-T18895 criterion 3: a non-empty RMD_GH_CACHE_HOME still wins over XDG_CACHE_HOME", () => {
  const env = { HOME: "/home/operator", RMD_GH_CACHE_HOME: "/shared/cache", XDG_CACHE_HOME: "/xdg/cache" };
  assert.equal(ghReadCadenceStampPath(env), "/shared/cache/remudero/gh-last-read");
  assert.equal(ghBrokerDir(env), "/shared/cache/remudero/gh-broker");
});

test("W1-T18895 criterion 4: with no cache variable the stamp sits under HOME/.cache and no HOME gives none", () => {
  const env = { HOME: "/home/operator" };
  assert.equal(ghReadCadenceStampPath({ ...env, XDG_CACHE_HOME: "/xdg/cache" }), "/xdg/cache/remudero/gh-last-read");
  assert.equal(ghBrokerDir({ ...env, XDG_CACHE_HOME: "/xdg/cache" }), "/xdg/cache/remudero/gh-broker");
  assert.equal(ghReadCadenceStampPath(env), "/home/operator/.cache/remudero/gh-last-read");
  assert.equal(ghBrokerDir(env), "/home/operator/.cache/remudero/gh-broker");
  assert.equal(ghReadCadenceStampPath({}), undefined);
  assert.equal(ghBrokerDir({}), undefined);
});
