import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { ghShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error The executable .mjs intentionally has no declaration file.
import { main as runCaseFileScript } from "#scripts/private-field-trials-case-files.mjs";
import { caseFileCommand, type CaseFileCommandInput } from "#src/lib/report-commands.js";

const run = promisify(execFile);
const task = "W1-T20001";
const runId = `${task}-1795000000000`;
const sha = "d".repeat(40);

// W1-T14602: the nightly script itself, run as the host runs it — a real ledger, a real plan, `gh` answered by a shim.
test("W1-T14602: the daily case-file script writes a snapshot and its carry for every called task", async (t) => {
  const now = Date.now();
  const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
  const ledger = writeLedger([
    { ts: at(30), task_id: task, run_id: runId, step: "run.start" },
    { ts: at(29), task_id: task, run_id: runId, step: "worker.assignment",
      worker_assignment: { id: "a1", selected: { provider: "claude", model: "claude-opus-5-5" } } },
    { ts: at(20), task_id: task, run_id: runId, step: "pr.opened", pr_url: "https://github.com/craigoley/remudero/pull/41001" },
    // W1-T14728: called tasks with no ledger PR row are looked up in one PR listing; neither is credited there.
    // W1-T14989: a listing that read and credits neither is an observed absence, so each still gets a case file.
    { ts: at(10), task_id: "W1-T20002", run_id: "W1-T20002-1795000000001", step: "worker.assignment",
      worker_assignment: { id: "a2", selected: { provider: "claude", model: "claude-opus-5-5" } } },
    { ts: at(9), task_id: "W1-T20003", run_id: "W1-T20003-1795000000002", step: "worker.assignment",
      worker_assignment: { id: "a3", selected: { provider: "claude", model: "claude-opus-5-5" } } },
  ], { scope: t });
  const repo = ownedFixtureDir(t, "case-script-repo").dir;
  mkdirSync(join(repo, "plan"), { recursive: true });
  const record = (id: string) => [`- id: ${id}`, `  title: "Task ${id}"`, "  repo: remudero", "  depends_on: []",
    "  type: implement", "  verify: auto", "  risk: high", "  status: queued", "  attempts: 0"].join("\n");
  writeFileSync(join(repo, "plan", "tasks.yaml"), `${record(task)}\n${record("W1-T20002")}\n${record("W1-T20003")}\n`);
  const shim = ghShim([
    { when: "pr view 41001", stdout: JSON.stringify({ number: 41001, url: "https://github.com/craigoley/remudero/pull/41001",
      state: "MERGED", headRefOid: sha, headRefName: `run-${task}-1`, body: `Remudero-Task: ${task}`,
      mergedAt: at(5), statusCheckRollup: [] }) },
    { when: "pulls?state=all", stdout: "[]" },
  ]);
  const out = join(ledger.dir, "field-trials", "case-files-latest.json");
  const env = { ...process.env, PATH: `${shim.dir}:${process.env.PATH}`, RMD_FIELD_TRIALS_REPO_ROOT: repo,
    RMD_FIELD_TRIALS_CORE_LEDGER: ledger.dir, RMD_FIELD_TRIALS_CASE_OUT: out,
    GH_APP_ID: "", GH_APP_INSTALLATION_ID: "", GH_APP_PRIVATE_KEY_PATH: "" };
  const { stdout } = await run(process.execPath, ["--import", "tsx", join(REPO_ROOT, "scripts", "private-field-trials-case-files.mjs")],
    { cwd: REPO_ROOT, env, timeout: 120_000 });
  const summary = JSON.parse(stdout.trim().split("\n").at(-1)!);
  assert.equal(summary.event, "field_trials.case_files");
  assert.equal(summary.candidates, 3);
  assert.equal(summary.selected, 3);
  assert.equal(summary.withoutPr, 2);
  assert.equal(summary.selectedWithoutPr, 2);
  assert.deepEqual(summary.readFailures, []);
  assert.equal(shim.calls().filter((call) => call.includes("--search")).length, 0, "no per-task search");
  assert.equal(shim.calls().filter((call) => call.includes("pulls?state=all")).length, 1, "one listing page answers both");
  const files = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(files.map((file: { taskId: string }) => file.taskId).sort(), [task, "W1-T20002", "W1-T20003"]);
  const carry = JSON.parse(readFileSync(join(ledger.dir, "field-trials", "case-files-carry.json"), "utf8"));
  assert.equal(carry.links[task], 41001);
  assert.equal(carry.finishedPrs["41001"].raw.state, "MERGED");
  assert.equal(existsSync(`${out}.tmp`), false);
  // The second night reads the carried, finished PR with no `gh pr view`.
  const before = shim.calls().filter((call) => call.includes("pr view")).length;
  await run(process.execPath, ["--import", "tsx", join(REPO_ROOT, "scripts", "private-field-trials-case-files.mjs")],
    { cwd: REPO_ROOT, env, timeout: 120_000 });
  assert.equal(shim.calls().filter((call) => call.includes("pr view")).length, before);
});

/** Run the real script over one called task that has no ledger PR row, with the PR listing answered by `listStdout`. */
async function runWithSearch(t: import("node:test").TestContext, listStdout: string, extraRoutes: Parameters<typeof ghShim>[0] = []) {
  const now = Date.now();
  const called = "W1-T20003";
  const ledger = writeLedger([
    { ts: new Date(now - 10 * 60_000).toISOString(), task_id: called, run_id: `${called}-1795000000002`, step: "worker.assignment",
      worker_assignment: { id: "a3", selected: { provider: "claude", model: "claude-opus-5-5" } } },
  ], { scope: t });
  const repo = ownedFixtureDir(t, "case-script-search-repo").dir;
  mkdirSync(join(repo, "plan"), { recursive: true });
  writeFileSync(join(repo, "plan", "tasks.yaml"), [`- id: ${called}`, `  title: "Task ${called}"`, "  repo: remudero", "  depends_on: []",
    "  type: implement", "  verify: auto", "  risk: high", "  status: queued", "  attempts: 0"].join("\n") + "\n");
  const shim = ghShim([...extraRoutes, { when: "pulls?state=all&sort=updated&direction=desc&per_page=100&page=1", stdout: listStdout },
    { when: "pulls?state=all", stdout: "[]" }]);
  const out = join(ledger.dir, "field-trials", "case-files-latest.json");
  const env = { ...process.env, PATH: `${shim.dir}:${process.env.PATH}`, RMD_FIELD_TRIALS_REPO_ROOT: repo,
    RMD_FIELD_TRIALS_CORE_LEDGER: ledger.dir, RMD_FIELD_TRIALS_CASE_OUT: out,
    GH_APP_ID: "", GH_APP_INSTALLATION_ID: "", GH_APP_PRIVATE_KEY_PATH: "" };
  const { stdout } = await run(process.execPath, ["--import", "tsx", join(REPO_ROOT, "scripts", "private-field-trials-case-files.mjs")],
    { cwd: REPO_ROOT, env, timeout: 120_000 });
  return { called, out, ledger, shim, env, summary: JSON.parse(stdout.trim().split("\n").at(-1)!) };
}

// W1-T14602 (W1-T14728: from the PR listing): a listed PR crediting the task links it.
test("W1-T14602: the daily case-file script links an unlinked called task to the PR its search returns", async (t) => {
  const { called, out, ledger, shim, summary } = await runWithSearch(t,
    JSON.stringify([{ number: 41003, body: `Remudero-Task: W1-T20003`, head: { ref: "feature/other" }, updated_at: new Date().toISOString() }]),
    [{ when: "pr view 41003", stdout: JSON.stringify({ number: 41003, url: "https://github.com/craigoley/remudero/pull/41003",
      state: "MERGED", headRefOid: sha, headRefName: "feature/other", body: "Remudero-Task: W1-T20003",
      mergedAt: new Date().toISOString(), statusCheckRollup: [] }) }]);
  assert.equal(summary.linkedByListing, 1);
  assert.equal(summary.listFailed, 0);
  assert.equal(summary.selected, 1);
  assert.deepEqual(summary.readFailures, []);
  assert.ok(shim.calls().some((call) => call.includes("api") && call.includes("repos/craigoley/remudero/pulls?state=all")));
  const files = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(files.map((file: { taskId: string }) => file.taskId), [called]);
  const carry = JSON.parse(readFileSync(join(ledger.dir, "field-trials", "case-files-carry.json"), "utf8"));
  assert.deepEqual(carry.listedPrs["41003"], [called], "the listing index is carried");
});

// W1-T14602 (W1-T14728: a listing page): a reply that is not a list is a failed read with a reason, never a silent empty match.
test("W1-T14602: the daily case-file script reports a PR search that returns no list", async (t) => {
  const { summary } = await runWithSearch(t, JSON.stringify({ message: "not a list" }));
  assert.equal(summary.listFailed, 1);
  assert.equal(summary.selected, 0);
  assert.equal(summary.withoutPr, 0, "the task is unknown, not counted as having no PR");
  assert.equal(summary.unlinkedListingFailed, 1);
  assert.equal(summary.readFailures.length, 1);
  assert.equal(summary.readFailures[0].target, "page 1");
  assert.match(summary.readFailures[0].error, /PR listing page 1 returned no list/);
});

// W1-T19872: a night that cannot read the log leaves the last good snapshot, with its own date, and says why.
test("W1-T19872 criterion 1", async (t) => {
  const pull = [{ when: "pr view 41003", stdout: JSON.stringify({ number: 41003, url: "https://github.com/craigoley/remudero/pull/41003",
    state: "MERGED", headRefOid: sha, headRefName: "feature/other", body: "Remudero-Task: W1-T20003",
    mergedAt: new Date().toISOString(), statusCheckRollup: [] }) }];
  const listing = JSON.stringify([{ number: 41003, body: "Remudero-Task: W1-T20003", head: { ref: "feature/other" },
    updated_at: new Date().toISOString() }]);
  const { called, out, ledger, env } = await runWithSearch(t, listing, pull);
  const good = readFileSync(out, "utf8");
  assert.equal(JSON.parse(good)[0].ledger.state, "observed");
  const script = [join(REPO_ROOT, "scripts", "private-field-trials-case-files.mjs")];
  const night = () => run(process.execPath, ["--import", "tsx", ...script], { cwd: REPO_ROOT, env, timeout: 120_000 });

  // An archive that is there but damaged: the first read, which picks the tasks, still finds the live rows.
  const name = `ledger.${new Date().toISOString().replace(/[:.]/g, "-")}.ndjson.gz`;
  const damaged = join(ledger.dir, name);
  writeFileSync(damaged, "not a gzip file");
  const carryPath = join(ledger.dir, "field-trials", "case-files-carry.json");
  writeFileSync(carryPath, "{}");
  await assert.rejects(night(), (failure: { code: number; stderr: string; stdout: string }) => {
    assert.equal(failure.code, 1);
    assert.ok(failure.stderr.includes(`stopped: no task's log could be read (ledger-source-unreadable: ${name}); the last good snapshot stays`), failure.stderr);
    assert.doesNotMatch(failure.stdout, /field_trials\.case_files/);
    return true;
  });
  assert.equal(readFileSync(out, "utf8"), good, "byte for byte, so its own date stays");
  assert.equal(JSON.parse(readFileSync(carryPath, "utf8")).links[called], undefined);
  assert.deepEqual(JSON.parse(readFileSync(carryPath, "utf8")).listedPrs["41003"], [called], "what GitHub said is kept");

  // Once the archive can be read again, the next night writes a new snapshot.
  rmSync(damaged);
  await night();
  const next = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(next[0].ledger.state, "observed");
  assert.ok(next[0].asOf > JSON.parse(good)[0].asOf);
});

/** W1-T20777: nights run in this process over one called task with a merged PR, in which reading the log takes 20 minutes on the
 * command's own clock: far longer than the 60 seconds that `rmd case-file` has for GitHub. */
async function slowLogNights(t: import("node:test").TestContext) {
  const pull = [{ when: "pr view 41003", stdout: JSON.stringify({ number: 41003, url: "https://github.com/craigoley/remudero/pull/41003",
    state: "MERGED", headRefOid: sha, headRefName: "feature/other", body: "Remudero-Task: W1-T20003",
    mergedAt: new Date().toISOString(), statusCheckRollup: [] }) }];
  const listing = JSON.stringify([{ number: 41003, body: "Remudero-Task: W1-T20003", head: { ref: "feature/other" },
    updated_at: new Date().toISOString() }]);
  const { out, env } = await runWithSearch(t, listing, pull);
  const keys = ["PATH", "RMD_FIELD_TRIALS_REPO_ROOT", "RMD_FIELD_TRIALS_CORE_LEDGER", "RMD_FIELD_TRIALS_CASE_OUT",
    "GH_APP_ID", "GH_APP_INSTALLATION_ID", "GH_APP_PRIVATE_KEY_PATH"] as const;
  const saved = keys.map((key) => [key, process.env[key]] as const);
  t.after(() => saved.forEach(([key, value]) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; }));
  for (const key of keys) process.env[key] = env[key];

  /** One night in this process, in which reading the log takes 20 minutes on the command's own clock. */
  const night = async (change: Partial<CaseFileCommandInput> = {}) => {
    let now = 0;
    const errors: string[] = [];
    const code = await runCaseFileScript([], { error: (line: string) => errors.push(line), log: () => {},
      runCaseFileCommand: (args: string[], deps: CaseFileCommandInput) => caseFileCommand(args, { ...deps, clock: { now: () => now },
        readLedgers: async (...read) => {
          now += 20 * 60_000;
          return deps.readLedgers!(...read);
        }, ...change }) });
    return { code, errors, text: readFileSync(out, "utf8") };
  };

  return { out, night };
}

test("W1-T20777 criterion 1", async (t) => {
  const { night } = await slowLogNights(t);
  const { code, text } = await night();
  assert.equal(code, 0);
  const [file] = JSON.parse(text);
  assert.equal(file.pr.state, "observed");
  assert.equal(file.pr.value.number, 41003);
});

test("W1-T20777 criterion 2", async (t) => {
  const { out, night } = await slowLogNights(t);
  const good = readFileSync(out, "utf8");
  const { code, errors, text } = await night({ githubDeadlineMs: 60_000 });
  assert.equal(code, 1);
  assert.deepEqual(errors, ["field-trials case-files: stopped: no case file shows a pull request (github-deadline-exhausted); the last good snapshot stays"]);
  assert.equal(text, good, "byte for byte, so its own date stays");
});
