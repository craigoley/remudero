// W1-T16298: a shadow review pinned to Codex runs on the Codex model the live review was served by, and a shadow that
// gives no verdict says why. The spawn tests drive spawnWorker into the real Codex adapter over a fake child process;
// the pairing tests drive the live ports over a temp ledger with a fake review command.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { mountsPath } from "#src/lib/mounts.js";
import {
  latestModelOf, liveShadowPairPorts, pairingRowOf, pairLiveReview, readShadowPairRows, REVIEW_SHADOW_PAIR_STEP,
} from "#src/lib/review-shadow-pairs.js";
import { REVIEWER_MODEL_PIN_FLAG } from "#src/lib/reviewer-calibration.js";
import { withTempDir } from "#src/lib/tmp.js";
import { spawnCodexWorker, type ProviderCapacity } from "#src/lib/worker-provider.js";
import { spawnWorker, type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;

/** One mount-affinity Codex spawn through spawnWorker and the real Codex adapter; only the child process is fake. */
async function mountSpawn(root: string, model: string, codexModel?: string) {
  const selections: unknown[] = [];
  const argvs: string[][] = [];
  const assignments: WorkerSelectionAssignment[] = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() });
  stdin.on("finish", () => {
    for (const event of [
      { type: "thread.started", thread_id: "pinned" }, { type: "turn.started" },
      { type: "item.completed", item: { type: "agent_message", text: "done" } }, { type: "turn.completed", usage: {} },
    ]) stdout.write(`${JSON.stringify(event)}\n`);
    stdout.end();
    queueMicrotask(() => child.emit("exit", 0));
  });
  const run = spawnWorker({
    cwd: root, // never REPO_ROOT: a spawn stamps its assignment into a run worktree's git config
    permissionMode: "bypassPermissions",
    settingsFile: join(REPO_ROOT, "settings", "worker.json"),
    prompt: "judge the head",
    model,
    effort: "medium",
    maxTurns: 5,
    mountProvider: "codex",
    tools: ["Read", "Grep", "Glob", "Bash"],
    sandboxIntent: "disposable-review",
    config: { claudeBin: "/unused/claude", root,
      workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", ...(codexModel ? { codexModel } : {}) } } as never,
    containment: {
      spawn: (options) => {
        argvs.push(options.args);
        return { process: child as never, pid: 16_298 };
      },
      teardown: () => {},
    },
    providerRouting: {
      readCodex: async () => { throw new Error("the affinity path reads no capacity"); },
      spawnCodex: async (args, config, selection) => {
        selections.push(selection);
        return spawnCodexWorker(args, config, selection);
      },
    },
    onSelectionAssignment: (assignment) => assignments.push(assignment),
  });
  const settled = await run.then((result) => ({ result, error: undefined }), (error: Error) => ({ result: undefined, error }));
  const argv = argvs[0] ?? [];
  return { ...settled, selections, assignments, argvModel: argv.includes("--model") ? argv[argv.indexOf("--model") + 1] : undefined, argv };
}

test("W1-T16298 criterion 1: a pinned Codex reviewer spawns on its pinned model with no configured codexModel", async () => {
  await withTempDir("w1-t16298-pin", async (root) => {
    const spawned = await mountSpawn(root, "gpt-6.2-sol");
    assert.equal(spawned.error, undefined);
    assert.deepEqual(spawned.selections, [{ model: "gpt-6.2-sol", effort: "medium" }]);
    assert.equal(spawned.argvModel, "gpt-6.2-sol");
    assert.ok(spawned.argv.includes('model_reasoning_effort="medium"'), "the mount's effort reaches Codex");
    assert.equal(spawned.assignments[0]?.selected.model, "gpt-6.2-sol");
    assert.equal(spawned.result?.routedModel, "gpt-6.2-sol");
  });
  await withTempDir("w1-t16298-pin-over-config", async (root) => {
    const spawned = await mountSpawn(root, "gpt-6.2-sol", "gpt-6-sol");
    assert.equal(spawned.argvModel, "gpt-6.2-sol", "the pin runs, not the configured model");
    assert.equal(spawned.assignments[0]?.selected.model, "gpt-6.2-sol");
  });
});

test("a reviewer of an old pull request runs its pinned Codex model although that checkout's table does not list it", async () => {
  const committed = readFileSync(mountsPath(REPO_ROOT), "utf8");
  const older = committed.replaceAll("gpt-6.2-sol, ", "");
  assert.notEqual(older, committed, "the positive control: the running code's table lists the model");
  await withTempDir("old-checkout-pin", async (root) => {
    mkdirSync(dirname(mountsPath(root)), { recursive: true });
    writeFileSync(mountsPath(root), older);
    const spawned = await mountSpawn(root, "gpt-6.2-sol");
    assert.equal(spawned.error, undefined);
    assert.equal(spawned.argvModel, "gpt-6.2-sol");
    assert.equal(spawned.assignments[0]?.selected.model, "gpt-6.2-sol");
  });
});

test("W1-T16298 criterion 4: an alias mount selects, records and spawns the configured Codex model as before", async () => {
  await withTempDir("w1-t16298-alias", async (root) => {
    const spawned = await mountSpawn(root, "sonnet", "gpt-6-sol");
    assert.equal(spawned.error, undefined);
    assert.deepEqual(spawned.selections, [undefined]);
    assert.equal(spawned.argvModel, "gpt-6-sol");
    assert.equal(spawned.assignments[0]?.selected.model, "gpt-6-sol");
    assert.equal(spawned.result?.model, "sonnet");
  });
  await withTempDir("w1-t16298-alias-unconfigured", async (root) => {
    const spawned = await mountSpawn(root, "sonnet");
    assert.deepEqual(spawned.selections, [undefined]);
    assert.equal(spawned.assignments[0]?.selected.model, "sonnet");
    assert.match(String(spawned.error?.message), /refusing a Codex spawn with no model/);
  });
});

const PR_URL = "https://github.com/acme/remudero/pull/41";
const HEAD = "a".repeat(40);

function posted(provenance: Row, head: string, ts: string): Row {
  return { step: "review.posted", ts, pr_url: PR_URL, head_sha: head, state: "success",
    evaluator_provenance: provenance, decision_verdict: { criteria: [{ claim: "it holds", met: true }] } };
}

/** The live pairing ports over a temp ledger: a Codex model on record, a Claude review of HEAD, and a fake shadow. */
async function pairOnCodex(root: string, shadowRows: (attemptId: string) => Row[]) {
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const argsSeen: string[][] = [];
  const ports = liveShadowPairPorts({
    config: { root } as never, ledgerPath, owner: "acme", repo: "acme/remudero", runId: "t16298", readPull: async () => ({ state: "open" }),
    reviewCommand: async (_pr, args, opts) => {
      argsSeen.push(args);
      for (const row of shadowRows(String(opts.reviewAttemptId))) appendLedger(ledgerPath, { run_id: "shadow", task_id: "PR-41", ...row } as never);
      return 2;
    },
  });
  ports.capacity = async (provider): Promise<ProviderCapacity> => ({ provider, readable: true, windows: [{ name: "weekly", usedPercent: 10 }] });
  await withLiveWritesAllowed(async () => {
    for (const row of [
      posted({ provider: "codex", requestedModel: "sonnet", routedModel: "gpt-6.2-sol", servedModel: null }, "c".repeat(40), "2026-12-01T04:00:00.000Z"),
      posted({ provider: "claude", requestedModel: "sonnet", routedModel: "claude-sonnet-5-5" }, HEAD, "2026-12-01T05:00:00.000Z"),
    ]) appendLedger(ledgerPath, { run_id: "live", task_id: "PR-41", ...row } as never);
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "paired");
  });
  const pair = (await readShadowPairRows(join(root, "state"))).find((row) => row.step === REVIEW_SHADOW_PAIR_STEP);
  const args = argsSeen[0]!;
  return { pin: args[args.indexOf(REVIEWER_MODEL_PIN_FLAG) + 1], shadow: pair!.shadow as Row };
}

test("W1-T16298 criterion 2: the Codex shadow is pinned to the model the live Codex review was routed to", async () => {
  const at = "2026-12-01T04:00:00.000Z";
  const modelOf = (provenance: Row) => latestModelOf("codex", [pairingRowOf(posted({ provider: "codex", ...provenance }, HEAD, at))]);
  assert.equal(modelOf({ requestedModel: "sonnet", routedModel: "gpt-6.2-sol", servedModel: "gpt-6.1-sol" }), "gpt-6.2-sol");
  assert.equal(modelOf({ requestedModel: "sonnet", routedModel: null, servedModel: "gpt-6.1-sol" }), "gpt-6.1-sol");
  assert.equal(modelOf({ requestedModel: "gpt-6-sol", servedModel: null }), "gpt-6-sol");
  assert.equal(modelOf({ requestedModel: null }), undefined);
  await withTempDir("w1-t16298-pairing", async (root) => {
    const { pin } = await pairOnCodex(root, () => []);
    assert.equal(pin, "codex:gpt-6.2-sol");
  });
});

test("W1-T16298 criterion 3: a shadow with no verdict carries its reviewer's error in the pair row", async () => {
  const error = "refusing a Codex spawn with no model: the account default would run unreviewed";
  await withTempDir("w1-t16298-reason", async (root) => {
    const { shadow } = await pairOnCodex(root, (id) => [{ step: "shadow.review.reviewer.error", review_attempt_id: id, error }]);
    assert.equal(shadow.verdict, null);
    assert.equal(shadow.reason, `the review exited 2 with no shadow verdict: ${error}`);
  });
  await withTempDir("w1-t16298-no-reason", async (root) => {
    const { shadow } = await pairOnCodex(root, () => []);
    assert.equal(shadow.reason, "the review exited 2 with no shadow verdict");
  });
});
