import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { flattenChildCoverage, redirectChildCoverage } from "#test/setup/tmp-hygiene.js";

const suite = "test/every-view-body-matches-its-schema.test.ts";

test("W1-T10249: check:test:test/every-view-body-matches-its-schema.test.ts:flaky is prevented, not retried", (t) => {
  // GitHub coverage-shard (10/12) on 6db1d0e8: the schema assertions passed, then the
  // coverage symlink hit EEXIST. The uninstrumented retry passed on the same commit.
  // https://github.com/craigoley/remudero/actions/runs/44358358425/job/134992793255
  // On main at aecbc93df, real V8 reports at each link attempt reproduced that
  // suite-level failure under --experimental-test-coverage after all five assertions passed.
  const coverageDir = fs.mkdtempSync(join(tmpdir(), "rmd-schema-coverage-"));
  t.after(() => fs.rmSync(coverageDir, { recursive: true, force: true }));
  const redirect = redirectChildCoverage({ NODE_V8_COVERAGE: coverageDir }, {
    script: join(REPO_ROOT, suite),
    cwd: REPO_ROOT,
  });
  assert.ok(redirect);
  t.after(() => fs.rmSync(redirect.root, { recursive: true, force: true }));

  const writeV8Report = (): string => {
    const before = fs.existsSync(redirect.childDir) ? fs.readdirSync(redirect.childDir) : [];
    execFileSync(process.execPath, ["-e", "0"], {
      env: { ...process.env, NODE_V8_COVERAGE: redirect.childDir },
    });
    const added = fs.readdirSync(redirect.childDir).filter((name) => !before.includes(name));
    assert.equal(added.length, 1);
    return added[0]!;
  };

  const initialReport = writeV8Report();
  const atHandoff: string[] = [];
  const symlink = fs.symlinkSync;
  t.mock.method(fs, "symlinkSync", (target: string, path: string, type: fs.symlink.Type) => {
    // Schedule a real V8 report when the handoff tries to link to the flat directory.
    // Main removes the path first, so each of five attempts hits a real EEXIST.
    if (target === coverageDir) atHandoff.push(writeV8Report());
    symlink(target, path, type);
  });

  const moved = flattenChildCoverage(redirect);
  assert.equal(atHandoff.length, 1, "one handoff with a V8 report arriving during it");
  assert.deepEqual(moved, [initialReport, ...atHandoff].sort());
  assert.equal(fs.realpathSync(redirect.childDir), fs.realpathSync(coverageDir));
  const afterHandoff = writeV8Report();
  for (const name of [...moved, afterHandoff]) {
    assert.ok(JSON.parse(fs.readFileSync(join(coverageDir, name), "utf8")).result.length > 0);
  }
  const records = fs.readdirSync(coverageDir).filter((name) => name.startsWith("rmd-v8-children-"));
  assert.equal(records.length, 1);
  const record = JSON.parse(fs.readFileSync(join(coverageDir, records[0]!), "utf8"));
  assert.equal(record.suite, suite);
  assert.deepEqual(record.reports, moved);
});
