import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { runGardenerOverseer, type GardenerOverseerPorts } from "#src/lib/gardener-overseer.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const HOUR = 3_600_000;
const T0 = Date.parse("2026-11-20T00:00:00Z");

test("W1-T12435: gardener_overseer.escalated no longer recurs", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scout-overseer-escalated-`));
  const rows: Array<Record<string, unknown>> = [];
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const escalations: Escalation[] = [];
  const deps: GardenerOverseerPorts = {
    stateDir: dir,
    readRows: () => rows,
    stateMtime: () => undefined,
    clock: fixedClock(T0 + 10 * HOUR),
    log: (step, extra) => logs.push({ step, extra }),
    escalate: (escalation) => {
      escalations.push(escalation);
      return `https://github.com/o/r/issues/${escalations.length}`;
    },
  };
  const eventRows = (step: string) => logs.filter((entry) => entry.step === step);
  try {
    for (let i = 0; i < 5; i++) {
      rows.push({ step: "scout.scorecard", ts: new Date(T0 + i * HOUR).toISOString() });
    }
    rows.push(
      { step: "scout.gardener_failed", ts: new Date(T0 + 8 * HOUR).toISOString(), error: "fixture failure" },
      { step: "scout.gardener_failed", ts: new Date(T0 + 9 * HOUR).toISOString(), error: "fixture failure" },
    );

    runGardenerOverseer(deps);
    runGardenerOverseer(deps);
    rows.push({ step: "scout.gardener_failed", ts: new Date(T0 + 10 * HOUR).toISOString(), error: "still failing" });
    runGardenerOverseer(deps);
    runGardenerOverseer(deps);

    assert.equal(escalations.length, 1, "a persisting unhealthy episode raises one issue");
    assert.equal(eventRows("gardener_overseer.escalated").length, 1, "the episode emits one escalation row");
    assert.equal(eventRows("gardener_overseer.escalated")[0]?.extra?.gardener, "scout");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
