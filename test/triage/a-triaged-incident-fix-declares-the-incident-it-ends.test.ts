/**
 * W1-T15471 — A TASK TRIAGED FROM AN INCIDENT DECLARES THE INCIDENT IT ENDS.
 *
 * W1-T15462 gave a task `ends_incidents` and taught the stale daemon to record a declared incident that recurs before
 * the fix loads, but no filing path wrote the field, so the row could never fire. Every incident the SRE lane sees
 * reaches a task one way: a feedback entry with origin `incident#<sha256>` that `rmd triage` files from. The triage
 * harness now stamps that fingerprint on each record the worker proposes for the entry, before the plan-load guard.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

// NAMESPACE import: the W1-T15471 exports do not exist at the merge base, and a named import would fail the whole
// file at load, which reads as "never ran" rather than as a red.
import * as triage from "#src/lib/triage.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { triageCommand } from "#src/run-task.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const FINGERPRINT = "0123456789abcdef".repeat(4);
const FEEDBACK_ID = `incident-${FINGERPRINT.slice(0, 16)}`;

function record(id: string, origin: string, extra: string[] = []): string {
  return [`- id: ${id}`, `  title: "a fix with a title long enough that a re-serialising writer would fold it onto two lines"`,
    "  repo: remudero", `  origin: "${origin}"`, ...extra, "  depends_on: []", "  type: implement", "  design: |",
    "    NO-INVARIANTS: synthetic fixture", "  verify: auto", "  status: queued", "  attempts: 0",
    "  files: [test/x.test.ts]", "  acceptance:", '    - claim: "it holds"', '      proof: "unit test: it holds"', ""].join("\n");
}

test("W1-T15471 criterion 1: a record triaged from an incident entry gains ends_incidents, and nothing else moves", () => {
  assert.equal(triage.feedbackIncidentFingerprint(`incident#${FINGERPRINT}`), FINGERPRINT);
  assert.equal(triage.feedbackIncidentFingerprint("cli"), undefined);
  assert.equal(triage.feedbackIncidentFingerprint(`incident#${FINGERPRINT.slice(0, 16)}`), undefined, "only the full sha256 origin");

  const mine = record("W1-T1", `feedback#${FEEDBACK_ID}`);
  const other = record("W1-T2", "feedback#cli-1");
  const declared = record("W1-T3", `feedback#${FEEDBACK_ID}`, ['  ends_incidents: ["fedcba9876543210"]']);
  const out = triage.stampIncidentFix(mine + other + declared, FEEDBACK_ID, FINGERPRINT);
  assert.deepEqual(out.stamped, ["W1-T1"], "only the entry's own record, and never over a declaration already written");
  const line = `  ends_incidents: ["${FINGERPRINT}"]\n`;
  assert.equal(out.text, mine.replace(`  origin: "feedback#${FEEDBACK_ID}"\n`, `$&${line}`) + other + declared, "one added line, under origin");
  const plan = loadPlanFromYaml(out.text, "stamped.yaml");
  assert.deepEqual(plan.byId.get("W1-T1")?.ends_incidents, [FINGERPRINT]);
  assert.equal(plan.byId.get("W1-T2")?.ends_incidents, undefined);
  assert.deepEqual(plan.byId.get("W1-T3")?.ends_incidents, ["fedcba9876543210"]);

  // The first key of a record and a file with no final newline still get a line at the key's own indent.
  const first = `- origin: "feedback#${FEEDBACK_ID}"\n  id: W1-T4`;
  assert.equal(triage.stampIncidentFix(first, FEEDBACK_ID, FINGERPRINT).text,
    `- origin: "feedback#${FEEDBACK_ID}"\n  ends_incidents: ["${FINGERPRINT}"]\n  id: W1-T4`);
  const last = `- id: W1-T5\n  origin: feedback#${FEEDBACK_ID}`;
  assert.equal(triage.stampIncidentFix(last, FEEDBACK_ID, FINGERPRINT).text, `${last}\n  ends_incidents: ["${FINGERPRINT}"]\n`);
  // A flow-style record, and text that does not parse, are left as written.
  for (const text of [`- {id: W1-T6, origin: "feedback#${FEEDBACK_ID}"}\n`, `- id: W1-T7\n  origin: [\n`]) {
    assert.deepEqual(triage.stampIncidentFix(text, FEEDBACK_ID, FINGERPRINT), { text, stamped: [] });
  }

  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t15471-`));
  try {
    mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
    mkdirSync(join(root, "plan", "feedback"), { recursive: true });
    writeFileSync(join(root, "plan", "tasks.d", "W1-T1-fix.yaml"), mine);
    writeFileSync(join(root, "plan", "tasks.d", "W1-T2-other.yaml"), other);
    writeFileSync(join(root, "plan", "feedback", `${FEEDBACK_ID}.yaml`), `origin: feedback#${FEEDBACK_ID}\n`);
    const changed = ["plan/tasks.d/W1-T1-fix.yaml", "plan/tasks.d/W1-T2-other.yaml", `plan/feedback/${FEEDBACK_ID}.yaml`, "plan/tasks.d/W1-T9-gone.yaml"];
    assert.deepEqual(triage.stampTriagedIncidentFixes(root, changed, { id: FEEDBACK_ID, origin: "cli" }), [], "no incident, no stamp");
    assert.equal(readFileSync(join(root, "plan", "tasks.d", "W1-T1-fix.yaml"), "utf8"), mine);
    assert.deepEqual(triage.stampTriagedIncidentFixes(root, changed, { id: FEEDBACK_ID, origin: `incident#${FINGERPRINT}` }), ["W1-T1"]);
    assert.match(readFileSync(join(root, "plan", "tasks.d", "W1-T1-fix.yaml"), "utf8"), new RegExp(`ends_incidents: \\["${FINGERPRINT}"\\]`));
    assert.equal(readFileSync(join(root, "plan", "tasks.d", "W1-T2-other.yaml"), "utf8"), other);
    assert.equal(readFileSync(join(root, "plan", "feedback", `${FEEDBACK_ID}.yaml`), "utf8"), `origin: feedback#${FEEDBACK_ID}\n`, "a feedback file is not a task shard");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: GIT_ENV });
}

function fakeWorker(text: string): WorkerResult {
  return { sessionId: "S", costUsd: 0, numTurns: 1, text, blocks: [text], stderr: "", subtype: "success", isError: false,
    apiError: false, effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, totalCostUsd: 0,
    billingMode: "subscription", verdict: "success", qualitySuspect: false, compactionEvents: [], childEnvKeys: [] } as unknown as WorkerResult;
}

test("W1-T15471 criterion 2: rmd triage of an incident entry pushes the proposed task declaring the incident it ends", async () => {
  const tmp = (name: string) => mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t15471-${name}-`));
  const bare = tmp("origin");
  const seed = tmp("seed");
  const home = tmp("home");
  const configRoot = tmp("root");
  const shimDir = tmp("gh");
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  try {
    execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", bare], { env: GIT_ENV });
    execFileSync("git", ["init", "--quiet", "-b", "main", seed], { env: GIT_ENV });
    mkdirSync(join(seed, "plan", "tasks.d"), { recursive: true });
    mkdirSync(join(seed, "plan", "feedback"), { recursive: true });
    const fields = ["  repo: remudero", "  depends_on: []", "  type: implement", "  design: |", "    NO-INVARIANTS: synthetic fixture",
      "  verify: auto", "  status: queued", "  attempts: 0"].join("\n");
    writeFileSync(join(seed, "plan", "tasks.yaml"), `- id: W1-T4\n  title: "a"\n${fields}\n`);
    writeFileSync(join(seed, "plan", "feedback", `${FEEDBACK_ID}.yaml`), [`id: ${FEEDBACK_ID}`, "ts: '2026-12-01T00:00:00.000Z'",
      "raw: an incident fired", "attachments: []", `origin: incident#${FINGERPRINT}`, "status: new", "proposal_pr: null", ""].join("\n"));
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "chore: seed plan");
    git(seed, "remote", "add", "origin", bare);
    git(seed, "push", "--quiet", "origin", "main");

    mkdirSync(join(home, ".config", "remudero"), { recursive: true });
    writeFileSync(join(home, ".config", "remudero", "config.json"),
      JSON.stringify({ claudeBin: "/usr/bin/true", root: configRoot, installRoot: REPO_ROOT }, null, 2));
    process.env.HOME = home;
    const originUrl = execFileSync("git", ["-C", REPO_ROOT, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
    const repoDir = join(configRoot, "repos", originUrl.match(/[/:]([^/:]+)\/([^/]+?)(?:\.git)?$/)![2]!);
    mkdirSync(dirname(repoDir), { recursive: true });
    execFileSync("git", ["clone", "--quiet", bare, repoDir], { env: GIT_ENV });
    git(repoDir, "config", "user.name", "remudero-test");
    git(repoDir, "config", "user.email", "test@remudero.invalid");
    writeFileSync(join(shimDir, "gh"), ["#!/bin/sh", 'case "$*" in', "  *\"pulls?state=open\"*) echo '[]' ;;",
      '  *"pr create"*) echo "https://github.com/craigoley/remudero/pull/999" ;;', "  *\"--json body\"*) echo '{\"body\":\"\"}' ;;",
      '  *"pr diff"*) echo "" ;;', "  *) exit 1 ;;", "esac", ""].join("\n"), { mode: 0o755 });
    process.env.PATH = `${shimDir}:${savedPath}`;

    let filed = "";
    await withLiveWritesAllowed(() => triageCommand([FEEDBACK_ID], {
      spawn: async (args: { cwd: string; prompt: string; tools?: string[] }) => {
        if ((args.tools ?? []).length === 0) return fakeWorker("{}");
        filed = /USE EXACTLY `(W\d+-T\d+)`/.exec(args.prompt)![1]!;
        mkdirSync(join(args.cwd, "plan", "tasks.d"), { recursive: true });
        writeFileSync(join(args.cwd, "plan", "tasks.d", `${filed}-fix.yaml`), record(filed, `feedback#${FEEDBACK_ID}`).replace("test/x.test.ts", "test/triage/a-triaged-incident-fix-declares-the-incident-it-ends.test.ts"));
        return fakeWorker(`PROPOSED: file ${filed} for feedback#${FEEDBACK_ID}`);
      },
    })).catch(() => undefined); // the PR steps after the push have no real backend here

    assert.match(filed, /^W\d+-T\d+$/, "the worker was asked to file");
    const branch = git(bare, "for-each-ref", "--format=%(refname:short)", "refs/heads/run-*").trim();
    assert.notEqual(branch, "", "the triage pushed its run branch");
    const pushed = git(bare, "show", `${branch}:plan/tasks.d/${filed}-fix.yaml`);
    assert.deepEqual(loadPlanFromYaml(pushed, "pushed.yaml").byId.get(filed)?.ends_incidents, [FINGERPRINT]);
    const rows = readFileSync(join(configRoot, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.deepEqual(rows.filter((r) => r.step === "triage.ends_incidents").map((r) => r.task_ids), [[filed]]);
  } finally {
    process.env.PATH = savedPath;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    for (const dir of [shimDir, home, configRoot, bare, seed]) rmSync(dir, { recursive: true, force: true });
  }
});
