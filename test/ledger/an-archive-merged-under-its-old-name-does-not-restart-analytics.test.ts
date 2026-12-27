/**
 * MEASURED 2026-12-27 on core: at 04:58Z a merge of old archives wrote its output over a source's own name. The
 * analytics checkpoint had read that source, took it for a changed file and read all 560 archives again, in two
 * servers one after the other: 35 legs of about a minute. A merge keeps a copy of the file it replaces, so the resume
 * can prove that its rows were read. Where it cannot, or a merge took in rows it never read, it reads everything.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import * as analytics from "#src/lib/analytics-route.js";
import { fixedClock } from "#src/lib/clock.js";
import { ledgerCompactCommand } from "#src/lib/ledger-compact.js";

const clock = fixedClock(Date.parse("2026-10-06T21:00:00.000Z"));
const COLD = "ledger-superseded";
const VERBS = ["alpha", "bravo", "charlie", "delta"];

/** Each rotation ends with a row stamped as its file is, so a merge names its output after its newest source. */
function rotation(dir: string, hour: number, verb: string): string {
  const name = `ledger.2026-09-20T${hour}-00-00-000Z.ndjson.gz`;
  const row = (ts: string, id: string): string => JSON.stringify({ ts, task_id: "CLI", run_id: `CLI-${verb}-${id}`, step: "cli.invoked", verb });
  writeFileSync(join(dir, name), gzipSync(`${row(`2026-09-20T${hour - 1}:30:00.000Z`, "a")}\n${row(`2026-09-20T${hour}:00:00.000Z`, "b")}\n`));
  return name;
}

function corpus(verbs: readonly string[]): { dir: string; names: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "rmd-analytics-in-place-"));
  const names = verbs.map((verb, index) => rotation(dir, 11 + index, verb));
  writeFileSync(join(dir, "ledger.ndjson"), `${JSON.stringify({ ts: "2026-10-06T20:00:00.000Z", task_id: "CLI", run_id: "CLI-live", step: "cli.invoked", verb: "live" })}\n`);
  return { dir, names };
}

function merge(dir: string): void {
  assert.equal(ledgerCompactCommand(["--older-than", "7"], { stateDir: dir, clock, out: () => {}, error: () => {} }), 0);
}

async function readFrom(dir: string): Promise<analytics.AnalyticsCheckpoint> {
  return JSON.parse(JSON.stringify((await analytics.deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock)).checkpoint)) as analytics.AnalyticsCheckpoint;
}

/** Resumes from `prior` and holds the result against a read of everything from nothing. */
async function resume(dir: string, prior: analytics.AnalyticsCheckpoint): Promise<{ mode?: string; reason?: string; read?: number }> {
  const next = await analytics.deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock, undefined, prior);
  const scratch = await analytics.deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock);
  assert.deepEqual(next.snapshot, scratch.snapshot, "the same figures as a read from nothing");
  for (const verb of VERBS) assert.ok([undefined, 2].includes(next.snapshot.invocationsByVerb[verb]), `${verb}: every line once`);
  return { mode: next.scan?.mode, reason: next.scan?.reason, read: next.scan?.rotationsRead };
}

test("W1-T19409: a merge over a source's own name lets analytics carry on", async () => {
  const { dir, names } = corpus(["alpha", "bravo", "charlie"]);
  const prior = await readFrom(dir);
  const before = readFileSync(join(dir, names[2]!));
  merge(dir);
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".gz")), [names[2]], "control: the output took the newest source's name");
  assert.notDeepEqual(readFileSync(join(dir, names[2]!)), before, "control: and other content");
  assert.deepEqual(readFileSync(join(dir, COLD, names[2]!)), before, "control: the merge kept the replaced file");
  assert.deepEqual(await resume(dir, prior), { mode: "resume", reason: undefined, read: 0 });

  rotation(dir, 14, "delta");
  assert.deepEqual(await resume(dir, prior), { mode: "resume", reason: undefined, read: 1 }, "and only the new archive is read");
});

test("W1-T19409: a second merge over the same name still finds the copy analytics read", async () => {
  const { dir, names } = corpus(["alpha", "bravo", "charlie"]);
  merge(dir);
  rotation(dir, 10, "delta");
  const prior = await readFrom(dir);
  merge(dir);
  assert.deepEqual(readdirSync(join(dir, COLD)).filter((name) => name.startsWith(names[2]!)).sort(), [names[2], `${names[2]}.1`], "control: two copies of one name");
  assert.deepEqual(await resume(dir, prior), { mode: "resume", reason: undefined, read: 0 }, "the second copy is the file it read");
});

test("W1-T19409: a merge that took in an archive analytics had not read restarts the read", async () => {
  const { dir, names } = corpus(["alpha", "bravo"]);
  const prior = await readFrom(dir);
  names.push(rotation(dir, 13, "charlie"));
  merge(dir);
  assert.deepEqual(readdirSync(join(dir, COLD)).sort(), [...names].sort(), "control: the unread archive was merged with the read ones");
  assert.deepEqual(await resume(dir, prior), { mode: "full", reason: "compaction-consumed-unread", read: 1 });
});

test("W1-T19409: the unread archive counts also when the output took a read archive's name", async () => {
  const { dir, names } = corpus(["alpha", "bravo"]);
  const prior = await readFrom(dir);
  const unread = rotation(dir, 13, "charlie");
  merge(dir);
  // The output under the name of an archive this position did read, as a day's part of a larger merge is.
  const output = readFileSync(join(dir, unread));
  writeFileSync(join(dir, names[1]!), output);
  rmSync(join(dir, unread));
  assert.deepEqual(await resume(dir, prior), { mode: "full", reason: "compaction-consumed-unread", read: 1 });
});

test("W1-T19409: a copy that is not the file analytics read restarts the read", async () => {
  const outcome = async (change: (dir: string, name: string, prior: analytics.AnalyticsCheckpoint) => void): Promise<string | undefined> => {
    const { dir, names } = corpus(["alpha", "bravo", "charlie"]);
    const prior = await readFrom(dir);
    merge(dir);
    change(dir, names[2]!, prior);
    const { mode, reason } = await resume(dir, prior);
    return mode === "full" ? reason : mode;
  };
  assert.equal(await outcome(() => {}), "resume", "control");
  assert.equal(await outcome((dir, name) => {
    const path = join(dir, COLD, name);
    const bytes = readFileSync(path);
    bytes[bytes.length - 8]! ^= 1;
    writeFileSync(path, bytes);
    assert.equal(statSync(path).size, bytes.length, "the same size, another content check");
  }), "archive-rewritten");
  assert.equal(await outcome((dir, name) => writeFileSync(join(dir, COLD, name), "short")), "archive-rewritten");
  assert.equal(await outcome((dir, name) => {
    utimesSync(join(dir, COLD, name), 0, 0);
  }), "resume", "the merge itself sets the copy's change time, so that time proves nothing");
  assert.equal(await outcome((_dir, _name, prior) => {
    for (const archive of prior.source.archives) delete archive.contentCheck;
  }), "archive-rewritten", "a position saved before the content check existed");
});
