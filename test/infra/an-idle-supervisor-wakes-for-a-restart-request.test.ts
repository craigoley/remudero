import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function probe(t: TestContext, requestOffsetMs?: number) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}idle-restart-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const github = ghShim([{ when: "api", stdout: "[]" }]);
  t.after(() => rmSync(github.dir, { recursive: true, force: true }));
  const state = join(root, "state");
  const stubs = join(root, "stubs");
  mkdirSync(state);
  mkdirSync(stubs);
  const sinceMs = Math.floor(Date.now() / 1000) * 1000 - 60_000;
  const since = new Date(sinceMs).toISOString();
  const marker = join(state, "idle-starved.marker");
  writeFileSync(marker, `${since}\n`);
  // The supervisor writes a whole-second timestamp; the file's own mtime can be later.
  utimesSync(marker, (sinceMs + 500) / 1000, (sinceMs + 500) / 1000);
  const ledger = join(state, "ledger.ndjson");
  const rows = JSON.stringify({ ts: since, step: "daemon.idle_starved.enter" }) + "\n";
  writeFileSync(ledger, rows);
  const request = join(state, "RESTART_REQUESTED");
  let requestBody: string | undefined;
  if (requestOffsetMs !== undefined) {
    const requestedAt = new Date(sinceMs + requestOffsetMs).toISOString();
    requestBody = JSON.stringify({ origin: "progress-watchdog", requestedAt });
    writeFileSync(request, requestBody);
    utimesSync(request, (sinceMs + requestOffsetMs) / 1000, (sinceMs + requestOffsetMs) / 1000);
  }
  const sha = "a".repeat(40);
  writeFileSync(join(stubs, "git"), `#!/bin/sh\nprintf '%s\\n' '${sha}'\n`, { mode: 0o755 });
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GH_APP_|GH_TOKEN$|GITHUB_TOKEN$|RMD_)/.test(key)));
  const result = spawnSync("bash", [join(REPO_ROOT, "deploy", "idle-starved-probe.sh"),
    "fake/arcade", root, sha, state, since, marker, root, "pr-board", sha], {
    encoding: "utf8", timeout: 10_000,
    env: { ...ambient, PATH: `${stubs}:${github.dir}:${process.env.PATH ?? ""}`, GH_TOKEN: "fixture" },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(readFileSync(ledger, "utf8"), rows, "the probe leaves ledger rows unchanged");
  assert.equal(readFileSync(marker, "utf8"), `${since}\n`);
  if (requestBody !== undefined) {
    assert.equal(readFileSync(request, "utf8"), requestBody, "the daemon consumes the request after waking");
  }
  return { result, calls: github.calls() };
}

test("W1-T15776: an idle probe wakes for a restart request newer than the idle marker", (t) => {
  const p = probe(t, 1);
  assert.equal(p.result.status, 10, p.result.stderr);
  assert.equal(p.result.stdout, "");
  assert.equal(p.result.stderr, "");
  assert.deepEqual(p.calls, [], "the restart wakes before the PR-board read");
});

test("W1-T15776: an idle probe with no newer restart request stays quiet", async (t) => {
  for (const [name, offset] of [["absent", undefined], ["older", -1000], ["equal", 0]] as const) {
    await t.test(name, (t) => {
      const p = probe(t, offset);
      assert.equal(p.result.status, 0, p.result.stderr);
      assert.equal(p.result.stdout, "");
      assert.equal(p.result.stderr, "");
      assert.deepEqual(p.calls, ["api repos/fake/arcade/pulls?state=open&per_page=1"]);
    });
  }
});
