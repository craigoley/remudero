import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parse } from "yaml";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SHARD = join(
  REPO_ROOT,
  "plan",
  "tasks.d",
  "W1-T10976-check-ci-log-security-merge-policy-security-merge-policy-failed-at-this.yaml",
);

function shardRecord(): Record<string, unknown> {
  const records = parse(readFileSync(SHARD, "utf8")) as Array<Record<string, unknown>>;
  assert.equal(records.length, 1, "the W1-T10976 shard holds exactly one record");
  return records[0];
}

test("the W1-T10976 shard declares verify human", () => {
  assert.equal(shardRecord().verify, "human");
});

test("the W1-T10976 shard keeps its id, status and retirement fields", () => {
  const record = shardRecord();
  assert.equal(record.id, "W1-T10976");
  assert.equal(record.status, "blocked");
  assert.equal(record.retirement, "retired");
});
