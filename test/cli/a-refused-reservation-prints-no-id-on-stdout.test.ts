import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { RemoteRefReserver } from "#src/lib/task-id-reservation.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { nextTaskIdCommand } from "#test/helpers/run-task-test.js";

async function reserve(t: TestContext, rest: string[], taken: (id: string) => boolean) {
  const repo = gitRepo({ scope: t });
  mkdirSync(join(repo.dir, "plan"));
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), "- id: W1-T10\n  title: seed\n");
  repo.git("add", "plan/tasks.yaml");
  repo.git("commit", "--quiet", "-m", "fixture plan");
  const tried: string[] = [];
  const reserver: RemoteRefReserver = {
    mintAnchor: () => "ANCHOR-SHA",
    attempt: (id) => {
      tried.push(id);
      return taken(id) ? "taken" : "created";
    },
  };
  const out: string[] = [], err: string[] = [];
  const log = console.log, error = console.error;
  console.log = (...args: unknown[]) => { out.push(args.join(" ")); };
  console.error = (...args: unknown[]) => { err.push(args.join(" ")); };
  try {
    const code = await nextTaskIdCommand(["--reserve", "--max-scan", "2", ...rest], {}, {
      repoRoot: repo.dir,
      destinationStateDir: () => join(repo.dir, "state"),
      openPrTexts: () => [],
      reserver,
      holderOf: () => ({ branch: "run-other-caller-123", source: "fleet" }),
    });
    return { code, out: out.join("\n"), err: err.join("\n"), tried };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("W1-T17113 criterion 1: exhausted candidates and their holder appear only on stderr", async (t) => {
  for (const rest of [[], ["--count", "3"]]) {
    const result = await reserve(t, rest, () => true);
    assert.equal(result.code, 2);
    assert.deepEqual(result.tried, ["W1-T11", "W1-T12"]);
    assert.doesNotMatch(result.out, /W1-T\d+/);
    for (const id of result.tried) {
      assert.ok(result.err.includes(`(${id}: HELD BY run-other-caller-123 (fleet))`), result.err);
    }
    assert.match(result.err, /REFUSED/);
  }
});

test("W1-T17113 criterion 2: a partial count prints only held ids and the contests they displaced", async (t) => {
  const result = await reserve(t, ["--count", "3"], (id) => id !== "W1-T12" && id !== "W1-T14");
  assert.equal(result.code, 2);
  assert.deepEqual(result.tried, ["W1-T11", "W1-T12", "W1-T13", "W1-T14", "W1-T15", "W1-T16"]);
  assert.deepEqual([...new Set(result.out.match(/W1-T\d+/g))].sort(), ["W1-T11", "W1-T12", "W1-T13", "W1-T14"]);
  assert.match(result.out, /^HELD 2 of 3: W1-T12 W1-T14$/m);
  for (const id of ["W1-T12", "W1-T14"]) assert.ok(result.out.includes(`RESERVED ${id} on origin`));
  for (const id of ["W1-T11", "W1-T13"]) {
    assert.ok(result.out.includes(`(${id}: HELD BY run-other-caller-123 (fleet))`));
    assert.ok(!result.err.includes(id), result.err);
  }
  for (const id of ["W1-T15", "W1-T16"]) {
    assert.ok(result.err.includes(`(${id}: HELD BY run-other-caller-123 (fleet))`), result.err);
  }
  assert.match(result.err, /PARTIAL — holds 2 of 3/);
});

test("W1-T17113: a held id keeps its displaced contest on stdout and exits 0", async (t) => {
  const result = await reserve(t, [], (id) => id === "W1-T11");
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(result.tried, ["W1-T11", "W1-T12"]);
  assert.match(result.out, /\(W1-T11: HELD BY run-other-caller-123 \(fleet\)\)/);
  assert.match(result.out, /^RESERVED W1-T12 on origin/m);
  assert.equal(result.err, "");
});
