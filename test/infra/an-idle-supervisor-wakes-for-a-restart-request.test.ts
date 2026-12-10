import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const BASE = "a".repeat(40);
const SINCE = "2026-11-23T12:00:00.000Z";
const SINCE_S = Date.parse(SINCE) / 1000;

/** Run the probe over an empty board with an unchanged engine, so only the restart marker can wake it. */
function probe(t: TestContext, restartAt?: number) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}idle-restart-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const github = ghShim([{ when: "api", stdoutEnv: "FIXTURE_BOARD" }]);
  t.after(() => rmSync(github.dir, { recursive: true, force: true }));
  const state = join(root, "state");
  const stubs = join(root, "stubs");
  mkdirSync(state);
  mkdirSync(stubs);
  const marker = join(state, "idle-starved.marker");
  writeFileSync(join(state, "ledger.ndjson"), "");
  writeFileSync(marker, SINCE);
  utimesSync(marker, SINCE_S, SINCE_S);
  if (restartAt !== undefined) {
    const request = join(state, "RESTART_REQUESTED");
    writeFileSync(request, "");
    utimesSync(request, restartAt, restartAt);
  }
  writeFileSync(join(stubs, "git"), '#!/bin/sh\ncase "$*" in *rev-parse*) printf "%s\\n" "$FIXTURE_ENGINE";; *ls-remote*) printf "%s\\trefs/heads/main\\n" "$FIXTURE_TARGET";; *) exit 2;; esac\n', { mode: 0o755 });
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GH_APP_|GH_TOKEN$|GITHUB_TOKEN$|RMD_)/.test(key)));
  return spawnSync("bash", [join(REPO_ROOT, "deploy", "idle-starved-probe.sh"), "fake/arcade", root, BASE, state, SINCE, marker, root, "pr-board", BASE], {
    encoding: "utf8", timeout: 10_000,
    env: { ...ambient, PATH: `${stubs}:${github.dir}:${process.env.PATH ?? ""}`, GH_TOKEN: "fixture", FIXTURE_ENGINE: BASE, FIXTURE_TARGET: BASE, FIXTURE_BOARD: "[]" },
  });
}

test("W1-T15776: an idle probe wakes for a restart request newer than the idle marker", (t) => {
  const result = probe(t, SINCE_S + 60);
  assert.equal(result.status, 10, result.stderr);
});

test("W1-T15776: an idle probe with no newer restart request stays quiet", (t) => {
  const none = probe(t);
  assert.equal(none.status, 0, none.stderr);
  const stale = probe(t, SINCE_S - 60);
  assert.equal(stale.status, 0, stale.stderr);
});
