// On 2026-12-06 the core daemon's live heap grew in readFileSync over each hour: the lifetime history's replay window
// kept each new run.start line as a slice of the whole live ledger text it was read from, so every read that added a
// line kept that read's copy of the ledger alive until the line left the window.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("lifetime replay criterion 1: twenty refreshes of a 4 MB live ledger keep no copy of its text", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}lifetime-replay-`));
  try {
    const script = join(dir, "measure.mts");
    writeFileSync(script, `
      import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { auditedLifetimeTalliesFromArchives } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "test/helpers/run-task-test.ts")).href)};
      const stateDir = join(${JSON.stringify(dir)}, "state");
      mkdirSync(stateDir);
      const ledgerPath = join(stateDir, "ledger.ndjson");
      writeFileSync(join(stateDir, "ledger.2026-11-17T00-00-00-000Z.ndjson"), JSON.stringify({ task_id: "OTHER", run_id: "c", step: "run.start" }) + "\\n");
      const filler = JSON.stringify({ ts: "2026-12-06T00:00:00.000Z", task_id: "F", step: "worker.progress", pad: "x".repeat(4000) }) + "\\n";
      writeFileSync(ledgerPath, filler.repeat(1000));
      const audit = await auditedLifetimeTalliesFromArchives(stateDir, ledgerPath);
      const history = audit.history;
      history.tallyFor("W1-T1");
      globalThis.gc();
      const before = process.memoryUsage().heapUsed;
      let tallied = 0;
      for (let i = 0; i < 20; i++) {
        appendFileSync(ledgerPath, JSON.stringify({ ts: "2026-12-06T00:00:01.000Z", task_id: "W1-T1", run_id: "r" + i, step: "run.start" }) + "\\n");
        if (history.tallyFor("W1-T1") !== undefined) tallied += 1;
      }
      globalThis.gc();
      globalThis.gc();
      console.log(JSON.stringify({ tallied, growth: process.memoryUsage().heapUsed - before }));
    `);
    const out = JSON.parse(execFileSync(process.execPath, ["--expose-gc", "--import", "tsx", script], { cwd: REPO_ROOT, encoding: "utf8" }).trim().split("\n").at(-1)!);
    assert.equal(out.tallied, 20, "positive control: every refresh read the live ledger");
    assert.ok(out.growth < 16 * 2 ** 20, `twenty refreshes kept ${(out.growth / 2 ** 20).toFixed(1)} MB`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
