import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import { cliInvocationTarget, deriveControlInterventions } from "#src/lib/operator-interventions.js";
import { routeOperatorInterventions } from "#src/lib/sre-lane.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const MIN = 60_000;
const ago = (minutes: number) => fixedClock(NOW - minutes * MIN).iso();
type Row = Record<string, unknown>;

/** A dispatched, zero-exit invocation, as the CLI entry leaves it. */
function invocation(verb: string, target: string | undefined, minutesAgo: number, runId = "CLI-1"): Row[] {
  const base = { actor: "unknown", run_id: runId, task_id: "CLI", verb, recognised: true };
  return [
    { ...base, ts: ago(minutesAgo), step: "cli.invoked", argv_shape: ["<arg>"], ...(target === undefined ? {} : { target }) },
    { ...base, ts: ago(minutesAgo - 1), step: "cli.completed", dispatched: true, exit_code: 0 },
  ];
}
const disposed = (pr: number, minutesAgo: number, blocker: string, owner: string): Row =>
  ({ ts: ago(minutesAgo), step: "sweep.disposed", run_id: "S", task_id: "_sweep", pr_number: pr, blocker, blocker_owner: owner, reason: "checks green" });

function tmp(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-hand-review-target-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "state"), { recursive: true });
  return dir;
}

/** One routing pass that reads `rows` as its slice and finds the dispositions in the state directory's real ledger. */
async function route(root: string, rows: readonly Row[], over: { nowMs?: number; stateDir?: string } = {}) {
  const written: LedgerLine[] = [];
  const logged: string[] = [];
  const nowMs = over.nowMs ?? NOW;
  await routeOperatorInterventions({
    stateDir: over.stateDir ?? join(root, "state"), nowMs, detectors: [], readRoutingHistory: async () => [],
    readRows: () => rows, writeEvent: (line) => { written.push({ ...line, ts: fixedClock(nowMs).iso() }); }, log: (step) => { logged.push(step); },
  });
  return { written, logged, interventions: written.filter((r) => r.step === "operator.intervention") };
}

test("W1-T17899 criterion 1: a hand-run review names its pull request and the prior disposition", async (t) => {
  const root = tmp(t);
  writeLedger([
    disposed(101, 90, "awaiting-ci", "ci"), disposed(101, 30, "awaiting-review", "review-lane"),
    disposed(101, 5, "armed-idle", "armed-idle-merge"), disposed(102, 20, "conflict", "conflict-rebase"),
  ], { dir: join(root, "state") });
  const rows = invocation("review", "pr#101", 10);
  const pass = await route(root, rows);
  assert.deepEqual(pass.interventions.map((r) => [r.action, r.target, r.cause_class]), [["cli.review", "pr#101", "awaiting-review:review-lane:checks-green"]],
    "the disposition before the review, not the newer one and not another pull request's");
  // A later pass reads the recorded row back and keeps its cause, though the slice still holds no disposition.
  const again = await route(root, [...rows, ...pass.written], { nowMs: NOW + 15 * MIN });
  assert.deepEqual(again.written, [], "nothing is written or routed twice");

  // A release is tied to the breaker record it answered.
  const trip = { ts: ago(60), step: "dispatch.circuit_broken.verified", task_id: "W1-T5", disposition: "still broken" };
  assert.equal(deriveControlInterventions([trip, ...invocation("release", "W1-T5", 10)])[0]!.cause_class, "breaker:still-broken");
});

test("W1-T17899 criterion 2: a target with no prior record says what was looked at", async (t) => {
  const root = tmp(t);
  writeLedger([disposed(7, 20, "conflict", "conflict-rebase")], { dir: join(root, "state") });
  const pass = await route(root, invocation("review", "pr#101", 10));
  assert.deepEqual(pass.interventions.map((r) => r.cause_class), ["cli-review:pull-request-has-no-recorded-disposition"]);
  assert.equal(deriveControlInterventions(invocation("release", "W1-T5", 10))[0]!.cause_class, "cli-release:task-has-no-recorded-breaker");

  // A ledger that cannot be read is said to be unread, never that nothing was found.
  const unreadable = tmp(t);
  mkdirSync(join(unreadable, "state", "ledger.ndjson"));
  const failed = await route(unreadable, invocation("review", "pr#101", 10));
  assert.deepEqual(failed.interventions.map((r) => r.cause_class), ["cli-review:pull-request-disposition-unread"]);
  assert.deepEqual(failed.logged, ["sre_lane.dispositions_unread"]);
});

test("W1-T17899 criterion 3: any other argument stays redacted", (t) => {
  const self = () => "remudero";
  assert.equal(cliInvocationTarget("review", ["#42"], self), "pr#42");
  assert.equal(cliInvocationTarget("review", ["42", "--repo", "someone/remudero"], self), "pr#42");
  assert.equal(cliInvocationTarget("release", ["CONSOLE-T9", "--reason", "x"], self), "CONSOLE-T9");
  for (const [verb, argv] of [
    ["review", ["42", "--repo", "another"]], ["review", ["42", "--repo=another"]], ["review", ["42", "--repo"]], ["review", ["feat/acme"]], ["review", []],
    ["review", ["--repo", "42"]], ["release", ["acme secret"]], ["release", ["W1-T5 acme"]], ["release", []], ["notify", ["42"]], [undefined, ["42"]],
  ] as const) assert.equal(cliInvocationTarget(verb, argv, self), undefined, `${verb} ${argv.join(" ")}`);

  // The real CLI entry: a recorded target, and a free-text argument that never reaches the ledger.
  const home = tmp(t);
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root: home, claudeBin: "/bin/true" }));
  const run = (args: string[]) => {
    const entry = join(home, "entry.mjs");
    writeFileSync(entry, [`import { main } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src", "run-task.ts")).href)};`,
      `process.argv = [process.argv[0], "rmd", ...${JSON.stringify(args)}];`, "await main({ dispatch: async () => { process.exit(0); } });"].join("\n"));
    const env = { ...process.env, HOME: home, RMD_SELF_SYNC_DONE: "1", GH_TOKEN: "", GH_APP_ID: "", GH_APP_PRIVATE_KEY: "", GH_APP_INSTALLATION_ID: "" };
    assert.equal(spawnSync(process.execPath, ["--import", "tsx", entry], { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 120_000 }).status, 0);
  };
  run(["review", "42"]);
  run(["release", "acme-overdue-invoice", "--reason", "k9Zq2x"]);
  const text = readFileSync(join(home, "state", "ledger.ndjson"), "utf8");
  const targets = text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row).filter((r) => r.step === "cli.invoked").map((r) => [r.verb, r.target]);
  assert.deepEqual(targets, [["review", "pr#42"], ["release", undefined]]);
  for (const secret of ["acme-overdue-invoice", "k9Zq2x"]) assert.ok(!text.includes(secret), secret);
});

test("W1-T17899 invariant: other interventions derive as before", () => {
  const rows: Row[] = [
    { ts: ago(60), step: "fleet.pause", actor: "operator_human", reason: "deploy", instance: "core" },
    { ts: ago(50), step: "fleet.resume", actor: "operator_human", instance: "core" },
    { ts: ago(40), step: "dispatch.breaker_released", actor: "operator_human", task_id: "W1-T5" },
    ...invocation("review", undefined, 30, "CLI-2"), ...invocation("stop", undefined, 20, "CLI-3"),
  ];
  assert.deepEqual(deriveControlInterventions(rows).map((i) => [i.action, i.target, i.cause_class]), [
    ["fleet.pause", "core", "hand-pause:deploy"],
    ["fleet.resume", "core", "foreign-pause:deploy"],
    ["dispatch.breaker_released", "W1-T5", "breaker:not-tripped"],
    ["cli.review", "cli:review", "cli-review:no-recorded-cause"],
    ["cli.stop", "cli:stop", "cli-stop:no-recorded-cause"],
  ]);
});
