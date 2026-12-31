import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { admitStaticWork, admitStaticWorkAsync, testSlotHasAncestor } from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const GiB = 1024 ** 3;

function places(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t19359-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(testSlotHasAncestor(process.ppid), true, "the colliding pid really is a local ancestor");
  return {
    dir, memoryBytes: GiB, memoryTotal: () => 16 * GiB, memoryHeadroom: () => 2 * GiB,
    waitBoundMs: 0, log: () => {},
  };
}

test("W1-T19359 criterion 1: a record from another namespace is charged, not inherited", async t => {
  for (const admit of [admitStaticWork, admitStaticWorkAsync]) {
    await t.test(admit.name, async t => {
      const opts = places(t);
      const parent = admitStaticWork("other sandbox typecheck", {
        ...opts, pid: process.ppid, pidNamespace: () => "pid:[200]", memoryBytes: 4 * GiB,
      });
      t.after(() => parent.release());
      assert.equal(parent.outcome, "admitted");
      const nested = await admit("typecheck:npm", { ...opts, pidNamespace: () => "pid:[100]" });
      t.after(() => nested.release());
      assert.equal(nested.outcome, "wait_bound_exceeded", nested.note);
      assert.match(nested.note, /< 5120 MiB beside other sandbox typecheck/);
      assert.equal(readdirSync(opts.dir).filter(name => name.startsWith("static-")).length, 2,
        "the requesting stage keeps its own admission beside the foreign record");
      nested.release();
      assert.equal(readdirSync(opts.dir).filter(name => name.startsWith("static-")).length, 1);
    });
  }
});

test("W1-T19359 invariant: a record of the scanner's own ancestor is inherited", async t => {
  for (const pidNamespace of [() => "pid:[100]", () => undefined]) {
    for (const admit of [admitStaticWork, admitStaticWorkAsync]) {
      await t.test(`${admit.name}, ${pidNamespace() ?? "legacy namespace"}`, async t => {
        const opts = places(t);
        const parent = admitStaticWork("parent typecheck", {
          ...opts, pid: process.ppid, pidNamespace, memoryBytes: 4 * GiB,
        });
        t.after(() => parent.release());
        assert.equal(parent.outcome, "admitted");
        const nested = await admit("typecheck:npm", { ...opts, pidNamespace: () => "pid:[100]" });
        t.after(() => nested.release());
        assert.equal(nested.outcome, "inherited", nested.note);
        assert.equal(nested.executionAllowed, true);
        assert.equal(readdirSync(opts.dir).filter(name => name.startsWith("static-")).length, 1,
          "only the ancestor's admission remains");
      });
    }
  }
});
