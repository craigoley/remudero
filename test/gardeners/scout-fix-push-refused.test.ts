// W1-T19152: a fix round's push refused by the dependency precheck because the sweep worktree borrows a stale
// node_modules symlink. The refusal is recorded; its cause is repaired once and the push retried.
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pushRepairingBorrowedModules, repairBorrowedModules } from "#src/cli/commands/fix.js";

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-t19152-")));
  const donor = join(root, "donor");
  const worktree = join(root, "wt");
  mkdirSync(donor);
  mkdirSync(worktree);
  symlinkSync(donor, join(worktree, "node_modules"), "dir");
  const modules = join(worktree, "node_modules");
  const text = `pre-push: REFUSED — packages are behind package-lock.json: installed package version differs: node_modules/hono; node_modules is a whole-directory symlink. Remedy: rm ${modules} (the link only: never -r and no trailing slash), then /usr/bin/tool prime ${worktree}`;
  return { root, donor, worktree, modules, text };
}
const refusalError = (text: string) => Object.assign(new Error("refused"), { refusal: { censuses: [], text } });

test("W1-T19152: fix.push_refused no longer recurs", async () => {
  const f = fixture();
  try {
    let pushes = 0;
    const recorded: string[] = [];
    const primed: string[] = [];
    const result = await pushRepairingBorrowedModules(() => {
      pushes += 1;
      if (pushes === 1) throw refusalError(f.text);
      return "landed";
    }, { worktree: f.worktree, record: (r) => recorded.push(r.text),
      repair: (wt, modules, tool, top) => repairBorrowedModules(wt, modules, tool, top, async (_t, dir) => { primed.push(dir); }) });
    assert.equal(result, "landed");
    assert.equal(pushes, 2);
    assert.deepEqual(primed, [f.worktree]);
    assert.throws(() => lstatSync(f.modules), { code: "ENOENT" }); // link removed for the prime to materialize
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("W1-T19152: the symptom is still recorded when its failure occurs", async () => {
  const f = fixture();
  try {
    const recorded: string[] = [];
    const err = refusalError(f.text);
    // The repair fails: the refusal propagates (so the caller logs it) and the borrowed link is restored.
    await assert.rejects(pushRepairingBorrowedModules(() => { throw err; }, { worktree: f.worktree,
      record: (r) => recorded.push(r.text),
      repair: (wt, modules, tool, top) => repairBorrowedModules(wt, modules, tool, top, async () => { throw new Error("prime failed"); }) }), err);
    assert.equal(recorded.length, 1);
    assert.match((err as unknown as { repairRefused: string }).repairRefused, /prime failed: Error: prime failed/);
    assert.equal(readlinkSync(f.modules), f.donor);
    // An unrelated refusal is never repaired and propagates untouched.
    const other = refusalError("census-precheck: grows 1 count");
    await assert.rejects(pushRepairingBorrowedModules(() => { throw other; }, { worktree: f.worktree, record: () => assert.fail("not recorded here") }), other);
    // A remedy naming a path outside the worktree is refused.
    assert.equal(await repairBorrowedModules(f.worktree, join(f.root, "elsewhere", "node_modules"), "/usr/bin/tool", f.worktree, async () => assert.fail("no prime")), "remedy names a path outside this worktree");
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});
