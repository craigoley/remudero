import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as report from "#src/lib/report-commands.js";
import { createGhCallPacer } from "#src/lib/github-transport.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import type { TaskCaseFile } from "#src/lib/task-case-file.js";

const ids = ["W1-T101", "W1-T102", "W1-T103"];
const head = "a".repeat(40);
const asOf = "2026-09-27T14:00:00.000Z";
const prs = ids.map((id, index) => ({
  number: index + 1, url: `https://github.com/example/repo/pull/${index + 1}`,
  state: "OPEN", headRefName: `run-${id}-1790514000000`, headRefOid: head, body: `Remudero-Task: ${id}`,
  statusCheckRollup: [{ __typename: "StatusContext", context: "ci-gate", state: "SUCCESS" }],
}));

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-case-deadline-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let elapsed = 0;
  const printed: string[] = [];
  const ledger = { state: "observed" as const, rows: [], asOf, windowStart: asOf,
    forms: { gzip: 0, plain: 0, live: 0 }, unread: [], malformed: 0, truncated: false };
  const deps: report.CaseFileCommandInput = {
    stateDir: join(root, "state"), repoRoot: root, loadConfig: () => ({ root, claudeBin: "/bin/true" }),
    clock: { now: () => elapsed }, nowIso: () => asOf, githubDeadlineMs: 90,
    resolveOwnerRepo: () => ({ owner: "example", repo: "repo" }),
    readTask: (id) => ({ id, title: id, repo: "repo", depends_on: [], type: "implement",
      verify: "auto", risk: "high", status: "queued", attempts: 0 }),
    readLedgers: async (_dir, taskIds) => new Map(taskIds.map((id) => [id, ledger])),
    readLedger: async () => ledger,
    out: (line) => printed.push(line),
  };
  return { deps, elapsed: () => elapsed, advance: (ms: number) => { elapsed += ms; },
    async run<T>(args = ["--tasks", ids.join(",")]): Promise<T> {
      assert.equal(await report.caseFileCommand(args, deps), 0);
      assert.equal(printed.length, 1);
      return JSON.parse(printed[0]);
    } };
}

function assertDeadline(file: TaskCaseFile): void {
  assert.equal(file.pr.state, "unavailable");
  assert.equal(file.pr.reason, "github-deadline-exhausted");
  assert.deepEqual([file.review.state, file.acceptance.state, file.ci.state, file.mergedSource.state],
    ["unavailable", "unavailable", "unavailable", "unavailable"]);
}

test("three case files retain observed PR evidence after a healthy three-task GitHub read", async (t) => {
  const run = fixture(t);
  const boardTimeouts: number[] = [];
  const prTimeouts: number[] = [];
  run.deps.buildGithub = (owner, repo, opts) => {
    assert.ok(opts?.exec);
    return buildBatchedGithub(owner, repo, { ...opts, commitTrailerIndex: () => new Map(),
      pacer: createGhCallPacer({ minGapMs: 0 }) });
  };
  run.deps.githubExec = (_file, args, opts) => {
    const timeout = opts.timeout!;
    assert.ok(timeout > 0 && timeout <= 75 - run.elapsed());
    run.advance(1);
    if (args[0] === "api") {
      boardTimeouts.push(timeout);
      const rows = args.some((arg) => arg.includes("state=open"))
        ? prs.map((pr) => ({ number: pr.number, html_url: pr.url, state: "open", body: pr.body,
          head: { ref: pr.headRefName, sha: head }, updated_at: asOf }))
        : [];
      return JSON.stringify(rows);
    }
    assert.deepEqual(args.slice(0, 2), ["pr", "view"]);
    prTimeouts.push(timeout);
    return JSON.stringify(prs[Number(args[2]) - 1]);
  };
  const files = await run.run<TaskCaseFile[]>();
  assert.ok(boardTimeouts.length > 0);
  assert.equal(prTimeouts.length, 3);
  assert.deepEqual(files.map((file) => file.taskId), ids);
  assert.deepEqual(files.map((file) => file.pr.state === "observed" && file.pr.value.number), [1, 2, 3]);
});

test("deadline exhaustion stops later case-file GitHub reads and marks unread tasks unavailable", async (t) => {
  const run = fixture(t);
  let boardReads = 0;
  const prReads: number[] = [];
  run.deps.readProjection = (task) => {
    boardReads += 1;
    return { taskId: task.id, status: "running", merged: false, source: "trailer", prNumber: boardReads };
  };
  run.deps.readGhPr = (args) => {
    prReads.push(Number(args[2]));
    run.advance(76);
    return prs[0];
  };
  const files = await run.run<TaskCaseFile[]>();
  assert.ok(run.elapsed() <= 90 && run.elapsed() <= report.CASE_FILE_GITHUB_DEADLINE_MS);
  assert.equal(boardReads, 1);
  assert.deepEqual(prReads, [1]);
  assert.deepEqual(files.map((file) => file.taskId), ids);
  files.forEach(assertDeadline);
});

test("board deadline exhaustion reports unknown instead of no-PR", async (t) => {
  const run = fixture(t);
  const boardTimeouts: number[] = [];
  run.deps.buildGithub = (owner, repo, opts) => {
    assert.ok(opts?.exec);
    return buildBatchedGithub(owner, repo, { ...opts, commitTrailerIndex: () => new Map() });
  };
  run.deps.githubExec = (_file, args, opts) => {
    assert.equal(args[0], "api");
    boardTimeouts.push(opts.timeout!);
    throw Object.assign(new Error("board child timed out"), { code: "ETIMEDOUT" });
  };
  run.deps.readPr = () => assert.fail("a timed-out board must not start an exact PR read");
  assertDeadline(await run.run<TaskCaseFile>([ids[0]]));
  assert.deepEqual(boardTimeouts, [75]);
});

test("a board retry wait longer than the remaining budget sends no further GitHub requests", async (t) => {
  const run = fixture(t);
  let attempts = 0;
  run.deps.buildGithub = (owner, repo, opts) => {
    const sleepSync = opts?.pacer?.sleepSync;
    assert.ok(sleepSync);
    return buildBatchedGithub(owner, repo, {
      ...opts, commitTrailerIndex: () => new Map(),
      fetchAll: () => {
        attempts += 1;
        run.advance(70);
        sleepSync(6);
        assert.fail("the retry wait should be refused");
      },
    });
  };
  run.deps.githubExec = () => assert.fail("the exhausted budget must not start a child");
  const files = await run.run<TaskCaseFile[]>();
  assert.equal(attempts, 1);
  assert.equal(run.elapsed(), 70);
  files.forEach(assertDeadline);
});

test("case-file spends its GitHub budget while waiting for the ledger and keeps completed evidence", async (t) => {
  const run = fixture(t);
  const readLedgers = run.deps.readLedgers!;
  run.deps.readLedgers = (...args) => {
    run.advance(70);
    return readLedgers(...args);
  };
  const prReads: number[] = [];
  run.deps.readProjection = (task) => ({
    taskId: task.id, status: "running", merged: false, source: "trailer", prNumber: ids.indexOf(task.id) + 1,
  });
  run.deps.readGhPr = (args) => {
    const number = Number(args[2]);
    prReads.push(number);
    run.advance(3);
    return prs[number - 1];
  };
  const files = await run.run<TaskCaseFile[]>();
  assert.deepEqual(prReads, [1, 2]);
  assert.equal(files[0].pr.state, "observed");
  assert.equal(files[0].ci.state, "observed");
  assertDeadline(files[1]);
  assertDeadline(files[2]);
});
