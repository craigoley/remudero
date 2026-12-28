import assert from "node:assert/strict";
import { test } from "node:test";
import { logRequestChildRunner } from "#src/lib/log-request-answers.js";
import { logRequestGuide, parseLogRequest, renderLogAnswer, type LogRequest } from "#src/lib/log-request.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { join } from "node:path";

type Row = Record<string, unknown>;
const since = "2026-12-20T00:00:00Z";
const until = "2026-12-20T06:00:00Z";
const at = (hour: number, day = 20): string => new Date(Date.UTC(2026, 11, day, hour)).toISOString();
const text = (request: Row): string => JSON.stringify({ instance: "core", since, steps: ["build.done"], ...request });
function parsed(request: Row): LogRequest {
  const value = parseLogRequest(text(request));
  assert.ok(value.ok, value.ok ? "" : value.why);
  return value.request;
}
const ask = async (dir: string, request: Row) => (await answerLogRequests(dir, [parsed(request)]))[0]!;

test("W1-T19735: rows lists each matching row with its time and the asked fields, and needs no run or task", async (t) => {
  const rows = Array.from({ length: 505 }, (_, i) => ({ ts: at(1), step: "build.done", outcome: "merged", duration_ms: i }));
  const { dir } = writeLedger([...rows, { ts: at(7), step: "build.done" }, { ts: at(1), step: "noise" }], { scope: t,
    rotations: [{ at: at(2), gz: true, rows: [rows[0]!] }] });
  const answer = await ask(dir, { form: "rows", fields: ["outcome", "duration_ms"], until });
  assert.deepEqual(answer.tables[0]!.columns, ["time", "outcome", "duration_ms"]);
  assert.equal(answer.tables[0]!.rows.length, 500);
  assert.equal(answer.tables[0]!.leftOut, 5);
  assert.equal(answer.read.rows, 505);
  assert.equal(answer.read.replayed, 1);
  assert.deepEqual(answer.tables[0]!.rows[0], [at(1), "merged", "0"]);
  assert.deepEqual(answer.tables[0]!.rows[499], [at(1), "merged", "499"]);
  const limited = await ask(dir, { form: "rows", fields: ["outcome"], limit: 2, where: { outcome: "merged" } });
  assert.equal(limited.tables[0]!.rows.length, 2);
  assert.equal(limited.tables[0]!.leftOut, 503);
  const ten = await ask(dir, { form: "rows", fields: ["step", "outcome", "state", "status", "kind", "model", "provider", "lane", "effort", "duration_ms"], limit: 1 });
  assert.equal(ten.tables[0]!.columns.length, 11);
});

test("W1-T19735: a listed word field answers with its value, and a sentence, a secret or a field off the list never prints", async (t) => {
  const secret = "ghp_" + "A".repeat(36);
  const { dir } = writeLedger([
    { ts: at(1), step: "build.done", status: "merged", duration_ms: 12, held: true, prompt: "PRIVATEWORD", unlisted_metric: 87 },
    { ts: at(2), step: "build.done", status: "a private sentence", duration_ms: 15 },
    { ts: at(3), step: "build.done", status: secret },
  ], { scope: t });
  const answer = await ask(dir, { form: "rows", fields: ["status", "duration_ms", "held", "prompt", "unlisted_metric"] });
  assert.deepEqual(answer.tables[0]!.rows[0], [at(1), "merged", "12", "true", "(withheld)", "(withheld)"]);
  assert.equal(answer.tables[0]!.rows[1]![1], "(withheld)");
  assert.equal(answer.tables[0]!.rows[2]![1], "(withheld)");
  const page = renderLogAnswer("safe-rows", "{}", answer, at(6));
  for (const value of [secret, "a private sentence", "PRIVATEWORD"]) assert.ok(!page.includes(value));
  for (const field of ["asked_by", "reason", "error", "user_login"]) {
    const refused = parseLogRequest(text({ form: "rows", fields: [field] }));
    assert.equal(refused.ok, false, field);
  }
});

test("W1-T19735: counts and numbers come per hour or day, by up to three fields, and for each element of a list", async (t) => {
  const { dir } = writeLedger([
    { ts: at(1), step: "build.done", provider: "openai", model: "codex", outcome: "merged", duration_ms: 2 },
    { ts: at(1), step: "build.done", provider: "openai", model: "codex", outcome: "merged", duration_ms: 4 },
    { ts: at(2, 21), step: "build.done", provider: "openai", model: "codex", outcome: "merged", duration_ms: 8 },
    { ts: at(1), step: "daemon.loop_stall_profile", top_callers: [{ function: "fold", self_ms: 10 }, { function: "read", self_ms: 20 }] },
    { ts: at(2), step: "daemon.loop_stall_profile", top_callers: [{ function: "read", self_ms: 30 }] },
    { ts: at(3), step: "daemon.loop_stall_profile", top_callers: null },
  ], { scope: t });
  const by = ["provider", "model", "outcome"];
  for (const form of ["count", "count_by"]) {
    const counts = await ask(dir, { form, per: "hour", by });
    assert.deepEqual(counts.tables[0]!.columns, ["hour", ...by, "rows"]);
    assert.deepEqual(counts.tables[0]!.rows, [["2026-12-20T01", "openai", "codex", "merged", "2"], ["2026-12-21T02", "openai", "codex", "merged", "1"]]);
  }
  const numbers = await ask(dir, { form: "numbers", field: "duration_ms", per: "day", by });
  assert.deepEqual(numbers.tables[0]!.columns.slice(0, 4), ["day", ...by]);
  assert.deepEqual(numbers.tables[0]!.rows.map((r) => r.slice(0, 6)), [["2026-12-20", "openai", "codex", "merged", "2", "6"], ["2026-12-21", "openai", "codex", "merged", "1", "8"]]);
  const elements = { steps: ["daemon.loop_stall_profile"], each: "top_callers" };
  assert.deepEqual((await ask(dir, { ...elements, form: "count", per: "day" })).tables[0]!.rows, [["2026-12-20", "3"]]);
  const listNumbers = await ask(dir, { ...elements, form: "numbers", per: "hour", field: "self_ms" });
  assert.deepEqual(listNumbers.tables[0]!.rows.map((r) => r.slice(0, 3)), [["2026-12-20T01", "2", "30"], ["2026-12-20T02", "1", "30"]]);
});

test("W1-T19735: fields names what a step's rows carry and never a value, a name made of data or a name that identifies", async (t) => {
  const { dir } = writeLedger([{ ts: at(1), step: "build.done", status: "PRIVATEVALUE", duration_ms: 12, held: true,
    cost: { usd: 2, alice: 3 }, top_callers: [{ self_ms: 10 }, { self_ms: 20 }], asked_by: "alice", userLogin: "alice", "W1-T19735": 99, "alice@example.com": 4 }], { scope: t });
  const answer = await ask(dir, { form: "fields" });
  const names = answer.tables[0]!.rows.map((r) => r[1]);
  for (const name of ["ts", "step", "status", "duration_ms", "held", "cost", "cost.usd", "top_callers.self_ms"]) assert.ok(names.includes(name), name);
  const page = renderLogAnswer("schema", "{}", answer, at(6));
  for (const value of ["PRIVATEVALUE", "alice", "asked_by", "userLogin", "W1-T19735"]) assert.ok(!page.includes(value), value);
  assert.deepEqual(answer.tables[0]!.columns, ["step", "field", "types", "rows"]);
  assert.deepEqual(answer.tables[0]!.rows.find((r) => r[1] === "top_callers.self_ms"), ["build.done", "top_callers.self_ms", "number", "1"]);
});

test("W1-T19735: sizes weighs every step of a short window, and only a request with a short window may name no step", async (t) => {
  const rows = [{ ts: at(1), step: "build.done", reason: "é" }, { ts: at(2), step: "noise", bytes: 9 }];
  const { dir } = writeLedger([...rows, { ts: at(6), step: "outside" }], { scope: t,
    rotations: [{ at: at(3), gz: true, rows: [rows[0]!] }] });
  const answer = await ask(dir, { form: "sizes", steps: undefined, until });
  assert.deepEqual(answer.tables[0]!.rows, rows.map((r) => [r.step, "1", String(Buffer.byteLength(JSON.stringify(r), "utf8") + 1)]));
  assert.equal(answer.read.replayed, 1);
  assert.equal(answer.read.rows, 2);
  assert.equal((await ask(dir, { form: "sizes", until: at(1, 21) })).read.rows, 1);
  for (const extra of [{}, { until: at(0, 21) }]) {
    const value = parseLogRequest(text({ form: "sizes", steps: undefined, ...extra }));
    assert.ok(!value.ok);
    assert.match(value.why, /at most six hours/);
  }
});

test("W1-T19735: what the new fields do not take is refused with the reason, and the guide names each form", async (t) => {
  const refusals: Array<[Row, RegExp]> = [
    [{ form: "rows" }, /one to ten fields/],
    [{ form: "rows", fields: Array(11).fill("status") }, /at most 10/],
    ...[0, 501, 1.5, "2", null].map((limit): [Row, RegExp] => [{ form: "rows", fields: ["status"], limit }, /integer from 1 to 500/]),
    [{ form: "rows", fields: ["userLogin"] }, /can identify/],
    [{ form: "fields", fields: ["status"] }, /has no field "fields"/],
    [{ form: "rows", fields: ["status"], each: "list" }, /has no field "each"/],
    [{ form: "numbers", field: "duration_ms", by: Array(4).fill("status") }, /at most 3/],
    [{ form: "numbers", field: "duration_ms", per: "week" }, /per must be hour or day/],
    [{ form: "count", per: "hour", each: ["top_callers"] }, /each must name one list field/],
    [{ form: "count", per: "hour", each: "userLogins" }, /can identify/],
    [{ form: "rows", fields: ["a.b.c.d"] }, /not a field name/],
    [{ form: "fields", steps: [] }, /at least one ledger step/],
  ];
  for (const [request, reason] of refusals) {
    const result = parseLogRequest(text(request));
    assert.ok(!result.ok, JSON.stringify(request));
    assert.match(result.why, reason);
  }
  const guide = logRequestGuide();
  for (const form of ["rows", "fields", "sizes"]) assert.ok(guide.includes(`| ${form} |`));
  for (const phrase of ["six hours", "each", "500", "word field list"]) assert.ok(guide.includes(phrase));
  const { dir } = writeLedger([{ ts: at(1), step: "build.done", status: "merged" }], { scope: t });
  const run = logRequestChildRunner({ entry: join(REPO_ROOT, "src/log-request-child.ts"), stateDir: dir,
    execArgv: ["--import", "tsx", "--import", join(REPO_ROOT, "test/setup/tmp-hygiene.ts")] });
  const result = await run([text({ form: "rows", fields: ["status"] })]);
  assert.equal(result.outcome, "answered");
  if (result.outcome === "answered") assert.deepEqual(result.answers[0]!.tables[0]!.rows, [[at(1), "merged"]]);
});

test("W1-T18374 criterion 2: a shared read gives each request the answer it would get alone (including rows, fields and sizes)", async (t) => {
  const replay = { ts: at(1), step: "build.done", status: "merged", duration_ms: 2 };
  const { dir } = writeLedger([replay, { ts: at(2), step: "other", status: "held" }], { scope: t,
    rotations: [{ at: at(3), gz: true, rows: [replay] }] });
  const requests = [
    { form: "count", per: "hour" }, { form: "count_by", by: "status" }, { form: "numbers", field: "duration_ms" },
    { form: "first_last" }, { form: "timeline", runs: ["r-1"] },
    { form: "next", then: { steps: ["other"], match: "run_id", within_minutes: 30 } },
    { form: "rows", fields: ["status", "duration_ms"] }, { form: "fields" }, { form: "sizes" },
    { form: "sizes", steps: undefined, until }, { form: "sizes", steps: [], since: at(2), until },
  ].map(parsed);
  const alone = [];
  for (const request of requests) alone.push((await answerLogRequests(dir, [request]))[0]!);
  assert.deepEqual(await answerLogRequests(dir, requests), alone);
  assert.deepEqual(alone[9]!.tables[0]!.rows.map((r) => r[0]), ["build.done", "other"]);
  assert.deepEqual(await answerLogRequests(dir, []), []);
});
