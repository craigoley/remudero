// A bot or fleet-authored refusal is read only for its origin: the refusal alarm drops it, and a restarted process
// reads its origin so the comment is not ledgered again. OBSERVED 2026-12-16 on the Azure host: 328,963 of the
// refusal history's 332,367 ignored rows were bot rows, held whole. The history keeps only what is read.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { ESCALATION_ANSWER_HISTORY_SLICE } from "#src/lib/escalation-answers.js";
import { createEscalationTriageHistoryReader } from "#src/lib/sweep.js";

const ignored = (ts: string, id: number, reason: string, fields: Record<string, unknown> = {}) => ({
  ts, run_id: "RUN", task_id: "ESCALATION-ANSWERS", step: "escalation_answer.ignored", origin: `issue#42:comment:${id}`,
  author_association: "NONE", author_login: "some-bot", author_type: "Bot", issue_url: "https://github.com/o/r/issues/42",
  pass_id: `pass-${id}`, reason, ...fields,
});
const lines = (rows: readonly Record<string, unknown>[]) => rows.map(row => JSON.stringify(row) + "\n").join("");

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-bot-refusal-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archived = [ignored("2026-10-01T00:00:00.000Z", 1, "bot"), ignored("2026-10-01T00:00:01.000Z", 2, "fleet-authored")];
  const live = [
    ignored("2026-10-02T00:00:00.000Z", 3, "bot"),
    ignored("2026-10-02T00:00:01.000Z", 4, "not-owner", { author_login: "cao825", author_type: "User" }),
  ];
  writeFileSync(join(root, "ledger.2026-10-02T00-00-00-000Z.ndjson.gz"), gzipSync(lines(archived)));
  writeFileSync(join(root, "ledger.ndjson"), lines(live));
  return { root, archived, live };
}

test("a bot refusal in the refusal history keeps only its step, time, reason and origin", async t => {
  const f = fixture(t);
  const read = await createEscalationTriageHistoryReader({ slice: ESCALATION_ANSWER_HISTORY_SLICE })(f.root);
  assert.equal(read.ok, true);
  const byOrigin = new Map(read.rows.map(row => [row.origin, row]));
  assert.equal(byOrigin.size, 4, "control: the reader saw the archived and the live rows");
  for (const id of [1, 2, 3]) {
    const source = [...f.archived, ...f.live].find(row => row.origin === `issue#42:comment:${id}`)!;
    assert.deepEqual(byOrigin.get(source.origin), { step: source.step, ts: source.ts, reason: source.reason, origin: source.origin });
  }
});

test("a person's refusal in the refusal history keeps every field the alarm reads", async t => {
  const f = fixture(t);
  const read = await createEscalationTriageHistoryReader({ slice: ESCALATION_ANSWER_HISTORY_SLICE })(f.root);
  assert.deepEqual(read.rows.find(row => row.origin === "issue#42:comment:4"), f.live[1]);
});
