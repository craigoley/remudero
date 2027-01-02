import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { PARK_ALERT_READ_MINUTES } from "#src/lib/daemon.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const BASE = "a".repeat(40);
const SINCE = "2026-11-23T12:00:00.000Z";
const START = Date.parse(SINCE) / 1000;
const DAY = 86_400;
const WAKE_PROBE_DEADLINE_MS = 60_000;
type Row = Record<string, unknown>;

function probe(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}idle-probe-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const github = ghShim([{ when: "/pulls?", stdoutEnv: "FIXTURE_BOARD" }, { when: "/actions/runs?", stdoutEnv: "FIXTURE_RUNS" }, { when: "/alerts?", stdoutEnv: "FIXTURE_ALERTS" }]);
  t.after(() => rmSync(github.dir, { recursive: true, force: true }));
  const state = join(root, "state");
  const stubs = join(root, "stubs");
  const engine = join(root, "engine");
  mkdirSync(state);
  mkdirSync(stubs);
  mkdirSync(join(engine, "bin"), { recursive: true });
  writeFileSync(join(engine, "bin", "rmd"), '#!/bin/sh\n[ "$1" = gh ] && [ "$2" = with-credential ] || exit 2\nshift 2\nwhile [ "$#" -gt 0 ] && [ "$1" != -- ]; do shift; done\n[ "$#" -gt 0 ] || exit 2\nshift\nexec "$@"\n', { mode: 0o755 });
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
    ghCalls: () => github.calls(),
    gitCalls: () => existsSync(join(root, "git-calls")) ? readFileSync(join(root, "git-calls"), "utf8") : "",
    run: (elapsed: number, opts: { mode?: string; board?: string; target?: string; runs?: string; alerts?: string } = {}) => {
      const now = START + elapsed;
      const result = spawnSync("bash", [join(REPO_ROOT, "deploy", "idle-starved-probe.sh"), "fake/arcade", root, BASE, state, SINCE, marker, engine, opts.mode ?? "full"], {
        encoding: "utf8", timeout: WAKE_PROBE_DEADLINE_MS,
        env: {
          ...ambient, PATH: `${stubs}:${github.dir}:${process.env.PATH ?? ""}`, GH_TOKEN: "fixture",
          FIXTURE_NOW: String(now), FIXTURE_ISO: new Date(now * 1000).toISOString(), FIXTURE_GIT_CALLS: join(root, "git-calls"),
          FIXTURE_TARGET: opts.target ?? BASE, FIXTURE_BOARD: opts.board ?? "[]",
          FIXTURE_RUNS: opts.runs ?? '{"workflow_runs":[]}', FIXTURE_ALERTS: opts.alerts ?? "[]",
        },
      });
      assert.equal(result.error, undefined, `${result.error}\n${result.stderr}`);
      assert.equal(result.signal, null, result.stderr);
      return result;
    },
  };
}

test("W1-T20097 criterion 3: a quiet probe exits 0 and new work exits 10 under the named deadline", (t) => {
  const p = probe(t);
  const quiet = p.run(1);
  assert.equal(quiet.status, 0, quiet.stderr);
  const wake = p.run(2, { board: '[{"number":1}]' });
  assert.equal(wake.status, 10, wake.stderr);
});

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

test("W1-T18036: known work wakes a parked daemon when it comes due, and not before", (t) => {
  const p = probe(t);
  const wakeAt = join(p.state, "idle-starved.wake-at");
  writeFileSync(wakeAt, `${START + 3_600}\n`);
  assert.equal(p.run(3_599, { mode: "local" }).status, 0);
  assert.deepEqual(p.rows(), []);
  assert.equal(p.run(3_600, { mode: "local" }).status, 10);
  assert.deepEqual(p.rows().map((row) => [row.step, row.idle_since]), [["daemon.idle_starved.due_wake", SINCE]]);
  writeFileSync(wakeAt, "soon\n");
  assert.equal(p.run(1, { mode: "local" }).status, 2, "a time it cannot read wakes the daemon");
});

test("W1-T18036: an operator's release of a task that failed too often wakes a parked daemon", (t) => {
  const p = probe(t);
  writeFileSync(p.ledger, `${JSON.stringify({ ts: "2026-11-23T11:59:59.000Z", step: "dispatch.breaker_released" })}\n`);
  assert.equal(p.run(1).status, 0, "a release the daemon had already read");
  writeFileSync(p.ledger, `${JSON.stringify({ ts: SINCE, step: "dispatch.breaker_released" })}\n`);
  assert.equal(p.run(1).status, 10);
});

test("W1-T17910: a red main or a new security alert after the park wakes it, an older one does not", (t) => {
  const before = "2026-11-23T11:59:59Z", after = "2026-11-23T12:00:01Z", long = "2026-11-23T11:30:00Z";
  const p = probe(t);
  const runs = (at: string) => JSON.stringify({ total_count: 1, workflow_runs: [{ updated_at: at }] });
  const alerts = (at: string) => JSON.stringify([{ created_at: at }]);
  assert.equal(p.run(60, { runs: runs(before), alerts: alerts(long) }).status, 0);
  assert.equal(p.run(60, { mode: "pr-board", runs: runs(after) }).status, 10);
  assert.equal(p.run(60, { mode: "full", alerts: alerts(after) }).status, 10);
  // Parking accepts an alert read of this age, so an alert from just after such a read still wakes it.
  const unread = new Date(Date.parse(before) - PARK_ALERT_READ_MINUTES * 60_000).toISOString().replace(".000Z", "Z");
  assert.equal(p.run(60, { mode: "full", alerts: alerts(unread) }).status, 10);
  const calls = p.ghCalls().join("\n");
  for (const source of ["dependabot", "code-scanning", "secret-scanning"]) assert.match(calls, new RegExp(`${source}/alerts\\?state=open&sort=created&direction=desc`));
});

test("W1-T17910: an alert or run read the repository refuses is no wake", (t) => {
  const p = probe(t);
  assert.equal(p.run(60, { runs: '{"message":"Not Found"}', alerts: '{"message":"Dependabot alerts are disabled"}' }).status, 0);
});

test("W1-T17910: the local look reads no network and tells a pull request event from a check event", (t) => {
  const p = probe(t);
  const event = join(p.state, "SWEEP_WAKE_REQUESTED");
  const deliver = (name: string, atMs: number) => {
    writeFileSync(event, JSON.stringify({ deliveryId: name, event: name, action: "completed" }));
    utimesSync(event, atMs / 1000, atMs / 1000);
  };
  const local = () => p.run(60, { mode: "local" }).status;
  assert.equal(local(), 0, "nothing arrived");
  const now = Date.now();
  deliver("pull_request", now - 3_600_000);
  assert.equal(local(), 0, "an event older than the park was the daemon's own");
  deliver("check_run", now + 1_000);
  assert.equal(local(), 0, "the regular reads judge a finished check");
  deliver("pull_request", now + 2_000);
  assert.equal(local(), 20, "a pull request event needs a look at GitHub");
  assert.equal(local(), 0, "one look per event");
  deliver("issue_comment", now + 3_000);
  assert.equal(local(), 10, "an operator's answer is work by itself");
  assert.deepEqual(p.ghCalls(), []);
  assert.equal(p.gitCalls(), "");
});

test("W1-T18324: a parked daemon wakes for a product note saved after it parked, not for an older one", (t) => {
  const p = probe(t);
  utimesSync(p.marker, START, START);
  mkdirSync(join(p.state, "product-notes"));
  const note = join(p.state, "product-notes", "note-0123456789abcdef.json");
  writeFileSync(note, "{}");
  utimesSync(note, START - 60, START - 60);
  assert.equal(p.run(5, { mode: "local" }).status, 0);
  utimesSync(note, START + 60, START + 60);
  assert.equal(p.run(65, { mode: "local" }).status, 10);
});
