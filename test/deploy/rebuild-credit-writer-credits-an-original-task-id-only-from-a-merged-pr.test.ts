import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { FIXTURE_CONFIG_PATH_SEGMENTS } from "#src/lib/config.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { resolveOwnerRepoAt } from "#src/lib/owner-repo.js";
import { parseTasksFromJson } from "#src/lib/plan.js";
import { rebuildCreditOutcome, REBUILD_CREDIT_SYNTAX } from "#src/lib/rebuild-credit.js";
import { deriveStatus, latestManualCompletion, loadCreditOverrides, readLedgerLines } from "#src/lib/status.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { ghShim, withoutRegistrySelection } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const original = "W1-T123";
const actor = "operator:casey";
const ts = "2026-08-19T09:00:00.000Z";
const repo = { owner: "octo", repo: "widget" };
const prUrl = "https://github.com/octo/widget/pull/42";
const body = `Implementation notes\r\nrebuilds ${original}\r\n`;
const argv = [original, "--pr", prUrl, "--by", actor];
const tasks = parseTasksFromJson(JSON.stringify([original, "W1-T124"].map((id) => ({
  id, repo: repo.repo, title: id, depends_on: [], type: "implement", risk: "medium",
  verify: "auto", status: "queued", attempts: 0,
}))), "rebuild-credit fixture");

function fixture(scope: TestContext) {
  const ledger = writeLedger([], { scope });
  const github = fakeGitHub({
    prByRef: () => ({ number: 42, url: prUrl, state: "MERGED" }),
    prBody: () => body,
  });
  const deps = { repository: () => repo, github: () => github, ledgerPath: ledger.path, clock: { iso: () => ts } };
  const rows = () => readLedgerLines(ledger.path); // ledger-read-intent: live
  return { ledger, deps, rows };
}

test("W1-T18624 criterion 1: a rebuild PR that is not MERGED is refused and writes no ledger row", (t) => {
  const { deps, rows } = fixture(t);
  for (const state of ["OPEN", "CLOSED"]) {
    const github = fakeGitHub({ prByRef: () => ({ number: 42, url: prUrl, state }) });
    const outcome = rebuildCreditOutcome(argv, { ...deps, github: () => github });
    assert.equal(outcome.code, 1);
    assert.match(outcome.error, new RegExp(`is ${state}; it must be MERGED`));
    assert.deepEqual(github.calls, [{ method: "prByRef", args: [prUrl] }]);
  }
  assert.equal(rows().length, 0);
});

test("W1-T18624 criterion 2: a body naming a longer or different task id does not credit the original", (t) => {
  const { deps, rows } = fixture(t);
  for (const prBody of [`rebuilds ${original}4`, "rebuilds W1-T456", `This PR rebuilds ${original}`,
    `rebuilds ${original} plus follow-up`, `rebuilds\n${original}`, `Remudero-Task: ${original}`]) {
    const outcome = rebuildCreditOutcome(argv, {
      ...deps, github: () => ({ ...deps.github(), prBody: () => prBody }),
    });
    assert.equal(outcome.code, 1, prBody);
    assert.match(outcome.error, /must contain the line/);
  }
  assert.equal(rows().length, 0);
});

test("W1-T18624 criterion 3: an eligible rebuild appends one manual.completed row keyed by the original id", (t) => {
  const { deps, rows } = fixture(t);
  const rebuiltBy = "W1-T456";
  const outcome = rebuildCreditOutcome(argv, {
    ...deps, github: () => ({ ...deps.github(), prBody: () => body + `Remudero-Task: ${rebuiltBy}\r\n` }),
  });
  assert.equal(outcome.code, 0, outcome.error);
  assert.match(outcome.out, /Recorded rebuild credit/);
  assert.equal(rows().length, 1);
  const { run_id, task_id, step, actor: recordedActor, ts: recordedTs, pr_url, rebuilt_by, reason } = rows()[0]!;
  assert.deepEqual(
    { run_id, task_id, step, recordedActor, recordedTs, pr_url, rebuilt_by, reason },
    { run_id: "rebuild-credit", task_id: original, step: "manual.completed", recordedActor: actor,
      recordedTs: ts, pr_url: prUrl, rebuilt_by: rebuiltBy, reason: `Merged pull request body names 'rebuilds ${original}'` },
  );
});

test("W1-T18624 criterion 4: a row that does not read back is refused, not reported as recorded", (t) => {
  const { ledger, deps, rows } = fixture(t);
  let attempted: LedgerLine | undefined;
  const missing = rebuildCreditOutcome(argv, { ...deps, appendLedger: (_path, row) => { attempted = row; } });
  assert.equal(missing.code, 1);
  assert.equal(missing.out, "");
  assert.match(missing.error, /could not be read back/);
  assert.ok(attempted);
  assert.equal(rows().length, 0);

  ledger.append([attempted]);
  const duplicate = rebuildCreditOutcome(argv, { ...deps, appendLedger: () => undefined });
  assert.equal(duplicate.code, 1, "an existing identical row cannot confirm this append");
  assert.equal(duplicate.out, "");

  const superseded = rebuildCreditOutcome(argv, { ...deps, appendLedger: (_path, row) => {
    ledger.append([row, { ...row, actor: "somebody-else" }]);
  } });
  assert.equal(superseded.code, 1, "a newer manual completion won the read");
  assert.equal(superseded.out, "");

  const failed = rebuildCreditOutcome(argv, { ...deps, appendLedger: () => { throw new Error("disk full"); } });
  assert.equal(failed.code, 1);
  assert.equal(failed.out, "");
  assert.match(failed.error, /disk full/);
});

test("W1-T18624 criterion 5: after the append the original id derives merged through manual-completion and a sibling stays unmerged", (t) => {
  const { deps } = fixture(t);
  const outcome = rebuildCreditOutcome(argv, deps);
  assert.equal(outcome.code, 0, outcome.error);
  const statusDeps = { ledgerPath: deps.ledgerPath, github: fakeGitHub() };
  const credited = deriveStatus(tasks[0]!, statusDeps);
  assert.equal(credited.merged, true);
  assert.equal(credited.source, "manual-completion");
  assert.equal(credited.prUrl, prUrl);
  assert.deepEqual(statusDeps.github.calls, []);
  assert.equal(deriveStatus(tasks[1]!, statusDeps).merged, false);
});

test("W1-T18624 criterion 6: the writer's only side effect is one ledger append", (t) => {
  const { ledger, deps, rows } = fixture(t);
  const files = readdirSync(ledger.dir, { recursive: true });
  const appends: string[] = [];
  const outcome = rebuildCreditOutcome(argv, { ...deps, appendLedger: (path, row, opts) => {
    appends.push(path);
    appendLedger(path, row, opts);
  } });
  assert.equal(outcome.code, 0, outcome.error);
  assert.deepEqual(appends, [ledger.path]);
  assert.equal(rows().length, 1);
  assert.equal(Object.hasOwn(rows()[0]!, "rebuilt_by"), false);
  assert.deepEqual(readdirSync(ledger.dir, { recursive: true }), files);
});

test("W1-T18624 criterion 7: missing --pr or --by returns code 2 and writes nothing", (t) => {
  const { deps, rows } = fixture(t);
  for (const args of [[original, "--by", actor], [original, "--pr", prUrl], [original, "--pr"],
    [original, "--pr", "--by", actor], [...argv, "--unknown"], ["--pr", prUrl, "--by", actor]]) {
    const outcome = rebuildCreditOutcome(args, { ...deps, repository: () => assert.fail("unexpected repository lookup") });
    assert.equal(outcome.code, 2);
    assert.ok(outcome.error.includes(`Usage: ${REBUILD_CREDIT_SYNTAX}`));
    assert.equal(rows().length, 0);
  }
  const blank = rebuildCreditOutcome([...argv.slice(0, -1), "  "], deps);
  assert.equal(blank.code, 1);
  assert.match(blank.error, /non-empty actor/);
  assert.equal(rows().length, 0);
});

test("W1-T18624 criterion 8: a manual completion with no PR still credits with the gateway never consulted", (t) => {
  const ledger = writeLedger([
    { step: "manual.completed", task_id: original, actor: "earlier", ts, pr_url: prUrl },
    { step: "manual.completed", task_id: original, actor, ts },
  ], { scope: t });
  const github = fakeGitHub();
  const result = deriveStatus({ ...tasks[0]!, type: "manual" }, { ledgerPath: ledger.path, github });
  assert.equal(result.merged, true);
  assert.equal(result.source, "manual-completion");
  assert.equal(result.prUrl, undefined);
  assert.deepEqual(github.calls, []);
  assert.deepEqual(latestManualCompletion(readLedgerLines(ledger.path), original), { actor, ts }); // ledger-read-intent: live
});

test("W1-T18624 criterion 9: a grant row in credit-overrides.yaml is still refused at load", () => {
  const result = loadCreditOverrides(() => `
- action: grant-credit
  task: ${original}
  pr: 42
  reason: rebuild
  author_class: operator
`);
  assert.deepEqual(result.rows, []);
  assert.equal(result.refused.length, 1);
  assert.match(result.refused[0]!.reason, /may only SUBTRACT credit/);
});

test("rebuild credit refuses noncanonical URLs, foreign repositories, and unavailable or mismatched evidence", (t) => {
  const { deps, rows } = fixture(t);
  for (const url of ["", prUrl + "?view=1", prUrl.replace("github.com", "github.com.evil.test"),
    prUrl.replace("/widget/", "/other/"), prUrl.replace("/42", "/0042"), prUrl.replace("/42", "/99999999999999999")]) {
    const outcome = rebuildCreditOutcome([original, "--pr", url, "--by", actor], {
      ...deps, github: () => assert.fail("unexpected GitHub lookup"),
    });
    assert.equal(outcome.code, 1, url);
    assert.match(outcome.error, /canonical GitHub|must belong/);
  }
  for (const [gateway, error] of [
    [fakeGitHub(), /could not read the pull request at/],
    [fakeGitHub({ prByRef: () => ({ number: 42, url: "https://github.com/octo/other/pull/42", state: "MERGED" }) }), /different pull request/],
    [fakeGitHub({ prByRef: () => ({ number: 42, url: prUrl, state: "MERGED" }) }), /could not read the pull request body/],
  ] as const) {
    const outcome = rebuildCreditOutcome(argv, { ...deps, github: () => gateway });
    assert.equal(outcome.code, 1);
    assert.match(outcome.error, error);
  }
  assert.equal(rows().length, 0);
});

test("rmd rebuild-credit uses the checkout gateway and the configured instance ledger", (t) => {
  const home = ownedFixtureDir(t, "rebuild-credit-cli");
  const root = join(home.dir, "instance");
  const configPath = join(home.dir, ...FIXTURE_CONFIG_PATH_SEGMENTS);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ root, claudeBin: "/usr/bin/true" }));
  const { owner, repo: name } = resolveOwnerRepoAt(REPO_ROOT);
  const number = 900001;
  const url = `https://github.com/${owner}/${name}/pull/${number}`;
  const endpoint = `api repos/${owner}/${name}/pulls/${number}`;
  const shim = ghShim([{ when: endpoint, stdout: JSON.stringify({
    number, html_url: url, state: "closed", merged: true, body,
  }) }], { parent: home.dir });
  const env = withoutRegistrySelection({
    ...process.env,
    HOME: home.dir,
    PATH: [shim.dir, process.env.PATH].join(delimiter),
    GH_TOKEN: "rebuild-credit-fixture",
    RMD_GH_CACHE_HOME: undefined,
  });
  const cli = (...args: string[]) => spawnSync(process.execPath,
    ["--import", "tsx", join(REPO_ROOT, "src", "run-task.ts"), "rebuild-credit", ...args],
    { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 45_000 });
  const ledgerPath = ledgerPathFor({ root });
  const usage = cli(original, "--pr", url);
  assert.equal(usage.status, 2, usage.error?.message ?? usage.stderr);
  assert.ok(usage.stderr.includes(REBUILD_CREDIT_SYNTAX));
  assert.equal(readLedgerLines(ledgerPath).length, 0); // ledger-read-intent: live
  assert.deepEqual(shim.calls(), []);
  const help = cli("--help");
  assert.equal(help.status, 0, help.error?.message ?? help.stderr);
  assert.ok(help.stdout.includes(REBUILD_CREDIT_SYNTAX));
  const written = cli(original, "--pr", url, "--by", actor);
  assert.equal(written.status, 0, written.error?.message ?? written.stderr);
  assert.match(written.stdout, /Recorded rebuild credit/);
  assert.deepEqual(shim.calls(), [endpoint, endpoint]);
  const rows = readLedgerLines(ledgerPath); // ledger-read-intent: live
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.actor, actor);
  assert.equal(rows[0]!.task_id, original);
  assert.equal(rows[0]!.pr_url, url);
});
