/**
 * W1-T19579: core #24364, #24380, #24588 and #24966 passed the hosted pre-open run and were then red in CI, each on a test
 * that reads all of `src/`. The test had failed on one branch before, and the plan took only those that failed on two.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { planSuites, RANKED_BUDGET_MS, RANKED_LONGEST_MS, type SuitePlan } from "#src/lib/nearby-suites.js";
// @ts-expect-error Repository script ports have no emitted declarations.
import { planCheckout } from "#scripts/nearby-suites.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";

const reads = (subject: string) => `import { readFileSync } from "node:fs";\nreadFileSync("${subject}", "utf8");\n`;

/** The real plan for a build that changes a source file and a document, with every suite below failed on `reds` branches. */
function planOf(t: TestContext, reds: Record<string, number>): Array<[string, string]> {
  const repo = gitRepo({ scope: t, kind: "failed-once" });
  const put = (files: Record<string, string>, message: string) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
      writeFileSync(join(repo.dir, path), text);
    }
    repo.git("add", "-A");
    repo.git("commit", "-q", "-m", message);
  };
  put({
    ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`test/rules/r-${i}.test.ts`, "export {};\n"])),
    "src/changed.ts": "export const one = 1;\n", "src/still.ts": "export const two = 2;\n", "docs/guide.md": "old\n",
    "test/reads-changed.test.ts": reads("src/changed.ts"), "test/reads-guide.test.ts": reads("docs/guide.md"),
    "test/reads-still.test.ts": reads("src/still.ts"), "test/reads-nothing.test.ts": "export {};\n",
  }, "chore: main");
  repo.git("branch", "trunk");
  put({ "src/changed.ts": "export const one = 3;\n", "docs/guide.md": "new\n" }, "feat: the build");
  const plan = planCheckout(repo.dir, "trunk", "1/1", { suites: reds }) as SuitePlan;
  return plan.suites.filter(({ source }) => source !== "rule").map(({ suite, source }): [string, string] => [suite, source]).sort();
}

const ONCE = { "test/reads-changed.test.ts": 1, "test/reads-guide.test.ts": 1, "test/reads-still.test.ts": 1, "test/reads-nothing.test.ts": 1, "test/gone.test.ts": 1 };

test("W1-T19579 criterion 1: a test that failed on one branch runs when it reads a file the build changed", (t) => {
  assert.deepEqual(planOf(t, ONCE), [["test/reads-changed.test.ts", "reader"], ["test/reads-guide.test.ts", "reader"]]);
});

test("W1-T19579 criterion 2: a test that never failed, or reads no changed file, adds nothing to the plan", (t) => {
  assert.deepEqual(planOf(t, {}), []);
  assert.deepEqual(planOf(t, { "test/reads-still.test.ts": 1, "test/reads-nothing.test.ts": 1 }), []);
  assert.deepEqual(planOf(t, { "test/reads-changed.test.ts": 2, "test/reads-still.test.ts": 2 }),
    [["test/reads-changed.test.ts", "recent"], ["test/reads-still.test.ts", "recent"]], "one that failed on two branches runs as before");
});

test("W1-T19579 criterion 3: the reading tests have a time allowance of their own, and the quickest go first", () => {
  const readers = Array.from({ length: 40 }, (_, i) => `test/reader-${String(i).padStart(2, "0")}.test.ts`);
  const [slow, rule, ranked] = [readers[0]!, readers[1]!, "test/ranked.test.ts"];
  const files = { ...Object.fromEntries(readers.map((suite) => [suite, RANKED_BUDGET_MS / 30])), [slow]: RANKED_LONGEST_MS + 1, [ranked]: RANKED_LONGEST_MS };
  const plan = (listed?: string[]) => planSuites({ head_sha: "a", base_sha: "b", part: "1/1", own: [], ranked: [ranked], recent: [], rule: [rule],
    ...(listed ? { readers: listed } : {}), atBase: new Set(), manifest: { files } });
  const { suites, left_out } = plan(readers);
  const of = (source: string) => suites.filter((planned) => planned.source === source).map(({ suite }) => suite);
  assert.deepEqual(of("reader"), readers.slice(2, 32), "as many as fit, and more than a ranking would keep");
  assert.deepEqual([of("ranked"), of("rule")], [[ranked], [rule]], "no other kind loses a place, and a rule suite takes none of the readers' time");
  assert.deepEqual(left_out, [...readers.slice(32), slow], "what does not fit is named");
  assert.deepEqual(plan().suites.map(({ suite }) => suite), [ranked, rule], "a caller that lists none gets the plan it got before");
});
