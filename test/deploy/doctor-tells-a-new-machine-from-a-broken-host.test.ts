// `rmd doctor` on a machine no daemon has ever run on: daemon rows and host pieces are both absent, which is not a fault.
// A host that lost only one of the two is broken, and must still FAIL (the 2026-11-10 deletion, W1-T12074).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { doctorCommand } from "#src/lib/report-commands.js";

/** Doctor over a real state root with the real ledger reader; only the machine's own readings are given. */
async function runDoctor(t: TestContext, root: string, hostPieceExists: (path: string) => boolean) {
  const platform = t.mock.property(process, "platform", "linux");
  const lines: string[] = [];
  const exitCode = await doctorCommand([], {
    out: (line) => lines.push(line),
    err: () => {},
    loadConfig: () => ({ root, claudeBin: "/bin/true" }),
    readMemInfo: () => ({ availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3, swapTotalBytes: 2 * 1024 ** 3 }),
    readDiskFreeBytes: () => 40 * 1024 ** 3,
    readDiskTotalBytes: () => 100 * 1024 ** 3,
    readWorkerProcesses: () => ({ count: 0, processes: [] }),
    readCheckoutDepth: () => ({ shallow: false, commitCount: 980 }),
    readNvmrcVersion: () => process.versions.node,
    readGitLocks: () => [],
    hostPieceExists,
  });
  platform.mock.restore(); // mocking the same property again without this never returns
  const verdictOf = (name: string) => new RegExp(`\\[(\\w+)\\s*\\]\\s+${name}\\s`).exec(lines.join("\n"))?.[1];
  return { exitCode, text: lines.join("\n"), verdictOf };
}

const row = (step: string) => JSON.stringify({ ts: "2026-12-24T12:00:00.000Z", run_id: "RUN-1", step }) + "\n";

/** A state root holding the given ledger files, or no state directory at all. */
function stateRoot(t: TestContext, ledgers?: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-new-machine-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (ledgers !== undefined) mkdirSync(join(root, "state"));
  for (const [name, text] of Object.entries(ledgers ?? {})) writeFileSync(join(root, "state", name), text);
  return root;
}

test("doctor on a new machine warns and says how to start, before and after its first commands", async (t) => {
  const beforeAndAfter: (Record<string, string> | undefined)[] = [undefined, { "ledger.ndjson": row("cli.invoked") + row("run.start") }];
  for (const ledgers of beforeAndAfter) {
    const report = await runDoctor(t, stateRoot(t, ledgers), () => false);
    assert.equal(report.exitCode, 1, report.text);
    assert.equal(report.verdictOf("ledger-freshness"), "WARN");
    assert.equal(report.verdictOf("host-pieces"), "WARN");
    assert.match(report.text, /no daemon has ever run here/);
    assert.match(report.text, /`rmd init`/);
    assert.doesNotMatch(report.text, / — restore: /, "a new machine is not told to restore what it never had");
  }
});

test("doctor still fails a host that lost its pieces but kept a daemon's ledger, live or rotated", async (t) => {
  const kept: Record<string, string>[] = [{ "ledger.ndjson": row("daemon.tick") }, { "ledger.2026-12-01.ndjson.gz": "" }];
  for (const ledgers of kept) {
    const report = await runDoctor(t, stateRoot(t, ledgers), () => false);
    assert.equal(report.exitCode, 2, report.text);
    assert.equal(report.verdictOf("ledger-freshness"), "FAIL");
    assert.equal(report.verdictOf("host-pieces"), "FAIL");
  }
});

test("doctor still fails a host that lost its ledger but kept a piece", async (t) => {
  const report = await runDoctor(t, stateRoot(t), (path) => path.endsWith("/.gh-token"));
  assert.equal(report.exitCode, 2, report.text);
  assert.equal(report.verdictOf("ledger-freshness"), "FAIL");
  assert.equal(report.verdictOf("host-pieces"), "FAIL");
});

test("doctor does not call a machine new when its state directory cannot be read", async (t) => {
  const root = stateRoot(t);
  writeFileSync(join(root, "state"), "a file where the directory should be");
  const report = await runDoctor(t, root, () => false);
  assert.equal(report.verdictOf("ledger-freshness"), "FAIL", report.text);
  assert.equal(report.verdictOf("host-pieces"), "FAIL");
});
