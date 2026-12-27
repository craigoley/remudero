/** @source-text-subject: runs the read-map jobs' shell steps from coverage-nightly.yml. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

interface Step {
  id?: string;
  name?: string;
  run?: string;
  if?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
}

interface Job {
  needs?: string[];
  "continue-on-error"?: boolean;
  strategy?: { matrix: { shard: number[] }; "fail-fast": boolean };
  steps: Step[];
}

const sha = "a".repeat(40);
const workflow = parse(readFileSync(join(REPO_ROOT, ".github/workflows/coverage-nightly.yml"), "utf8")) as {
  jobs: Record<string, Job>;
};
const shards = workflow.jobs["read-map-shards"]!;
const map = workflow.jobs["read-map"]!;

function step(job: Job, name: string): Step {
  const found = job.steps.find((candidate) => candidate.name === name);
  assert.ok(found, name);
  return found;
}

function run(t: TestContext, source: Step, mode: "pass" | "red" | "late" | "empty") {
  const root = ownedFixtureDir(t, "read-map-workflow").dir;
  const bin = join(root, "bin");
  const summary = join(root, "summary");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), `#!/bin/bash
set -eu
if [ "$1" = scripts/test-tier-manifest.mjs ]; then
  [ "$mode" != empty ] && printf '%s\n' test/one.test.ts test/two.test.ts
  exit 0
fi
if [ "$1" = --test ]; then
  [ "$RMD_READ_MAP_ROOT" = "$PWD" ]
  [ "\${@: -2:1}" = test/one.test.ts ]
  [ "\${@: -1}" = test/two.test.ts ]
  mkdir -p "$RMD_READ_MAP_DIR"
  touch "$RMD_READ_MAP_DIR/record.json"
  [ "$mode" = pass ]
  exit
fi
[ "$3" = scripts/build-read-map.mjs ]
[ "$6" = --sha ]
[ "$7" = "$GITHUB_SHA" ]
find read-map-records -name '*.json' | sort > received-records
touch "$9"
[ "$mode" = pass ]
`, { mode: 0o755 });
  writeFileSync(join(bin, "timeout"), `#!/bin/bash
set -eu
[ "$1" = 5m ]
shift
if [ "$mode" = late ]; then
  touch read-map.json
  exit 124
fi
exec "$@"
`, { mode: 0o755 });
  for (const shard of ["read-map-shard-1", "read-map-shard-2"]) {
    const dir = join(root, "read-map-shards", shard);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "record.json"), shard);
  }
  assert.ok(source.run);
  const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", source.run], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env, PATH: [bin, process.env.PATH].join(delimiter), mode,
      GITHUB_SHA: sha, GITHUB_STEP_SUMMARY: summary, READ_MAP_SHARD: "3",
      RMD_READ_MAP_DIR: join(root, "records"), RMD_READ_MAP_ROOT: root,
    },
  });
  assert.ifError(result.error);
  return { result, root, summary };
}

test("W1-T13164 criterion 1: nightly takes eight uninstrumented shards and uploads the tested commit's read map", (t) => {
  assert.deepEqual(shards.strategy?.matrix.shard, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(shards.strategy?.["fail-fast"], false);
  const record = step(shards, "Record the files each passing suite reads");
  assert.equal(record.env?.RMD_READ_MAP_DIR, "${{ runner.temp }}/read-map-records");
  assert.equal(record.env?.RMD_READ_MAP_ROOT, "${{ github.workspace }}");
  assert.match(record.run ?? "", /--select-all --shard "\${READ_MAP_SHARD}\/8"/);
  assert.doesNotMatch(record.run ?? "", /--experimental-test-coverage|NODE_V8_COVERAGE/);
  const passed = run(t, record, "pass");
  assert.equal(passed.result.status, 0, passed.result.stderr);
  assert.deepEqual(readdirSync(join(passed.root, "records")), ["record.json"]);
  assert.deepEqual(map.needs, ["read-map-shards"]);
  const build = run(t, step(map, "Build main's read map"), "pass");
  assert.equal(build.result.status, 0, build.result.stderr);
  assert.ok(existsSync(join(build.root, "read-map.json")));
  assert.deepEqual(readFileSync(join(build.root, "received-records"), "utf8").trim().split("\n"), [
    "read-map-records/read-map-shard-1-record.json", "read-map-records/read-map-shard-2-record.json",
  ]);
  const upload = step(map, "Upload the read map");
  assert.match(upload.uses ?? "", /^actions\/upload-artifact@/);
  assert.deepEqual(upload.with, { name: "read-map", path: "read-map.json", "retention-days": 14, "if-no-files-found": "ignore" });
});

test("W1-T13164 criterion 2: red shards, failed builders and timed-out builders upload no evidence", (t) => {
  const upload = step(shards, "Upload the passing shard's records");
  const record = step(shards, "Record the files each passing suite reads");
  assert.equal(upload.if, `\${{ !cancelled() && steps.${step(shards, "Keep the passing suites' records").id}.outputs.upload == 'true' }}`);
  assert.equal(run(t, record, "red").result.status, 1);
  assert.match(run(t, record, "empty").result.stdout, /selected no test files/);
  for (const mode of ["red", "late"] as const) {
    const build = run(t, step(map, "Build main's read map"), mode);
    assert.equal(build.result.status, 0, build.result.stderr);
    assert.equal(existsSync(join(build.root, "read-map.json")), false);
    assert.match(readFileSync(build.summary, "utf8"), /No read map was uploaded/);
  }
});

test("W1-T13164 criterion 3: the coverage floor and notification have no dependency on either read-map job", () => {
  assert.equal(shards["continue-on-error"], true);
  assert.equal(map["continue-on-error"], true);
  assert.equal(workflow.jobs.shards!.needs, undefined);
  assert.deepEqual(workflow.jobs.merge!.needs, ["shards"]);
  assert.deepEqual(workflow.jobs.notify!.needs, ["shards", "merge"]);
});
