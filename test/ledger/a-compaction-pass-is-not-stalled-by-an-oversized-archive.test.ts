import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import { fixedClock } from "#src/lib/clock.js";
import { ledgerCompactCommand, selectLedgerCompactionSources } from "#src/lib/ledger-compact.js";
import { compactedArchiveName } from "#src/lib/ledger.js";

const CEILING = 4096;
const NOW = new Date("2026-11-17T12:00:00Z");

function corpus(t: TestContext, smallCount: number) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-oversized-skip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const names: string[] = [];
  for (let i = 0; i <= smallCount; i++) {
    const ts = i === 0 ? "2026-10-30T23:59:59.000Z" : `2026-11-09T0${i}:00:00.000Z`;
    const name = compactedArchiveName(ts);
    const lines = Array.from({ length: i === 0 ? 3 : 1 }, (_, row) => JSON.stringify({
      ts, step: "run.start", run_id: `${i}-${row}`, pad: randomBytes(i === 0 ? 800 : 60).toString("hex"),
    }));
    writeFileSync(join(dir, name), gzipSync(Buffer.from(lines.join("\n") + "\n")));
    names.push(name);
  }
  assert.ok(gunzipSync(readFileSync(join(dir, names[0]!))).length > CEILING);
  return { dir, names, oversized: join(dir, names[0]!) };
}

function pass(dir: string) {
  const out: string[] = [], errors: string[] = [];
  assert.equal(ledgerCompactCommand(["--older-than", "1"], {
    stateDir: dir, clock: fixedClock(NOW.getTime()), maxArchiveBytes: CEILING,
    out: line => out.push(line), error: line => errors.push(line),
  }), 0, errors.join("\n"));
  return JSON.parse(out.at(-1)!) as { sourceCount: number; sizeSkippedCount: number; archiveNames: string[]; reason?: string };
}

const snapshot = (dir: string) => readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name)).toString("base64")]);

test("W1-T13385 criterion 1: an oversized merged archive does not stall a same-day run that fits", t => {
  const { dir, names } = corpus(t, 5);
  const before = names.flatMap(name => gunzipSync(readFileSync(join(dir, name))).toString().trim().split("\n")).sort();
  const report = pass(dir);
  assert.equal(report.sourceCount, 5);
  assert.equal(report.archiveNames.length, 1);
  const output = gunzipSync(readFileSync(join(dir, report.archiveNames[0]!)));
  assert.ok(output.length <= CEILING);
  const after = [names[0]!, ...report.archiveNames].flatMap(name => gunzipSync(readFileSync(join(dir, name))).toString().trim().split("\n")).sort();
  assert.deepEqual(after, before);
});

test("W1-T13385 criterion 2: oversized archives are deferred intact and never selected alone", t => {
  const { dir, oversized } = corpus(t, 5);
  const original = readFileSync(oversized);
  assert.equal(pass(dir).sizeSkippedCount, 1);
  assert.deepEqual(readFileSync(oversized), original);
  const lone = corpus(t, 0);
  const reads = new Map<string, number>();
  const selected = selectLedgerCompactionSources(lone.names, lone.dir, 1, undefined, NOW, undefined, entry => {
    reads.set(entry.path, (reads.get(entry.path) ?? 0) + 1);
    return gunzipSync(readFileSync(entry.path)).length;
  }, CEILING);
  assert.deepEqual(selected.sources, []);
  assert.equal(selected.sizeSkippedCount, 1);
  assert.equal(reads.get(lone.oversized), 1, "the packing fallback reuses the walk's measurement");
});

test("W1-T13385 criterion 3: only oversized or unpairable archives write nothing", t => {
  for (const smallCount of [0, 1]) {
    const { dir } = corpus(t, smallCount);
    const before = snapshot(dir);
    const report = pass(dir);
    assert.equal(report.sourceCount, 0);
    assert.match(report.reason!, /^no-reduction/);
    assert.equal(report.sizeSkippedCount, 1);
    assert.deepEqual(snapshot(dir), before);
  }
});
