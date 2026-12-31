// W1-T19735: the forms that list a step's rows by time, name its fields and weigh its steps, and the word fields that used to
// read "(not true or false)". Each is asked of a real ledger on disk through the child's own read.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { fieldNameRefusal, LOG_REQUEST_TEXT_FIELDS, LOG_REQUEST_WORD_FIELDS, logRequestGuide, parseLogRequest, renderLogAnswer, type LogRequestAnswer } from "#src/lib/log-request.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const SINCE = "2026-12-20T00:00:00Z";
const at = (hour: number, minute = 0, day = 20): string => new Date(Date.UTC(2026, 11, day, hour, minute)).toISOString();
const row = (step: string, ts: string, more: Row = {}): Row => ({ step, ts, ...more });
const ledger = (t: TestContext, rows: Row[], rotated: Row[] = []): string =>
  writeLedger(rows, { scope: t, ...(rotated.length === 0 ? {} : { rotations: [{ at: "2026-12-20T03:00:00.000Z", gz: true, rows: rotated }] }) }).dir;
const why = (request: Row): string => {
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", since: SINCE, ...request }));
  return parsed.ok ? "accepted" : parsed.why;
};
async function askAll(dir: string, requests: Row[]): Promise<LogRequestAnswer[]> {
  return answerLogRequests(dir, requests.map((request) => {
    const parsed = parseLogRequest(JSON.stringify({ instance: "core", since: SINCE, ...request }));
    assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
    return parsed.request;
  }));
}
const ask = async (dir: string, request: Row): Promise<LogRequestAnswer> => (await askAll(dir, [request]))[0]!;
const page = (answer: LogRequestAnswer): string => renderLogAnswer("q-1", "{}", answer, at(9));

test("W1-T19735: rows lists each matching row with its time and the asked fields, and needs no run or task", async (t) => {
  const dir = ledger(t, [row("gate", at(4), { outcome: "held", ms: 7, held: true }), row("gate", at(5), { outcome: "open", ms: 1.5 }), row("other", at(5))],
    [row("gate", at(1), { outcome: "held", ms: 3 })]);
  const newest = await ask(dir, { form: "rows", steps: ["gate"], fields: ["outcome", "ms", "held"], limit: 2 });
  assert.deepEqual(newest.tables[0]!.columns, ["time", "step", "outcome", "ms", "held"]);
  assert.deepEqual(newest.tables[0]!.rows, [[at(5), "gate", "open", "1.5", "(none)"], [at(4), "gate", "held", "7", "true"]]);
  assert.match(newest.facts[0]!, /not listed: 1\. .*ask again with until/);
  const oldest = await ask(dir, { form: "rows", steps: ["gate"], fields: ["step", "ms"], order: "oldest", where: { ms: [3, 7] } });
  assert.deepEqual(oldest.tables[0]!.rows, [[at(1), "gate", "3"], [at(4), "gate", "7"]]);
  const plain = await ask(dir, { form: "rows", steps: ["gate"], where: { held: true } });
  assert.deepEqual([plain.tables[0]!.columns, plain.tables[0]!.rows], [["time", "step", "outcome"], [[at(4), "gate", "held"]]]);
  const many = ledger(t, Array.from({ length: 700 }, (_, i) => row("many", at(1, 0), { ms: i })));
  const cut = await ask(many, { form: "rows", steps: ["many"], fields: ["ms"], limit: 100, order: "oldest" });
  assert.deepEqual([cut.tables[0]!.rows.length, cut.tables[0]!.rows.at(-1)![2], cut.facts[0]!.slice(0, 44)], [100, "99", "Rows that match but are not listed: 600. For"]);
});

test("W1-T19735: a rare reason still reads other in a list of rows", async (t) => {
  const dir = ledger(t, ["SECRET one", "held", "held", "held"].map((reason, i) => row("gate", at(1, i), { reason })));
  const answer = await ask(dir, { form: "rows", steps: ["gate"], fields: ["reason"] });
  assert.deepEqual(answer.tables[0]!.rows.map((r) => r[2]), ["held", "held", "held", "other"]);
  assert.match(answer.facts.at(-1)!, /too rare to print \("other"\): 1$/);
});

test("W1-T19735: a listed word field answers with its value, and a sentence, a secret or a field off the list never prints", async (t) => {
  const dir = ledger(t, [
    row("sweep", at(1), { disposition: "blocked-fixable", merged_head_check: { verdict: "stale" }, strike: 2, reasons: ["psi", "lock"], prompt: "SECRET-PROMPT" }),
    row("sweep", at(2), { disposition: "SECRET words of a person", merged_head_check: { verdict: `ghp_${"a1B2".repeat(9)}` }, reasons: ["SECRET words"], prompt: "SECRET-PROMPT" }),
    row("sweep", at(3), { disposition: ["a"], reasons: [] }),
  ]);
  const [words, nested, list, off] = await askAll(dir, [
    { form: "count_by", by: ["disposition", "strike"], steps: ["sweep"] }, { form: "count_by", by: ["merged_head_check.verdict"], steps: ["sweep"] },
    { form: "count_by", by: ["reasons"], steps: ["sweep"] }, { form: "rows", fields: ["prompt"], steps: ["sweep"] }]);
  assert.deepEqual(words!.tables[0]!.rows.map((r) => r.slice(0, 2)).sort(), [["(not one word)", "(none)"], ["a", "(none)"], ["blocked-fixable", "2"]]);
  assert.deepEqual(nested!.tables[0]!.rows.map((r) => r[0]).sort(), ["(none)", "(withheld)", "stale"]);
  assert.deepEqual(list!.tables[0]!.rows.map((r) => r[0]).sort(), ["(empty)", "(not one word)", "lock + psi"]);
  assert.deepEqual(new Set(off!.tables[0]!.rows.map((r) => r[2])), new Set(["(a text field that is not on the list)", "(none)"]));
  assert.doesNotMatch([words, nested, list, off].map((a) => page(a!)).join("\n"), /SECRET|ghp_/);
  assert.equal((await ask(dir, { form: "count", per: "day", steps: ["sweep"], where: { disposition: "blocked-fixable", strike: 2 } })).read.rows, 1);
  // Who decided is a login in some rows, an owner stands in a repository's name, and a caller chooses a name: none of them is listed.
  for (const name of ["decided_by", "repository", "instance", "name", "trigger", "store", "hosted_ref"]) assert.equal(LOG_REQUEST_WORD_FIELDS.has(name), false, name);
  const who = ledger(t, [row("decide", at(1), { decided_by: "operator:some-login", source: "operator:some-login", busy_reasons: ["user:some-login"], file: "/home/some-login/a.ts" })]);
  const [rows] = await askAll(who, [{ form: "rows", fields: ["decided_by", "source", "busy_reasons", "file"], steps: ["decide"] }]);
  assert.deepEqual(rows!.tables[0]!.rows[0]!.slice(-4), ["(a text field that is not on the list)", "(withheld)", "(withheld)", "(withheld)"]);
  await assert.rejects(async () => ask(who, { form: "count", per: "day", steps: ["decide"], where: { decided_by: "operator:some-login" } }), /where takes only/);
  for (const name of LOG_REQUEST_WORD_FIELDS) assert.equal(fieldNameRefusal(name) ?? Object.hasOwn(LOG_REQUEST_TEXT_FIELDS, name), false, name);
});

test("W1-T19735: counts and numbers come per hour or day, by up to three fields, and for each element of a list", async (t) => {
  const dir = ledger(t, [
    row("reads", at(1), { pid: 1, sites: [{ site: "a.mjs#read", gz: 5 }, { site: "b.mjs#read", gz: 1 }] }),
    row("reads", at(1, 30), { pid: 2, sites: [{ site: "a.mjs#read", gz: 7 }, "text"] }), row("reads", at(2), { pid: 2 }),
  ]);
  const [counts, numbers, each] = await askAll(dir, [
    { form: "count_by", by: ["pid"], per: "hour", steps: ["reads"] }, { form: "numbers", field: "gz", by: ["site", "pid"], per: "day", each: "sites", steps: ["reads"] },
    { form: "count_by", by: ["site"], each: "sites", steps: ["reads"] }]);
  assert.deepEqual(counts!.tables[0], { title: "Rows by hour, pid", columns: ["hour", "pid", "rows"], leftOut: 0, rows: [["2026-12-20T01", "1", "1"], ["2026-12-20T01", "2", "1"], ["2026-12-20T02", "2", "1"]] });
  assert.deepEqual(numbers!.tables[0]!.columns.slice(0, 5), ["day", "site", "pid", "rows", "sum"]);
  assert.deepEqual(numbers!.tables[0]!.rows.map((r) => r.slice(0, 5)), [["2026-12-20", "a.mjs#read", "1", "1", "5"], ["2026-12-20", "a.mjs#read", "2", "1", "7"], ["2026-12-20", "b.mjs#read", "1", "1", "1"]]);
  assert.deepEqual([each!.tables[0]!.rows, each!.read.rows, each!.facts[0]], [[["a.mjs#read", "2"], ["b.mjs#read", "1"]], 3, "Elements of sites counted, each as a row with the fields of its row: 3"]);
});

test("W1-T19735: fields names what a step's rows carry and never a value, a name made of data or a name that identifies", async (t) => {
  const byFile = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`SECRET_file_${i}`, 1]));
  const dir = ledger(t, [row("gate", at(1), { outcome: "held", prompt: "SECRET-PROMPT", ms: 4, cost: { usd: 1 }, sites: [{ site: "SECRET-SITE" }], account_id: "SECRET-ID", byFile, "SECRET name@x": 1 }),
    row("gate", at(2), { outcome: "open", ms: null, reason: "SECRET-REASON" })]);
  const answer = await ask(dir, { form: "fields", steps: ["gate"] });
  const said = new Map(answer.tables[0]!.rows.map((r) => [r[1], [r[2], r[3], r[4], r[5]]]));
  assert.deepEqual(said.get("outcome"), ["string", "its value", "2", "every row"]);
  assert.deepEqual(said.get("ms"), ["number", "its value", "1", "50%"]);
  assert.deepEqual(said.get("cost.usd"), ["number", "its value", "1", "50%"]);
  assert.deepEqual(said.get("prompt"), ["string", "nothing: a text", "1", "50%"]);
  assert.deepEqual(said.get("reason"), ["string", "a counted class", "1", "50%"]);
  assert.deepEqual(said.get("sites"), ["list, ask with each", "nothing itself", "1", "50%"]);
  assert.deepEqual(said.get("sites[].site"), ["string", "its value when that is one word", "1", "50%"]);
  assert.deepEqual([said.has("byFile"), said.has("account_id")], [true, false]);
  assert.doesNotMatch(page(answer), /SECRET/);
  assert.match(answer.facts[0]!, /Names left out.*: 43$/);
});

test("W1-T19735: sizes weighs every step of a short window, and only a request with a short window may name no step", async (t) => {
  const big = row("big", at(2), { text: "x".repeat(500) });
  const small = [row("small", at(1)), row("small", at(1, 1))];
  const dir = ledger(t, [big, row("late", at(20))], small);
  const wide = { form: "sizes", until: at(6) };
  const [sizes, named, rows] = await askAll(dir, [wide, { form: "count", per: "day", steps: ["late"] }, { form: "rows", since: at(1), until: at(1, 1) }]);
  const bytes = (r: Row): number => Buffer.byteLength(JSON.stringify(r)) + 1;
  assert.deepEqual(sizes!.tables[0]!.rows.map((r) => [r[0], r[1], r[2], r[5]]),
    [["big", "1", String(bytes(big)), String(bytes(big))], ["small", "2", String(2 * bytes(small[0]!)), String(bytes(small[0]!))]]);
  assert.deepEqual([named!.read.rows, rows!.tables[0]!.rows], [1, [[at(1), "small"]]]);
  assert.equal(why(wide), "accepted");
  assert.match(why({ form: "sizes" }), /needs an until at most 6 hours after since/);
  assert.match(why({ form: "rows", until: at(7) }), /needs an until at most 6 hours/);
  assert.match(why({ form: "fields", until: at(1) }), /at least one ledger step/);
});

test("W1-T19735: a summary row of started programs is one row to sizes and fields, and its starts to every other form", async (t) => {
  const dir = ledger(t, [row("spawn.routed", at(1), { starts: 3, window_ms: 60_000, by: [["git", null, null, 3, 9, 6]] })]);
  const [sizes, fields, count, listed] = await askAll(dir, [{ form: "sizes", until: at(6) }, { form: "fields", steps: ["spawn.routed"] },
    { form: "count", per: "day", steps: ["spawn.routed"] }, { form: "rows", steps: ["spawn.routed"], fields: ["sync_ms"] }]);
  assert.deepEqual([sizes!.tables[0]!.rows[0]![1], sizes!.read.rows, count!.tables[0]!.rows[0]![1]], ["1", 1, "3"]);
  assert.ok(fields!.tables[0]!.rows.some((r) => r[1] === "window_ms" && r[4] === "1"), "the names are those the row was written with");
  assert.deepEqual(listed!.tables[0]!.rows.map((r) => r[2]).sort(), ["1.5", "1.5", "6"]);
});

test("W1-T19735: what the new fields do not take is refused with the reason, and the guide names each form", () => {
  const rows = { form: "rows", steps: ["a"] };
  const refused: Array<[Row, RegExp]> = [[{ ...rows, limit: 501 }, /limit must be a whole number from 1 to 500/], [{ ...rows, limit: 1.5 }, /limit must/], [{ ...rows, order: "random" }, /order must be/],
    [{ ...rows, each: 4 }, /each must name/], [{ ...rows, each: "accounts" }, /can identify/], [{ ...rows, fields: ["user.email"] }, /can identify/], [{ ...rows, fields: Array(11).fill("ms") }, /at most 10/],
    [{ ...rows, where: { prompt: "x" } }, /where takes only numbers, true or false, and the text fields/], [{ ...rows, where: { account_id: 4 } }, /can identify/], [{ form: "count_by", steps: ["a"], by: ["ms"], per: "week" }, /per must be/]];
  for (const [request, expected] of refused) assert.match(why(request), expected);
  assert.equal(why({ ...rows, where: { ms: 4, held: false, disposition: "x" } }), "accepted");
  for (const form of ["rows", "fields", "sizes"]) assert.ok(logRequestGuide().includes(`| ${form} |`), form);
});
