import "#test/setup/tmp-hygiene.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as tmp from "#src/lib/tmp.js";

/** macOS's recursive rmSync reports a tree that holds a read-only directory as ENOTEMPTY, where Linux reports EACCES. */
const notEmpty = (dir: string): Error =>
  Object.assign(new Error(`ENOTEMPTY, Directory not empty: '${dir}'`), { code: "ENOTEMPTY", path: dir });

function ownedTree(t: TestContext): { root: string; dir: string } {
  const root = tmp.makeTempDir("not-empty-tree-test");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "owned");
  fs.mkdirSync(join(dir, "nested", "deeper"), { recursive: true });
  fs.writeFileSync(join(dir, "nested", "deeper", "seed"), "seed\n");
  fs.writeFileSync(join(root, "sibling"), "preserved");
  return { root, dir };
}

test("W1-T16949 criterion 1: a tree rmSync reports as not empty is made writable and removed", t => {
  const { root, dir } = ownedTree(t);
  const realRm = fs.rmSync.bind(fs);
  let calls = 0;
  const remove = t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
    calls++;
    if (calls === 1) throw notEmpty(String(path));
    realRm(path, options);
  });
  const result = tmp.removeOwnedTree(dir);
  remove.mock.restore();
  assert.deepEqual(result, { ok: true });
  assert.equal(calls, 2, "one repaired retry after the not-empty report");
  assert.equal(fs.existsSync(dir), false, "the owned tree is gone");
  assert.equal(fs.readFileSync(join(root, "sibling"), "utf8"), "preserved", "nothing outside the tree changes");
});

test("W1-T16949 criterion 2: a tree still not empty after its repair is reported, never thrown", t => {
  const { dir } = ownedTree(t);
  const remove = t.mock.method(fs, "rmSync", (path: fs.PathLike) => { throw notEmpty(String(path)); });
  let result: ReturnType<typeof tmp.removeOwnedTree> | undefined;
  assert.doesNotThrow(() => { result = tmp.removeOwnedTree(dir); });
  remove.mock.restore();
  assert.equal(remove.mock.callCount(), 2, "exactly one repaired retry");
  assert.equal(result?.ok, false);
  if (result?.ok !== false) assert.fail("a tree still not empty must be reported");
  assert.match(result.reason, /ENOTEMPTY/);
  assert.ok(result.reason.includes(dir), result.reason);
});
