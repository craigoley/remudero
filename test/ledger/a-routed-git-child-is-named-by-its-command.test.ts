// Core starts about 13,000 short programs an hour through the spawn helper, and their rows said only "git". These tests hold
// that a row names the git command and no argument, on each path, and that a log request can count by it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseLogRequest, renderLogAnswer } from "#src/lib/log-request.js";
import { execFileRouted, gitCommandName, installSpawnHelper, startSpawnHelper } from "#src/lib/spawn-helper.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;

/** The rows of a few programs started through a real helper, two directly beside it, and one after it has ended. */
async function routedRows(): Promise<Row[]> {
  const rows: Row[] = [];
  const helper = startSpawnHelper({ log: (step, fields) => rows.push({ step, ...fields }) });
  installSpawnHelper(helper);
  try {
    const options = { encoding: "utf8" as const };
    await execFileRouted("git", ["-c", "user.name=secret", "-C", "/", "hash-object", "--stdin-paths", "secret-path"], options).catch(() => undefined);
    await execFileRouted("git", ["--version"], options);
    await execFileRouted("true", ["cat-file"], options);
    await execFileRouted("git", ["version", "--build-options"], { ...options, windowsHide: true });
    helper.noteDirect("git", 1, "helper_passed_over");
    helper.stop();
    await helper.run({ file: "git", args: ["version"] });
    return rows;
  } finally {
    installSpawnHelper(undefined);
    helper.stop();
  }
}

test("W1-T19237: the row of a git child names its git command and never an argument", async () => {
  const rows = await routedRows();
  assert.deepEqual(rows.map((row) => [row.via, row.command, row.kind]), [["helper", "git", "git hash-object"], ["helper", "git", "git"],
    ["helper", "true", undefined], ["direct", "git", "git version"], ["direct", "git", undefined], ["direct", "git", "git version"]]);
  assert.doesNotMatch(JSON.stringify(rows), /secret|build-options/);
  assert.deepEqual([["../secret"], ["Secret"], ["-C", "log"], ["-c"], []].map(gitCommandName), ["git", "git", "git", "git", "git"]);
});

test("W1-T19237: a log request counts the helper's git children by their command", async (t) => {
  const rows = await routedRows();
  const at = "2026-12-26T20:00:00.000Z";
  const { dir } = writeLedger(rows.map((row, i) => ({ ts: at, run_id: "r", task_id: "t", ...row, sync_ms: i })), { scope: t });
  const text = JSON.stringify({ instance: "core", since: "2026-12-26T19:00:00Z", form: "count_by", steps: ["spawn.routed"], by: ["kind"] });
  const parsed = parseLogRequest(text);
  assert.ok(parsed.ok);
  const [answer] = await answerLogRequests(dir, [parsed.request]);
  assert.match(renderLogAnswer("r", text, answer!, at), /\| git version \| 2 \|/);
});
