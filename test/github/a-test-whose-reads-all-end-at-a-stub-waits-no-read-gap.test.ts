import assert from "node:assert/strict";
import { test } from "node:test";
import { createGhCallPacer, DEFAULT_GH_PACE_MIN_GAP_MS, githubInstallationBudget } from "#src/lib/github-transport.js";
import { removeGithubReadGap } from "#test/helpers/no-github-read-gap.js";

/** The waits of three reads in a row on a clock that stands still. */
async function waitsOfThreeReads(): Promise<number[]> {
  const waits: number[] = [];
  const pacer = createGhCallPacer({ now: () => 0, sleep: async (ms) => { waits.push(ms); } });
  for (let read = 0; read < 3; read++) await pacer.waitAsync!();
  return waits;
}

test("a test that takes the GitHub read gap away waits between no reads, and the gap is back afterwards", async () => {
  const before = githubInstallationBudget();
  const paced = await waitsOfThreeReads();
  assert.equal(paced[0], DEFAULT_GH_PACE_MIN_GAP_MS, "positive control: this process paces its reads");
  const restore = removeGithubReadGap();
  try {
    assert.deepEqual(await waitsOfThreeReads(), []);
  } finally { restore(); }
  assert.equal(githubInstallationBudget(), before);
  assert.deepEqual(await waitsOfThreeReads(), paced);
});
