import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { FIXTURE_CONFIG_PATH_SEGMENTS } from "#src/lib/config.js";
import { appendLedger, type LedgerLine } from "#src/lib/ledger.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { resolveOwnerRepoAt } from "#src/lib/owner-repo.js";
import type { Task } from "#src/lib/plan.js";
import { rebuildCreditOutcome } from "#src/lib/rebuild-credit.js";
import { deriveStatus, loadCreditOverrides, readLedgerLines } from "#src/lib/status.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { ghShim, withoutRegistrySelection } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const original = "W1-T123";
const actor = "operator:casey";
const ts = "2026-08-19T09:00:00.000Z";
const repository = { owner: "octo", repo: "widget" };
const prUrl = "https://github.com/octo/widget/pull/42";
const pr = { number: 42, url: prUrl, state: "MERGED" };
const rebuildLine = `rebuilds ${original}`;
const argv = [original, "--pr", prUrl, "--by", actor];

function fixture(scope: TestContext) {
  const ledger = writeLedger([], { scope });
  const github = fakeGitHub({ prByRef: () => pr, prBody: () => rebuildLine });
  const deps = { ledgerPath: ledger.path, repository: () => repository, github: () => github, clock: { iso: () => ts } };
  return { ledger, github, deps, rows: () => readLedgerLines(ledger.path) }; // ledger-read-intent: live
}

function task(id: string): Task {
  return { id, title: id, repo: "widget", depends_on: [], type: "implement", risk: "medium", verify: "auto", status: "queued", attempts: 0 };
}

test("W1-T18624 criterion 1: a rebuild PR that is not MERGED is refused and writes no ledger row", (t) => {
  const { deps, rows } = fixture(t);
  for (const state of ["OPEN", "CLOSED"]) {
    const github = fakeGitHub({ prByRef: () => ({ ...pr, state }), prBody: () => rebuildLine });
    const outcome = rebuildCreditOutcome(argv, { ...deps, github: () => github });
    assert.equal(outcome.code, 1);
    assert.match(outcome.error, new RegExp(`${state}.*MERGED`));
    assert.deepEqual(github.calls, [{ method: "prByRef", args: [prUrl] }]);
  }
  assert.equal(rows().length, 0);
});

test("W1-T18624 criterion 2: a body naming a longer or different task id does not credit the original", (t) => {
  const { deps, rows } = fixture(t);
  for (const body of [`${rebuildLine}4`, "rebuilds W1-T124", `This ${rebuildLine}`, `${rebuildLine} after review`]) {
    const github = fakeGitHub({ prByRef: () => pr, prBody: () => body });
    const outcome = rebuildCreditOutcome(argv, { ...deps, github: () => github });
    assert.equal(outcome.code, 1, body);
    assert.ok(outcome.error.includes(rebuildLine));
  }
  assert.equal(rows().length, 0);
});

test("W1-T18624 criterion 3: an eligible rebuild appends one manual.completed row keyed by the original id", (t) => {
  const { deps, rows } = fixture(t);
  const github = fakeGitHub({ prByRef: () => pr, prBody: () => `Summary\r\n${rebuildLine}\r\nRemudero-Task: W1-T456\r\n` });
  const outcome = rebuildCreditOutcome(argv, { ...deps, github: () => github });
  assert.equal(outcome.code, 0, outcome.error);
  assert.match(outcome.out, /Recorded rebuild credit for W1-T123/);
  const [row, ...extra] = rows();
  assert.deepEqual(extra, []);
  assert.ok(row);
  const { run_id, task_id, step, actor: recordedBy, ts: recordedAt, pr_url, rebuilt_by, reason } = row;
  assert.deepEqual({ run_id, task_id, step, recordedBy, recordedAt, pr_url, rebuilt_by, reason }, {
    run_id: "rebuild-credit", task_id: original, step: "manual.completed", recordedBy: actor, recordedAt: ts,
    pr_url: prUrl, rebuilt_by: "W1-T456", reason: `Merged pull request body names '${rebuildLine}'`,
  });
});

test("W1-T18624 criterion 4: a row that does not read back is refused, not reported as recorded", (t) => {
  const { deps, rows } = fixture(t);
  assert.equal(rebuildCreditOutcome(argv, deps).code, 0);
  let attempted = 0;
  const outcome = rebuildCreditOutcome(argv, { ...deps, appendLedger: () => { attempted++; } });
  assert.equal(attempted, 1);
  assert.equal(outcome.code, 1);
  assert.match(outcome.error, /could not read back/);
  assert.equal(outcome.out, "");
  assert.equal(rows().length, 1, "the earlier identical row cannot confirm the new append");
});

test("W1-T18624 criterion 5: after the append the original id derives merged through manual-completion and a sibling stays unmerged", (t) => {
  const { deps, ledger } = fixture(t);
  const github = fakeGitHub();
  const reads = { ledgerPath: ledger.path, github };
  assert.equal(deriveStatus(task(original), reads).merged, false);
  const outcome = rebuildCreditOutcome(argv, deps);
  assert.equal(outcome.code, 0, outcome.error);
  const credit = deriveStatus(task(original), reads);
  assert.equal(credit.merged, true);
  assert.equal(credit.source, "manual-completion");
  assert.equal(credit.prUrl, prUrl);
  assert.equal(deriveStatus(task("W1-T124"), reads).merged, false);
});

test("W1-T18624 criterion 6: the writer's only side effect is one ledger append", (t) => {
  const { deps, ledger, rows } = fixture(t);
  const entries = readdirSync(ledger.dir, { recursive: true });
  const appended: LedgerLine[] = [];
  const outcome = rebuildCreditOutcome(argv, { ...deps, appendLedger: (path, row, options) => {
    assert.equal(path, ledger.path);
    appended.push(row);
    appendLedger(path, row, options);
  } });
  assert.equal(outcome.code, 0, outcome.error);
  assert.equal(appended.length, 1);
  assert.equal(rows().length, 1);
  assert.equal(Object.hasOwn(rows()[0]!, "rebuilt_by"), false, "the PR body need not include a task trailer");
  assert.deepEqual(readdirSync(ledger.dir, { recursive: true }), entries);
});

test("W1-T18624 criterion 7: missing --pr or --by returns code 2 and writes nothing", (t) => {
  const { deps, github, rows } = fixture(t);
  for (const args of [[original, "--by", actor], [original, "--pr", prUrl], [original, "--pr"]]) {
    const outcome = rebuildCreditOutcome(args, deps);
    assert.equal(outcome.code, 2);
    assert.match(outcome.error, /Usage: rmd rebuild-credit <original-id> --pr <url> --by <actor>/);
    assert.equal(outcome.out, "");
  }
  assert.deepEqual(github.calls, []);
  assert.equal(rows().length, 0);
});

test("W1-T18624 criterion 8: a manual completion with no PR still credits with the gateway never consulted", (t) => {
  const ledger = writeLedger([{ task_id: original, step: "manual.completed", actor, ts }], { scope: t });
  const github = fakeGitHub();
  const status = deriveStatus(task(original), { ledgerPath: ledger.path, github });
  assert.equal(status.merged, true);
  assert.equal(status.source, "manual-completion");
  assert.equal(status.prUrl, undefined);
  assert.deepEqual(github.calls, []);
});

test("W1-T18624 criterion 9: a grant row in credit-overrides.yaml is still refused at load", () => {
  const loaded = loadCreditOverrides(() => `- task: ${original}
  pr: 42
  action: grant-credit
  reason: rebuild
  author_class: operator
`);
  assert.deepEqual(loaded.rows, []);
  assert.equal(loaded.refused.length, 1);
  assert.match(loaded.refused[0]!.reason, /remove-credit/);
});

test("rebuild credit refuses invalid actors, foreign PR URLs and unavailable GitHub evidence before writing", (t) => {
  const { deps, github, rows } = fixture(t);
  const blankActor = rebuildCreditOutcome([original, "--pr", prUrl, "--by", " "], deps);
  assert.equal(blankActor.code, 1);
  assert.match(blankActor.error, /non-empty actor/);
  for (const url of [`${prUrl}/`, `${prUrl}?ref=main`, "https://github.com/octo/elsewhere/pull/42"]) {
    const outcome = rebuildCreditOutcome([original, "--pr", url, "--by", actor], deps);
    assert.equal(outcome.code, 1, url);
    assert.match(outcome.error, /canonical GitHub|must belong/);
  }
  assert.deepEqual(github.calls, []);
  const invalidEvidence = [
    { github: fakeGitHub(), reason: /could not read pull request/ },
    { github: fakeGitHub({ prByRef: () => ({ ...pr, number: 43 }) }), reason: /different pull request/ },
    { github: fakeGitHub({ prByRef: () => pr }), reason: /could not read the body/ },
  ];
  for (const evidence of invalidEvidence) {
    const outcome = rebuildCreditOutcome(argv, { ...deps, github: () => evidence.github });
    assert.equal(outcome.code, 1);
    assert.match(outcome.error, evidence.reason);
  }
  assert.equal(rows().length, 0);
});

test("rebuild credit returns the ledger write failure to the operator", (t) => {
  const { deps, rows } = fixture(t);
  const outcome = rebuildCreditOutcome(argv, { ...deps, appendLedger: () => { throw new Error("ledger unavailable"); } });
  assert.equal(outcome.code, 1);
  assert.equal(outcome.out, "");
  assert.match(outcome.error, /could not append or verify.*ledger unavailable/);
  assert.equal(rows().length, 0);
});

test("rmd rebuild-credit uses the checkout repository and the configured instance ledger", (t) => {
  const home = ownedFixtureDir(t, "rebuild-credit-cli").dir;
  const root = join(home, "instance");
  const config = join(home, ...FIXTURE_CONFIG_PATH_SEGMENTS);
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({ root, claudeBin: "/usr/bin/true" }));
  const { owner, repo } = resolveOwnerRepoAt(REPO_ROOT);
  const url = `https://github.com/${owner}/${repo}/pull/42`;
  const endpoint = `api repos/${owner}/${repo}/pulls/42`;
  const shim = ghShim([{ when: endpoint, stdout: JSON.stringify({
    number: 42, html_url: url, state: "closed", merged: true, body: rebuildLine,
  }) }], { parent: home });
  const env = withoutRegistrySelection({
    ...process.env, HOME: home, PATH: [shim.dir, process.env.PATH].join(delimiter),
    RMD_GH_CACHE_HOME: undefined, RMD_SELF_SYNC_DONE: "1",
  });
  const run = (...args: string[]) => spawnSync(process.execPath,
    ["--import", "tsx", join(REPO_ROOT, "src", "run-task.ts"), "rebuild-credit", ...args],
    { cwd: REPO_ROOT, env, encoding: "utf8" });
  const ledgerPath = ledgerPathFor({ root });
  const missingActor = run(original, "--pr", url);
  assert.equal(missingActor.status, 2, missingActor.error?.message ?? missingActor.stderr);
  assert.match(missingActor.stderr, /Usage: rmd rebuild-credit/);
  assert.equal(readLedgerLines(ledgerPath).length, 0); // ledger-read-intent: live
  assert.deepEqual(shim.calls(), []);

  const written = run(original, "--pr", url, "--by", actor);
  assert.equal(written.status, 0, written.error?.message ?? written.stderr);
  assert.match(written.stdout, /Recorded rebuild credit/);
  assert.deepEqual(shim.calls(), [endpoint, endpoint]);
  const rows = readLedgerLines(ledgerPath); // ledger-read-intent: live
  assert.deepEqual(rows.map((row) => [row.step, row.task_id, row.pr_url, row.actor]), [["manual.completed", original, url, actor]]);
});
