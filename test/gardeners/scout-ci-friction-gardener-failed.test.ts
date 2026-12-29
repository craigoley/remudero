import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ciFrictionShadowPass } from "#src/lib/garden-registry.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

test("W1-T19883: ci-friction.gardener_failed no longer recurs", async t => {
  const ledger = writeLedger([], { scope: t, rotations: [{ at: "2026-12-28T00:00:00.000Z", gz: true, rows: [] }] });
  const events: string[] = [];
  await ciFrictionShadowPass(ledger.dir, ledger.dir, "acme/repo", step => events.push(step), () => "")();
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
