/**
 * W1-T17089: a fix round whose git the harness holds is told "Do NOT run git or gh — you have no shell on this round".
 * That is true of a Claude worker, whose tool list loses Bash. The codex adapter keeps its shell, so on codex the line is
 * untrue, and a round asked to measure one commit never read it: #22476's round tried public web pages instead and
 * replaced a measured report with "not measured".
 *
 * These tests read what the spawned codex process is given on stdin, with the production fix prompt and tool list.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";

import { FIX_CASH_TOOLS, FIX_WORKER_TOOLS_HARNESS_COMMITS } from "#src/lib/fix-fence.js";
import type { PlanTask } from "#src/lib/plan.js";
import { renderFixPrompt } from "#src/lib/prompt-render.js";
import { spawnCodexWorker } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TASK = {
  id: "W1-T15718", title: "Report which test files hold an unclosed helper call at c1ffab8bb41e", repo: "remudero", type: "recon",
  files: ["docs/recon/unclosed-helper-calls-compared-to-end-of-file.md"],
  acceptance: [{ claim: "the report names the files", proof: "grep: UNCLOSED-HELPER-CALL-FILES: in docs/recon/unclosed-helper-calls-compared-to-end-of-file.md" }],
} as unknown as PlanTask;

const fixPrompt = (harnessCommits: boolean): string => renderFixPrompt({
  task: TASK, round: 1, branch: "run-W1-T15718-1797410726755", harnessCommits,
  evidence: { ciFailures: [{ name: "remudero-review", logTail: "criterion 2 was not measured" }] },
});

type SpawnArgs = Parameters<typeof spawnCodexWorker>[0];

/** The whole prompt a codex worker receives on stdin for `prompt`, spawned with `extra`. */
async function promptReceived(t: TestContext, prompt: string, extra: Partial<SpawnArgs>): Promise<string> {
  const root = ownedFixtureDir(t, "codex-git-part").dir;
  const cwd = join(root, "tree"), workerHome = join(root, "home");
  mkdirSync(cwd);
  mkdirSync(workerHome);
  const stdin = new PassThrough(), stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough() });
  let received = "";
  stdin.on("data", (chunk: Buffer) => { received += chunk.toString(); });
  await spawnCodexWorker({
    workerHome, cwd, prompt, settingsFile: join(REPO_ROOT, "settings", "worker.json"), ...extra,
    containment: {
      spawn: () => {
        for (const event of [{ type: "thread.started", thread_id: "t17089" }, { type: "turn.started" },
          { type: "item.completed", item: { type: "agent_message", text: "done" } }, { type: "turn.completed", usage: {} }]) {
          stdout.write(`${JSON.stringify(event)}\n`);
        }
        stdout.once("end", () => proc.emit("exit", 0));
        stdout.end();
        return { process: proc as never, pid: 17_089 };
      },
      teardown: () => {},
    },
  } as SpawnArgs, {
    claudeBin: "/unused", root,
    workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna", codexHome: join(root, "codex-home") },
  } as never);
  return received;
}

test("W1-T17089 criterion 1: a codex fix round whose git the harness holds is told, ahead of the task, that it has a shell and may read git history", async (t) => {
  const task = fixPrompt(true);
  assert.match(task, /Do NOT run git or gh — you have no shell on this round/, "the fix prompt still carries the line written for Claude");
  for (const [surface, extra] of [["the subscription tool list", { tools: FIX_WORKER_TOOLS_HARNESS_COMMITS }],
    ["a declared cash surface", { tools: FIX_WORKER_TOOLS_HARNESS_COMMITS, cashTools: [...FIX_CASH_TOOLS] }]] as const) {
    const received = await promptReceived(t, task, extra as Partial<SpawnArgs>);
    const correction = received.indexOf("You have a shell here.");
    assert.ok(correction >= 0 && correction < received.indexOf(task), `${surface}: the correction comes before the task`);
    for (const read of ["git show <commit>:<path>", "git log", "git diff", "git grep"]) assert.ok(received.slice(0, received.indexOf(task)).includes(read), `${surface}: ${read}`);
    assert.ok(received.includes(task), `${surface}: the task's own prompt is unchanged`);
  }
});

test("W1-T17089 criterion 2: the codex round is still told to run no git command that writes and no gh, and that the harness commits and pushes", async (t) => {
  const task = fixPrompt(true);
  const received = await promptReceived(t, task, { tools: FIX_WORKER_TOOLS_HARNESS_COMMITS });
  const ahead = received.slice(0, received.indexOf(task));
  assert.match(ahead, /run no git command that writes and no `gh`/);
  assert.match(ahead, /The harness commits your saved edits, pushes them and owns the pull request/);
  assert.doesNotMatch(ahead, /The harness commits every change you leave/, "only one git contract is given");
});

test("W1-T17089 criterion 3: a codex worker whose edits the adapter commits, a reader and a reviewer are told what they were told before", async (t) => {
  const own = await promptReceived(t, fixPrompt(false), { tools: ["Read", "Write", "Edit", "Bash"] });
  assert.match(own, /The harness commits every change you leave/);
  assert.doesNotMatch(own, /You have a shell here/);
  for (const extra of [{ tools: ["Read", "Grep", "Glob"] }, { tools: ["Read", "Write"], sandboxIntent: "disposable-review" }]) {
    const received = await promptReceived(t, "inspect the tree", extra as Partial<SpawnArgs>);
    assert.doesNotMatch(received, /^GIT:/m, JSON.stringify(extra));
  }
});
