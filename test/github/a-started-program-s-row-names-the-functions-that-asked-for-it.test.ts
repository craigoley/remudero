// Core starts about 17,500 short programs an hour. Their rows name the git command, not the work that wanted it. These tests
// hold that one start in eleven names the functions that asked, through awaits, with no file and no argument.
import assert from "node:assert/strict";
import { test } from "node:test";

import { daemonBoot } from "#src/lib/daemon.js";
import { parseLogRequest, renderLogAnswer } from "#src/lib/log-request.js";
import { sampledSpawnCaller, spawnCaller } from "#src/lib/spawn-caller.js";
import { execFileRouted, installedSpawnHelper, installSpawnHelper, startSpawnHelper, type SpawnHelper } from "#src/lib/spawn-helper.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;

/** The rows that `work` writes while a real helper with this namer is installed. */
async function rowsOf(caller: (() => string | undefined) | undefined, work: (helper: SpawnHelper) => Promise<unknown>): Promise<Row[]> {
  const rows: Row[] = [];
  const helper = startSpawnHelper({ log: (step, fields) => rows.push({ step, ...fields }), caller });
  installSpawnHelper(helper);
  try {
    await work(helper);
    return rows;
  } finally {
    installSpawnHelper(undefined);
    helper.stop();
  }
}
const turn = () => new Promise((resolve) => setImmediate(resolve));
const options = { encoding: "utf8" as const };

async function readsSecret() {
  await turn();
  await execFileRouted("git", ["-c", "user.name=secret", "version"], options);
}
async function firstWork() { await Promise.all([readsSecret(), turn()]); }
async function secondWork() { await hostWorktreeGitAsync(REPO_ROOT, ["rev-parse", "HEAD"]); }

test("W1-T19278: a row names the functions that asked for its program, through awaits, and no file or argument", async () => {
  const rows = await rowsOf(spawnCaller, async function theTest() { await firstWork(); await secondWork(); });
  assert.deepEqual(rows.map((row) => row.asked_by), ["readsSecret < firstWork < theTest",
    "secondWork < theTest < rowsOf", "secondWork < theTest < rowsOf"], JSON.stringify(rows));
  assert.doesNotMatch(JSON.stringify(rows), /secret"|\.ts|user\.name/);
});

test("W1-T19278: a program started directly is named too, and a nameless start leaves the field out", async () => {
  const rows = await rowsOf(spawnCaller, async function passedOver(helper) {
    helper.noteDirect("git", 1, "helper_passed_over");
    helper.stop();
    await helper.run({ file: "true" });
  });
  assert.deepEqual(rows.map((row) => row.asked_by), ["passedOver < rowsOf", "passedOver < rowsOf"], JSON.stringify(rows));
  const plain = await rowsOf(undefined, async () => { await execFileRouted("true", [], options); });
  assert.equal("asked_by" in plain[0]!, false);
});

test("W1-T19278: long names are cut to what a log request can print", () => {
  const long = (letter: string) => letter.repeat(55);
  const nest = (names: string[], inner: () => string | undefined): (() => string | undefined) =>
    names.reduce((next, name) => ({ [name]: () => next() })[name]!, inner);
  assert.equal(nest([long("a"), long("b"), long("c")], () => spawnCaller())(), `${long("a")} < ${long("b")}`);
});

test("W1-T19278: one start in eleven is named, the first included", () => {
  const caller = sampledSpawnCaller();
  const named = function asks() { return Array.from({ length: 23 }, function each() { return caller(); }); }();
  assert.deepEqual(named.flatMap((name, i) => (name === undefined ? [] : [i])), [0, 11, 22]);
});

test("W1-T19278: the daemon's own helper names its starts, and a log request counts by the name", async (t) => {
  const rows: Row[] = [];
  const before = installedSpawnHelper();
  try {
    await daemonBoot((step, fields) => rows.push({ step, ...fields }), { PATH: process.env.PATH });
    await firstWork();
  } finally {
    installedSpawnHelper()?.stop();
    installSpawnHelper(before);
  }
  const at = "2026-12-27T00:00:00.000Z";
  const { dir } = writeLedger(rows.filter((row) => row.step === "spawn.routed")
    .map((row) => ({ ts: at, run_id: "r", task_id: "t", ...row })), { scope: t });
  const text = JSON.stringify({ instance: "core", since: "2026-12-26T23:00:00Z", form: "count_by", steps: ["spawn.routed"], by: ["asked_by"] });
  const parsed = parseLogRequest(text);
  assert.ok(parsed.ok);
  const [answer] = await answerLogRequests(dir, [parsed.request]);
  assert.match(renderLogAnswer("r", text, answer!, at), /\| readsSecret < firstWork/);
});
