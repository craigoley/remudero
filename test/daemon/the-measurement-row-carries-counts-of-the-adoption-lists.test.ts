// W1-T20148: one log row carried every adoption finding (about 2.5 MB); the lists now live in a state file.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ADOPTION_MINT_CEILING, buildMeasurementCadenceRow, runMeasurementCadenceReport, summarizeMeasurementValue } from "#src/lib/measurement-cadence.js";
import { buildSelfMeasurementRoute } from "#src/lib/serve.js";
import type { Route } from "#src/lib/service.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const ORPHANS = ADOPTION_MINT_CEILING + 2;
const FILE = "adoption-report-latest.json";

/** A real run over a checkout with ORPHANS uncalled exports, more than one run may propose. */
function run(prepare: (stateDir: string) => void = () => undefined) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}adoption-lists-`));
  const stateDir = join(root, "state");
  mkdirSync(join(root, "src/lib"), { recursive: true });
  mkdirSync(stateDir);
  for (let i = 0; i < ORPHANS; i++) writeFileSync(join(root, `src/lib/orphan${i}.ts`), `export function orphan${i}(): number {\n  return ${i};\n}\n`);
  prepare(stateDir);
  const result = runMeasurementCadenceReport({
    stateDir, cwd: root, escalate: true, checkoutDir: root, shipDateFor: () => "2026-01-01T00:00:00Z",
    gitLog: () => ({ dump: "", ref: "fixture" }), now: new Date("2026-12-30T12:00:00Z"),
  });
  const row = JSON.parse(JSON.stringify({ ts: "2026-12-30T12:00:01.000Z", step: "measurement_cadence.ran", ...buildMeasurementCadenceRow(result) }));
  writeLedger([row], { dir: stateDir });
  const route = buildSelfMeasurementRoute({ stateDir, prewarm: false });
  const report = JSON.parse(JSON.stringify(result.adoptionReport)) as { findings: Array<{ shape: string }> };
  const mint = JSON.parse(JSON.stringify(result.adoptionMint)) as { excludedMechanisms: string[]; mintedProposalIds: string[] };
  assert.ok(report.findings.length >= ORPHANS, "control: the scan found the uncalled exports");
  assert.ok(mint.excludedMechanisms.length > 0, "control: the run left some findings out of its proposals");
  return { root, stateDir, row, report, mint, detail: (verb: string) => detail(route, verb) };
}

async function detail(route: Route, verb: string): Promise<{ ts: string; value: Record<string, unknown> }> {
  let body = "";
  const res = { writeHead: () => undefined, setHeader: () => undefined, end: (payload: string) => { body = payload; } };
  await route.handler({ url: `/v1/self-measurement?detail=${verb}`, headers: {} } as never, res as never, { params: {} } as never);
  return JSON.parse(body);
}

test("W1-T20148: the measurement row carries counts and the state file keeps both lists in full", async () => {
  const f = run();
  try {
    const perShape: Record<string, number> = {};
    for (const { shape } of f.report.findings) perShape[shape] = (perShape[shape] ?? 0) + 1;
    assert.equal(f.row.adoption_report.findings, undefined);
    assert.equal(f.row.adoption_report.findingsCount, f.report.findings.length);
    assert.deepEqual(f.row.adoption_report.findingsByShape, perShape);
    assert.equal(f.row.adoption_mint.excludedMechanisms, undefined);
    assert.equal(f.row.adoption_mint.excludedMechanismsCount, f.mint.excludedMechanisms.length);
    assert.deepEqual(f.row.adoption_mint.mintedProposalIds, f.mint.mintedProposalIds, "the proposals a run made stay on the row");
    assert.equal("adoption_lists_stored" in f.row, false);

    const stored = JSON.parse(readFileSync(join(f.stateDir, FILE), "utf8"));
    assert.deepEqual(stored.adoptionReport, f.report);
    assert.deepEqual(stored.adoptionMint, f.mint);
    assert.deepEqual(summarizeMeasurementValue(f.row.adoption_report), summarizeMeasurementValue(f.report), "the headline is the same");
    assert.deepEqual(summarizeMeasurementValue(f.row.adoption_mint), summarizeMeasurementValue(f.mint), "the headline is the same");
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T20148: the full report is answered from the state file, and from the row's counts without it", async () => {
  const f = run();
  try {
    assert.equal(f.row.adoption_report.findings, undefined, "control: the row does not carry the list");
    assert.deepEqual(await f.detail("adoptionReport"), { verb: "adoptionReport", ts: "2026-12-30T12:00:00.000Z", value: f.report });
    assert.deepEqual((await f.detail("adoptionMint")).value, f.mint);
    assert.equal((await f.detail("autonomyRate")).ts, "2026-12-30T12:00:01.000Z", "every other verb is answered from the row");

    rmSync(join(f.stateDir, FILE));
    assert.equal((await f.detail("adoptionReport")).value.findingsCount, f.report.findings.length);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("W1-T20148: a run that cannot write the state file keeps both lists on the row", async () => {
  const f = run((stateDir) => mkdirSync(join(stateDir, FILE, "in-the-way"), { recursive: true }));
  try {
    assert.ok(existsSync(join(f.stateDir, FILE, "in-the-way")), "control: the file could not be written");
    assert.deepEqual(f.row.adoption_report, f.report);
    assert.deepEqual(f.row.adoption_mint, f.mint);
    assert.deepEqual((await f.detail("adoptionReport")).value, f.report);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
