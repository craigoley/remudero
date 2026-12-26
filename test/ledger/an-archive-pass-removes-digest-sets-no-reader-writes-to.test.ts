// OBSERVED on core, 2026-12-25: 79 digest sets took 2.7 GiB of disk. Two of the largest had belonged to garden reads that
// have since read other steps under a new name; nothing removed the old sets, and an archive pass still counted them.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { ledgerCompactCommand, UNUSED_DIGEST_SET_MS, type LedgerCompactFs } from "#src/lib/ledger-compact.js";
import { LEDGER_KEY_MANIFEST_HOLDER } from "#src/lib/ledger-key-manifest.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NEWEST = Date.parse("2026-12-13T11:30:00.000Z");
const OLD_ARCHIVE = "ledger.2026-12-03T20-59-59-412Z.ndjson.gz";

/** Digest sets by name, each last written the given time before the newest archive was cut. */
function fixture(t: TestContext, sets: Record<string, number>): { dir: string; sets: () => string[] } {
  const { dir } = writeLedger([], { scope: t, rotations: [
    { at: "2026-12-03T20:59:59.412Z", rows: [{ ts: "2026-12-03T20:00:00.000Z", step: "a" }], gz: true },
    { at: new Date(NEWEST).toISOString(), rows: [{ ts: "2026-12-13T11:00:00.000Z", step: "b" }], gz: true },
  ] });
  const cache = join(dir, "cache", "rotation-digests");
  for (const [name, before] of Object.entries(sets)) {
    mkdirSync(join(cache, name), { recursive: true });
    writeFileSync(join(cache, name, `${OLD_ARCHIVE}.json`), "{}");
    utimesSync(join(cache, name), (NEWEST - before) / 1000, (NEWEST - before) / 1000);
  }
  return { dir, sets: () => readdirSync(cache).sort() };
}

function pass(dir: string, args: string[] = [], fs?: LedgerCompactFs): string[] {
  const errors: string[] = [];
  const code = ledgerCompactCommand([...args, "--older-than", "1"], {
    stateDir: dir, clock: fixedClock(NEWEST + 1_800_000), out: () => {}, error: (line) => errors.push(line), ...(fs ? { fs } : {}),
  });
  assert.equal(code, 0, errors.join("\n"));
  return errors;
}

const DAY = 24 * 3_600_000;
const SETS = { "in-use": -DAY, "a-weekly-reader": 7 * DAY, "at-the-limit": UNUSED_DIGEST_SET_MS, "left%2Ebehind": UNUSED_DIGEST_SET_MS + 1000, [LEDGER_KEY_MANIFEST_HOLDER]: 60 * DAY };

test("W1-T18953 criterion 1: an archive pass removes a digest set no reader wrote to in 14 days, and names it", (t) => {
  const { dir, sets } = fixture(t, SETS);
  const said = pass(dir);
  assert.deepEqual(sets(), ["a-weekly-reader", "at-the-limit", "in-use", LEDGER_KEY_MANIFEST_HOLDER].sort());
  assert.ok(said.some((line) => line.includes("removed 1 digest set(s)") && line.includes("left%2Ebehind")), said.join("\n"));
  assert.ok(existsSync(join(dir, OLD_ARCHIVE)), "the archive itself stays");
  assert.deepEqual(pass(dir).filter((line) => line.includes("digest set")), [], "a second pass finds none");
});

test("W1-T18953 criterion 2: a preview removes nothing, and time without new archives makes no set unused", (t) => {
  const preview = fixture(t, SETS);
  pass(preview.dir, ["--dry-run"]);
  assert.deepEqual(preview.sets(), Object.keys(SETS).sort());

  const quiet = fixture(t, { reader: DAY });
  const code = ledgerCompactCommand(["--older-than", "1"], { stateDir: quiet.dir, clock: fixedClock(NEWEST + 90 * DAY), out: () => {}, error: () => {} });
  assert.equal(code, 0);
  assert.deepEqual(quiet.sets(), ["reader"], "90 days on, no archive was cut that its reader could have missed");
});

test("W1-T18953: a set that can't be removed is named, and the pass goes on", (t) => {
  const { dir, sets } = fixture(t, { left: 60 * DAY });
  const cache = join(dir, "cache", "rotation-digests");
  const fs: LedgerCompactFs = {
    readdirSync: (path) => readdirSync(path), readFileSync: () => { throw new Error("no archive is read"); }, existsSync, writeAtomic: () => false,
    rmSync: () => {}, gzipSync: (body) => body as Buffer, gunzipSync: (body) => body, sizeOf: () => 10 ** 12, gzipTrailerSizeOf: () => 10 ** 12,
    mtimeMs: () => NEWEST - 60 * DAY, listDigestHolders: () => ["left"], removeDigestHolder: () => { throw new Error("disk says no"); },
  };
  const said: string[] = [];
  ledgerCompactCommand(["--older-than", "1"], { stateDir: dir, clock: fixedClock(NEWEST), out: () => {}, error: (line) => said.push(line), fs });
  assert.ok(said.some((line) => /unused digest sets stay — disk says no/.test(line)), said.join("\n"));
  assert.deepEqual(sets(), ["left"]);
  assert.ok(existsSync(cache));
});
