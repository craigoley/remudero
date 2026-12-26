import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { observePromisedFollowUps } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { renderGeneratedSubjectTask, runWipeTestPair } from "#src/lib/wipe-test.js";

const BASE = "b".repeat(40);
const HEAD = "a".repeat(40);
const SOURCE = "/state/repos/remudero-sandbox/plan/tasks.d/wt-sbx-7.yaml";
const DIFF = "diff --git a/src/a.ts b/src/a.ts\n+++ b/src/a.ts\n+changed\n";

/** Git as the sandbox base answers it: the generated subject's record was never committed, so `show` of it fails. */
function sandboxGit(shown: string[]) {
  return async (argv: string[]): Promise<string> => {
    if (argv[0] === "rev-parse") return argv.length === 3 ? `${HEAD}\n${BASE}\n` : `${HEAD}\n`;
    // W1-T15688: the shard is listed at the base (so it is not "absent"), yet its `show` still fails below.
    if (argv[0] === "ls-tree" && argv[1] === "--name-only") return `${argv[argv.length - 1]}\n`;
    if (argv[0] === "show") {
      shown.push(argv[1]!);
      throw new Error(`fatal: path '${argv[1]}' does not exist in '${BASE}'`);
    }
    if (argv[0] === "grep") throw Object.assign(new Error("no match"), { code: 1 });
    return "";
  };
}

function observe(task: { id: string; sourcePath?: string; sealedRecord?: string }, shown: string[]) {
  return observePromisedFollowUps({ diff: DIFF, headSha: HEAD, headCheckoutDir: "/never-read", task, runGit: sandboxGit(shown) });
}

test("W1-T17007 criterion 1: a review given the subject's sealed record reads no record at the base and completes", async () => {
  const record = renderGeneratedSubjectTask({ id: "wt-sbx-7", files: ["src/a.ts"] }, "remudero-sandbox");
  const shown: string[] = [];
  const sealed = await observe({ id: "wt-sbx-7", sourcePath: SOURCE, sealedRecord: record }, shown);
  assert.equal(sealed.state, "complete");
  assert.deepEqual(shown, [], "no record is read at the base");
  if (sealed.state === "complete") assert.deepEqual(sealed.promised, []);
});

test("W1-T17007 criterion 2: invariant unsealed-unchanged — without a sealed record the base read still fails as unknown", async () => {
  const shown: string[] = [];
  const unsealed = await observe({ id: "wt-sbx-7", sourcePath: SOURCE }, shown);
  assert.equal(unsealed.state, "unknown");
  assert.deepEqual(shown, [`${BASE}:plan/tasks.d/wt-sbx-7.yaml`]);
  if (unsealed.state === "unknown") assert.match(unsealed.reason, /promise source unavailable: .*does not exist/);
});

test("W1-T17007 criterion 3: invariant promises-still-read — a promise in the sealed record is still observed for harvest", async () => {
  const record = "- id: \"wt-sbx-7\"\n  title: \"x\"\n  design: |\n    - Follow-up tasks this record files:\n      - measure the sandbox again\n";
  const sealed = await observe({ id: "wt-sbx-7", sourcePath: SOURCE, sealedRecord: record }, []);
  assert.equal(sealed.state, "complete");
  if (sealed.state === "complete") {
    assert.deepEqual(sealed.promised, [{ path: "plan/tasks.d/wt-sbx-7.yaml", text: "measure the sandbox again", taskId: "wt-sbx-7" }]);
  }
});

test("W1-T17007 criterion 4: a wipe-test pair hands each arm its generated subject's record text, and no text for a named subject", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}wt-seal-`));
  try {
    mkdirSync(join(root, "plan"), { recursive: true });
    mkdirSync(join(root, "state"), { recursive: true });
    writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
    const seen: Array<string | undefined> = [];
    const run = (subject: { id: string; files?: string[] }) => runWipeTestPair(subject, "learnings", {
      owner: "craigoley", selfRepo: "remudero-sandbox", repoRoot: root, config: { root } as Config,
      ledgerPath: join(root, "state", "ledger.ndjson"), pairIndex: 0, runId: "WIPETEST-1",
      resolveMergedState: () => ({ merged: false }),
      runTaskFn: (async (taskId: string, opts: { sealedSubjectRecord?: string }) => {
        seen.push(opts.sealedSubjectRecord);
        return { taskId, runId: `${taskId}-${seen.length}`, merged: false, costUsd: seen.length, verdict: "blocked_ci" };
      }) as never,
    });
    await run({ id: "wt-sbx-7", files: ["src/a.ts"] });
    const expected = renderGeneratedSubjectTask({ id: "wt-sbx-7", files: ["src/a.ts"] }, "remudero-sandbox");
    assert.deepEqual(seen, [expected, expected]);
    seen.length = 0;
    await run({ id: "SBX-T1" });
    assert.deepEqual(seen, [undefined, undefined]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
