import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createHostHeadroomPage } from "#src/lib/escalation-catalogue.js";

const MIN = 60_000;
const NOW = Date.now();
const HOLD = { reason: "daemon.memory_governor", freeLanes: 2, dispatchable: 1, evidence: {} };

test("W1-T18728: the symptom is still recorded when its failure occurs", async (t) => {
  for (const delivered of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t18728-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledgerPath = join(dir, "ledger.ndjson");
    writeFileSync(ledgerPath, "");
    const page = createHostHeadroomPage({ repository: "test/remudero", ledgerPath }, {
      issues: {
        listOpen: async () => [],
        create: async () => {
          if (!delivered) throw new Error("GitHub refused the issue");
          return "https://github.com/test/remudero/issues/1";
        },
      },
      readHost: () => ({}),
      readProcesses: async () => [],
    });
    const rows = (): Array<Record<string, unknown>> => readFileSync(ledgerPath, "utf8").split("\n")
      .filter((line) => line.includes('"dispatch.host_headroom.escalated"')).map((line) => JSON.parse(line));

    // With no history the bound is the 60 minute fallback: a hold at the bound is no failure.
    await page.observe(NOW, HOLD);
    assert.equal((await page.observe(NOW + 60 * MIN, HOLD)).delivering, undefined);
    assert.deepEqual(rows(), []);

    await (await page.observe(NOW + 61 * MIN, HOLD)).delivering;
    assert.equal(rows().length, 1, `delivered=${delivered}`);
    const [row] = rows();
    assert.equal(row!.reason, HOLD.reason);
    assert.equal(row!.duration_ms, 61 * MIN);
    assert.equal(row!.bound_ms, 60 * MIN);
    assert.equal(row!.delivered, delivered);
  }
});
