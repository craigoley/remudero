/**
 * The sweep asks whether a behind-main PR's base requires a merge queue before it refreshes the branch. The
 * effect builder answered through the synchronous `gh` reader, two GitHub round trips per PR, and the daemon's
 * event loop stood still for both. Loop-stall profiles on the Azure host named `baseBranchRequiresMergeQueue`
 * under the sweep's `mergeQueue` effect among the largest synchronous waits.
 *
 * This test drives the real effect builder. The only fakes are the GitHub reads: the synchronous reader fails if
 * a queue read reaches it, and the awaited reader answers each read only when the test releases it.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, type BuildSweepEffectsDeps } from "#src/lib/sweep.js";

test("the sweep's merge-queue read is awaited, so the daemon loop keeps turning while GitHub answers", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-queue-awaited-"));
  try {
    const asked: string[] = [];
    const pending: Array<() => void> = [];
    const answer = (path: string): unknown => path === "repos/o/r/pulls/7"
      ? { base: { ref: "main" } }
      : [{ type: "pull_request" }, { type: "merge_queue" }];
    const effects = buildSweepEffects({
      owner: "o",
      repo: "r",
      config: { root, claudeBin: "/bin/true" } as Config,
      ledgerPath: join(root, "ledger.ndjson"),
      runId: "queue-awaited",
      plan: { tasks: [] } as unknown as Plan,
      log: () => {},
      policy: DEFAULT_SWEEP_POLICY,
      ghJsonImpl: ((args: string[]) => assert.fail(`a queue read is synchronous: ${args.join(" ")}`)) as never,
      readJsonImpl: (args: string[]) => new Promise((resolve) => {
        asked.push(args[1]);
        pending.push(() => resolve(answer(args[1])));
      }),
    } as unknown as BuildSweepEffectsDeps);

    const queued = effects.mergeQueue!("https://github.com/o/r/pull/7");
    let loopTurns = 0;
    const turn = async (): Promise<void> => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      loopTurns += 1;
    };

    await turn();
    assert.deepEqual(asked, ["repos/o/r/pulls/7"], "the PR's base read is in flight");
    await turn();
    assert.equal(loopTurns, 2, "the loop turned while the base read was unanswered");
    pending.shift()!();
    await turn();
    assert.equal(asked.at(-1), "repos/o/r/rules/branches/main", "the rules read follows the base answer");
    pending.shift()!();
    assert.equal(await queued, true, "a merge_queue rule on the base is a queued base");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
