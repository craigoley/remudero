import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ghBrokerDir } from "#src/lib/gh-read-broker-client.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HOOK = join(REPO_ROOT, "hooks/deny-floor.sh");
const ECHOED_WRITE = "echo gh pr comment 1; gh pr view 2";
const ROUTED = /routed - a live GitHub read broker/;
const PACED = /floor 180s, W1-T3275/;

function hook(t: TestContext, command: string, mode: "live" | "recent" | "idle", worker = false) {
  const cache = mkdtempSync(join(tmpdir(), "rmd-gh-executed-"));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const broker = ghBrokerDir({ RMD_GH_CACHE_HOME: cache })!;
  if (mode === "recent") {
    mkdirSync(join(cache, "remudero"));
    writeFileSync(join(cache, "remudero", "gh-last-read"), "");
  } else {
    mkdirSync(broker, { recursive: true });
    if (mode === "live") writeFileSync(join(broker, "heartbeat"), "60\n");
  }
  const args = worker ? [HOOK, "--confine-file-tools"] : [HOOK];
  const result = spawnSync("bash", args, {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    encoding: "utf8",
    env: { ...process.env, RMD_GH_CACHE_HOME: cache, RMD_GH_COOLDOWN_S: "180", RMD_DENY_FLOOR_ONLY: "", RMD_HOUSE_RULE_OVERRIDE: "" },
  });
  assert.ifError(result.error);
  const path = join(broker, "invalidations");
  const invalidations = existsSync(path) ? readFileSync(path, "utf8") : "";
  return { status: result.status, stderr: result.stderr, invalidations };
}

test("W1-T18949 criterion 1: an echoed gh write does not stop the gh read beside it being routed under a live broker", (t) => {
  for (const command of [ECHOED_WRITE, "echo gh api repos/o/r/issues/1/comments -f body=x; gh pr view 2"]) {
    const result = hook(t, command, "live");
    assert.equal(result.status, 2, command);
    assert.match(result.stderr, ROUTED, command);
    assert.equal(result.invalidations, "", command);
  }
});

test("W1-T18949 criterion 2: an echoed gh write does not stop the gh read beside it being paced by the cadence floor", (t) => {
  const result = hook(t, ECHOED_WRITE, "recent");
  assert.equal(result.status, 2);
  assert.match(result.stderr, PACED);
});

test("W1-T18949 criterion 3: an echoed gh write records no invalidation", (t) => {
  const result = hook(t, ECHOED_WRITE, "idle");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.invalidations, "");

  const write = hook(t, "echo gh pr comment 1; gh run rerun 2", "live");
  assert.equal(write.status, 0, write.stderr);
  assert.equal(write.invalidations, "", "the real write has no PR target");
});

test("W1-T18949 criterion 4: an echoed gh auth status does not exempt the gh read that runs beside it", (t) => {
  for (const command of ["echo gh auth status; gh pr view 2", "echo gh api rate_limit; gh pr view 2"]) {
    const result = hook(t, command, "recent");
    assert.equal(result.status, 2, command);
    assert.match(result.stderr, PACED, command);
  }
});

test("W1-T18949 criterion 5: a real gh write is still counted as a write", (t) => {
  for (const [command, expected] of [
    ["gh pr comment 1 -b x", "* 1\n"],
    ["bash -c 'gh pr comment 1'", "* 1\n"],
    ["bash -c 'gh pr comment 1 -R o/r'", "o/r 1\n"],
  ]) {
    const result = hook(t, command, "live");
    assert.equal(result.status, 0, `${command}\n${result.stderr}`);
    assert.equal(result.invalidations, expected, command);
  }
});

test("W1-T18949 criterion 6: a real gh read inside the cadence window is still refused", (t) => {
  const result = hook(t, "gh pr view 2", "recent");
  assert.equal(result.status, 2);
  assert.match(result.stderr, PACED);
});

test("W1-T18949 criterion 7: the exempt and local gh calls are still not routed or paced", (t) => {
  for (const command of ["gh api rate_limit", "gh auth status", "gh --version", "gh help pr"]) {
    for (const mode of ["live", "recent"] as const) {
      const result = hook(t, command, mode);
      assert.equal(result.status, 0, `${command} (${mode})\n${result.stderr}`);
      assert.equal(result.invalidations, "", command);
    }
  }
});

test("W1-T18949 criterion 8: the existing deny rules still refuse the same commands", (t) => {
  const cli = "gh";
  for (const [command, reason] of [
    [`${cli} pr merge 1`, /only the orchestrator may merge or arm it/],
    [`${cli} auth logout`, /gh auth mutation/],
    [`${cli} api repos/o/r/statuses/abc123 -f state=success`, /commit-status endpoint/],
    [`for i in 1 2 3; do ${cli} pr view 2; sleep 20; done`, /inline polling loop/],
    [["git", "stash"].join(" "), /house rule: never stash/],
  ] as const) {
    const result = hook(t, command, "live", true);
    assert.equal(result.status, 2, command);
    assert.match(result.stderr, reason, command);
    assert.equal(result.invalidations, "", command);
  }
});

test("a real write invalidates its own target when the command names another PR or issue", (t) => {
  for (const [command, expected] of [
    [`echo gh pr view 2; bash -c "gh 'pr' 'comment' 1 -R o/r"`, "o/r 1\n"],
    ["gh api repos/o/r/issues/3/comments -f body=x; gh api repos/o/r/issues/2", "o/r 3\n"],
  ]) {
    const result = hook(t, command, "live");
    assert.equal(result.status, 0, `${command}\n${result.stderr}`);
    assert.equal(result.invalidations, expected, command);
  }
});

test("an incomplete walk retains rule 10's whole-text verdict", (t) => {
  const result = hook(t, `${ECHOED_WRITE}; echo 'unfinished`, "live");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.invalidations, "* 1\n");
});
