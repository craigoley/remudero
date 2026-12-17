import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import { fixedClock } from "#src/lib/clock.js";
import { gardenLedgerReadPath } from "#src/lib/gardener-runtime.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildRedesignSources, redesignCandidates, REDESIGN_JUDGED_STEP, REDESIGN_NAME } from "#src/lib/redesign-gardener.js";
import { withTempDir } from "#src/lib/tmp.js";
import { GARDENER_ORIGIN_ENV } from "#src/lib/worker-containment.js";

// W1-T17206: OBSERVED 2026-12-17 on the fleet host: a redesign pass used 689 to 850 CPU-seconds. It read its own
// verdicts over the whole ledger several times, and each read unpacked all 446 archives (2.0 GB gzipped) again.

const NOW = Date.parse("2026-12-17T12:00:00.000Z");
const ID = "W1-T17206";
const REL = `plan/tasks.d/${ID}-example.yaml`;
const SHARD = [`- id: ${ID}`, "  title: example", "  repo: remudero", "  depends_on: []", "  type: implement", "  verify: auto", "  risk: low",
  "  status: queued", "  attempts: 0", "  files:", "    - src/example.ts", "  acceptance:",
  "    - claim: it works", '      proof: "unit test: it works"', ""].join("\n");

const line = (ts: string, step: string, fields: Record<string, unknown> = {}) => `${JSON.stringify({ ts, step, ...fields })}\n`;
const hold = (hour: string) => line(`2026-12-17T${hour}:00:00.000Z`, "sweep.disposed", { task_id: ID, pr_number: 7, head_sha: "a".repeat(40),
  disposition: "refused-escalate", reason: "fix needs design at this exact head (round r:1:a)" });

async function world(body: (w: { archive: (stamp: string, text: string | Buffer) => void; pass: () => { signatures: string[]; parsed: number } }) => void) {
  const saved = process.env[GARDENER_ORIGIN_ENV];
  try {
    await withTempDir("redesign-archives", (stateDir) => {
      const deps: GardenerDeps = { stateDir, repoRoot: stateDir, clock: fixedClock(NOW), seed: 1, log: () => {},
        openWorkspace: () => { throw new Error("no pass here lands anything"); } };
      const tasks = parseTasksFromYaml(SHARD, REL);
      body({
        archive: (stamp, text) => writeFileSync(join(stateDir, `ledger.${stamp}.ndjson.gz`), typeof text === "string" ? gzipSync(text) : text),
        // One pass as the registry runs it: a fresh child that holds nothing in memory, linked to its pass id.
        pass: () => {
          process.env[GARDENER_ORIGIN_ENV] = JSON.stringify({ version: 1, name: REDESIGN_NAME, passId: randomUUID() });
          const found = redesignCandidates(buildRedesignSources(deps, {
            plan: () => ({ open: tasks, all: tasks, shards: new Map([[ID, REL]]) }), readShard: () => SHARD,
          }));
          const report = JSON.parse(readFileSync(gardenLedgerReadPath(stateDir, REDESIGN_NAME), "utf8")) as { ledger_rotations_parsed: number };
          return { signatures: found.map((c) => c.signature), parsed: report.ledger_rotations_parsed };
        },
      });
    });
  } finally {
    if (saved === undefined) delete process.env[GARDENER_ORIGIN_ENV];
    else process.env[GARDENER_ORIGIN_ENV] = saved;
  }
}

test("a second redesign pass unpacks no ledger archive and finds the same held task", () => world(({ archive, pass }) => {
  archive("2026-10-01T00-00-00-000Z", line("2026-09-30T00:00:00.000Z", "run.start"));
  archive("2026-12-17T10-30-00-000Z", hold("09") + hold("10"));
  const first = pass();
  assert.equal(first.signatures.length, 1, "the held pull request is a candidate");
  // Both archives for the whole-history verdicts, and the newer one again for the seven-day holds.
  assert.equal(first.parsed, 3, "each archive is unpacked once for each of the two digests, however many reads a pass makes");
  assert.deepEqual(pass(), { signatures: first.signatures, parsed: 0 });
}));

test("a redesign verdict in a new or an old archive still settles the held task", () => world(({ archive, pass }) => {
  archive("2026-12-17T10-30-00-000Z", hold("09") + hold("10"));
  const [signature] = pass().signatures;
  assert.ok(signature);
  const verdict = line("2026-12-17T10:45:00.000Z", REDESIGN_JUDGED_STEP, { task_id: ID, outcome: "grill", signature, evidence_keys: [signature] });
  archive("2026-12-17T11-00-00-000Z", verdict);
  assert.deepEqual(pass(), { signatures: [], parsed: 2 }, "only the new archive is unpacked, and its verdict is read");
  assert.deepEqual(pass(), { signatures: [], parsed: 0 }, "the verdict is read from the digest");
}));

test("a redesign pass with an unreadable archive refuses its read, on the next pass too", () => world(({ archive, pass }) => {
  archive("2026-10-01T00-00-00-000Z", gzipSync(line("2026-09-30T00:00:00.000Z", "run.start")).subarray(0, 12));
  archive("2026-12-17T10-30-00-000Z", hold("09") + hold("10"));
  for (let i = 0; i < 2; i += 1) assert.throws(pass, /redesign: incomplete ledger union: .*ledger\.2026-10-01/);
}));
