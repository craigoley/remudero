import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { landTaskFilesAsync, rememberedRecordRefusal, stagedTaskFiles, type TaskFileInput } from "#src/lib/feedback-landing.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { takeParkedPrRemedy } from "#src/lib/parked-pr-remedy.js";
import { mergePlanBlobs } from "#src/lib/plan.js";
import { buildSweepEffects } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const OPS = { owner: "fixture", repo: "remudero-ops" };
const REPOSITORY = `${OPS.owner}/${OPS.repo}`;
const PR = `https://github.com/${REPOSITORY}/pull/1115`;
const RUN = "195111500";
const JOB = "195111501";
const JOB_LOG = `repos/${REPOSITORY}/actions/jobs/${JOB}/logs`;
const shard = (id: string): TaskFileInput => {
  const relPath = `plan/tasks.d/${id}-fixture.yaml`;
  return { relPath, content: `- id: ${id}\n  repo: remudero\n  status: queued\n  attempts: 0\n\n`,
    claim: `record ${id} is staged`, proof: `grep: id: ${id} in ${relPath}`, newFile: true };
};
const carried = shard("W1-T95161");
const onMain = shard("W1-T95162");
const waiting = [{ ...onMain, newFile: undefined, content: `${onMain.content}  note: an edit waiting to land\n` },
  ...Array.from({ length: 5 }, (_, i) => shard(`W1-T${95163 + i}`))];
const finding = (id: string) => `id ${id} has no refs/rmd-id/${id} ref in the public repo; ` +
  "reserve the id in the public repo first, or use an id that is already reserved for this task";
const jobLog = (path: string, id: string): string => [
  "2026-11-30T19:00:00.1000000Z ##[group]Run ruby scripts/ops-gate.rb",
  `2026-11-30T19:00:01.2000000Z ${path}: ${finding(id)}`,
  "2026-11-30T19:00:01.3000000Z ops-gate: FAIL",
].join("\n");
const green = { ok: true, failures: [], unreadable: [] };

function fixture(t: TestContext) {
  const origin = gitRepo({ scope: t, bare: true });
  const author = gitRepo({ scope: t });
  mkdirSync(join(author.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(author.dir, onMain.relPath), onMain.content);
  author.git("add", onMain.relPath);
  author.git("commit", "-m", "seed a main record");
  author.addRemote("origin", origin.dir);
  author.git("push", "--quiet", "origin", "HEAD:main");
  const checkout = gitRepo({ scope: t, cloneFrom: origin.dir });
  const state = (destination: boolean): string => {
    const { dir } = ownedFixtureDir(t, "carried-landing");
    mkdirSync(join(dir, "state"));
    if (destination) writeFileSync(join(dir, "state", "plan-destination.json"), JSON.stringify({ repository: REPOSITORY, kinds: ["task"] }));
    return dir;
  };
  const rows: Record<string, unknown>[] = [];
  const gitCalls: string[][] = [], ghCalls: string[][] = [], escalations: string[] = [];
  let rejectPush = false;
  let unreadBlob = false;
  const git = (args: string[], opts?: { env?: NodeJS.ProcessEnv }): string => {
    gitCalls.push(args);
    if (rejectPush && args[0] === "push") {
      rejectPush = false;
      throw new Error("fixture origin rejected the push");
    }
    if (unreadBlob && args[0] === "cat-file") throw new Error("fixture head blob is unreadable");
    return execFileSync("git", ["-C", checkout.dir, ...args], { encoding: "utf8", stdio: "pipe", env: opts?.env });
  };
  const head = () => origin.git("for-each-ref", "--format=%(objectname)", "refs/heads/task-files-landing*");
  let open = false;
  let redHead: string | undefined;
  let log = () => jobLog(carried.relPath, "W1-T95161");
  const gh = (args: string[]): unknown => {
    ghCalls.push(args);
    if (args[0] === "pr" && args[1] === "list") {
      const sha = head();
      return open ? [{ url: PR, headRefOid: sha, mergeable: "MERGEABLE", statusCheckRollup: sha === redHead ? [{
        name: "ops-gate", conclusion: "FAILURE", detailsUrl: `https://github.com/${REPOSITORY}/actions/runs/${RUN}/job/${JOB}`,
      }] : [] }] : [];
    }
    if (args[0] === "pr" && args[1] === "create") {
      open = true;
      return PR;
    }
    if (args[0] === "api" && args[1] === JOB_LOG) return log();
    if (args[0] === "api" && args.includes("PATCH")) return {};
    throw new Error(`unexpected fixture GitHub call: ${args.join(" ")}`);
  };
  const land = (stateRoot: string, files: readonly TaskFileInput[], stageOnly = false) =>
    withLiveWritesAllowed(() => landTaskFilesAsync(checkout.dir, files, {
      stateRoot, stageOnly, targetRepository: OPS, git,
      gh: args => {
        const reply = gh(args);
        return typeof reply === "string" ? reply : JSON.stringify(reply);
      },
      planPrPreflight: async () => green,
      log: (step, fields) => { rows.push({ step, ...fields }); },
      escalateGateFindingsUnread: async ({ headSha }) => {
        escalations.push(headSha);
        return "https://github.com/fixture/remudero/issues/1";
      },
    }));
  return { origin, checkout, state, land, gh, gitCalls, ghCalls, escalations, head,
    setLog: (next: () => string) => { log = next; },
    rejectNextPush: () => { rejectPush = true; },
    refuseBlobRead: () => { unreadBlob = true; },
    step: (name: string) => rows.filter(row => row.step === `task_files_landing.${name}`),
    red: () => { redHead = head(); },
    advanceMain: () => {
      writeFileSync(join(author.dir, "README.md"), "main has moved\n");
      author.git("add", "README.md");
      author.git("commit", "-m", "advance main");
      author.git("push", "--quiet", "origin", "HEAD:main");
      return origin.git("rev-parse", "main");
    },
  };
}

async function redWithWaiting(t: TestContext) {
  const f = fixture(t);
  const earlier = await f.land(f.state(true), [carried]);
  assert.deepEqual(earlier.landed, [carried.relPath]);
  const redHead = f.head();
  assert.ok(redHead);
  f.red();
  const main = f.advanceMain();
  const stateRoot = f.state(true);
  const staged = await f.land(stateRoot, waiting, true);
  assert.deepEqual(staged.waiting, waiting.map(file => file.relPath));
  return { f, stateRoot, main, redHead };
}

test("W1-T15161 criterion 1: the destination gate sets aside a file carried only by the red head and rebuilds the six waiting records", async t => {
  const { f, stateRoot, main, redHead } = await redWithWaiting(t);
  const rejected = f.origin.git("rev-parse", `${redHead}:${carried.relPath}`);
  f.rejectNextPush();
  const retry = await f.land(stateRoot, []);
  assert.match(retry.error ?? "", /fixture origin rejected the push/);
  assert.equal(f.head(), redHead);
  assert.equal(f.step("set_aside").length, 1, "the refused bytes are saved before trying to replace the head");
  const result = await f.land(stateRoot, []);
  assert.equal(result.pushed, true, JSON.stringify(result));
  assert.equal(result.prUrl, PR);
  assert.deepEqual(result.landed, waiting.map(file => file.relPath));
  assert.deepEqual(result.waiting, []);
  assert.equal(f.origin.git("rev-parse", `${f.head()}^1`), main);
  assert.deepEqual(f.origin.git("diff", "--name-only", main, f.head()).split("\n"), waiting.map(file => file.relPath));
  assert.ok(f.gitCalls.some(args => args.includes(`${redHead}:${carried.relPath}`)), "the red head supplies the refused blob");
  assert.equal(f.ghCalls.filter(args => args.includes(JOB_LOG)).length, 2);
  const reason = `the plan destination gate refused it: ${finding("W1-T95161")} (run ${RUN})`;
  assert.deepEqual(f.step("set_aside").map(row => [row.path, row.reason]), [[carried.relPath, reason]]);
  assert.equal(readFileSync(join(stateRoot, "state", "task-files-landing-refused", carried.relPath), "utf8"), carried.content);
  assert.deepEqual(rememberedRecordRefusal(stateRoot, carried.relPath, rejected)?.rules, ["destination-gate"]);
  assert.equal(rememberedRecordRefusal(stateRoot, carried.relPath, rejected)?.reason, reason);
  assert.deepEqual(f.escalations, []);
});

test("W1-T15161 criterion 2: an unread log or a finding only on a waiting file holds and escalates once per head", async t => {
  for (const [name, log, reason] of [
    ["main record whose edit still waits", () => jobLog(onMain.relPath, "W1-T95162"), /names no staged file/],
    ["unreadable log", () => { throw new Error("HTTP 403"); }, /HTTP 403/],
  ] as const) {
    await t.test(name, async sub => {
      const { f, stateRoot, redHead } = await redWithWaiting(sub);
      f.setLog(log);
      for (let pass = 0; pass < 2; pass++) {
        const held = await f.land(stateRoot, []);
        assert.equal(held.pushed, false);
        assert.deepEqual(held.waiting, waiting.map(file => file.relPath));
      }
      assert.equal(f.head(), redHead);
      assert.deepEqual(f.step("set_aside"), []);
      assert.deepEqual(f.step("gate_findings_unread").map(row => row.head_sha), [redHead]);
      assert.match(String(f.step("gate_findings_unread")[0]!.reason), reason);
      assert.deepEqual(f.escalations, [redHead]);
    });
  }
});

test("a gate finding whose head blob cannot be read holds every waiting edit", async t => {
  const { f, stateRoot, redHead } = await redWithWaiting(t);
  f.refuseBlobRead();
  const held = await f.land(stateRoot, []);
  assert.equal(held.pushed, false);
  assert.deepEqual(held.waiting, waiting.map(file => file.relPath));
  assert.equal(f.head(), redHead);
  assert.deepEqual(f.step("set_aside"), []);
  assert.match(String(f.step("gate_findings_unread")[0]?.reason), /head blob is unreadable/);
  assert.deepEqual(f.escalations, [redHead]);
});

test("W1-T15161 criterion 3: the parked-PR close comment names the landing PR where the held rebuild waits", async t => {
  const f = fixture(t);
  const root = f.state(false);
  const landing = await f.land(root, [carried]);
  assert.equal(landing.prUrl, PR);
  const effects = buildSweepEffects({
    ...OPS, repoRoot: f.checkout.dir, config: { root, claudeBin: "/bin/true" } as Config,
    ledgerPath: join(root, "state", "ledger.ndjson"), runId: "fixture-sweep", log: () => {},
    plan: mergePlanBlobs([]), readJsonImpl: async args => { throw new Error(`unexpected API call: ${args.join(" ")}`); },
    planRepairGitImpl: (_file, args) => execFileSync("git", [...args], { encoding: "utf8", stdio: "pipe" }),
    ghJsonImpl: f.gh, planPrPreflightImpl: () => green, planRepairReserveIdImpl: () => "W1-T95168",
  });
  assert.ok(effects.parkedPr);
  const closed: Array<{ url: string; comment: string }> = [];
  const host = { ...effects.parkedPr, async closePr(url: string, comment: string) { closed.push({ url, comment }); } };
  const source = `https://github.com/${REPOSITORY}/pull/1114`;
  const result = await withLiveWritesAllowed(() => takeParkedPrRemedy(
    { prNumber: 1114, prUrl: source, headSha: "abcd1234", isPlanFiling: true, planFiles: [carried.relPath], unmetCriteria: [] },
    { remedy: "close-and-rebuild", reason: "the plan-scoped round is exhausted", inputCriteria: [] }, [], host,
    { runId: "fixture-sweep", ledgerTaskId: "PR-1114", nowIso: "2026-11-30T19:00:00Z", cause: "plan-round-exhausted",
      text: "the plan filing needs a rebuild", append: () => {} },
  ));
  assert.equal(result.error, undefined, result.reason);
  const staged = stagedTaskFiles(root).find(file => file.relPath.includes("W1-T95168"));
  assert.ok(staged, "the production landing staged the held rebuild");
  assert.equal(f.origin.git("ls-tree", "--name-only", "main", staged.relPath), "");
  assert.equal(f.origin.git("ls-tree", "--name-only", f.head(), staged.relPath), "");
  assert.deepEqual(closed.map(entry => entry.url), [source]);
  assert.ok(closed[0]!.comment.includes(`waits to land in ${PR}`), closed[0]!.comment);
});
