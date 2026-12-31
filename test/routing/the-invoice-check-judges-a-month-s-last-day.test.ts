import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { COST_EXPORTS_DIR, costExportDigest, newestCostExport, newestCostExportAsync, reconcileCashInvoice } from "#src/lib/cash-invoice-reconcile.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const resource = "/subscriptions/0000/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/fleet-east";
const exportOf = (days: readonly string[]): string => ["Date,ResourceId,MeterName,CostInUsd",
  ...days.map((day) => `${day},${resource},V4 Flash Inp glbl Tokens,1`)].join("\n");
const WHOLE = "whole-month-20261231_rmd-daily-actual-cost_b.csv";

/** The days each reader still has to judge, with every file's rows and the days already judged from it. Later files are newer. */
async function picked(t: TestContext, files: Record<string, readonly string[]>, today: string, judged: Record<string, string> = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}month-end-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  mkdirSync(join(stateDir, COST_EXPORTS_DIR));
  writeFileSync(join(stateDir, "ledger.ndjson"), Object.entries(judged).map(([name, day]) => `${JSON.stringify({ ts: "2027-01-02T00:00:00.000Z",
    step: "cash.invoice.reconciled", day, export_digest: costExportDigest(exportOf(files[name]!)) })}\n`).join(""));
  Object.entries(files).forEach(([name, days], at) => {
    const path = join(stateDir, COST_EXPORTS_DIR, name);
    writeFileSync(path, exportOf(days));
    utimesSync(path, 1_798_900_000 + at, 1_798_900_000 + at);
  });
  const text = (path: string): string => exportOf(files[path.split("/").pop()!]!);
  const dayOf = (found: object | undefined) => found === undefined ? undefined : (found as { day?: string }).day;
  return [dayOf(await newestCostExport(stateDir, today, text)), dayOf(await newestCostExportAsync(stateDir, today))];
}

test("W1-T20423 criterion 1: a month's last day is judged from the whole month's file, once", async (t) => {
  const daily = ["01/01/2027", "01/02/2027"], december = ["12/30/2026", "12/31/2026"];
  // The whole month arrives last, so by time alone it would hide the new month's own file.
  const files = { "rmd-daily-actual-cost_d.csv": daily, [WHOLE]: december };
  assert.deepEqual(await picked(t, files, "2027-01-02"), ["2027-01-01", "2027-01-01"], "the daily file comes first");
  assert.deepEqual(await picked(t, files, "2027-01-02", { "rmd-daily-actual-cost_d.csv": "2027-01-01" }), ["2026-12-31", "2026-12-31"]);
  assert.deepEqual(await picked(t, files, "2027-01-02", { "rmd-daily-actual-cost_d.csv": "2027-01-01", [WHOLE]: "2026-12-31" }),
    [undefined, undefined], "each file and day runs once");
});

test("W1-T20423 criterion 2: a last day that nothing shows to be whole is still not judged", async (t) => {
  const december = ["12/30/2026", "12/31/2026"];
  assert.deepEqual(await picked(t, { "rmd-daily-actual-cost_b.csv": december }, "2027-01-02"), ["2026-12-30", "2026-12-30"], "a plain name says nothing");
  assert.deepEqual(await picked(t, { [WHOLE]: ["12/29/2026", "12/30/2026"] }, "2027-01-02"), [undefined, undefined], "the file stops before the day in its name");
  assert.deepEqual(await picked(t, { [WHOLE]: december }, "2026-12-31"), [undefined, undefined], "the day has not ended");
});

test("W1-T20423 criterion 3: the copy job names a month whole only when Azure wrote it a full day after the month", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}month-copy-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const core = join(root, "core"), bin = join(root, "bin"), blobs = join(root, "blobs"), held = join(core, "state", COST_EXPORTS_DIR);
  for (const dir of [join(core, "state"), bin, join(root, ".config/remudero")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, ".config/remudero/cost-export-account"), "fleetcosts\n");
  writeFileSync(join(root, "instances.yaml"), `instances:\n  core:\n    state_dir: ${core}\n`);
  writeFileSync(join(bin, "az"), `#!/bin/bash
case "$3" in
  list) cat "$BLOBS" ;;
  download) while [ "$#" -gt 0 ]; do [ "$1" = --file ] && printf bill > "$2"; shift; done ;;
esac
exit 0
`, { mode: 0o755 });
  const copy = (...rows: Array<[written: string, month: string, id: string]>): string[] => {
    writeFileSync(blobs, rows.map(([written, month, id]) => `${written}\tremudero/daily/${month}/rmd-daily-actual-cost_${id}.csv\n`).join(""));
    const run = spawnSync("bash", [join(REPO_ROOT, "deploy/cost-export-copy.sh")], { encoding: "utf8", timeout: 20_000,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: root, XDG_CONFIG_HOME: "", TMPDIR: root, BLOBS: blobs,
        RMD_INSTANCE_REGISTRY: join(root, "instances.yaml") } });
    assert.equal(run.status, 0, run.stderr);
    return readdirSync(held).sort();
  };
  const december = "20261201-20261231", january = "20270101-20270131";
  assert.deepEqual(copy(["2026-12-31T22:23:40+00:00", december, "a"]), ["rmd-daily-actual-cost_a.csv"], "written on the last day");
  assert.deepEqual(copy(["2027-01-01T22:23:40+00:00", december, "b"], ["2027-01-01T22:20:00+00:00", january, "c"]),
    ["rmd-daily-actual-cost_c.csv"], "less than a full day after the month");
  assert.deepEqual(copy(["2027-01-01T22:23:40+00:00", december, "b"], ["2027-01-02T22:23:40+00:00", december, "e"], ["2027-01-02T22:20:00+00:00", january, "f"]),
    ["rmd-daily-actual-cost_f.csv", "whole-month-20261231_rmd-daily-actual-cost_e.csv"]);
  assert.deepEqual(copy(["2027-01-03T22:23:40+00:00", december, "g"], ["2027-01-02T22:20:00+00:00", january, "f"]),
    ["rmd-daily-actual-cost_f.csv", "whole-month-20261231_rmd-daily-actual-cost_g.csv"], "a later rewrite takes its place");
});

test("W1-T20423 criterion 4: paid traffic that core did not count is called not counted, never no traffic", () => {
  const day = "2026-12-31", empty = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  const verdict = (exportCsv: string, paid?: Parameters<typeof reconcileCashInvoice>[0]["paid"]) =>
    reconcileCashInvoice({ day, receipts: [], exportCsv, paid }).verdicts.find((row) => row.deployment === "DeepSeek-V4-Flash")!;
  const reasonOf = (row: ReturnType<typeof verdict>) => row.verdict === "unreconcilable" ? row.reason : row.verdict;
  assert.equal(reasonOf(verdict(exportOf([day]))), "not counted", "Azure billed it");
  const partly = verdict(exportOf(["2026-12-30"]), { "DeepSeek-V4-Flash": { requests: 4, unmetered: 60, held: 1, tokens: empty } });
  assert.equal(reasonOf(partly), "not counted", "the day's paid requests name it");
  assert.equal(partly.uncountedRequests, 65);
  assert.equal(reasonOf(verdict(exportOf(["2026-12-30"]))), "no traffic", "nothing names it");
});
