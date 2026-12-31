import assert from "node:assert/strict";
import { test } from "node:test";
import fs, { writeFileSync, readdirSync, renameSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { ciFrictionShadowPass } from "#src/lib/garden-registry.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

test("W1-T19883: ci-friction.gardener_failed no longer recurs", async t => {
  const ledger = writeLedger([], { scope: t, rotations: [{ at: "2026-12-28T00:00:00.000Z", gz: true, rows: [] }] });
  const archive = readdirSync(ledger.dir).find(name => name.endsWith(".gz"))!;
  const replacement = archive.replace("2026-12-28", "2026-12-29");
  const original = fs.readFileSync;
  let compacted = false;
  t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
    if (String(args[0]) === join(ledger.dir, archive) && !compacted) {
      // Compaction publishes a replacement after enumeration, before the archive opens.
      renameSync(join(ledger.dir, archive), join(ledger.dir, replacement));
      compacted = true;
    }
    return Reflect.apply(original, fs, args);
  });
  syncBuiltinESMExports();
  const events: string[] = [];
  try {
    await ciFrictionShadowPass(ledger.dir, ledger.dir, "acme/repo", step => events.push(step), () => "")();
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(compacted, true);
  assert.deepEqual(events, ["ci-friction.scorecard"]);
});

test("W1-T19883: the symptom is still recorded when its failure occurs", async t => {
  const ledger = writeLedger([], { scope: t, rotations: [{ at: "2026-12-28T00:00:00.000Z", gz: true, rows: [] }] });
  const archive = readdirSync(ledger.dir).find(name => name.endsWith(".gz"))!;
  writeFileSync(join(ledger.dir, archive), "broken gzip");
  const events: Array<{ step: string; fields: unknown }> = [];
  await ciFrictionShadowPass(ledger.dir, ledger.dir, "acme/repo", (step, fields) => events.push({ step, fields }), () => "")();
  assert.equal(events[0]?.step, "ci-friction.gardener_failed");
  assert.match(JSON.stringify(events[0]?.fields), /unread ledger/);
});
