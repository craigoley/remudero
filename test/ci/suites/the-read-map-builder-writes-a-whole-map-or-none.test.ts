import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-expect-error -- plain .mjs CLI
import { main } from "#scripts/build-read-map.mjs";
import { readReadMap } from "#src/lib/affected-suites.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const sha = "0".repeat(40);
const record = {
  format: "rmd-read-record-v2", suite: "test/ci/example.test.ts",
  reads: ["deploy/example.json"], listed: ["deploy"], unknownDescriptors: false,
};

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "read-map-builder").dir;
  const records = join(root, "records");
  const output = join(root, "out", "read-map.json");
  mkdirSync(records);
  return { records, output, args: ["--records", records, "--output", output, "--sha", sha] };
}

test("W1-T13164 criterion 5: the CLI writes a whole commit-pinned map and removes its staging file", (t) => {
  const { records, output, args } = fixture(t);
  writeFileSync(join(records, "first.json"), JSON.stringify(record));
  writeFileSync(join(records, "second.json"), JSON.stringify({
    ...record, reads: ["settings/example.json"], unknownDescriptors: true,
  }));
  const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/build-read-map.mjs", ...args], {
    cwd: REPO_ROOT, encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readReadMap(output), { map: {
    format: "rmd-read-map-v2", sha, suites: [record.suite],
    reads: { "deploy/example.json": [0], "settings/example.json": [0] },
    listed: { deploy: [0] }, unknownDescriptorSuites: [record.suite],
  } });
  assert.deepEqual(readdirSync(join(output, "..")), ["read-map.json"]);
});

test("W1-T13164 criterion 5: invalid, torn, stray and absent records cannot publish or replace a map", (t) => {
  for (const input of [null, ["torn.json", "{"], ["stray.txt", "stray"], ["wrong.json", "{}"],
    ["bad-path.json", JSON.stringify({ ...record, reads: [42] })]] as const) {
    const { records, output, args } = fixture(t);
    if (input) writeFileSync(join(records, input[0]), input[1]);
    assert.equal(main(args), 1);
    assert.equal(existsSync(output), false);
  }
  const { records, output, args } = fixture(t);
  mkdirSync(join(output, ".."));
  writeFileSync(output, "previous map");
  writeFileSync(join(records, "torn.json"), "{");
  assert.equal(main(args), 1);
  assert.equal(readFileSync(output, "utf8"), "previous map");
});

test("W1-T13164 criterion 5: missing arguments or a malformed commit exit with usage status", (t) => {
  const { records, output } = fixture(t);
  for (const args of [["--records", records], ["--sha", sha, "--output", output],
    ["--records", records, "--output", output], ["--records", records, "--output", output, "--sha", "main"]]) {
    assert.equal(main(args), 2);
    assert.equal(existsSync(output), false);
  }
  const diagnostics: string[] = [];
  const originalError = console.error;
  console.error = (message?: unknown) => diagnostics.push(String(message));
  try {
    assert.equal(main(["--unknown-option"]), 2);
  } finally {
    console.error = originalError;
  }
  assert.match(diagnostics[0] ?? "", /^build-read-map: /);
  assert.equal(existsSync(output), false);
});
