import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildGather, mutationGateVerdictLine, readRetroLedgerNdjson, renderGather,
  renderMutationGateLifetime, retroLedgerScopeNote, retroLedgerWindowSince,
} from "#src/lib/retro.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const sinceTs = "2026-12-27T00:00:00.000Z";
const markerTs = "2026-12-29T00:00:00.000Z";
const liveTs = "2026-12-30T00:00:00.000Z";
const heading = "## Mutation gate lifetime (D-10, W1-T393)";
const prUrl = "https://github.com/example/repo/pull/42";
const verdicts = [
  { ts: markerTs, ...mutationGateVerdictLine({
    runId: "pass", conclusion: "success", killed: 70, survived: 26, timeout: 0, noCoverage: 0,
  }) },
  { ts: liveTs, ...mutationGateVerdictLine({
    runId: "escape", prUrl, conclusion: "failure", killed: 60, survived: 36, timeout: 0, noCoverage: 0,
  }) },
];

function gather(read: Awaited<ReturnType<typeof readRetroLedgerNdjson>>) {
  return buildGather({ ledgerNdjson: read.ndjson, learningsMd: "", sinceTs: markerTs, ledgerRead: read });
}

test("W1-T20304 criterion 2: a D-10 figure over a windowed read names its window and is not headed as all-history", async (t) => {
  const { dir } = writeLedger(verdicts, { scope: t });
  const read = await readRetroLedgerNdjson(dir, { sinceTs: retroLedgerWindowSince(markerTs, Date.parse(liveTs)) });
  assert.ok(renderGather(gather(read)).includes(
    `${heading}: 2 run(s) recorded - folded over the ledger since ${sinceTs}, not all history\n`,
  ));

  const unreported = buildGather({ ledgerNdjson: read.ndjson, learningsMd: "", sinceTs: markerTs });
  const fallback = renderMutationGateLifetime(unreported.mutationGateLifetime);
  assert.ok(fallback.includes(`${heading}: 2 run(s) recorded - folded over the ledger since ${markerTs}, not all history\n`));
  assert.match(fallback, /truncation not reported/);

  const empty = await readRetroLedgerNdjson(dir, { sinceTs: "2026-12-31T00:00:00.000Z" });
  const noControl = renderMutationGateLifetime(gather(empty).mutationGateLifetime);
  assert.match(noControl, /NO POSITIVE CONTROL: 0 verdicts recorded - folded over the ledger since .*not all history/);
  assert.doesNotMatch(noControl, /has ever been recorded/);
});

test("W1-T20304 criterion 3: a D-10 figure over a truncated read names the dropped rows and the unread rotations", async (t) => {
  const dropped = { ts: sinceTs, step: "other" };
  const { dir } = writeLedger([dropped, ...verdicts], {
    scope: t,
    rotations: [{ at: sinceTs, rows: [dropped] }],
  });
  const read = await readRetroLedgerNdjson(dir, { maxRows: verdicts.length });
  const rendered = renderMutationGateLifetime(gather(read).mutationGateLifetime);
  const [title, window] = rendered.split("\n");
  assert.equal(title, `${heading}: 2 run(s) recorded - folded over the whole ledger corpus, not all history`);
  assert.equal(window, `Window: kept 2 row(s), dropped 1 older row(s) (${Buffer.byteLength(JSON.stringify(dropped)) + 1} bytes), ` +
    `1 older rotation(s) unread, oldest kept timestamp ${markerTs}.`);

  const { dir: rotationOnly } = writeLedger(verdicts, {
    scope: t,
    rotations: [{ at: sinceTs, rows: [dropped] }],
  });
  const unread = await readRetroLedgerNdjson(rotationOnly, { maxRows: verdicts.length });
  assert.match(renderMutationGateLifetime(gather(unread).mutationGateLifetime), /dropped 0 older row\(s\) \(0 bytes\), 1 older rotation\(s\) unread/);
});

test("W1-T20304 criterion 4: a D-10 figure over a complete read keeps its heading and prints no window clause", async (t) => {
  const { dir } = writeLedger(verdicts, { scope: t });
  const read = await readRetroLedgerNdjson(dir);
  const report = gather(read).mutationGateLifetime;
  assert.equal(report.window?.complete, true);
  assert.equal(renderMutationGateLifetime(report), [
    `${heading}: 2 run(s) recorded`,
    "",
    "Has `mutation-ratchet` EVER concluded FAILURE on a PR: YES (1 escape(s))",
    "Killed 130 / survived 62 (supporting totals — never a stand-in for the escape count above)",
    "",
    "Escapes:",
    `- escape → ${prUrl}`,
  ].join("\n"));
  const { dir: emptyDir } = writeLedger([], { scope: t });
  const empty = await readRetroLedgerNdjson(emptyDir);
  const noControl = gather(empty).mutationGateLifetime;
  assert.equal(noControl.window?.complete, true);
  assert.equal(renderMutationGateLifetime(noControl), renderMutationGateLifetime(buildGather({
    ledgerNdjson: "", learningsMd: "",
  }).mutationGateLifetime));
});

test("W1-T20304 criterion 5: the D-10 totals fold the same verdict rows over any window", async (t) => {
  const { dir } = writeLedger([{ ts: liveTs, step: "other" }, ...verdicts], { scope: t });
  for (const [opts, complete] of [
    [{}, true], [{ sinceTs }, false], [{ maxRows: verdicts.length }, false],
  ] as const) {
    const { window, ...totals } = gather(await readRetroLedgerNdjson(dir, opts)).mutationGateLifetime;
    assert.equal(window?.complete, complete);
    assert.deepEqual(totals, {
      positiveControl: true, runCount: 2, killed: 130, survived: 62, escapeCount: 1,
      escapes: [{ runId: "escape", prUrl }],
    });
  }
});

test("W1-T20304 criterion 6: retroLedgerScopeNote keeps its text for the same read", async (t) => {
  const old = { ts: sinceTs, step: "old" };
  const dropped = { ts: markerTs, step: "drop" };
  const { dir } = writeLedger([dropped, ...verdicts], {
    scope: t,
    rotations: [{ at: markerTs, rows: [old] }],
  });
  const complete = await readRetroLedgerNdjson(dir);
  const windowed = await readRetroLedgerNdjson(dir, { sinceTs: markerTs });
  const truncated = await readRetroLedgerNdjson(dir, { sinceTs, maxRows: verdicts.length });
  assert.equal(gather(complete).mutationGateLifetime.window?.complete, true);
  assert.equal(retroLedgerScopeNote(complete), "\n_Scope: counted over the whole ledger corpus — 4 row(s), not over all history._");
  assert.equal(retroLedgerScopeNote(windowed), `\n_Scope: counted over the ledger since ${markerTs} — 3 row(s), not over all history._`);
  assert.equal(retroLedgerScopeNote(truncated),
    `\n_Scope: counted over the ledger since ${sinceTs} — 2 row(s), not over all history._ ` +
    `1 older row(s) (${Buffer.byteLength(JSON.stringify(dropped)) + 1} bytes) were DROPPED to stay under the ` +
    "100663296-byte and 350000-row read budgets, so this window is itself incomplete at its old end. 1 older rotation(s) were not read.",
  );
});
