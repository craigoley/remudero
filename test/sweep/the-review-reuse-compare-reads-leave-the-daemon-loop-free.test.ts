/**
 * The sweep's review-reuse reach read makes two GitHub compares per refreshed PR. It ran them through the
 * synchronous `gh` reader, so the daemon's event loop stood still for both round trips on every PR the sweep
 * judged. Loop-stall profiles on the Azure host named this reader (`reviewReuseReachReader` under
 * `reviewModeWithReach`, `runGhReadSteps`) among the largest synchronous waits.
 *
 * This test drives the real effect builder. The only fakes are the two GitHub reads: the synchronous reader
 * fails if a compare reaches it, and the awaited reader answers each compare only when the test releases it.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { buildSweepEffects, DEFAULT_SWEEP_POLICY, type BuildSweepEffectsDeps, type OpenPrView } from "#src/lib/sweep.js";

const REVIEWED_BASE = "a".repeat(40);
const CURRENT_BASE = "b".repeat(40);
const HEAD = "c".repeat(40);

test("the review-reuse compare reads are awaited, so the daemon loop keeps turning while GitHub answers", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-reach-awaited-"));
  try {
    const asked: string[] = [];
    const pending: Array<() => void> = [];
    const answer = (path: string): unknown => path.endsWith(`${REVIEWED_BASE}...${CURRENT_BASE}`)
      ? { files: [{ filename: "docs/unrelated.md" }] }
      : { files: [{ filename: "src/lib/feature.ts", patch: "@@ -1 +1 @@\n-a\n+b" }] };
    const effects = buildSweepEffects({
      owner: "o",
      repo: "r",
      config: { root, claudeBin: "/bin/true" } as Config,
      ledgerPath: join(root, "ledger.ndjson"),
      runId: "reach-awaited",
      plan: { tasks: [] } as unknown as Plan,
      log: () => {},
      policy: DEFAULT_SWEEP_POLICY,
      ghJsonImpl: ((args: string[]) => assert.fail(`a compare is read synchronously: ${args.join(" ")}`)) as never,
      readJsonImpl: (args: string[]) => new Promise((resolve) => {
        asked.push(args[1]);
        pending.push(() => resolve(answer(args[1])));
      }),
      readTestImportClosureImpl: async () => assert.fail("this PR changes no test suite, so no closure is read"),
    } as unknown as BuildSweepEffectsDeps);

    const pr = { prNumber: 7, prUrl: "https://github.com/o/r/pull/7", headSha: HEAD, body: "" } as unknown as OpenPrView;
    const reach = effects.readReviewReuseReach!(pr, REVIEWED_BASE, CURRENT_BASE);
    let loopTurns = 0;
    const turn = async (): Promise<void> => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      loopTurns += 1;
    };

    await turn();
    assert.deepEqual(asked, [`repos/o/r/compare/${REVIEWED_BASE}...${CURRENT_BASE}`], "the first compare is in flight");
    await turn();
    assert.equal(loopTurns, 2, "the loop turned while the first compare was unanswered");
    pending.shift()!();
    await turn();
    assert.deepEqual(asked.at(-1), `repos/o/r/compare/${CURRENT_BASE}...${HEAD}`, "the second compare follows the first answer");
    pending.shift()!();

    const facts = await reach;
    assert.deepEqual(facts?.mainChangedFiles, ["docs/unrelated.md"]);
    assert.deepEqual(facts?.prFiles, ["src/lib/feature.ts"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
