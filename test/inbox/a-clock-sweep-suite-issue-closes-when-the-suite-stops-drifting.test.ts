import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { test, type TestContext } from "node:test";
import { ghShim, type GhShimRoute } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error -- plain JavaScript sweep report producer.
import { deriveCandidates, headerLines, renderReport, runnableCandidates } from "#scripts/clock-sweep.mjs";
// @ts-expect-error -- plain JavaScript aggregate workflow entry point.
import { main as aggregate } from "#scripts/clock-sweep-aggregate.mjs";
// @ts-expect-error -- plain JavaScript workflow entry point.
import { markerFor } from "#scripts/needs-human-issue.mjs";

const RUN_URL = "https://github.com/owner/repo/actions/runs/123";
const RESOLVE = ["--resolved", "--source", "clock-sweep"];
const issue = (number: number, source: string, extra = "") => ({ number, body: markerFor(source) + extra });
const list = (issues: unknown[]) => ({ when: "issue list", stdout: JSON.stringify(issues) });

function failingReport(unreached = ["unreached"], passed = ["recovered", "also-recovered"], drifted = ["still-drifting", "new-drift"]) {
  const runnable = [...passed, ...drifted, ...unreached];
  const drift = drifted.map((suite) => ({ suite, fuse: 7, titles: [], detail: "" }));
  const progress = [...passed, ...drifted].map((suite, i) =>
    `  [${String(i + 1).padStart(3)}/${runnable.length}] ${(i < passed.length ? "ok" : "FAIL").padEnd(21)} ${suite}`);
  return [
    ...headerLines(runnable, runnable),
    ...progress,
    ...renderReport({ drift, unreached, runnable, newDrift: drift.slice(1), staleExclusions: [], ceiling: 2, ok: false }),
  ].join("\n");
}

function run(t: TestContext, args: string[], route: GhShimRoute, report?: string) {
  const { dir } = ownedFixtureDir(t, "sweep-recovery");
  const shim = ghShim([
    { when: "issue list --repo owner/repo --state open --label", exit: 1, stderr: "label-filtered lookup" },
    route,
    { when: "issue create", stdout: "https://github.com/owner/repo/issues/100" },
  ], { parent: dir });
  const env = {
    ...process.env,
    PATH: `${shim.dir}:${process.env.PATH}`,
    GITHUB_ACTIONS: undefined,
    RMD_WORKFLOW_ALERT_FILE: undefined,
    RUN_URL,
    RUN_WHEN: "schedule",
  };
  const script = report === undefined ? "needs-human-issue.mjs" : "clock-sweep-deliver.mjs";
  if (report !== undefined) {
    const file = join(dir, "report.txt");
    writeFileSync(file, report);
    args = ["--report", file];
  }
  const result = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", script), ...args, "--repo", "owner/repo"], { cwd: REPO_ROOT, env, encoding: "utf8" });
  assert.ifError(result.error);
  const sent = shim.calls();
  // The repository is proved on every call here; the tests then compare the rest of each command.
  for (const call of sent.filter((line) => /^issue (?:list|create|comment|close) /.test(line))) {
    assert.match(call, /^issue (?:list|create|(?:comment|close) \d+) --repo owner\/repo(?: |$)/);
  }
  return { ...result, calls: sent.map((call) => call.replace(" --repo owner/repo", "")) };
}

const closes = (calls: string[]) => calls.filter((call) => call.startsWith("issue close "));

function failingAggregate(nested = false) {
  const candidates: string[] = deriveCandidates();
  const runnable: string[] = runnableCandidates(candidates);
  const [green, red, skipped] = runnable.filter((suite) => suite.includes("/") === nested);
  assert.ok(green && red && skipped);
  const ran = runnable.filter((suite) => suite !== skipped);
  const report: string[] = [];
  assert.equal(aggregate({
    argv: ["--dir", "shards", "--shards", "1"],
    derive: () => candidates,
    readFile: () => JSON.stringify({
      version: 1, shard: 1, of: 1, candidates: candidates.length, elapsedMs: 1,
      ran, unreached: [skipped], results: ran.map((suite) => ({ suite, failed: suite === red })),
    }),
    recorded: [red],
    log: (line: string) => report.push(line),
  }), 1);
  return { green, red, skipped, report: report.join("\n") };
}

function runHosted(t: TestContext, report: string) {
  const { dir } = ownedFixtureDir(t, "hosted-sweep-recovery");
  const reportPath = join(dir, "sweep-report.txt");
  const artifact = join(dir, "rmd-workflow-alerts.jsonl");
  writeFileSync(reportPath, report);
  const shim = ghShim([{ when: "issue", exit: 1, stderr: "hosted delivery has no issue token" }], { parent: dir });
  const result = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "clock-sweep-deliver.mjs"), "--report", reportPath], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${shim.dir}:${process.env.PATH}`,
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      GITHUB_ACTIONS: "true",
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_STEP_SUMMARY: join(dir, "summary"),
      RMD_WORKFLOW_ALERT_FILE: artifact,
      RUN_URL,
      RUN_WHEN: "schedule",
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(shim.calls(), []);
  return readFileSync(artifact, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
}

test("W1-T13403 criterion 1: a red sweep closes issues for suites it reached and found green", (t) => {
  const open = list([
    issue(1, "clock-sweep:recovered"),
    issue(2, "clock-sweep:unreached"),
    issue(3, "clock-sweep:also-recovered"),
    issue(4, "clock-sweep:removed-suite"),
    issue(5, "clock-sweep"),
  ]);
  const result = run(t, [], open, failingReport());
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(closes(result.calls), ["issue close 1", "issue close 3"]);
  const create = result.calls.findIndex((call) => call.startsWith("issue create "));
  assert.ok(create >= 0, "NEW DRIFT was delivered");
  assert.ok(result.calls.slice(create).some((line) => line.includes("by a later sweep that confirms recovery")));
  for (const number of [1, 3]) {
    const comment = result.calls.findIndex((call) => call.startsWith(`issue comment ${number} `));
    const close = result.calls.indexOf(`issue close ${number}`);
    assert.ok(comment > create && comment < close);
    assert.ok(result.calls.slice(comment, close).some((line) => line.includes(RUN_URL)));
  }
  const truncated = run(t, [], open, failingReport(Array.from({ length: 11 }, (_, i) => `unreached-${i}`)));
  assert.equal(truncated.status, 0, truncated.stderr);
  assert.deepEqual(closes(truncated.calls), []);

  const { green, red, skipped, report } = failingAggregate();
  const merged = run(t, [], list([issue(1, `clock-sweep:${green}`), issue(2, `clock-sweep:${skipped}`)]), report);
  assert.equal(merged.status, 0, merged.stderr);
  assert.deepEqual(closes(merged.calls), ["issue close 1"]);

  const alerts = runHosted(t, report);
  const recovery = alerts.find((alert) => alert.source === `clock-sweep:${green}`);
  assert.equal(recovery?.action, "resolve");
  assert.ok(recovery.body.startsWith(`${markerFor(recovery.source)}\n`));
  assert.ok(recovery.body.includes(RUN_URL));
  assert.ok(!alerts.some((alert) => ["clock-sweep", `clock-sweep:${red}`, `clock-sweep:${skipped}`].includes(alert.source)));

  const hosted = runHosted(t, failingReport());
  assert.deepEqual(hosted.map(({ source, action }) => [source, action]), [
    ["clock-sweep:new-drift", "raise"],
    ["clock-sweep:recovered", "resolve"],
    ["clock-sweep:also-recovered", "resolve"],
  ]);
  const shortReport = runHosted(t, failingReport(Array.from({ length: 11 }, (_, i) => `unreached-${i}`)));
  assert.deepEqual(shortReport.map(({ action }) => action), ["raise"]);
});

test("W1-T13403 criterion 2: a green sweep closes the root issue and every suite issue", (t) => {
  const result = run(t, RESOLVE, list([
    issue(1, "clock-sweep"),
    issue(2, "clock-sweep:alpha"),
    issue(3, "clock-sweep:alphabet"),
    issue(4, "clock-sweeper:alpha"),
    issue(5, "another-source", `\n\nQuoted text:\n${markerFor("clock-sweep:alpha")}`),
    issue(6, "clock-sweep:alpha", " inside prose"),
    issue(7, "clock-sweep:alpha"),
  ]));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(closes(result.calls), ["issue close 1", "issue close 2", "issue close 3", "issue close 7"]);
  for (const number of [1, 2, 3, 7]) {
    const comment = result.calls.findIndex((call) => call.startsWith(`issue comment ${number} `));
    const close = result.calls.indexOf(`issue close ${number}`);
    assert.ok(comment >= 0 && comment < close);
    assert.ok(result.calls.slice(comment, close).some((line) => line.includes(RUN_URL)));
  }
});

test("W1-T13403 criterion 3: an incomplete issue read closes nothing and recorded drift stays open", (t) => {
  const valid = issue(1, "clock-sweep:recovered");
  const failures = [
    { when: "issue list", exit: 1, stdout: JSON.stringify([valid]), stderr: "issue list unavailable" },
    { when: "issue list", stdout: `[${JSON.stringify(valid)},` },
    list([valid, { number: 2 }]),
    list([valid, ...Array.from({ length: 999 }, (_, i) => issue(i + 2, "elsewhere"))]),
  ];
  for (const failure of failures) {
    for (const report of [undefined, failingReport()]) {
      const result = run(t, RESOLVE, failure, report);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /issue list|issue lookup/i);
      assert.deepEqual(closes(result.calls), []);
    }
  }
  const { green, red, report } = failingAggregate();
  const result = run(t, [], list([issue(1, `clock-sweep:${green}`), issue(2, `clock-sweep:${red}`)]), report);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(closes(result.calls), ["issue close 1"]);
});

test("an issue for a suite in a folder closes when a sweep reaches it and finds it green", (t) => {
  // An issue writes the folder's `/` as `:`, because an alert source may not hold a `/`.
  const key = (suite: string) => `clock-sweep:${suite.replaceAll("/", ":")}`;
  const report = failingReport(["ci/unreached"], ["ci/recovered", "ci/deep/recovered"], ["ci/still-drifting", "ci/new-drift"]);
  const open = list(["ci/recovered", "ci/deep/recovered", "ci/still-drifting", "ci/unreached", "ci/elsewhere"].map((suite, i) => issue(i + 1, key(suite))));
  const local = run(t, [], open, report);
  assert.equal(local.status, 0, local.stderr);
  assert.deepEqual(closes(local.calls), ["issue close 1", "issue close 2"]);
  assert.deepEqual(runHosted(t, report).map(({ source, action }) => [source, action]), [
    ["clock-sweep:ci:new-drift", "raise"],
    ["clock-sweep:ci:recovered", "resolve"],
    ["clock-sweep:ci:deep:recovered", "resolve"],
  ]);

  // The scheduled sweep merges its shards, and names only what failed or was not reached.
  const merged = failingAggregate(true);
  const alerts = runHosted(t, merged.report);
  assert.equal(alerts.find((alert) => alert.source === key(merged.green))?.action, "resolve");
  assert.ok(!alerts.some((alert) => [key(merged.red), key(merged.skipped)].includes(alert.source)));
  assert.ok(gzipSync(alerts.map((alert) => JSON.stringify(alert)).join("\n")).length < 2 ** 20, "half of the 2 MiB that the daemon's intake takes");
});
