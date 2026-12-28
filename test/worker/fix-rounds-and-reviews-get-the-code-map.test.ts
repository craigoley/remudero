// W1-T19587: a fix round and a review start in a fresh context, like a build. Each finds the code map of the head it works
// on in its own checkout, and a task that was built without the map has none in either lane.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CODE_MAP_ARM, CODE_MAP_DIR, prepareCodeMapLine, renderCodeMapLine } from "#src/lib/code-map.js";
import type { Config } from "#src/lib/config.js";
import { buildReviewPrompt } from "#src/lib/review.js";
import { taskArmWithheld } from "#src/lib/task-arm.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung, runReview } from "#test/helpers/run-task-test.js";

const onSide = (withheld: boolean): string[] => Array.from({ length: 50 }, (_, i) => `W1-T${i + 1}`)
  .filter((id) => taskArmWithheld({ taskId: id, ...CODE_MAP_ARM }) === withheld);
const MAPPED = onSide(false)[0]!;
// Four, because a side drawn from anything but the task's id would still agree with it half the time.
const UNMAPPED = onSide(true).slice(0, 4);

type Row = Record<string, unknown> & { step: string };
interface Seen { prompt: string; map: string | null; rows: Row[] }

const worker = (text: string): WorkerResult => ({
  sessionId: "s", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", exit: { kind: "exit", code: 0 }, isError: false, apiError: false,
  permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", provider: "claude", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
  modelUsage: {}, compactionEvents: [], qualitySuspect: false,
});
const mount = { model: "sonnet", effort: "medium", maxTurns: 10, contextBudget: 120000 };

/** What the worker finds of the map when it starts, both files as one text, or null. */
const mapIn = (cwd: string): string | null => existsSync(join(cwd, CODE_MAP_DIR))
  ? ["files.txt", "edges.txt"].map((name) => readFileSync(join(cwd, CODE_MAP_DIR, name), "utf8")).join("") : null;

/** A repository whose head has one file that its first commit does not. */
function source(t: TestContext) {
  const repo = gitRepo({ scope: t, kind: "map-lanes" });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "src/marker.ts"), "// Says that it is ready.\nexport const READY = true;\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "marker");
  writeFileSync(join(repo.dir, "src/late.ts"), "import { READY } from \"./marker.js\";\nvoid READY;\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "head");
  return repo;
}

async function reviewed(t: TestContext, id: string, work: (cwd: string) => void = () => {}): Promise<Seen> {
  const repo = source(t);
  const headSha = repo.git("rev-parse", "HEAD");
  const prUrl = "https://github.com/acme/remudero/pull/1";
  const acceptance = [{ claim: "the marker is present", proof: "grep: READY in src/marker.ts" }];
  const shim = ghShim([{ when: "pulls/1", stdout: JSON.stringify({ number: 1, state: "open", body: "done", head: { ref: "fixture", sha: headSha }, html_url: prUrl }) },
    { when: "pr diff", stdout: "diff --git a/src/late.ts b/src/late.ts\n--- /dev/null\n+++ b/src/late.ts\n@@ -0,0 +1 @@\n+void 0;\n" },
    { when: "/statuses?", stdout: "[[]]" }, { when: "api", stdout: "{}" }]);
  const path = process.env.PATH;
  const rows: Row[] = [];
  const seen: Pick<Seen, "prompt" | "map">[] = [];
  try {
    process.env.PATH = `${shim.dir}:${path ?? ""}`;
    await runReview({ owner: "acme", repo: "remudero", prUrl, task: { id, files: ["src/late.ts"], acceptance, risk: "low", budget_usd: 0.5 }, report: "done",
      settingsFile: join(repo.dir, ".git", "settings.json"), config: { root: repo.dir, claudeBin: "/unused" } as never,
      requireSemanticReview: true, headCheckoutDir: repo.dir, ledgerPath: join(repo.dir, ".git", "ledger.ndjson"), runId: "review-map",
      log: (step, fields = {}) => { rows.push({ ...fields, step }); }, say: () => {}, account: (result) => result, reviewerMount: mount, budgetUsd: 0.5,
      reviewerSpawnWorker: async (args) => {
        seen.push({ prompt: args.prompt, map: mapIn(args.cwd!) });
        work(args.cwd!);
        return worker("REVIEW_VERDICT 1: PASS");
      },
      readReviewReuseFacts: () => undefined, disarm: () => "not-armed", arm: () => "ledger-refused",
    });
  } finally { process.env.PATH = path; rmSync(shim.dir, { recursive: true, force: true }); }
  assert.ok(seen.length > 0, "control: the reviewer ran");
  return { ...seen[0]!, rows };
}

async function fixed(t: TestContext, id: string): Promise<Seen> {
  const repo = source(t);
  const criteria = [{ claim: "it is ready", proof: "grep: READY in src/marker.ts", met: false, reason: "it is not", proof_exec: "executed_pass" as const }];
  const task = { id, title: "say it is ready", files: ["src/marker.ts"], acceptance: criteria };
  const initialReview = { state: "failure" as const, criteria, testTheater: false, summary: "it is not", floorDegraded: false, capped: false,
    keywordOnly: false, planOnly: false, headSha: "a".repeat(40), reviewerOutcome: "success" };
  const rows: Row[] = [];
  const seen: Pick<Seen, "prompt" | "map">[] = [];
  await runFixRung({
    task, taskId: id, runId: `${id}-1791151948510`, prUrl: "https://github.com/acme/remudero/pull/1", branch: `run-${id}-1791151948510`, worktreePath: repo.dir,
    initialSessionId: "", initialReview, mount, settingsFile: join(repo.dir, ".git", "settings.json"), config: {} as Config, budgetUsd: 1, strikeCap: 1,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      ledgerLines: () => [], ledgerPath: join(repo.dir, ".git", "ledger.ndjson"),
      spawn: async (args) => { seen.push({ prompt: args.prompt, map: mapIn(repo.dir) }); return worker("fixed"); },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...initialReview, state: "success", criteria: criteria.map((c) => ({ ...c, met: true })), headSha: "d".repeat(40) }),
      push: () => {}, fetchPrBody: async () => "implemented", fetchPrDiffFiles: async () => task.files,
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      log: (step, extra) => { rows.push({ ...extra, step }); }, say: () => {}, account: (result) => result,
    },
  });
  assert.equal(seen.length, 1, "control: one fix worker ran");
  return { ...seen[0]!, rows };
}

const mapRows = (rows: readonly Row[]) => rows.filter((row) => row.step.startsWith("code_map.")).map((row) => [row.step, row.map_lane, row.arm]);

test("W1-T19587 criterion 1: a fix round and a review find the map of their own head", async (t) => {
  for (const [lane, seen] of [["review", await reviewed(t, MAPPED)], ["fix", await fixed(t, MAPPED)]] as const) {
    assert.ok(seen.map !== null && seen.map.includes("src/marker.ts | Says that it is ready. | 2 lines | importers: 1 | exports: READY\n"), lane);
    assert.ok(seen.map.includes("src/marker.ts <- src/late.ts\n"), `${lane}: the file that only the head has is in the map`);
    assert.equal(seen.prompt.split(renderCodeMapLine(MAPPED)).length, 2, `${lane}: the prompt names the map in one line`);
    assert.equal(seen.prompt.includes("importers: "), false, `${lane}: the prompt carries nothing of what the map holds`);
    assert.deepEqual(mapRows(seen.rows), [["code_map.staged", lane, "offered"]]);
  }
});

test("W1-T19587 criterion 2: a task without the map has none in its fix rounds and reviews", async (t) => {
  for (const id of UNMAPPED) for (const [lane, seen] of [["review", await reviewed(t, id)], ["fix", await fixed(t, id)]] as const) {
    assert.equal(seen.map, null, `${id} ${lane}`);
    assert.equal(seen.prompt.includes(CODE_MAP_DIR), false, `${id} ${lane}`);
    assert.deepEqual(mapRows(seen.rows), [["code_map.staged", lane, "withheld"]]);
  }
  const input = { task: { id: UNMAPPED[0]!, acceptance: [] }, prUrl: "u", owner: "o", repo: "r", headSha: "a" };
  assert.equal(buildReviewPrompt({ ...input, codeMapLine: "" }), buildReviewPrompt(input), "a review without the map reads the prompt it always read");
});

test("W1-T19587 criterion 3: the cleanliness check after a review passes with the map present", async (t) => {
  const integrity = (rows: readonly Row[]) => rows.filter((row) => JSON.stringify(row).includes("semantic reviewer changed the disposable checkout"));
  const clean = await reviewed(t, MAPPED);
  assert.notEqual(clean.map, null, "control: the map was there");
  assert.deepEqual(integrity(clean.rows), []);
  assert.equal(clean.rows.find((row) => row.step === "review.posted")?.state, "success");
  const dirty = await reviewed(t, MAPPED, (cwd) => writeFileSync(join(cwd, "src/left-behind.ts"), ""));
  assert.notEqual(integrity(dirty.rows).length, 0, "control: a file the reviewer leaves behind is still seen");
});

test("a checkout that holds the state directory gets its map and no kept copy", async (t) => {
  const repo = source(t);
  const rows: Row[] = [];
  const line = await prepareCodeMapLine({ id: MAPPED }, { stateDir: join(repo.dir, "state"), worktreePath: repo.dir, repo: "acme/remudero", lane: "fix" },
    (step, fields) => rows.push({ ...fields, step }));
  assert.equal(line, renderCodeMapLine(MAPPED));
  assert.notEqual(mapIn(repo.dir), null);
  assert.equal(rows[0]?.kept, false);
  assert.equal(repo.git("status", "--porcelain", "--untracked-files=all"), "", "nothing is left for the round to commit");
});
