import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DECLARED_BRANCH_GUARDS } from "#src/lib/branch-reaper.js";
import { reapBranchesCommandAsync } from "#test/helpers/run-task-test.js";

const OLD_HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const BRANCH = "run-W1-T1-1700000000000";

/** Run the real cleanup with `--prune` for one branch whose only pull request ended on OLD_HEAD. The pull request is seen
 *  in the bulk list, or only by the branch's own lookup. Returns the names it asked GitHub to delete. */
async function deletedBranches(opts: { state: "closed" | "merged"; tip: string; seenBy: "bulk list" | "own lookup" }): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), "rmd-newer-than-closed-pr-"));
  const pushes: string[][] = [];
  const realLog = console.log;
  console.log = () => {};
  const heads: [string, string][] = [["main", "c".repeat(40)], [BRANCH, opts.tip]];
  const row = `closed\t${opts.state === "merged"}\t${OLD_HEAD}\n`;
  const noMatch = () => Object.assign(new Error("no source match"), { status: 1 });
  const exec = (cmd: string, args: string[]): string => {
    if (cmd === "gh") {
      const endpoint = args[1] ?? "";
      if (endpoint.includes("pulls?state=all")) return opts.seenBy === "bulk list" ? `${BRANCH}\t${row}` : "";
      return endpoint.includes(`pulls?head=`) && endpoint.includes(BRANCH) ? row : "";
    }
    if (args[0] === "push") pushes.push(args);
    if (args[0] === "ls-remote") return heads.map(([name, sha]) => `${sha}\trefs/heads/${name}`).join("\n") + "\n";
    if (args[0] === "for-each-ref") {
      return args.includes("--merged=origin/main") ? "origin/main\n" : heads.map(([name, sha]) => `origin/${name}\t${sha}\t1`).join("\n");
    }
    if (args[0] === "grep" && args.includes("-o")) return DECLARED_BRANCH_GUARDS.map((name) => `src/run-task.ts:1:${name}`).join("\n");
    if (args[0] === "grep") throw noMatch();
    return "";
  };
  try {
    assert.equal(await reapBranchesCommandAsync(["--prune"], { exec, ledgerPath: join(dir, "ledger.ndjson") }), 0);
    return pushes.filter((args) => args.includes("--delete")).flat().filter((arg) => arg.includes(BRANCH));
  } finally {
    console.log = realLog;
    rmSync(dir, { recursive: true, force: true });
  }
}

const lookups = ["bulk list", "own lookup"] as const;

test("W1-T18507: a branch pushed again after its pull request closed is kept", async () => {
  for (const seenBy of lookups) assert.deepEqual(await deletedBranches({ state: "closed", tip: NEW_HEAD, seenBy }), [], seenBy);
});

test("W1-T18507: a branch pushed again after its pull request merged is kept", async () => {
  for (const seenBy of lookups) assert.deepEqual(await deletedBranches({ state: "merged", tip: NEW_HEAD, seenBy }), [], seenBy);
});

test("W1-T18507: a branch that still ends on its closed or merged pull request's commit is deleted", async () => {
  for (const seenBy of lookups) {
    for (const state of ["closed", "merged"] as const) {
      const deleted = await deletedBranches({ state, tip: OLD_HEAD, seenBy });
      assert.equal(deleted.length, 1, `${state}, ${seenBy}`);
    }
  }
});
