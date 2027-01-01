// A memory verdict reads the last hour of the live ledger. The file begins with old rows a rotation carried over, so the read grew to
// the whole file, two and four times over, for every verdict. The rows it needs are now kept, and only appended bytes are read.
import assert from "node:assert/strict";
import fs, { appendFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { defaultReadTail, defaultShadowMemoryPorts, gatherShadowInputs, type ShadowMemoryPorts } from "#src/lib/host-memory-shadow.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.UTC(2026, 9, 1, 12);
const at = (agoMs: number): string => new Date(NOW - agoMs).toISOString();
const line = (agoMs: number, step: string, extra: object = {}): string => `${JSON.stringify({ ts: at(agoMs), step, ...extra })}\n`;
const alive = (agoMs: number, mib: number, extra: object = {}): string => line(agoMs, "daemon.alive", { rss_bytes: mib * 1024 ** 2, ...extra });
/** A live file as a rotation leaves it: old rows carried over, then the newest ones. */
const opening = (): string => line(9e7, "verdict") + alive(8e7, 9000) + [50, 40, 30, 20, 10].map((min) => alive(min * 60_000, 1000 + min)).join("") + line(5000, "serve.view");

function ledger(t: TestContext): { root: string; live: string } {
  const root = ownedFixtureDir(t, "memory-verdict-tail").dir;
  fs.mkdirSync(join(root, "state"));
  const live = join(root, "state", "ledger.ndjson");
  writeFileSync(live, opening());
  return { root, live };
}

/** What a verdict learns from the ledger, on a host that shows it nothing else. */
function learned(root: string, readTail: ShadowMemoryPorts["readTail"] = defaultReadTail) {
  const ports: ShadowMemoryPorts = { ...defaultShadowMemoryPorts(), clock: fixedClock(NOW), readTail, writeFile: () => {}, readHostServe: undefined,
    readFile: () => { throw Object.assign(new Error("not on this host"), { code: "ENOENT" }); },
    readLedger: () => { throw new Error("no reservations here"); }, readStaticWork: undefined, daemonPid: () => undefined };
  const { daemonGrowth, serve } = gatherShadowInputs({ workerClass: "review", root, estimateMib: 100 }, ports, ports.policy());
  return { daemonGrowth, serve };
}
/** The same question asked of the file itself: a reader that is not the default one keeps nothing. */
const fromTheFile = (root: string) => learned(root, (path, bytes) => defaultReadTail(path, bytes));

test("a memory verdict after the first reads only the ledger's first bytes and what was appended", (t) => {
  const { root, live } = ledger(t);
  appendFileSync(live, line(4000, "other", { pad: "x".repeat(2_000_000) }));
  learned(root);
  let bytes = 0;
  const { readSync } = fs;
  t.mock.method(fs, "readSync", (...args: Parameters<typeof readSync>) => {
    const read = readSync(...args);
    bytes += read;
    return read;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  appendFileSync(live, alive(1000, 900));
  const { daemonGrowth } = learned(root);
  assert.equal(daemonGrowth[0]!.samples, 6, "the appended sample counts");
  assert.ok(bytes < 100_000, `read ${bytes} bytes of a 2 MB ledger`);
  bytes = 0;
  fromTheFile(root);
  assert.ok(bytes > 2_000_000, "positive control: a read of the file itself is counted");
});

test("the kept rows say what the ledger's own tail says, through appends, rotations and a missing file", (t) => {
  const { root, live } = ledger(t);
  const changes: Array<[string, () => void]> = [
    ["the first read", () => {}],
    ["new samples", () => appendFileSync(live, alive(900, 2000) + line(800, "serve.stop"))],
    ["a torn heartbeat and one of no size", () => appendFileSync(live, `{"ts":"${at(700)}","step":"daemon.alive",,}\n${line(600, "daemon.tick")}`)],
    ["a line still being written", () => appendFileSync(live, `{"ts":"${at(500)}","step":"serve.o`)],
    ["the rest of it", () => appendFileSync(live, `pen","actor_pid":7}\n`)],
    ["a rotation", () => { renameSync(live, join(root, "state", "ledger.2026-10-01T11-59-59-000Z.ndjson")); writeFileSync(live, line(9e7, "verdict") + alive(100, 1500)); }],
    ["a first row with no time", () => writeFileSync(live, `{"step":"daemon.alive"}\n`)],
    ["an empty file", () => writeFileSync(live, "")],
    ["no file", () => rmSync(live)],
    ["a file again", () => writeFileSync(live, opening())],
  ];
  for (const [what, change] of changes) {
    change();
    assert.deepEqual(learned(root), fromTheFile(root), what);
  }
  assert.equal(learned(root).daemonGrowth[0]!.samples, 5, "positive control: the samples of the last hour are read");
});
