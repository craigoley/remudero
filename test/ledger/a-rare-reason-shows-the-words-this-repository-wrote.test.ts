// W1-T19737: a reason seen once or twice used to read "other". These tests give the reader a small code folder and a real ledger.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { parseLogRequest, renderLogAnswer, type LogRequestAnswer } from "#src/lib/log-request.js";
import { publicWords } from "#src/lib/public-words.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const SINCE = "2026-12-20T00:00:00Z";
const at = (hour: number, minute = 0): string => new Date(Date.UTC(2026, 11, 20, hour, minute)).toISOString();

function code(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-public-words-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "lib"));
  writeFileSync(join(dir, "lib", "a.ts"), "// the operator was away for the whole week\n * someone asked us to wait here\nthrow new Error(`the gate stays closed until ${who} opens it for good`);\nconst cause = 'no-manifest';\n");
  writeFileSync(join(dir, "notes.md"), "words that only a note holds here");
  return dir;
}

test("W1-T19737: a rare reason keeps the runs of words the code holds, and a gap stands for the rest", (t) => {
  const dir = code(t);
  const shown = publicWords(["The gate stays closed until SECRET-NAME opens it for good, said SECRET", "no-manifest", "gate stays <n> closed until opens it for good"], dir);
  assert.deepEqual([...shown.entries()].sort(), [
    ["The gate stays closed until SECRET-NAME opens it for good, said SECRET", "The gate stays closed until … opens it for good"],
    ["gate stays <n> closed until opens it for good", "opens it for good"], ["no-manifest", "no-manifest"]]);
});

test("W1-T19737: a reason in a person's or a model's own words shows nothing, also when a comment or a note holds them", (t) => {
  const dir = code(t);
  assert.deepEqual([...publicWords(["please pause it because my reasons are private", "the operator was away for the whole week", "someone asked us to wait here",
    "words that only a note holds here", "the gate stays shut", "hunter2", "SECRET-TOKEN-1"], dir)], []);
  assert.deepEqual([...publicWords([], dir)], []);
});

test("W1-T19737: no reason shows who acted, an owner or a home path, seen once or often, also when the code holds them", async (t) => {
  const reasons = ["identity_not_operator:some-login", "author 'some-login' is not trusted here", "@some-login asked for it", "cannot read /home/some-login/state/a.json",
    "refused for craigoley/remudero as asked", "craigoley"];
  for (const times of [1, 3]) {
    const dir = writeLedger(reasons.flatMap((reason, i) => Array.from({ length: times }, (_, n) => ({ step: "gate", ts: at(2, i * 4 + n), run_id: `r${i}-${n}`, reason }))), { scope: t }).dir;
    const parsed = parseLogRequest(JSON.stringify({ instance: "core", since: SINCE, steps: ["gate"], form: "count_by", by: ["reason"] }));
    assert.ok(parsed.ok);
    const page = renderLogAnswer("q-1", "{}", (await answerLogRequests(dir, [parsed.request]))[0]!, at(9));
    assert.doesNotMatch(page, /some-login|craigoley|\/home\//i, `${times} times`);
    if (times === 3) for (const kept of ["identity_not_operator:<who>", "author <who> is not trusted here", "<home>"]) assert.ok(page.includes(kept), `${kept}: ${page}`);
  }
});

async function ask(t: TestContext, request: Record<string, unknown>): Promise<LogRequestAnswer> {
  // The two rare reasons are messages of src/lib/log-request.ts itself, one with a detail filled in.
  const reasons = [...Array(3).fill("held"), "order must be oldest or newest SECRET-DETAIL", "SECRET-WORDS of one person alone", "the request must be one JSON object"];
  const dir = writeLedger(reasons.flatMap((reason, i) => [{ step: "first", ts: at(1, i), run_id: `r${i}` }, { step: "gate", ts: at(2, i), run_id: `r${i}`, reason, ms: i }]), { scope: t }).dir;
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", since: SINCE, steps: ["gate"], ...request }));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
  return (await answerLogRequests(dir, [parsed.request]))[0]!;
}

test("W1-T19737: every form that prints a class shows a rare one by its public words and counts only the rest as other", async (t) => {
  const forms = [{ form: "count_by", by: ["reason"] }, { form: "numbers", field: "ms", by: "reason" }, { form: "rows", fields: ["reason"] },
    { form: "next", steps: ["first"], then: { steps: ["gate"], match: "run_id", within_minutes: 90, by: "reason" } }];
  for (const form of forms) {
    const answer = await ask(t, form);
    const page = renderLogAnswer("q-1", "{}", answer, at(9));
    assert.match(page, /rare: order must be oldest or newest \|/, form.form);
    assert.match(page, /rare: the request must be one JSON object \|/, form.form);
    assert.match(page, /\| other \|/, form.form);
    assert.ok(answer.facts.some((f) => /too rare to print \("other"\): 1$/.test(f)), `${form.form}: ${answer.facts.join("; ")}`);
    assert.doesNotMatch(page, /SECRET|person/, form.form);
  }
});
