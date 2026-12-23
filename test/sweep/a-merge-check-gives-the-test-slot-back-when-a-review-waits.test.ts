import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import "#src/cli/commands/sweep.js"; // registers the merged tree's type check, as every rmd process does
import * as check from "#src/lib/merged-head-check.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PR = 7;
/** Split, so the fixture's own import does not read as this suite's. */
const UP = "..";
const lines = Array.from({ length: 12 }, (_, i) => `// line ${i}`).join("\n");
const shared = (first: number, last: string): string => `export const limit = (): number => ${first};\n${lines}\nexport const label = (): string => "${last}";\n`;

function commit(repo: GitRepo, files: Record<string, string>, message: string): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git("add", "--", path);
  }
  repo.git("commit", "-q", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

/** One check of a pull request with three suites of equal recorded cost, on a slot that records what is done with it. */
async function run(t: TestContext, options: { reviewWaits: () => boolean; waitedMs?: number; concurrency?: number; red?: number }) {
  const root = makeTempDir("t18232");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ran = join(root, "ran");
  mkdirSync(ran);
  const names = [0, 1, 2].map((i) => `test/s${i}.test.ts`);
  const suite = (i: number): string => `import { test } from "node:test";\nimport { writeFileSync } from "node:fs";\nimport { limit } from "${UP}/src/shared.js";\n` +
    `test("suite ${i}", () => { limit(); writeFileSync(${JSON.stringify(join(ran, String(i)))}, "");${options.red === i ? " throw new Error(\"red\");" : ""} });\n`;
  const origin = gitRepo({ kind: "t18232-origin" });
  t.after(() => origin.cleanup());
  const base = commit(origin, {
    "package.json": `${JSON.stringify({ name: "fixture", type: "module" })}\n`, "package-lock.json": "{}\n",
    "tsconfig.json": `${JSON.stringify({ compilerOptions: { module: "nodenext", target: "es2022", strict: true, skipLibCheck: true, types: ["node"] }, include: ["src", "test"] })}\n`,
    "scripts/test-tier-manifest.json": `${JSON.stringify({ thresholdMs: 60_000, files: Object.fromEntries(names.map((name) => [name, 1])) })}\n`,
    "src/shared.ts": shared(1, "a"), "test/setup/tmp-hygiene.ts": "export {};\n",
    ...Object.fromEntries(names.map((name, i) => [name, suite(i)])),
  }, "base");
  const clone = gitRepo({ cloneFrom: origin.dir, kind: "t18232-clone" });
  t.after(() => clone.cleanup());
  mkdirSync(join(clone.dir, "node_modules", "@types"), { recursive: true });
  for (const name of ["tsx", "@types/node"]) symlinkSync(realpathSync(join(REPO_ROOT, "node_modules", name)), join(clone.dir, "node_modules", name));
  origin.git("checkout", "-q", "-b", "pr", base);
  const headSha = commit(origin, { "src/shared.ts": shared(2, "a") }, "pr");
  origin.git("update-ref", `refs/pull/${PR}/head`, headSha);
  origin.git("checkout", "-q", "main");
  commit(origin, { "src/shared.ts": shared(1, "b") }, "main moved");
  const binary = join(root, "sandbox");
  writeFileSync(binary, "#!/bin/sh\nwhile [ \"$1\" != \"--\" ]; do shift; done\nshift\nexec \"$@\"\n");
  chmodSync(binary, 0o755);
  let held = 0;
  const slot = { taken: 0, most: 0, prices: [] as number[] };
  const judged = await check.judgeMergedHead(clone.dir, { prNumber: PR, baseRef: "main", headSha }, join(root, "check.lock"), true, {
    sandbox: () => ({ mode: "bwrap", binary }),
    slot: async (_label, { costMs }) => {
      slot.taken += 1;
      slot.prices.push(costMs);
      slot.most = Math.max(slot.most, ++held);
      let mine = true;
      return { outcome: "acquired", concurrency: options.concurrency ?? 1, waitedMs: options.waitedMs ?? 5, note: "", reviewWaits: options.reviewWaits,
        refresh: () => {}, release: () => { if (mine) held -= 1; mine = false; } };
    },
  });
  return { judged, slot, held: () => held, ran: readdirSync(ran).sort(), row: check.mergedHeadLedgerFields(judged) };
}

test("W1-T18232 criterion 1: a merge check gives the test slot back between batches while a review waits, and still passes", async (t) => {
  const { judged, slot, held, ran } = await run(t, { reviewWaits: () => true });
  assert.equal(judged.verdict, "pass", judged.reason);
  assert.deepEqual(ran, ["0", "1", "2"], "every chosen suite ran");
  assert.deepEqual([slot.taken, slot.most, held()], [3, 1, 0], "one slot at a time, and none kept");
  assert.deepEqual(slot.prices, [...slot.prices].sort((a, b) => b - a), "each turn is priced at the suites still to run");
  assert.ok(slot.prices[2]! < slot.prices[0]!);
});

test("W1-T18232 criterion 2: the check's row says how many batches it ran, how long it waited for the slot and how often it gave it back", async (t) => {
  const { row } = await run(t, { reviewWaits: () => true });
  assert.deepEqual([row.batches, row.slot_waited_ms, row.slot_yields], [3, 15, 2]);
});

test("W1-T18232 criterion 3: with no review waiting, the check keeps its slot, and a batch fills the tests the slot allows at once", async (t) => {
  const alone = await run(t, { reviewWaits: () => false });
  assert.deepEqual([alone.judged.verdict, alone.slot.taken, alone.row.batches, alone.row.slot_yields], ["pass", 1, 3, 0]);
  const wide = await run(t, { reviewWaits: () => false, concurrency: 3 });
  assert.deepEqual([wide.judged.verdict, wide.slot.taken, wide.row.batches], ["pass", 1, 1]);
});

test("W1-T18232 criterion 4: invariant:every-chosen-suite-still-decides — a suite that fails in a later batch refuses the merge", async (t) => {
  const { judged, held } = await run(t, { reviewWaits: () => true, red: 2 });
  assert.equal(judged.verdict, "refused");
  assert.match(judged.reason!, /suite 2/);
  assert.equal(held(), 0);
});

test("W1-T18232 criterion 5: invariant:reviews-never-hold-a-merge-for-good — a check that has waited as long as the line lets reviews go first keeps its slot", async (t) => {
  const { judged, slot, row } = await run(t, { reviewWaits: () => true, waitedMs: 30 * 60_000 });
  assert.equal(judged.verdict, "pass", judged.reason);
  assert.deepEqual([slot.taken, row.slot_yields], [1, 0]);
});
