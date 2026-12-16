// @not-a-rule-suite: a unit test of the author preflight's failure attribution over a scripted git and base run
/**
 * W1-T17041 — a failure main also has is recognised when the temp folder is a link, as it is on every Mac.
 *
 * OBSERVED 2026-12-16: the base run completed and failed the same 7 titles as the head, yet each was printed "red only
 * at the head" and the push was refused. os.tmpdir() on macOS is /var/folders/..., a link to /private/var/folders/...;
 * the test runner reports real paths, so no base failure was ever matched to its file.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import * as authorModule from "#scripts/preflight-author.mjs";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Raw = { status: number; signal: null; stdout: string; stderr: string };
type Attribution = { tests: Array<{ file: string; title: string; state: string }>; cleanup: { removed: boolean }; counts: Record<string, number> };
const { attributeFailures } = authorModule as unknown as { attributeFailures(input: Record<string, unknown>): Attribution };

const FILE = "test/a.test.ts";
const ok = (stdout = ""): Raw => ({ status: 0, signal: null, stdout, stderr: "" });

/** Attribute the head's one failing title, with the scratch worktree made through a linked temp folder and the base run failing `atBase`. */
function attribute(t: TestContext, failing: string, atBase: string) {
  const dir = makeTempDir("author-linked-tmp"), real = join(dir, "real"), link = join(dir, "link");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(real);
  symlinkSync(real, link);
  const ran: string[] = [];
  const git = (args: string[]): Raw => {
    if (args[0] === "merge-base") return ok(`${"c".repeat(40)}\n`);
    if (args[0] === "worktree" && args[1] === "add") mkdirSync(args[3]!, { recursive: true });
    if (args[0] === "worktree" && args[1] === "remove") rmSync(args[3]!, { recursive: true, force: true });
    return ok();
  };
  // A child's working directory is always a real path, so the runner's locations never hold the link.
  const runBase = ({ cwd }: { cwd: string }): Raw => {
    ran.push(cwd);
    return { ...ok([`not ok 1 - ${atBase}`, "  ---", "  type: 'test'", `  location: '${join(realpathSync(cwd), FILE)}:1:1'`,
      "  failureType: 'testCodeFailure'", "  ...", "# tests 2", "# suites 0", "# pass 1", "# fail 1", "# cancelled 0", "# skipped 0", "# todo 0", ""].join("\n")), status: 1 };
  };
  const nodeModules = makeTempDir("author-linked-deps");
  t.after(() => rmSync(nodeModules, { recursive: true, force: true }));
  const result = attributeFailures({ root: REPO_ROOT, baseSha: "b".repeat(40), headSha: "a".repeat(40), failing: [{ file: FILE, title: failing }],
    headMs: 5000, nodeModules, runnerArgs: (files: string[]) => ["--test", ...files], git, runBase, tmp: () => link });
  assert.equal(ran.length, 1, "the base run happened once");
  assert.equal(existsSync(ran[0]!), false, "the scratch worktree is gone");
  assert.deepEqual(readdirSync(real), [], "the scratch folder is gone");
  assert.equal(result.cleanup.removed, true);
  return result;
}

test("W1-T17041 criterion 1: a title the base run also fails is also-red when the temp folder is a link", t => {
  const { tests, counts } = attribute(t, "fails on main too", "fails on main too");
  assert.equal(tests[0]!.state, "also-red");
  assert.deepEqual([counts.alsoFailingAtBase, counts.failingOnlyAtHead], [1, 0]);
});

test("W1-T17041 criterion 2: through the same link, a title the base run does not fail is still only-head", t => {
  const { tests, counts } = attribute(t, "only the change breaks this", "another title fails on main");
  assert.equal(tests[0]!.state, "only-head");
  assert.deepEqual([counts.alsoFailingAtBase, counts.failingOnlyAtHead], [0, 1]);
});
