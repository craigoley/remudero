// A build, repair or review child has no triage runtime, so an escalation it raises reads its class's tier from the ledger
// itself. OBSERVED 2026-12-28: one repair spent 8 min 41 s there, parsing every row of every archive for a handful of rows.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { escalate, type Escalation, type IssueGateway } from "#src/lib/escalate.js";
import { writeLedger, type LedgerFixture } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const HANDLED = "panel.escalation_marked_handled";
const ESCALATION: Escalation = {
  class: "BLOCKED", taskId: "W1-T901", summary: "W1-T901: two strikes exhausted", detail: "the retry still failed.",
  options: [{ label: "retry", detail: "resume with a fresh worker" }, { label: "abandon", detail: "drop the task" }],
  recommendation: "retry",
};
const BOARD_TIER = "the precision tier for BLOCKED is board: the operator rarely acts on this class";

/** Six dispositions, one of them acted on, in two gzip archives among rows that no tier read needs. */
function corpus(t: TestContext): LedgerFixture {
  const at = "2026-08-01T00:00:00.000Z";
  const handled = Array.from({ length: 6 }, (_, i) => ({ ts: at, run_id: `PANEL-${i}`, task_id: `W1-T6${i}`, step: HANDLED,
    class: "BLOCKED", disposition: i < 1 ? "acted" : "false_positive" }));
  const noise = (tag: string) => Array.from({ length: 20 }, (_, i) => ({ ts: at, run_id: `${tag}-${i}`, task_id: "W1-T1", step: "heartbeat.tick" }));
  const fixture = writeLedger(noise("live"), { scope: t, rotations: [
    { at: "2026-08-02T00:00:00.000Z", gz: true, rows: [...handled.slice(0, 3), ...noise("old")] },
    { at: "2026-09-02T00:00:00.000Z", gz: true, rows: [...handled.slice(3), ...noise("mid")] },
  ] });
  return fixture;
}

const issues: IssueGateway = { comment() {}, create: () => "https://github.com/o/r/issues/1" };
const raise = (fixture: LedgerFixture): string => escalate(ESCALATION, { issues, ledgerPath: fixture.path, runId: "RUN-1" });

function tierReasons(fixture: LedgerFixture): unknown[] {
  return readFileSync(fixture.path, "utf8").split("\n").filter((line) => line.includes('"escalation.triaged"'))
    .map((line) => (JSON.parse(line) as { triage_reason?: unknown }).triage_reason);
}

/** Raises the same escalation in a process of its own, and counts the archives it unzips. */
const NEXT_PROCESS = `
import zlib from "node:zlib";
import { syncBuiltinESMExports } from "node:module";
const real = zlib.gunzipSync;
let unzipped = 0;
zlib.gunzipSync = (...args) => (unzipped += 1, real(...args));
syncBuiltinESMExports();
const { escalate } = await import("#src/lib/escalate.js");
const [escalation, ledgerPath] = JSON.parse(process.env.RAISE);
escalate(escalation, { issues: { comment() {}, create: () => "https://github.com/o/r/issues/2" }, ledgerPath, runId: "RUN-2" });
console.log("unzipped " + unzipped);
`;

test("a process that raises an escalation unzips no archive that an earlier process already read for its tier", (t) => {
  const fixture = corpus(t);
  raise(fixture);
  const env: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: "", RAISE: JSON.stringify([ESCALATION, fixture.path]) };
  delete env.NODE_TEST_CONTEXT;
  const next = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", NEXT_PROCESS],
    { cwd: REPO_ROOT, env, encoding: "utf8", timeout: 60_000 });
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stdout, /^unzipped 0$/m);
  // Both processes found the tier that only the archives hold.
  assert.deepEqual(tierReasons(fixture), [BOARD_TIER, BOARD_TIER]);
});

test("the first tier read parses only the rows that name an operator's disposition", (t) => {
  const fixture = corpus(t);
  const parse = t.mock.method(JSON, "parse");
  raise(fixture);
  const parsed = parse.mock.calls.map((call) => String(call.arguments[0])).filter((text) => text.startsWith('{"ts"'));
  parse.mock.restore();
  assert.deepEqual(parsed.filter((text) => text.includes("heartbeat.tick")), []);
  assert.equal(parsed.filter((text) => text.includes(HANDLED)).length, 6);
  assert.deepEqual(tierReasons(fixture), [BOARD_TIER]);
});
