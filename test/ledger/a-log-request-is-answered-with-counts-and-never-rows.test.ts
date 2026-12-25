// W1-T18063: the log request form. These tests ask each of the six questions of a real ledger on disk (a gzip archive, a
// plain archive and the live file) through the child's own read, and check what an answer page may and may not hold.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { LOG_REQUEST_MEMORY_EXIT, LOG_REQUEST_STOP_BYTES, logRequestChildRunner, type LogRequestRun } from "#src/lib/log-request-answers.js";
import { readLedgerKeyManifest } from "#src/lib/ledger-key-manifest.js";
import { fieldNameRefusal, logRequestGuide, parseLogRequest, renderLogAnswer, type LogRequestAnswer } from "#src/lib/log-request.js";
import { answerLogRequests, logRequestChildMain } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const SINCE = "2026-12-20T00:00:00Z";
const at = (hour: number, minute = 0, day = 20): string => new Date(Date.UTC(2026, 11, day, hour, minute)).toISOString();
const row = (step: string, ts: string, more: Row = {}): Row => ({ step, ts, ...more });

/** The same ledger every question is asked of: one gzip archive, one plain archive that repeats a row, and the live file. */
function ledger(t: TestContext): string {
  const repeated = row("build.done", at(3), { run_id: "r-2", task_id: "T-2", outcome: "merged", cost: { usd: 3 }, held: true });
  return writeLedger([
    row("build.done", at(1, 0, 21), { run_id: "r-3", task_id: "T-3", outcome: "refused", cost: { usd: 10 }, held: false, pr_url: "https://github.com/a/b/pull/9" }),
    row("fix.done", at(1, 30, 21), { run_id: "r-3", outcome: "pushed", pr: 9 }),
  ], { scope: t, rotations: [
    { at: "2026-12-20T02:00:00.000Z", gz: true, rows: [
      row("build.start", at(1), { run_id: "r-1", task_id: "T-1" }),
      row("build.done", at(1, 30), { run_id: "r-1", task_id: "T-1", outcome: "merged", cost: { usd: 1 }, held: true }),
      row("noise", at(1, 40), { run_id: "r-1", prompt: "SECRET-PROMPT" }),
    ] },
    { at: "2026-12-20T04:00:00.000Z", rows: [repeated, repeated, row("build.start", at(2), { run_id: "r-2", task_id: "T-2" })] },
  ] }).dir;
}

async function ask(dir: string, request: Row): Promise<LogRequestAnswer> {
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", since: SINCE, ...request }));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
  return (await answerLogRequests(dir, [parsed.request]))[0]!;
}

test("W1-T18063 criterion 1: each of the six questions is answered from the archives and the live file, a replayed row counting once", async (t) => {
  const dir = ledger(t);
  await t.test("count, per day and per hour", async () => {
    const day = await ask(dir, { form: "count", per: "day", steps: ["build.done"] });
    assert.deepEqual(day.tables[0]!.rows, [["2026-12-20", "2"], ["2026-12-21", "1"]]);
    assert.deepEqual([day.read.files, day.read.unread, day.read.rows, day.read.replayed, day.read.newest], [3, 0, 3, 1, at(1, 0, 21)]);
    const hour = await ask(dir, { form: "count", per: "hour", steps: ["build.done"], until: at(0, 0, 21) });
    assert.deepEqual(hour.tables[0]!.rows, [["2026-12-20T01", "1"], ["2026-12-20T03", "1"]]);
  });
  await t.test("count_by, over a listed field and a true/false field", async () => {
    const answer = await ask(dir, { form: "count_by", by: ["outcome", "held"], steps: ["build.done"] });
    assert.deepEqual(answer.tables[0]!.rows, [["merged", "true", "2"], ["refused", "false", "1"]]);
  });
  await t.test("numbers, of a nested field, whole and grouped", async () => {
    const all = await ask(dir, { form: "numbers", field: "cost.usd", steps: ["build.done", "build.start"] });
    assert.deepEqual(all.tables[0]!.rows, [["all", "3", "14", "1", "1", "3", "10", "10"]]);
    assert.deepEqual(all.facts, ["Rows where cost.usd is not a number or true/false: 2"]);
    const grouped = await ask(dir, { form: "numbers", field: "held", by: "outcome", steps: ["build.done"] });
    assert.deepEqual(grouped.tables[0]!.rows, [["merged", "2", "2", "1", "1", "1", "1", "1"], ["refused", "1", "0", "0", "0", "0", "0", "0"]]);
  });
  await t.test("first_last", async () => {
    const answer = await ask(dir, { form: "first_last", steps: ["build.start", "build.done"] });
    assert.deepEqual(answer.tables[0]!.rows, [["build.done", "3", at(1, 30), at(1, 0, 21)], ["build.start", "2", at(1), at(2)]]);
  });
  await t.test("timeline, in time order, of only the named runs and tasks", async () => {
    const answer = await ask(dir, { form: "timeline", steps: ["build.start", "build.done", "fix.done"], runs: ["r-3"], tasks: ["T-1"] });
    assert.deepEqual(answer.tables[0]!.columns, ["time", "step", "run_id", "task_id", "pr_number", "outcome"]);
    assert.deepEqual(answer.tables[0]!.rows.map((r) => [r[1], r[2], r[4]]),
      [["build.start", "r-1", "(none)"], ["build.done", "r-1", "(none)"], ["build.done", "r-3", "9"], ["fix.done", "r-3", "9"]]);
  });
  await t.test("next, matching each row to the first later one inside the limit", async () => {
    const answer = await ask(dir, { form: "next", steps: ["build.start"], then: { steps: ["build.done"], match: "run_id", within_minutes: 45, by: "outcome" } });
    assert.deepEqual(answer.facts, ["First rows: 2", "First rows with no run_id: 0", "First rows followed within 45 minutes: 1"]);
    assert.deepEqual(answer.tables.map((x) => x.rows), [[["1", "1800", "1800", "1800", "1800", "1800", "1800"]], [["merged", "1"]]]);
    const byPull = await ask(dir, { form: "next", steps: ["build.done"], until: at(2, 0, 21), then: { steps: ["fix.done"], match: "pr_number", within_minutes: 60 } });
    assert.deepEqual(byPull.facts, ["First rows: 3", "First rows with no pr_number: 2", "First rows followed within 60 minutes: 1"]);
  });
  await t.test("next never matches a row to itself, and says when nothing followed", async () => {
    const answer = await ask(dir, { form: "next", steps: ["build.done"], then: { steps: ["build.done"], match: "run_id", within_minutes: 600 } });
    assert.deepEqual([answer.facts.at(-1), answer.tables.length], ["First rows followed within 600 minutes: 0", 0]);
  });
  await t.test("where takes exact values", async () => {
    const answer = await ask(dir, { form: "first_last", steps: ["build.done"], where: { outcome: ["refused"], pr_number: 9 } });
    assert.equal(answer.read.rows, 1);
  });
  await t.test("a row with no usable time is counted, not dropped in silence", async () => {
    const odd = writeLedger([row("x", "not a time"), row("x", at(5))], { scope: t }).dir;
    const page = renderLogAnswer("q-1", "{}", await ask(odd, { form: "first_last", steps: ["x"] }), at(6));
    assert.match(page, /Rows used: 1/);
    const none = renderLogAnswer("q-2", "{}", await ask(odd, { form: "first_last", steps: ["y"] }), at(6));
    assert.match(none, /No row matched\. Check the step names before you read this as zero\./);
  });
  await t.test("an archive that cannot be read marks the answer incomplete", async () => {
    const page = renderLogAnswer("q-3", "{}", { facts: [], tables: [], read: { files: 1, unread: 1, coldArchives: 0, rows: 1, replayed: 0, undated: 0 } }, at(6));
    assert.match(page, /\*\*This count is incomplete\.\*\*/);
  });
});

test("W1-T18063 criterion 2: a request that asks for more than the form allows is refused with the reason", () => {
  const base = { instance: "core", form: "count_by", since: SINCE, steps: ["a"], by: ["outcome"] };
  const why = (change: Row): string => {
    const parsed = parseLogRequest(JSON.stringify({ ...base, ...change }));
    return parsed.ok ? "accepted" : parsed.why;
  };
  assert.equal(why({}), "accepted");
  const refused: Array<[Row, RegExp]> = [
    [{ code: "rm -rf" }, /has no field "code"/], [{ form: "grep" }, /form must be one of/], [{ steps: [] }, /at least one ledger step/],
    [{ steps: [{ a: 1 }] }, /plain text values/], [{ steps: Array(21).fill("a") }, /at most 20/], [{ since: "yesterday" }, /since must be a date/],
    [{ until: "2026-12-01T00:00:00Z" }, /until must be later/], [{ by: [] }, /one to three fields/], [{ by: ["prompt.text.a.b"] }, /not a field name/],
    [{ where: { reason: "x" } }, /cannot search reason/], [{ where: { prompt: "x" } }, /where takes only/], [{ where: ["x"] }, /must be an object/],
    [{ instance: "Core!" }, /instance must name/], [{ by: ["account_id"] }, /can identify a person/],
    [{ form: "count", by: undefined }, /per must be/], [{ form: "timeline", by: undefined }, /timeline needs/],
    [{ form: "numbers", by: undefined }, /field must name/], [{ form: "numbers", by: undefined, field: "installationId" }, /can identify/],
    [{ form: "next", by: undefined }, /then must be an object/], [{ form: "next", by: undefined, then: { steps: ["b"], match: "run_id" } }, /within_minutes/],
    [{ form: "next", by: undefined, then: { steps: ["b"], match: "account", within_minutes: 5 } }, /then\.match/],
    [{ form: "next", by: undefined, then: { steps: ["b"], match: "run_id", within_minutes: 5, regex: "x" } }, /then has no field "regex"/],
  ];
  for (const [change, expected] of refused) assert.match(why(change), expected);
  assert.deepEqual(parseLogRequest("{"), { ok: false, why: "the request is not valid JSON" });
  assert.deepEqual(parseLogRequest("[]"), { ok: false, why: "the request must be one JSON object" });
  for (const name of ["accountId", "user.phone", "api_key", "gid", "client.ip"]) assert.match(String(fieldNameRefusal(name)), /can identify/);
  const run = ["SSHKey", "APIKEY", "APIKEYS", "APIKeys", "SSH_KEY", "sshKey2", "SSH2Key", "API2KEY", "api_key_1", "apikey", "auth.SSHKey", "AWSSecretKey", "GPGKEYID", "HTTPAuth",
    "OAUTHTOKEN", "oauth2_ms", "ID", "IDs", "userIDs", "USERID", "userid", "uuid", "CLIENTIP", "clientIPs", "hostip", "IPAddress", "CREDITCARD", "useremail"];
  for (const name of run) assert.match(String(fieldNameRefusal(name)), /can identify/, name);
  for (const name of ["duration_ms", "cost.usd", "paid", "valid", "monkeys", "actorPid", "sha256_bytes", "p90Ms", "IOWaitMs", "inputTokens", "skip_count", "schemaValid"]) assert.equal(fieldNameRefusal(name), undefined, name);
});

test("W1-T18063 criterion 3: an answer prints a reason only as a counted class, folds rare ones into other, and always shows a known error", async (t) => {
  const reasons = [...Array(3).fill("held for W1-T12 at abcdef1234 — SECRET-DETAIL"), "SECRET-RARE wording of one row", "stdout maxBuffer length exceeded",
    "write to someone@example.com"];
  const dir = writeLedger(reasons.map((reason, i) => row("gate", at(1, i), { reason, error: i === 0 ? "" : undefined, lane: i === 1 ? "a\nb | $(x)" : "build",
    model: i === 2 ? "Bearer abcdefghijklmnop" : "m", prompt: "SECRET-PROMPT", env: { TOKEN: "SECRET-ENV" } })), { scope: t }).dir;
  const answer = await ask(dir, { form: "count_by", by: ["reason"], steps: ["gate"] });
  const classes = new Map(answer.tables[0]!.rows.map(([c, n]) => [c, n]));
  assert.deepEqual([...classes.values()].sort(), ["1", "1", "1", "3"]);
  assert.equal(classes.get("stdout maxBuffer length exceeded"), "1", "a known error shows even once");
  assert.equal(classes.get("other"), "1");
  assert.equal(classes.get("(withheld)"), "1", "an address never prints");
  assert.deepEqual(answer.facts, ['Rows whose reason or error class was too rare to print ("other"): 1']);
  const numbers = await ask(dir, { form: "numbers", field: "error", by: "reason", steps: ["gate"] });
  assert.equal(numbers.tables[0]!.rows.length, 0);
  const next = await ask(dir, { form: "next", steps: ["gate"], then: { steps: ["gate"], match: "run_id", within_minutes: 5, by: "reason" } });
  const listed = await ask(dir, { form: "count_by", by: ["lane", "model"], steps: ["gate"] });
  const pages = [answer, numbers, next, listed].map((a) => renderLogAnswer("q-1", "{}", a, at(9))).join("\n");
  assert.doesNotMatch(pages, /SECRET|example\.com|Bearer|\$\(x\)|abcdef1234/);
  assert.match(pages, /\(withheld\)/);
});

test("W1-T18063 criterion 3b: rare classes fold in the numbers and next forms too, and a long table says what it left out", async (t) => {
  const rows = [...Array(3).fill("common words"), "one odd phrase", "read ENOENT here"].flatMap((reason, i) => [
    row("first", at(2, i), { run_id: `r${i}` }), row("second", at(3, i), { run_id: `r${i}`, reason, ms: i })]);
  const dir = writeLedger(rows, { scope: t }).dir;
  const numbers = await ask(dir, { form: "numbers", field: "ms", by: "reason", steps: ["second"] });
  assert.deepEqual(numbers.tables[0]!.rows.map((r) => [r[0], r[1]]), [["common words", "3"], ["other", "1"], ["read ENOENT here", "1"]]);
  const next = await ask(dir, { form: "next", steps: ["first"], then: { steps: ["second"], match: "run_id", within_minutes: 90, by: "reason" } });
  assert.deepEqual(next.tables[1]!.rows, [["common words", "3"], ["other", "1"], ["read ENOENT here", "1"]]);
  const many = writeLedger(Array.from({ length: 205 }, (_, i) => row("many", at(1), { run_id: `run-${i}` })), { scope: t }).dir;
  assert.match(renderLogAnswer("q-1", "{}", await ask(many, { form: "count_by", by: ["run_id"], steps: ["many"] }), at(9)), /5 more rows of this table are not printed/);
});

test("W1-T18063 criterion 3c: a known error shows when its class drops, collapses, withholds or cuts it, and a rare bracketed text does not", async (t) => {
  const reasons = ["(SECRET-RARE) wording", "gate closed — read ENOENT at SECRET-PATH", "the server said HTTP 502", "mail someone@example.com: SIGKILL"];
  const dir = writeLedger(reasons.flatMap((reason, i) => [row("first", at(2, i), { run_id: `r${i}` }), row("second", at(3, i), { run_id: `r${i}`, reason, ms: i })]), { scope: t }).dir;
  const forms = [{ form: "count_by", by: ["reason"], steps: ["second"] }, { form: "numbers", field: "ms", by: "reason", steps: ["second"] },
    { form: "next", steps: ["first"], then: { steps: ["second"], match: "run_id", within_minutes: 90, by: "reason" } }];
  for (const form of forms) {
    const page = renderLogAnswer("q-1", "{}", await ask(dir, form), at(9));
    for (const known of ["ENOENT", "HTTP 502", "SIGKILL"]) assert.ok(page.includes(`[${known}]`), `${form.form} lost ${known}: ${page}`);
    assert.doesNotMatch(page, /SECRET|example\.com/);
    assert.match(page, /too rare to print \("other"\): 1/);
  }
  const letters = (i: number): string => String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26));
  const common = Array.from({ length: 200 }, (_, i) => Array(3).fill(`held by gate ${letters(i)}`)).flat();
  const long = writeLedger([...common, "read ENOSPC"].map((reason) => row("second", at(3), { reason, run_id: "r" })).map((r, i) => ({ ...r, i })), { scope: t }).dir;
  assert.ok((await ask(long, { form: "count_by", by: ["reason"], steps: ["second"] })).facts.includes("Known errors in table rows that are not printed: ENOSPC (1)"));
});

test("W1-T18063: a pipe or a backslash in a value stays inside its table cell", () => {
  const page = renderLogAnswer("q-1", "{}", { facts: [], tables: [{ title: "T", columns: ["value"], rows: [["a\\|b"]], leftOut: 0 }],
    read: { files: 1, unread: 0, coldArchives: 0, rows: 1, replayed: 0, undated: 0 } }, at(9));
  assert.ok(page.includes(String.raw`| a\\\|b |`), page);
});

test("W1-T18063: the guide's example is a request the form accepts", () => {
  const example = /```json\n([\s\S]+?)\n```/.exec(logRequestGuide())![1]!;
  assert.equal(parseLogRequest(example).ok, true);
});

const CHILD = fileURLToPath(import.meta.resolve("#src/log-request-child.js"));
const COUNT = JSON.stringify({ instance: "core", form: "count", per: "day", since: SINCE, steps: ["build.done"] });

/** The names in a child's environment that its runner should not have passed. Node itself adds NODE_V8_COVERAGE, a folder
 *  name, to every child of a run with coverage. */
const namesBeyondTheChildsOwn = (env: NodeJS.ProcessEnv): string[] =>
  Object.keys(env).filter((k) => !["PATH", "HOME", "TMPDIR", "LANG", "TZ", "NODE_V8_COVERAGE"].includes(k));

test("W1-T18522 criterion 1: in a run with coverage the child gets Node's coverage folder and no other name", async (t) => {
  const before = process.env.NODE_V8_COVERAGE;
  t.after(() => { process.env.NODE_V8_COVERAGE = before ?? ""; });
  const dir = ledger(t);
  process.env.NODE_V8_COVERAGE = before || join(dir, "coverage");
  let env: NodeJS.ProcessEnv = {};
  const run = logRequestChildRunner({ entry: CHILD, stateDir: dir, env: { ...process.env, GH_TOKEN: "x" }, setPriority: () => {},
    spawnChild: ((file: string, args: string[], o: { env: NodeJS.ProcessEnv }) => { env = o.env; return spawn(file, args, o as object); }) as unknown as typeof spawn });
  assert.equal((await run([COUNT])).outcome, "answered");
  assert.equal(env.NODE_V8_COVERAGE, process.env.NODE_V8_COVERAGE, "Node adds the folder itself");
  assert.deepEqual(namesBeyondTheChildsOwn(env), []);
});

/** A real child reads the host's free memory and ends with `memory` when a busy CI host has little: that outcome says "ask
 *  again later", so the test asks again rather than read it as a failure. */
async function askUntilNotMemory(run: (texts: readonly string[]) => Promise<LogRequestRun>, texts: readonly string[]): Promise<LogRequestRun> {
  let result = await run(texts);
  for (let i = 0; i < 20 && result.outcome === "memory"; i++) {
    await new Promise((r) => setTimeout(r, 250));
    result = await run(texts);
  }
  return result;
}

test("W1-T18371 pins the cause of the intermittent failure", async (t) => {
  const dir = ledger(t);
  let starts = 0;
  const run = logRequestChildRunner({ entry: CHILD, stateDir: dir, setPriority: () => {},
    spawnChild: ((file: string, args: string[], o: object) => {
      starts += 1;
      // the first child meets a host with no memory to spare and ends with the memory code; the second meets room.
      if (starts === 1) return spawn(process.execPath, ["-e", `process.exit(${LOG_REQUEST_MEMORY_EXIT})`], o);
      return spawn(file, args, o);
    }) as unknown as typeof spawn });
  assert.equal((await run([COUNT])).outcome, "memory", "one read alone reports the host's low memory as an outcome");
  starts = 0;
  const result = await askUntilNotMemory(run, [COUNT]);
  assert.ok(result.outcome === "answered", JSON.stringify(result));
  assert.equal(starts, 2);
});

test("W1-T18063 criterion 4: a real child answers at the lowest priority with no credential in its environment", async (t) => {
  const dir = ledger(t);
  const started: { env?: NodeJS.ProcessEnv; nice?: number } = {};
  const run = logRequestChildRunner({ entry: CHILD, stateDir: dir, env: { ...process.env, GH_TOKEN: "x", ANTHROPIC_API_KEY: "y" },
    spawnChild: ((file: string, args: string[], o: { env: NodeJS.ProcessEnv }) => { started.env = o.env; return spawn(file, args, o as object); }) as unknown as typeof spawn,
    setPriority: (_pid, nice) => { started.nice = nice; } });
  const result = await askUntilNotMemory(run, [COUNT]);
  assert.ok(result.outcome === "answered", JSON.stringify(result));
  assert.equal(result.answers[0]!.read.rows, 3);
  assert.equal(started.nice, 19);
  assert.deepEqual(namesBeyondTheChildsOwn(started.env!), []);
  const refused = await askUntilNotMemory(run, ["{}"]);
  assert.ok(refused.outcome === "failed" && /instance must name/.test(refused.why), JSON.stringify(refused));
});

test("W1-T18063 criterion 5: a read stops when memory runs low or its daemon ends", async (t) => {
  const dir = ledger(t);
  const input = (): PassThrough => { const s = new PassThrough(); s.write(`${JSON.stringify([COUNT])}\n`); return s; };
  const printed: string[] = [];
  assert.equal(await logRequestChildMain(dir, { input: input(), print: (x) => { printed.push(x); }, headroom: () => LOG_REQUEST_STOP_BYTES }), 0);
  assert.equal(JSON.parse(printed[0]!)[0].read.rows, 3);
  const ended = input();
  ended.end();
  const slow = writeLedger(Array.from({ length: 60_000 }, (_, i) => row("build.done", at(1), { i })), { scope: t }).dir;
  assert.equal(await logRequestChildMain(slow, { input: input(), print: () => {}, headroom: () => LOG_REQUEST_STOP_BYTES - 1, checkMs: 1 }), LOG_REQUEST_MEMORY_EXIT);
  assert.equal(await logRequestChildMain(slow, { input: ended, print: () => {}, headroom: () => undefined, checkMs: 1 }), 1);
});

test("W1-T18063: each way a child can end becomes one outcome", async () => {
  const end = async (o: { code: number | null; signal?: string; out?: string; err?: string; error?: Error }) => {
    const run = logRequestChildRunner({ entry: "x.ts", stateDir: "/none", setPriority: () => { throw new Error("ESRCH"); }, spawnChild: (() => {
      const child = Object.assign(new EventEmitter(), { pid: 1, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
      setImmediate(() => {
        if (o.error) { child.emit("error", o.error); return; }
        child.stdin.emit("error", new Error("EPIPE"));
        child.stdout.write(o.out ?? ""); child.stderr.write(o.err ?? "");
        setImmediate(() => child.emit("close", o.code, o.signal ?? null));
      });
      return child;
    }) as unknown as typeof spawn });
    return run([COUNT]);
  };
  assert.deepEqual(await end({ code: LOG_REQUEST_MEMORY_EXIT }), { outcome: "memory" });
  assert.deepEqual(await end({ code: 0, out: "{" }), { outcome: "failed", why: "the child ended without a whole answer" });
  assert.deepEqual(await end({ code: 0, out: "[]" }), { outcome: "failed", why: "the child did not answer every request" });
  assert.match(JSON.stringify(await end({ code: 134, err: "FATAL ERROR: JavaScript heap out of memory" })), /more than 1 GiB of memory/);
  assert.match(JSON.stringify(await end({ code: null, signal: "SIGKILL" })), /ended with SIGKILL/);
  assert.match(JSON.stringify(await end({ code: null, error: new Error("spawn ENOENT") })), /spawn ENOENT/);
});

test("W1-T18374 criterion 2: a shared read gives each request the answer it would get alone", async (t) => {
  const dir = ledger(t);
  const requests: Row[] = [
    { form: "count", per: "day", steps: ["build.done"] },
    { form: "count", per: "hour", steps: ["build.done", "build.start"], until: at(3) },
    { form: "count_by", by: ["outcome"], steps: ["build.done", "fix.done"] },
    { form: "numbers", field: "cost.usd", steps: ["build.done"], since: at(3) },
    { form: "first_last", steps: ["build.done", "build.start"] },
    { form: "timeline", steps: ["build.start", "build.done"], runs: ["r-2"], since: at(0, 0, 21) },
    { form: "next", steps: ["build.done"], then: { steps: ["fix.done"], match: "run_id", within_minutes: 60, by: "outcome" } },
  ];
  const parsed = requests.map((r) => {
    const one = parseLogRequest(JSON.stringify({ instance: "core", since: SINCE, ...r }));
    assert.ok(one.ok, one.ok ? "" : one.why);
    return one.request;
  });
  const alone: LogRequestAnswer[] = [];
  for (const request of parsed) alone.push((await answerLogRequests(dir, [request]))[0]!);
  assert.deepEqual(await answerLogRequests(dir, parsed), alone);
  assert.deepEqual([alone[0]!.read.replayed, alone[0]!.read.files, alone[5]!.read.files], [1, 3, 1]);
});

test("W1-T18374: an archive that a shorter request does not reach does not make its answer incomplete", async (t) => {
  const dir = ledger(t);
  const [archive] = readdirSync(dir).filter((name) => name.endsWith(".ndjson.gz"));
  writeFileSync(join(dir, archive!), "not gzip");
  mkdirSync(join(dir, "ledger-cold"));
  writeFileSync(join(dir, "ledger-cold", "index.ndjson"), `${JSON.stringify({ archive: "old.gz", last_ts: at(0, 30) })}\n`);
  const asked = ["2026-12-20T00:00:00Z", at(3)].map((since) => {
    const one = parseLogRequest(JSON.stringify({ instance: "core", form: "count", per: "day", steps: ["build.done"], since }));
    assert.ok(one.ok);
    return one.request;
  });
  assert.deepEqual((await answerLogRequests(dir, asked)).map((a) => [a.read.unread, a.read.coldArchives, a.read.files]), [[1, 1, 2], [0, 0, 2]]);
});

test("W1-T18449 criterion 2: an archive known to hold no row of any request's window stays closed, and the answers do not change", async (t) => {
  const done = (day: number, id: string): Row => row("build.done", at(1, 0, day), { run_id: id, outcome: "merged" });
  const { dir } = writeLedger([done(22, "r-9")], { scope: t, rotations: [
    { at: "2026-12-10T02:00:00.000Z", gz: true, rows: [done(10, "r-1"), row("fix.done", at(1, 30, 10), { run_id: "r-1" })] },
    // Carried forward from the first archive, so the day asked about reaches into this one and it is read.
    { at: "2026-12-11T02:00:00.000Z", gz: true, rows: [done(10, "r-1"), done(11, "r-2")] },
    { at: "2026-12-15T02:00:00.000Z", gz: true, rows: [done(15, "r-3")] },
    { at: "2026-12-20T02:00:00.000Z", rows: [done(20, "r-4")] },
  ] });
  const day = { form: "count", per: "day", steps: ["build.done"], since: "2026-12-10T00:00:00Z", until: "2026-12-11T00:00:00Z" };
  const followed = { ...day, form: "next", per: undefined, then: { steps: ["build.done"], match: "run_id", within_minutes: 60 * 24 * 6 } };
  const before = await ask(dir, day);
  assert.deepEqual([before.read.files, before.read.rows, before.read.replayed], [5, 1, 1]);
  const archives = readdirSync(dir).filter((name) => /^ledger\..+Z\.ndjson/.test(name)).sort();
  for (const name of archives) assert.equal((await readLedgerKeyManifest(dir, { path: join(dir, name), form: name.endsWith(".gz") ? "gzip" : "plain" })).kind, "built");
  const after = await ask(dir, day);
  assert.deepEqual(after, { ...before, read: { ...before.read, files: 3 } });
  // `next` looks past `until`, so an archive inside its limit is still read; a second window opens its own archives.
  assert.equal((await ask(dir, followed)).read.files, 4);
  const both = [day, { ...day, since: "2026-12-20T00:00:00Z", until: "2026-12-21T00:00:00Z" }].map((r) => {
    const parsed = parseLogRequest(JSON.stringify({ instance: "core", ...r }));
    assert.ok(parsed.ok);
    return parsed.request;
  });
  assert.deepEqual((await answerLogRequests(dir, both)).map((a) => [a.read.rows, a.read.files]), [[1, 4], [1, 2]]);
});

test("W1-T18926: a number's answer names its lowest value and the one that 5 percent stay under", async (t) => {
  // Free memory over a day: 7,000 MiB, with four low readings out of a hundred and one that is lower still.
  const free = [...Array(95).fill(7000), 4100, 4200, 2851, 4000, 4300] as number[];
  const dir = writeLedger(free.map((mib, i) => row("host_memory.shared", at(1, 0, 20).replace("00.000", `${String(i % 60).padStart(2, "0")}.${String(i).padStart(3, "0")}`), { measured_mib: mib })), { scope: t }).dir;
  const answer = await ask(dir, { form: "numbers", field: "measured_mib", steps: ["host_memory.shared"] });
  assert.deepEqual(answer.tables[0]!.columns, ["group", "rows", "sum", "min", "p5", "median", "p90", "max"]);
  assert.deepEqual(answer.tables[0]!.rows, [["all", "100", "684451", "2851", "4300", "7000", "7000", "7000"]]);
  assert.match(logRequestGuide(), /numbers \| rows, sum, min, 5th percentile, median, p90 and max/);
});
