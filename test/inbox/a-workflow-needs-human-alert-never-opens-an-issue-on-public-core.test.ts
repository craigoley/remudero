import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { crc32 } from "node:zlib";
import { parse as parseYaml } from "yaml";
import { ingestWorkflowAlerts, type WorkflowAlertIntake } from "#src/lib/workflow-alert-intake.js";
import type { EscalationDestinationRead, IssueComment, IssueGateway, OpenIssue } from "#src/lib/escalate.js";
import { workflowRunCompletedPath, writeSweepWakeMarkerAtomic } from "#src/lib/github-event-wake.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep } from "#test/helpers/sweep-test.js";
// @ts-expect-error -- plain JavaScript workflow entry point.
import { main as stageIssue } from "#scripts/needs-human-issue.mjs";

const SOURCE_REPOSITORY = "owner/remudero";
const PRIVATE_REPOSITORY = "owner/remudero-ops";
const SHA = "c".repeat(40);
const WORKFLOW_FILE = "rmd-workflow-alerts.jsonl";

function artifactZip(raw: string): Buffer {
  const name = Buffer.from(WORKFLOW_FILE);
  const body = Buffer.from(raw);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt32LE(crc32(body), 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(body.length, 22);
  local.writeUInt16LE(name.length, 26);
  name.copy(local, 30);
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt32LE(crc32(body), 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(body.length, 24);
  central.writeUInt16LE(name.length, 28);
  name.copy(central, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + body.length, 16);
  return Buffer.concat([local, body, central, end]);
}

type ScriptEvent = { source: string; action: "raise" | "resolve" };
type RunOptions = { workflow?: string; attempt?: number; event?: string; headRepo?: string; status?: string; currentAttempt?: number };
function hostedRun(t: TestContext, id: number, number: number, events: ScriptEvent[], options: RunOptions = {}) {
  const { dir } = ownedFixtureDir(t, "workflow-alert-artifact");
  const alertPath = join(dir, WORKFLOW_FILE);
  const summary = join(dir, "summary");
  const when = new Date(id * 1000).toISOString();
  for (const { source, action } of events) {
    const args = ["--source", source, ...(action === "resolve" ? ["--resolved"] : ["--title", `${source} is red`])];
    assert.equal(stageIssue({
      argv: args,
      env: {
        RMD_WORKFLOW_ALERT_FILE: alertPath, GITHUB_STEP_SUMMARY: summary,
        GITHUB_RUN_ID: String(id), GITHUB_RUN_ATTEMPT: String(options.attempt ?? 1),
        RUN_URL: `https://github.com/${SOURCE_REPOSITORY}/actions/runs/${id}`,
      },
      deliverFn: () => assert.fail("workflows cannot file issues"),
      resolveFn: () => assert.fail("workflows cannot close issues"),
      log: () => {},
    }), 0);
  }
  const raw = readFileSync(alertPath, "utf8");
  const zip = artifactZip(raw);
  const run = {
    id, run_number: number, run_attempt: options.currentAttempt ?? options.attempt ?? 1,
    path: `.github/workflows/${options.workflow ?? "coverage-nightly"}.yml`,
    repository: { full_name: SOURCE_REPOSITORY }, head_repository: { full_name: options.headRepo ?? SOURCE_REPOSITORY },
    head_branch: "main", head_sha: SHA, status: options.status ?? "completed", event: options.event ?? "schedule",
  };
  return {
    run, raw, zip, summary: readFileSync(summary, "utf8"),
    listing: { id, name: "rmd-workflow-alerts", expired: false, created_at: when, size_in_bytes: zip.length,
      workflow_run: { id, head_sha: SHA, head_branch: "main" } },
  };
}

function host(t: TestContext, hosted: Array<ReturnType<typeof hostedRun>>) {
  const stateDir = ownedFixtureDir(t, "workflow-alert-intake").dir;
  const calls: string[] = [];
  const operations: string[] = [];
  const open: OpenIssue[] = [];
  const closed: OpenIssue[] = [];
  const comments = new Map<string, IssueComment[]>();
  const faults = { publicDestination: false, createCrash: false, commentCrash: false, listIssueError: false, downloadError: false, foreignCreateUrl: false };
  let nextIssue = 1;
  function operatorClose(issue: OpenIssue) {
    const index = open.indexOf(issue);
    assert.ok(index >= 0);
    open.splice(index, 1);
    closed.push({ ...issue, body: `**Code-Repository:** ${SOURCE_REPOSITORY}\n${issue.body ?? ""}` });
  }
  function makeIssues(destination: EscalationDestinationRead): IssueGateway {
    assert.deepEqual(destination(), { outcome: "named", repository: PRIVATE_REPOSITORY });
    return {
      listOpen() {
        if (faults.listIssueError) throw new Error("private issue lookup unavailable");
        return [...open];
      },
      create(title, body, labels) {
        assert.deepEqual(labels, ["needs-human"]);
        const url = `https://github.com/${PRIVATE_REPOSITORY}/issues/${nextIssue}`;
        open.push({ number: nextIssue++, url, title, body });
        operations.push(`create ${title}`);
        if (faults.createCrash) throw new Error("interrupted after create");
        return faults.foreignCreateUrl ? `https://github.com/${SOURCE_REPOSITORY}/issues/123` : url;
      },
      listCommentsSince(url) { return comments.get(url) ?? []; },
      comment(url, body) {
        operations.push(`comment ${url}`);
        comments.set(url, [...comments.get(url) ?? [], { id: 1, body, createdAt: "", updatedAt: "" }]);
        if (faults.commentCrash) throw new Error("interrupted after comment");
      },
      closeWithComment(url, body) {
        assert.match(body, /recovered/);
        operations.push(`close ${url}`);
        const issue = open.find((issue) => issue.url === url);
        assert.ok(issue);
        operatorClose(issue);
      },
    };
  }
  const input: WorkflowAlertIntake = {
    owner: "owner", repo: "remudero", stateDir,
    destination: () => ({ outcome: "named", repository: PRIVATE_REPOSITORY }),
    async readText(args) {
      const endpoint = args[1]!;
      if (endpoint.startsWith(`repos/${PRIVATE_REPOSITORY}/issues?`)) {
        calls.push(endpoint);
        assert.deepEqual(args, ["api", endpoint, "--paginate"]);
        const query = new URLSearchParams(endpoint.split("?")[1]);
        assert.equal(query.get("state"), "all");
        assert.ok(Number.isFinite(Date.parse(query.get("since") ?? "")));
        return JSON.stringify(closed.map((issue) => ({ ...issue, html_url: issue.url, state: "closed" })));
      }
      assert.deepEqual(args, ["api", `repos/${SOURCE_REPOSITORY}/actions/artifacts?name=rmd-workflow-alerts&per_page=100`, "--paginate"]);
      const rows = hosted.map((entry) => entry.listing).reverse();
      return JSON.stringify({ artifacts: rows.slice(0, 2) }) + JSON.stringify({ artifacts: rows.slice(2) });
    },
    async readJson(args) {
      const endpoint = args[1]!;
      calls.push(endpoint);
      if (endpoint === `repos/${PRIVATE_REPOSITORY}`) {
        return { full_name: PRIVATE_REPOSITORY, private: !faults.publicDestination };
      }
      const match = /\/actions\/runs\/(\d+)(?:\/attempts\/(\d+))?$/.exec(endpoint);
      assert.ok(match, endpoint);
      const run = hosted.find((entry) => entry.run.id === Number(match[1]))!.run;
      return match[2] ? { ...run, run_attempt: Number(match[2]) } : run;
    },
    async readZip(args) {
      const id = Number(/\/artifacts\/(\d+)\/zip$/.exec(args[1]!)?.[1]);
      calls.push(`download ${id}`);
      if (faults.downloadError) throw new Error("download unavailable");
      return hosted.find((entry) => entry.listing.id === id)!.zip;
    },
    makeIssues,
  };
  return { input, makeIssues, calls, operations, open, closed, operatorClose, faults, run: () => ingestWorkflowAlerts(input) };
}

test("W1-T15107 criterion 1: no workflow opens an issue on a public repository", (t) => {
  type Step = { run?: string; env?: Record<string, string>; if?: string; uses?: string; with?: Record<string, string> };
  type Workflow = { permissions?: Record<string, string> | string;
    jobs: Record<string, { permissions?: Record<string, string> | string; steps?: Step[] }> };
  const dir = join(REPO_ROOT, ".github", "workflows");
  const producers: string[] = [];
  const assertReadOnlyIssues = (permissions: Workflow["permissions"]) => {
    assert.notEqual(permissions, "write-all");
    if (typeof permissions === "object") assert.notEqual(permissions.issues, "write");
  };
  for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))) {
    const workflow = parseYaml(readFileSync(join(dir, file), "utf8")) as Workflow;
    assertReadOnlyIssues(workflow.permissions);
    for (const job of Object.values(workflow.jobs)) {
      assertReadOnlyIssues(job.permissions);
      for (const step of job.steps ?? []) {
        if (step.run?.includes("needs-human-issue.mjs") || step.run?.includes("clock-sweep-deliver.mjs")) {
          producers.push(file);
          assert.equal(step.env?.RMD_WORKFLOW_ALERT_FILE, "${{ runner.temp }}/" + WORKFLOW_FILE);
          assert.equal(step.env?.GH_TOKEN, undefined);
          assert.match(step.if ?? "", /github\.ref == 'refs\/heads\/main'/);
          assert.ok(job.steps?.some((upload) => upload.uses?.startsWith("actions/upload-artifact@") &&
            upload.with?.name === "rmd-workflow-alerts" && upload.with?.path === step.env?.RMD_WORKFLOW_ALERT_FILE &&
            upload.if?.includes("always()")), `${file} must retain an alert even when the job fails`);
        }
      }
    }
  }
  assert.deepEqual([...new Set(producers)].sort(),
    ["clock-sweep.yml", "coverage-nightly.yml", "fleet-heartbeat-watch.yml", "mutation-nightly.yml", "recovery-drill.yml"]);
  const offline = hostedRun(t, 100, 1, [{ source: "coverage-nightly", action: "raise" }]);
  assert.match(offline.raw, /<!-- needs-human:coverage-nightly -->/);
  assert.match(offline.raw, /coverage-nightly is red/);
  assert.match(offline.summary, /Failure awaiting operator delivery.*coverage-nightly/);
});

test("a workflow alert with a malformed run id or marker writes no artifact", (t) => {
  const { dir } = ownedFixtureDir(t, "invalid-workflow-alert");
  const alertPath = join(dir, WORKFLOW_FILE);
  const errs: string[] = [];
  for (const [file, runId, source] of [
    [alertPath, "unreadable", "coverage-nightly"],
    [alertPath, "100", "bad marker"],
    ["relative-artifact.jsonl", "100", "coverage-nightly"],
  ] as const) {
    assert.equal(stageIssue({
      argv: ["--source", source, "--title", "problem"],
      env: { GITHUB_ACTIONS: "true", RMD_WORKFLOW_ALERT_FILE: file, GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: "1" },
      deliverFn: () => assert.fail("invalid artifacts cannot fall back to a public issue"),
      error: (error: string) => errs.push(error),
    }), 1);
  }
  assert.match(errs[0] ?? "", /requires an absolute artifact path, run id and attempt/);
  assert.match(errs[1] ?? "", /invalid source/);
  assert.match(errs[2] ?? "", /requires an absolute artifact path/);
  assert.throws(() => readFileSync(alertPath), { code: "ENOENT" });

  for (const argv of [["--source", "coverage-nightly", "--title", "problem"], ["--source", "coverage-nightly", "--resolved"]]) {
    let failure = "";
    assert.equal(stageIssue({
      argv,
      env: { GITHUB_ACTIONS: "true" },
      deliverFn: () => assert.fail("missing hosted configuration cannot open a public issue"),
      resolveFn: () => assert.fail("missing hosted configuration cannot close a public issue"),
      error: (message: string) => { failure = message; },
    }), 1);
    assert.match(failure, /requires an absolute artifact path, run id and attempt/);
  }
});

test("W1-T15107 criterion 2: a workflow alert artifact is ingested and filed in ops", async (t) => {
  const first = hostedRun(t, 200, 1, [{ source: "coverage-nightly", action: "raise" }]);
  const repeat = hostedRun(t, 201, 2, [{ source: "coverage-nightly", action: "raise" }]);
  const mixed = hostedRun(t, 202, 3, [
    { source: "fleet-heartbeat:heartbeat-azure", action: "raise" },
    { source: "fleet-heartbeat:heartbeat-azure:code", action: "raise" },
    { source: "fleet-heartbeat:heartbeat-azure", action: "resolve" },
  ], { workflow: "fleet-heartbeat-watch" });
  const recovery = hostedRun(t, 203, 4, [{ source: "coverage-nightly", action: "resolve" }]);
  const f = host(t, [first, repeat, mixed, recovery]);

  assert.deepEqual(await f.run(), { more: false });
  assert.deepEqual(f.operations, [
    "create coverage-nightly is red",
    `comment https://github.com/${PRIVATE_REPOSITORY}/issues/1`,
    "create fleet-heartbeat:heartbeat-azure is red",
    "create fleet-heartbeat:heartbeat-azure:code is red",
    `close https://github.com/${PRIVATE_REPOSITORY}/issues/2`,
    `close https://github.com/${PRIVATE_REPOSITORY}/issues/1`,
  ]);
  assert.equal(f.open[0]?.title, "fleet-heartbeat:heartbeat-azure:code is red");
  await f.run();
  assert.equal(f.operations.length, 6, "another sweep does not replay delivered alerts");
});

/** A clock-sweep artifact as the stager will write it once it admits a suite in a folder; the other rows are staged by the script. */
function clockSweepRun(t: TestContext, id: number, number: number, suite: string, action: ScriptEvent["action"]) {
  const stand = "clock-sweep:suite";
  const staged = hostedRun(t, id, number, [{ source: "clock-sweep:shards", action: "raise" }, { source: stand, action }], { workflow: "clock-sweep" });
  const zip = artifactZip(staged.raw.replaceAll(stand, `clock-sweep:${suite}`));
  return { ...staged, zip, listing: { ...staged.listing, size_in_bytes: zip.length } };
}

test("an alert for a clock-sweep suite in a folder is filed, and closed by its own recovery", async (t) => {
  const suite = "inbox/a-suite-in-a-folder.test.ts";
  const f = host(t, [clockSweepRun(t, 300, 1, suite, "raise"), clockSweepRun(t, 301, 2, suite, "resolve")]);
  await f.run();
  assert.deepEqual(f.operations, ["create clock-sweep:shards is red", `create clock-sweep:${suite} is red`,
    `comment https://github.com/${PRIVATE_REPOSITORY}/issues/1`, `close https://github.com/${PRIVATE_REPOSITORY}/issues/2`],
    "one nested suite used to refuse the whole artifact, so the shard alert beside it was lost too");
  assert.equal((await f.run()).more, false, "the stored position of a nested suite is read back");
  assert.equal(f.operations.length, 4);
});

test("an alert whose source holds anything but the named characters is still refused whole", async (t) => {
  for (const suite of ["a b.test.ts", "a--><b>.test.ts", "a\\nb.test.ts"]) {
    const f = host(t, [clockSweepRun(t, 310, 1, suite, "raise")]);
    await f.run();
    assert.deepEqual(f.operations, [], suite);
  }
});

test("workflow alert intake resumes interrupted delivery and drains a retained backlog across bounded passes", async (t) => {
  const retained = Array.from({ length: 7 }, (_, i) => hostedRun(t, 210 + i, 10 + i,
    [{ source: "coverage-nightly", action: i === 6 ? "resolve" : "raise" }]));
  const f = host(t, retained);
  f.faults.downloadError = true;
  assert.deepEqual(await f.run(), { more: true });
  assert.equal(f.operations.length, 0);
  f.faults.downloadError = false;
  f.faults.createCrash = true;
  await assert.rejects(f.run(), /interrupted after create/);
  f.faults.createCrash = false;

  assert.deepEqual(await f.run(), { more: true });
  assert.equal(f.operations.filter((op) => op.startsWith("create ")).length, 1);
  assert.deepEqual(await f.run(), { more: false });
  assert.equal(f.operations.filter((op) => op.startsWith("comment ")).length, 5);
  assert.match(f.operations.at(-1) ?? "", /^close /);
  assert.deepEqual(f.open, []);
});

test("a poisoned five-artifact prefix yields bounded work to another stream while its own recovery waits", async (t) => {
  const retained = Array.from({ length: 5 }, (_, index) => hostedRun(t, 260 + index, index + 1,
    [{ source: "coverage-nightly", action: "raise" }]));
  retained.push(hostedRun(t, 265, 6, [{ source: "coverage-nightly", action: "resolve" }]));
  retained.push(hostedRun(t, 266, 7, [{ source: "mutation-nightly", action: "raise" }], { workflow: "mutation-nightly" }));
  const f = host(t, retained);
  const { readZip } = f.input;
  f.input.readZip = async (args) => {
    if (args[1]?.endsWith("/artifacts/260/zip")) throw new Error("download unavailable");
    return readZip(args);
  };

  assert.deepEqual(await f.run(), { more: true });
  assert.equal(f.calls.filter((call) => call.includes("/actions/runs/")).length, 5);
  assert.equal(f.operations.length, 0);

  assert.deepEqual(await f.run(), { more: true });
  assert.deepEqual(f.operations, ["create mutation-nightly is red"]);
  assert.ok(!f.calls.includes("download 265"), "the same stream cannot resolve before its earlier unreadable raise");
  f.input.readZip = readZip;
  assert.deepEqual(await f.run(), { more: true });
  assert.deepEqual(await f.run(), { more: false });
  assert.equal(f.operations.filter((op) => op === "create coverage-nightly is red").length, 1);
  assert.equal(f.operations.filter((op) => op.startsWith("comment ")).length, 4);
  assert.match(f.operations.at(-1) ?? "", /^close /);
});

test("unavailable run and attempt reads preserve both observations without blocking a healthy workflow", async (t) => {
  const alert = [{ source: "coverage-nightly", action: "raise" }] satisfies ScriptEvent[];
  const f = host(t, [hostedRun(t, 267, 1, alert), hostedRun(t, 268, 2, alert, { currentAttempt: 2 }),
    hostedRun(t, 269, 3, [{ source: "mutation-nightly", action: "raise" }], { workflow: "mutation-nightly" })]);
  const { readJson } = f.input;
  f.input.readJson = async (args) => {
    if (args[1]?.endsWith("/runs/267") || args[1]?.endsWith("/runs/268/attempts/1")) throw new Error("evidence unavailable");
    return readJson(args);
  };
  assert.deepEqual(await f.run(), { more: true });
  assert.deepEqual(f.operations, ["create mutation-nightly is red"]);
  f.input.readJson = readJson;
  assert.deepEqual(await f.run(), { more: false });
  assert.deepEqual(f.operations, ["create mutation-nightly is red", "create coverage-nightly is red",
    `comment https://github.com/${PRIVATE_REPOSITORY}/issues/2`]);
});

test("malformed deferred records refuse intake before a GitHub read", async (t) => {
  const f = host(t, []);
  f.input.readText = async () => assert.fail("invalid saved state cannot read GitHub");
  const cursor = join(f.input.stateDir, "workflow-alert-intake.json");
  for (const record of [null, { id: 0 }, { id: 1, workflow: "unknown-workflow" }]) {
    writeFileSync(cursor, JSON.stringify({ version: 1, settled: [], positions: {}, deferred: [record] }));
    await assert.rejects(f.run(), /workflow alert intake state is unreadable/);
  }
});

test("a malformed downloaded artifact cannot block a later run of the same workflow", async (t) => {
  const alert = [{ source: "coverage-nightly", action: "raise" }] satisfies ScriptEvent[];
  const malformed = { ...hostedRun(t, 276, 1, alert), zip: Buffer.from("invalid ZIP") };
  const f = host(t, [malformed, hostedRun(t, 277, 2, alert)]);
  const diagnostics: string[] = [];
  f.input.log = (line) => diagnostics.push(line);

  assert.deepEqual(await f.run(), { more: false });
  assert.deepEqual(f.operations, ["create coverage-nightly is red"]);
  assert.match(diagnostics.join("\n"), /artifact 276 was refused: malformed or mismatched alert file/);
  await f.run();
  assert.equal(f.calls.filter((call) => call === "download 276").length, 1);
});

test("a retained raise recognizes exact body and comment receipts after an operator closes the issue", async (t) => {
  const alert = [{ source: "coverage-nightly", action: "raise" }] satisfies ScriptEvent[];
  const hosted = [hostedRun(t, 270, 1, alert)];
  const f = host(t, hosted);
  f.faults.createCrash = true;
  await assert.rejects(f.run(), /interrupted after create/);
  f.faults.createCrash = false;
  f.operatorClose(f.open[0]!);
  assert.deepEqual(await f.run(), { more: false });
  assert.deepEqual(f.operations, ["create coverage-nightly is red"]);

  hosted.push(hostedRun(t, 271, 2, alert));
  await f.run();
  assert.equal(f.operations.length, 2, "a different run can open an issue after closure");
  hosted.push(hostedRun(t, 272, 3, alert));
  f.faults.commentCrash = true;
  await assert.rejects(f.run(), /interrupted after comment/);
  f.faults.commentCrash = false;
  f.operatorClose(f.open[0]!);
  await f.run();
  assert.deepEqual(f.operations, ["create coverage-nightly is red", "create coverage-nightly is red",
    `comment https://github.com/${PRIVATE_REPOSITORY}/issues/2`]);
});

test("a closed issue from another code repository does not suppress an alert", async (t) => {
  const f = host(t, [hostedRun(t, 274, 1, [{ source: "coverage-nightly", action: "raise" }])]);
  f.closed.push({ number: 1, url: `https://github.com/${PRIVATE_REPOSITORY}/issues/1`,
    body: "**Code-Repository:** other/service\n<!-- needs-human:coverage-nightly -->\n<!-- workflow-alert-run:274:1:1 -->\n" });
  await f.run();
  assert.deepEqual(f.operations, ["create coverage-nightly is red"]);
});

test("an empty closed-issue response leaves an interrupted operation replayable", async (t) => {
  const f = host(t, [hostedRun(t, 275, 1, [{ source: "coverage-nightly", action: "raise" }])]);
  f.faults.createCrash = true;
  await assert.rejects(f.run(), /interrupted after create/);
  f.faults.createCrash = false;
  f.operatorClose(f.open[0]!);

  const { readText } = f.input;
  f.input.readText = (args) => args[1]?.includes(`repos/${PRIVATE_REPOSITORY}/issues?`) ? Promise.resolve("\n") : readText(args);
  await assert.rejects(f.run(), /recent private issue listing returned no response/);
  f.input.readText = readText;
  assert.deepEqual(await f.run(), { more: false });
  assert.deepEqual(f.operations, ["create coverage-nightly is red"]);
});

test("unverified workflow sources, heads and routes cannot create or close an issue", async (t) => {
  const target = [{ source: "coverage-nightly", action: "raise" }] satisfies ScriptEvent[];
  const good = hostedRun(t, 230, 1, target, { currentAttempt: 2 });
  const pullRequest = hostedRun(t, 231, 2, target, { event: "pull_request" });
  const fork = hostedRun(t, 232, 3, target, { headRepo: "elsewhere/remudero" });
  const wrongWorkflow = hostedRun(t, 233, 4, target, { workflow: "mutation-nightly" });
  const stale = hostedRun(t, 234, 5, target, { status: "in_progress" });
  const wrongHead = hostedRun(t, 235, 6, target);
  wrongHead.run.head_sha = "d".repeat(40);
  const f = host(t, [pullRequest, fork, wrongWorkflow, stale, good, wrongHead]);
  f.faults.publicDestination = true;
  await assert.rejects(f.run(), /not verified private/);
  assert.deepEqual(f.operations, []);
  f.faults.publicDestination = false;
  await f.run();
  await f.run();
  assert.deepEqual(f.operations, ["create coverage-nightly is red"]);
  assert.ok(f.calls.includes(`repos/${SOURCE_REPOSITORY}/actions/runs/230/attempts/1`), "an older attempt gets its own run verification");
  for (const id of [231, 232, 234, 235]) assert.ok(!f.calls.includes(`download ${id}`));
});

test("late older workflow results cannot undo a newer recovery, and a failed issue read never closes", async (t) => {
  const first = hostedRun(t, 240, 1, [{ source: "coverage-nightly", action: "raise" }]);
  const recovery = hostedRun(t, 241, 3, [{ source: "coverage-nightly", action: "resolve" }]);
  const hosted = [first];
  const f = host(t, hosted);
  await f.run();
  hosted.push(recovery);
  f.faults.listIssueError = true;
  await assert.rejects(f.run(), /private issue lookup unavailable/);
  assert.equal(f.open.length, 1);
  f.faults.listIssueError = false;
  await f.run();
  hosted.push(hostedRun(t, 242, 2, [{ source: "coverage-nightly", action: "raise" }]));
  await f.run();
  assert.deepEqual(f.operations, ["create coverage-nightly is red", `close https://github.com/${PRIVATE_REPOSITORY}/issues/1`]);
});

test("unreadable run evidence and an unverified issue receipt leave the observation replayable", async (t) => {
  const f = host(t, [hostedRun(t, 245, 1, [{ source: "coverage-nightly", action: "raise" }])]);
  const { readJson } = f.input;
  f.input.readJson = async (args) => args[1]?.includes("/actions/runs/") ? {} : readJson(args);
  assert.deepEqual(await f.run(), { more: true });
  assert.equal(f.operations.length, 0);
  f.input.readJson = readJson;

  f.faults.foreignCreateUrl = true;
  await assert.rejects(f.run(), /could not be filed in the verified private repository/);
  f.faults.foreignCreateUrl = false;
  await f.run();
  assert.deepEqual(f.operations, ["create coverage-nightly is red"]);
});

test("concurrent intake passes share one durable cursor and reject an unconfigured private destination", async (t) => {
  const f = host(t, [hostedRun(t, 246, 1, [{ source: "coverage-nightly", action: "raise" }])]);
  const missing = { ...f.input, destination: () => ({ outcome: "unfiled", reason: "no private route" } as const) };
  await assert.rejects(ingestWorkflowAlerts(missing), /require a separate private escalation repository/);
  const { readText } = f.input;
  let resume!: () => void;
  const held = new Promise<void>((resolve) => { resume = resolve; });
  f.input.readText = async (args) => { await held; return readText(args); };
  const first = f.run();
  try {
    assert.deepEqual(await f.run(), { more: true });
    assert.equal(f.operations.length, 0);
  } finally {
    resume();
    await first;
  }
  assert.deepEqual(f.operations, ["create coverage-nightly is red"]);
});

test("the default issue gateway lists and creates only in the verified private repository", async (t) => {
  const f = host(t, [hostedRun(t, 247, 1, [{ source: "coverage-nightly", action: "raise" }])]);
  const { makeIssues: _, ...input } = f.input;
  await withGhShim([
    { when: `repos/${PRIVATE_REPOSITORY}/issues?`, stdout: "[]" },
    { when: `issue create --repo ${PRIVATE_REPOSITORY}`, stdout: `https://github.com/${PRIVATE_REPOSITORY}/issues/34` },
  ], async (gh) => {
    assert.equal(process.env.PATH?.split(":")[0], gh.dir);
    await withLiveWritesAllowed(() => ingestWorkflowAlerts(input));
    assert.ok(gh.calls().some((call) => call.includes("issue create") && call.includes(PRIVATE_REPOSITORY)));
    assert.ok(gh.calls().every((call) => !call.includes(`--repo ${SOURCE_REPOSITORY} `)));
  }, { parent: f.input.stateDir });
});

test("an artifact from an unverified rerun attempt cannot affect a private issue", async (t) => {
  const f = host(t, [hostedRun(t, 248, 1, [{ source: "coverage-nightly", action: "raise" }], { currentAttempt: 2 })]);
  const { readJson } = f.input;
  f.input.readJson = async (args) => {
    const value = await readJson(args);
    return args[1]?.endsWith("/attempts/1") ? { ...value as object, status: "in_progress" } : value;
  };
  const diagnostics: string[] = [];
  const input = { ...f.input, log: (line: string) => diagnostics.push(line) };
  await ingestWorkflowAlerts(input);
  assert.equal(f.operations.length, 0);
  assert.match(diagnostics.join("\n"), /attempt could not be verified/);
});

test("the live core sweep ingests alerts after a verified completion wake and retries an unreadable artifact", async (t) => {
  const hosted: Array<ReturnType<typeof hostedRun>> = [];
  const f = host(t, hosted);
  const { dir: root } = ownedFixtureDir(t, "workflow-alert-sweep");
  const state = join(root, "state");
  mkdirSync(state);
  writeFileSync(join(state, "plan-destination.json"), JSON.stringify({ repository: PRIVATE_REPOSITORY, kinds: ["decision"] }));
  const diagnostics = t.mock.method(console, "error", () => {});
  let now = Date.now();
  const pass = (mode: "full" | "dry" | "consumer") => {
    const ledgerPath = join(state, "sweep.ndjson");
    const effects = buildSweepEffects({
      owner: "owner", repo: mode === "consumer" ? "remudero-console" : "remudero", localRepoName: "remudero",
      config: { root } as never, ledgerPath, runId: "workflow-alerts-test", plan: { tasks: [], byId: new Map() } as never,
      log: () => {}, policy: DEFAULT_SWEEP_POLICY, repoRoot: root, nowMsImpl: () => now,
      issuesImpl: f.makeIssues(f.input.destination),
      readJsonImpl: f.input.readJson,
      readBufferImpl: async (args) => args.includes("--paginate") ? Buffer.from(await f.input.readText(args)) : f.input.readZip(args),
    });
    return runSweep([], {
      arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
      ledgerPath, runId: "workflow-alerts-test", readLedger: () => [], appendLine: () => {}, now: () => now,
      log: () => {}, pullWorkflowAlerts: effects.pullWorkflowAlerts, artifactListingDue: effects.artifactListingDue,
      dryRun: mode === "dry",
    }, DEFAULT_SWEEP_POLICY);
  };
  await pass("full");
  hosted.push(hostedRun(t, 250, 1, [{ source: "coverage-nightly", action: "raise" }]));
  now += 1_000;
  await pass("full");
  assert.deepEqual(f.operations, [], "no wake or freshness deadline has arrived");
  writeSweepWakeMarkerAtomic(workflowRunCompletedPath(root), {
    event: "workflow_run", action: "completed", repository: SOURCE_REPOSITORY,
    deliveryId: "completed-alert-run", receivedAtIso: new Date(now).toISOString(),
  });
  await pass("dry");
  await pass("consumer");
  assert.deepEqual(f.operations, []);

  f.faults.downloadError = true;
  await pass("full");
  assert.equal(diagnostics.mock.callCount(), 1);
  assert.deepEqual(f.operations, []);
  f.faults.downloadError = false;

  f.faults.listIssueError = true;
  now += 1_000;
  await pass("full");
  assert.deepEqual(diagnostics.mock.calls.at(-1)?.arguments, ["Workflow alert intake:", "private issue lookup unavailable"]);
  assert.deepEqual(f.operations, []);
  f.faults.listIssueError = false;
  now += 1_000;
  await pass("full");
  assert.deepEqual(f.operations, ["create coverage-nightly is red"]);
});
