import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const BASE = "a".repeat(40);
const SINCE = "2026-11-23T12:00:00.000Z";
const START = Date.parse(SINCE) / 1000;
const DAY = 86_400;
type Row = Record<string, unknown>;

function probe(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}idle-probe-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const github = ghShim([{ when: "api", stdoutEnv: "FIXTURE_BOARD" }]);
  t.after(() => rmSync(github.dir, { recursive: true, force: true }));
  const state = join(root, "state");
  const stubs = join(root, "stubs");
  mkdirSync(state);
  mkdirSync(stubs);
  const ledger = join(state, "ledger.ndjson");
  const marker = join(state, "idle-starved.marker");
  writeFileSync(ledger, "");
  writeFileSync(marker, SINCE);
  writeFileSync(join(stubs, "git"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$FIXTURE_GIT_CALLS"\ncase "$*" in *ls-remote*) printf "%s\\trefs/heads/main\\n" "$FIXTURE_TARGET";; *) exit 2;; esac\n', { mode: 0o755 });
  writeFileSync(join(stubs, "date"), '#!/bin/sh\ncase "$*" in +%s) printf "%s\\n" "$FIXTURE_NOW";; *) printf "%s\\n" "$FIXTURE_ISO";; esac\n', { mode: 0o755 });
  const ambient = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(GH_APP_|GH_TOKEN$|GITHUB_TOKEN$|RMD_)/.test(key)));
  return {
    state, ledger, marker,
    rows: (): Row[] => readFileSync(ledger, "utf8").split("\n").filter(Boolean).map((line): Row => JSON.parse(line)),
    gitCalls: () => existsSync(join(root, "git-calls")) ? readFileSync(join(root, "git-calls"), "utf8") : "",
    run: (elapsed: number, opts: { mode?: string; board?: string; target?: string } = {}) => {
      const now = START + elapsed;
      const result = spawnSync("bash", [join(REPO_ROOT, "deploy", "idle-starved-probe.sh"), "fake/arcade", root, BASE, state, SINCE, marker, root, opts.mode ?? "full"], {
        encoding: "utf8", timeout: 10_000,
        env: {
          ...ambient, PATH: `${stubs}:${github.dir}:${process.env.PATH ?? ""}`, GH_TOKEN: "fixture",
          FIXTURE_NOW: String(now), FIXTURE_ISO: new Date(now * 1000).toISOString(), FIXTURE_GIT_CALLS: join(root, "git-calls"),
          FIXTURE_TARGET: opts.target ?? BASE, FIXTURE_BOARD: opts.board ?? "[]",
        },
      });
      assert.equal(result.signal, null, result.stderr);
      return result;
    },
  };
}

test("W1-T17909: a parked daemon stays parked for a day whatever core merges, then wakes once for upkeep", (t) => {
  const p = probe(t);
  for (const elapsed of [0, 3_600, DAY - 1]) for (const mode of ["pr-board", "full"]) {
    const result = p.run(elapsed, { mode });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.doesNotMatch(p.gitCalls(), /rev-parse/, "the probe never asks which engine revision is installed");
  assert.match(p.gitCalls(), /ls-remote/, "positive control: the full probe did ask about the target's main");
  assert.deepEqual(p.rows(), []);
  const wake = p.run(DAY, { mode: "pr-board" });
  assert.equal(wake.status, 10, wake.stderr);
  assert.equal(p.rows().length, 1);
  assert.equal(p.rows()[0]!.step, "daemon.idle_starved.upkeep_wake");
  assert.equal(p.rows()[0]!.idle_since, SINCE);
});

test("W1-T17909: work for the parked daemon still wakes it at once", (t) => {
  for (const kind of ["board", "main", "release", "kick", "inbox", "restart", "approval-job", "uncertain"]) {
    const p = probe(t);
    assert.equal(p.run(1).status, 0, `${kind}: nothing yet`);
    if (kind === "release") writeFileSync(p.ledger, `${JSON.stringify({ ts: SINCE, step: "ratify.approved" })}\n`);
    if (kind === "kick") writeFileSync(join(p.state, "KICK_REQUESTED-task"), "{}");
    if (kind === "inbox") writeFileSync(join(p.state, "inbox-proposals.json"), "{}");
    if (kind === "restart") writeFileSync(join(p.state, "RESTART_REQUESTED"), "{}");
    if (kind === "approval-job") {
      mkdirSync(join(p.state, "approval-jobs"));
      writeFileSync(join(p.state, "approval-jobs", `${"d".repeat(64)}.json`), "{}");
    }
    const wake = p.run(2, {
      mode: kind === "main" || kind === "release" ? "full" : "pr-board",
      board: kind === "board" ? '[{"number":1}]' : kind === "uncertain" ? "bad json" : "[]",
      target: kind === "main" ? "c".repeat(40) : BASE,
    });
    assert.equal(wake.status, kind === "uncertain" ? 2 : 10, `${kind}: ${wake.stderr}`);
  }
});

test("W1-T17909: a restart request older than the park does not wake it", (t) => {
  const p = probe(t);
  const request = join(p.state, "RESTART_REQUESTED");
  writeFileSync(request, "{}");
  const before = new Date(Date.now() - 3_600_000);
  utimesSync(request, before, before);
  assert.equal(p.run(1).status, 0);
});

test("W1-T17909: a release written to a file rotated since parking wakes it, and an archive older than the park is not opened", (t) => {
  const release = `${JSON.stringify({ ts: SINCE, step: "ratify.approved" })}\n`;
  const p = probe(t);
  const archive = join(p.state, "ledger.older.ndjson");
  writeFileSync(archive, release);
  const before = new Date(Date.now() - 3_600_000);
  utimesSync(archive, before, before);
  assert.equal(p.run(1).status, 0);
  writeFileSync(join(p.state, "ledger.rotated.ndjson.gz"), gzipSync(release));
  assert.equal(p.run(1).status, 10);
});
