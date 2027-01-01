import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadPolicy, policyPath } from "#src/lib/policy.js";
import {
  buildGather, classifyChangedFiles, renderGather, saveMarker, type GitLogChange, type ShippedGithub,
} from "#src/lib/retro.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import {
  buildRetroDaemonHooks, parseGitLogChangeRecords, retroShippedGithubGateway, retroTriggerCheck, retroTriggerCheckAsync,
} from "#test/helpers/run-task-test.js";

const marker = "2026-12-01T00:00:00Z";
const after = "2026-12-02T00:00:00Z";
const heading = "## MERGED BUT CREDITED NOWHERE";
const prUrl = "https://github.com/example/repo/pull/1";
const runId = "W1-T1-1";
const github: ShippedGithub = {
  findMergedByTrailer: () => ({ number: 1, url: prUrl, mergedAt: after }),
  headRefName: () => `run-${runId}`,
};
const change: GitLogChange = {
  sha: "a".repeat(40), date: after, subject: "fix parser (#2)", body: "Remudero-Task: W1-T2\n", files: ["src/parser.ts"],
};
const credited = { ...change, body: "Remudero-Task: W1-T1\n" };
const runRows = [
  { ts: after, run_id: runId, task_id: "W1-T1", step: "run.start" },
  { ts: after, run_id: runId, task_id: "W1-T1", step: "verdict", verdict: "merged", pr_url: prUrl },
  { ts: after, run_id: "W1-T1-2", task_id: "W1-T1", step: "run.start" },
];

function section(report: string) {
  return report.match(/^## MERGED BUT CREDITED NOWHERE\n([\s\S]*?)\n\n/m)?.[1];
}

test("W1-T20251 criterion 1: an uncredited trailered merge after the marker is listed with its id and class", () => {
  const g = buildGather({
    ledgerNdjson: "", learningsMd: "", sinceTs: marker,
    github: { ...github, mergedCommitChanges: () => [{ ...change, subject: "fix parser (W1-T5) (#2)" }] },
  });
  assert.deepEqual(g.uncredited?.listed, [{ sha: change.sha, subject: "fix parser (W1-T5) (#2)", taskId: "W1-T2", fileClass: "code" }]);
  assert.match(section(renderGather(g)) ?? "", /^- W1-T2 · code · /m);
});

test("W1-T20251 criterion 2: a merge the SHIPPED union credits is listed nowhere", (t) => {
  const ledger = writeLedger(runRows, { scope: t });
  const g = buildGather({
    ledgerNdjson: readFileSync(ledger.path, "utf8"), learningsMd: "", sinceTs: marker,
    github: { ...github, mergedCommitChanges: () => [credited, { ...credited, subject: "fix parser (W1-T1)", body: "" }, change] },
  });
  assert.deepEqual(g.shipped.map((row) => row.taskId), ["W1-T1"]);
  assert.deepEqual(g.uncredited?.listed.map((row) => row.taskId), ["W1-T2"]);
  assert.doesNotMatch(section(renderGather(g)) ?? "", /W1-T1/);
});

test("W1-T20251 criterion 3: only merges strictly after an existing marker are listed", () => {
  let reads = 0;
  const options = {
    ledgerNdjson: "", learningsMd: "",
    github: { ...github, mergedCommitChanges: () => {
      reads++;
      return [change, { ...change, date: marker, body: "Remudero-Task: W1-T3" },
        { ...change, date: "2026-11-30T19:30:00-04:00", body: "Remudero-Task: W1-T4" }];
    } },
  };
  assert.ok(!renderGather(buildGather(options)).includes(heading));
  assert.equal(reads, 0);
  assert.deepEqual(buildGather({ ...options, sinceTs: marker }).uncredited?.listed.map((row) => row.taskId), ["W1-T2"]);
  assert.equal(reads, 1);
});

test("W1-T20251 criterion 4: an untrailered id-titled merge is listed with its id", () => {
  const g = buildGather({
    ledgerNdjson: "", learningsMd: "", sinceTs: marker,
    github: { ...github, mergedCommitChanges: () => [{ ...change, subject: "chore(plan): file W1-T3 (#3)", body: "", files: ["plan/tasks.d/task.yaml"] }] },
  });
  assert.match(section(renderGather(g)) ?? "", /^- W1-T3 · plan-only · /m);
});

test("W1-T20251 criterion 5: an untrailered merge with no task id is counted, not listed", () => {
  const g = buildGather({
    ledgerNdjson: "", learningsMd: "", sinceTs: marker,
    github: { ...github, mergedCommitChanges: () => [
      { ...change, body: "Related to W1-T9", files: ["docs/guide.md"] },
      { ...change, body: "" },
      { ...change, body: "", files: ["package.json"] },
    ] },
  });
  assert.deepEqual(g.uncredited, { listed: [], unidentifiedByClass: { "plan-only": 1, code: 1, other: 1 } });
  assert.equal(section(renderGather(g)), "Merges without a task ID by changed-file class — plan-only 1, code 1, other 1");
});

test("W1-T20251 criterion 6: changed files classify as plan-only or code", () => {
  assert.equal(classifyChangedFiles(["plan/task.yaml", "docs/file", "doctrine/file", "README.md"]), "plan-only");
  for (const dir of ["src", "test", "scripts", ".github"]) {
    assert.equal(classifyChangedFiles(["README.md", `${dir}/file`]), "code");
  }
  assert.equal(classifyChangedFiles(["README.md", "packages/README.md"]), "other");
});

test("W1-T20251 criterion 7: the SHIPPED union is identical with and without the changed-file read", (t) => {
  const ledger = writeLedger(runRows, { scope: t });
  const opts = { ledgerNdjson: readFileSync(ledger.path, "utf8"), learningsMd: "", sinceTs: marker };
  const baseline = buildGather({ ...opts, github });
  assert.equal(baseline.shipped.length, 1);
  assert.equal(baseline.mergedSince.length, 1);
  assert.equal(baseline.discrepancies.length, 1);
  const { uncredited, ...observed } = buildGather({ ...opts, github: { ...github, mergedCommitChanges: () => [credited, change] } });
  assert.equal(uncredited?.listed.length, 1);
  assert.deepEqual(observed, baseline);
});

test("W1-T20251 criterion 8: the daemon trigger never reads changed files", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "retro-changed-files");
  const state = join(root, "state");
  writeLedger([], { dir: state });
  saveMarker(join(state, "last-retro.json"), { ts: marker, runs_seen: 0, learnings_count: 0 });
  const commits = [{ date: after, message: change.body }];
  const deps = {
    config: { root, claudeBin: "/bin/true" }, policy: loadPolicy(policyPath(REPO_ROOT)),
    github: { ...github, mergedCommits: () => commits },
  };
  const now = new Date(after);
  const baseline = retroTriggerCheck(now, deps);
  assert.equal(baseline?.mergesSinceMarker, 1);
  const withChanges = {
    ...deps,
    github: { ...deps.github, mergedCommitChanges: () => assert.fail("the trigger queried changed files") },
  };
  assert.deepEqual(retroTriggerCheck(now, withChanges), baseline);
  const hooks = buildRetroDaemonHooks({
    check: () => retroTriggerCheckAsync(now, { ...withChanges, readMergedCommits: async () => commits }),
  });
  assert.deepEqual(await hooks.checkRetroTrigger(), baseline);
});

test("W1-T20251 criterion 9: renderGather is byte-identical without the changed-file read", () => {
  const opts = { ledgerNdjson: "", learningsMd: "", sinceTs: marker };
  const without = buildGather({ ...opts, github });
  assert.equal(Object.hasOwn(without, "uncredited"), false);
  assert.ok(!renderGather(without).includes(heading));
  const withChanges = renderGather(buildGather({ ...opts, github: { ...github, mergedCommitChanges: () => [change] } }));
  assert.ok(withChanges.includes(heading));
  assert.equal(withChanges.replace(/\n\n## MERGED BUT CREDITED NOWHERE\n[\s\S]*?(?=\n\n##)/, ""), renderGather(without));
});

test("W1-T20251 criterion 10: the changed-file log parser yields sha, subject and file list per commit", (t) => {
  assert.deepEqual(parseGitLogChangeRecords(""), []);
  const repo = gitRepo({ scope: t, fresh: true, seedCommit: false });
  repo.git("commit", "--allow-empty", "-m", "empty");
  const empty = repo.git("rev-parse", "HEAD");
  repo.git("switch", "-c", "topic");
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src", "file\nname.ts"), "");
  repo.git("add", "src");
  repo.git("commit", "-m", "topic commit");
  repo.git("switch", "main");
  repo.git("merge", "--no-ff", "-m", "merge topic", "-m", "One paragraph.\n\nRemudero-Task: W1-T2", "topic");
  const merge = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", merge);
  repo.git("commit", "--allow-empty", "-m", "unpublished");
  const gateway = retroShippedGithubGateway({
    ownerRepo: { owner: "example", repo: "repo" }, commitCwd: repo.dir,
    snapshotFor: () => ({
      closedSeed: () => undefined, issueSeed: () => undefined,
      commitClosed: () => false, commitIssues: () => false, commitOpen: () => false,
    }),
  });
  assert.deepEqual(gateway.mergedCommitChanges?.(), [
    { sha: merge, date: repo.git("show", "-s", "--format=%cI", merge), subject: "merge topic",
      body: "One paragraph.\n\nRemudero-Task: W1-T2\n", files: ["src/file\nname.ts"] },
    { sha: empty, date: repo.git("show", "-s", "--format=%cI", empty), subject: "empty", body: "", files: [] },
  ]);
});
