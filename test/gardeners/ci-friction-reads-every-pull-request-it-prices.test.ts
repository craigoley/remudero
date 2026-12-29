import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { gitCiFrictionOwnerSearch, withoutOwnRedRounds, type CiFrictionRound } from "#src/lib/ci-friction-gardener.js";
import { gitRepo } from "#test/helpers/git-repo.js";

test("W1-T19804: a pass over more than 300 pull requests leaves none unread", (t) => {
  const file = "test/thing.test.ts";
  const repo = gitRepo({ scope: t });
  mkdirSync(join(repo.dir, "test"));
  writeFileSync(join(repo.dir, file), "// seed\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "seed failing test");
  const rounds: CiFrictionRound[] = Array.from({ length: 302 }, (_, i) => ({
    pr: i + 1, cause: { kind: "check", name: `test:${file}` }, minutes: 40,
  }));
  for (const { pr } of rounds) {
    writeFileSync(join(repo.dir, file), `// changed by PR ${pr}\n`);
    repo.git("add", ".");
    repo.git("commit", "-qm", `fix: change test (#${pr})`);
  }
  const calls: string[][] = [];
  const search = gitCiFrictionOwnerSearch(args => { calls.push([...args]); return repo.git(...args); }, "main");
  const reads: number[] = [];
  const result = withoutOwnRedRounds([...rounds, rounds[0]!], {
    ...search,
    readPrChangedPaths: (pr, head) => { reads.push(pr); return search.readPrChangedPaths!(pr, head); },
  });
  assert.deepEqual(reads, rounds.map(r => r.pr), "read each PR once, including those beyond 300");
  assert.deepEqual(result.kept, []);
  assert.deepEqual(result.unread, []);
  assert.deepEqual(result.dropped[0]?.prs, reads);
  assert.equal(calls.filter(args => args[0] === "log" && args.includes("--name-only")).length, 1,
    "the production reader supplies every PR's changed paths in one history read");
});

test("W1-T19804: one git read names the changed files of every squash commit in the window", (t) => {
  const repo = gitRepo({ scope: t });
  for (let pr = 1; pr <= 3; pr++) {
    writeFileSync(join(repo.dir, `file-${pr}.ts`), `export const n = ${pr};\n`);
    repo.git("add", ".");
    repo.git("commit", "-qm", `feat: change ${pr} (#${pr})`);
  }
  repo.git("commit", "--allow-empty", "-qm", "chore: empty squash (#4)");
  writeFileSync(join(repo.dir, "uncredited.ts"), "export {};\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "chore: no pull request number");
  const calls: string[][] = [];
  const search = gitCiFrictionOwnerSearch(args => { calls.push([...args]); return repo.git(...args); }, "main");
  search.historyRevision!();
  calls.length = 0; // Pinning the revision is separate from the history read.
  for (let pr = 1; pr <= 3; pr++) assert.deepEqual(search.readPrChangedPaths!(pr, undefined), [`file-${pr}.ts`]);
  assert.deepEqual(search.readPrChangedPaths!(4, undefined), [], "an empty squash has a read, empty diff");
  assert.equal(search.readPrChangedPaths!(99, undefined), undefined, "an absent squash remains unread");
  assert.deepEqual(search.readPrChangedPaths!(1, undefined), ["file-1.ts"], "repeated reads use the same history");
  assert.equal(calls.length, 1, "all squash diffs come from one git call");
  assert.equal(calls[0]![0], "log");
  const kept = withoutOwnRedRounds([{ pr: 99, cause: { kind: "check", name: "test:test/thing.test.ts" }, minutes: 40 }], search);
  assert.equal(kept.kept.length, 1, "an absent squash keeps its round priced");
});

test("W1-T19804: a renamed file counts under both of its paths", (t) => {
  const repo = gitRepo({ scope: t });
  writeFileSync(join(repo.dir, "old.ts"), "export const value = 1;\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "feat: seed old path (#1)");
  renameSync(join(repo.dir, "old.ts"), join(repo.dir, "new.ts"));
  repo.git("add", "-A");
  repo.git("commit", "-qm", "refactor: rename (#2)");
  repo.git("config", "diff.renames", "true");
  const search = gitCiFrictionOwnerSearch(args => repo.git(...args), "main");
  assert.deepEqual(search.readPrChangedPaths!(2, undefined)?.slice().sort(), ["new.ts", "old.ts"]);
});
