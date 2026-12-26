import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { collectWorkerResult, FLIGHT_SIGNAL_TRIPPED_LEDGER_STEP, LIVE_FLIGHT_SIGNAL_THRESHOLD,
  toolCallFingerprint, type WorkerStreamEvent } from "#src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const input = { command: "npm run typecheck" };
const unkeyedFingerprint = createHash("sha256").update(`Bash\0${JSON.stringify(input)}`).digest("hex").slice(0, 16);

async function collect(count: number, root?: string) {
  const events: WorkerStreamEvent[] = [];
  const stream = (async function* () {
    for (let i = 0; i < count; i++) {
      yield { type: "assistant", message: { content: [{ type: "tool_use", id: `tool_${i}`, name: "Bash", input }] } };
    }
    yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s",
      total_cost_usd: 0, num_turns: count, permission_denials: [] };
  })();
  const result = await collectWorkerResult(stream, { childEnvKeys: [],
    ...(root ? { root, runId: `run-${randomUUID()}` } : {}),
    streamObserver: (event) => { events.push(event); } });
  return { result, fingerprints: events.filter((event) => event.kind === "tool-executing").map((event) => event.toolFingerprint) };
}

function freshProcessFingerprints(): string[] {
  const script = `import { toolCallFingerprint } from '#src/lib/worker.js';
    const input = { command: 'npm run typecheck' };
    console.log(JSON.stringify([toolCallFingerprint('Bash', input), toolCallFingerprint('Bash', input)]));`;
  const env = { ...process.env, NODE_V8_COVERAGE: "" };
  return JSON.parse(execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: REPO_ROOT, env, encoding: "utf8", timeout: 60_000,
  }));
}

test("a live fingerprint is keyed per process and repeats within one process", async () => {
  const { fingerprints } = await collect(2);
  const fingerprint = fingerprints[0];
  assert.equal(typeof fingerprint, "string");
  assert.match(fingerprint!, /^[0-9a-f]{16}$/);
  assert.equal(fingerprints[1], fingerprint);
  assert.equal(toolCallFingerprint("Bash", input), fingerprint);
  assert.notEqual(fingerprint, unkeyedFingerprint);
  const first = freshProcessFingerprints();
  const second = freshProcessFingerprints();
  assert.equal(first.length, 2);
  assert.equal(second.length, 2);
  assert.equal(first[0], first[1]);
  assert.equal(second[0], second[1]);
  assert.notEqual(first[0], second[0], "independent processes have independent keys");
  assert.notEqual(first[0], fingerprint);
});

test("repeated identical calls in one process keep the repeated-call trip count", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}keyed-flight-`));
  try {
    const { result, fingerprints } = await collect(LIVE_FLIGHT_SIGNAL_THRESHOLD + 1, root);
    assert.equal(result.subtype, "success");
    assert.equal(new Set(fingerprints).size, 1);
    const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const trips = rows.filter((row) => row.step === FLIGHT_SIGNAL_TRIPPED_LEDGER_STEP);
    assert.equal(trips.length, 1);
    assert.equal(trips[0].predicate, "repeated_tool_call");
    assert.equal(trips[0].turn, LIVE_FLIGHT_SIGNAL_THRESHOLD);
    assert.equal(trips[0].count, LIVE_FLIGHT_SIGNAL_THRESHOLD);
    assert.equal(trips[0].threshold, LIVE_FLIGHT_SIGNAL_THRESHOLD);
    assert.deepEqual(trips[0].fingerprints, [fingerprints[0]]);
    assert.notEqual(trips[0].fingerprints[0], unkeyedFingerprint);
    assert.ok(!JSON.stringify(rows).includes(input.command));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
