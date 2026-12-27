// @census-reads: src/ scripts/ — the census walks both trees inside an imported function, so its reads cannot be derived.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  assertLedgerColdReaderCensusClean,
  findLedgerColdReaderSites,
  LEDGER_COLD_FULL_HISTORY_COUNT,
  LEDGER_COLD_READER_REGISTRY,
  ledgerColdReaderFindings,
  type LedgerColdReaderRow,
} from "#src/lib/ledger-cold-readers.js";
import { readerJoins, sourceTextReaderOf } from "#src/lib/source-text-readers.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function tree(t: TestContext, files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-cold-readers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["src", "scripts"]) mkdirSync(join(root, dir), { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

const READERS = {
  "src/lib/union.ts": 'export async function readsUnion(dir: string) {\n  return readLedgerUnionRecords(dir, { step: "x" });\n}\n',
  "scripts/lists.mjs": "export function listsArchives(names, dir) {\n  return ledgerRotationEntries(names, dir);\n}\n",
};
const declared: LedgerColdReaderRow[] = [
  { file: "src/lib/union.ts", site: "readsUnion", cold: "full-history", reason: "reads every archive" },
  { file: "scripts/lists.mjs", site: "listsArchives", cold: "never-reaches", reason: "names only" },
];

test("W1-T16506 a ledger archive reader with no cold declaration fails the census", (t) => {
  const root = tree(t, READERS);
  assert.throws(() => assertLedgerColdReaderCensusClean(root, []), (error: Error) => {
    assert.match(error.message, /undeclared reader: src\/lib\/union\.ts readsUnion \(line 2\)/);
    assert.match(error.message, /undeclared reader: scripts\/lists\.mjs listsArchives \(line 2\)/);
    return true;
  });
  assert.deepEqual(ledgerColdReaderFindings(root, declared), []);

  // The real src/ and scripts/ trees, against the shipped registry.
  assertLedgerColdReaderCensusClean(REPO_ROOT);
  assert.ok(findLedgerColdReaderSites(REPO_ROOT).length > 0, "the census saw the real tree's readers");
  assert.equal(LEDGER_COLD_FULL_HISTORY_COUNT, LEDGER_COLD_READER_REGISTRY.filter((row) => row.cold === "full-history").length);
  assert.ok(LEDGER_COLD_FULL_HISTORY_COUNT > 0, "the upload rung must still refuse to move");
});

test("W1-T16506 a stale or unexplained cold declaration fails the census", (t) => {
  const root = tree(t, READERS);
  const [union, lists] = declared as [LedgerColdReaderRow, LedgerColdReaderRow];
  const findings = (rows: LedgerColdReaderRow[]): string[] => ledgerColdReaderFindings(root, rows);
  assert.deepEqual(findings([union, lists, { ...union, site: "gone" }]), ["stale row: src/lib/union.ts gone reads no ledger archive"]);
  assert.deepEqual(findings([{ ...union, reason: "  " }, lists]), ["blank reason: src/lib/union.ts readsUnion"]);
  assert.deepEqual(findings([{ ...union, cold: "sometimes" as LedgerColdReaderRow["cold"] }, lists]),
    ['unknown cold value: src/lib/union.ts readsUnion says "sometimes"']);
  assert.deepEqual(findings([union, lists, { ...union, cold: "never-reaches" }]), ["duplicate row: src/lib/union.ts readsUnion"]);
});

test("the census counts a default seam and a renamed reader, and not a mention", (t) => {
  const relativeLedgerModule = ["", "lib", "ledger-union.js"].join("/");
  const root = tree(t, {
    "src/seam.ts": "export function seam(read = readLedgerUnionRecordsSync) {\n  return read;\n}\n",
    "src/renamed.ts": `import { ledgerRowsFor as rows } from ${JSON.stringify(relativeLedgerModule)};\nexport const x = rows;\n`,
    "src/lib/ledger-union.ts": "export function openLedgerUnion() {}\n",
    "src/mentions.ts": [
      `import { openLedgerUnion } from ${JSON.stringify(relativeLedgerModule)};`,
      "import {",
      "  resolveLedgerUnion,",
      `} from ${JSON.stringify(relativeLedgerModule)};`,
      "/** openLedgerUnion( in a doc comment */",
      'export const words = ["ledgerRotationEntries(", \'auditLedgerUnion(\', `ledgerRowsFor(`];',
      "export const shape = /openLedgerUnion\\(/; // resolveLedgerUnion(",
      "export type Port = typeof readLedgerUnionRecords;",
    ].join("\n"),
  });
  assert.deepEqual(findLedgerColdReaderSites(root).map(({ file, site }) => `${file} ${site}`), ["src/renamed.ts ", "src/seam.ts seam"]);
});

test("a change under src/ or scripts/ selects this census before a push", () => {
  const self = "test/ledger/every-ledger-archive-reader-declares-what-it-does-with-cold-archives.test.ts";
  const reader = sourceTextReaderOf(self, readFileSync(join(REPO_ROOT, self), "utf8"), new Set(["src", "scripts", "test"]));
  assert.equal(reader.censusShaped, true);
  for (const path of ["src/lib/panel-graph.ts", "scripts/census-precheck.mjs"]) {
    assert.equal(readerJoins(reader, path), true, `${path} did not select it: ${JSON.stringify(reader.walks)}`);
  }
});
