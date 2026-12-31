// W1-T19762: compaction merges old archives into a new file and removes the originals, and rotation moves the live file away,
// both while a log request reads. The fixtures do that between the read's listing and its first archive.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";

import { parseLogRequest, renderLogAnswer, type LogRequest, type LogRequestAnswer } from "#src/lib/log-request.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const done = (hour: number, id: string) => ({ step: "build.done", ts: new Date(Date.UTC(2026, 11, 20, hour)).toISOString(), run_id: id });
const lines = (...rows: object[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

function ledger(t: TestContext): { dir: string; archive: (n: number) => string; live: string } {
  const { dir } = writeLedger([done(9, "live")], { scope: t, rotations: [
    { at: "2026-12-20T02:00:00.000Z", gz: true, rows: [done(1, "r-1")] },
    { at: "2026-12-20T03:00:00.000Z", rows: [done(2, "r-2")] },
    { at: "2026-12-20T04:00:00.000Z", rows: [done(3, "r-3")] },
  ] });
  const names = readdirSync(dir).filter((name) => /^ledger\..+Z\.ndjson/.test(name)).sort();
  return { dir, archive: (n) => join(dir, names[n]!), live: join(dir, "ledger.ndjson") };
}
function count(since = "2026-12-20T00:00:00Z"): LogRequest {
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", form: "count", per: "day", steps: ["build.done"], since }));
  assert.ok(parsed.ok);
  return parsed.request;
}

test("W1-T19762: rows of archives merged during the read are read from the merged archive, and none counts twice", async (t) => {
  const { dir, archive } = ledger(t);
  const answers = answerLogRequests(dir, [count()]);
  writeFileSync(join(dir, basename(archive(2)).replace("04-00", "04-01").replace("04:00", "04:01")), lines(done(1, "r-1"), done(2, "r-2"), done(3, "r-3")));
  for (const n of [1, 2]) rmSync(archive(n));
  const [{ read, tables }] = await answers as [LogRequestAnswer];
  assert.deepEqual([read.rows, read.unread, tables[0]!.rows], [4, 0, [["2026-12-20", "4"]]]);
  assert.equal(read.replayed, 1, "the merged archive repeats a row that was read before the merge");
});

test("W1-T19762: rows of a live file that was rotated away during the read are read from its new archive", async (t) => {
  const { dir, live } = ledger(t);
  const answers = answerLogRequests(dir, [count()]);
  renameSync(live, join(dir, basename(live).replace(".ndjson", ".2026-12-20T10-00-00-000Z.ndjson")));
  writeFileSync(live, "");
  assert.deepEqual((await answers).map(({ read }) => [read.rows, read.unread, read.files]), [[4, 0, 5]]);
});

test("W1-T19762: a merge that replaces a file the read has finished is read, and one that cannot be read stays missing", async (t) => {
  const { dir, archive } = ledger(t);
  // The read asks its signal before each file and each row: the third time, the first archive has been read to its end.
  const { signal } = new AbortController();
  let asked = 0;
  Object.defineProperty(signal, "throwIfAborted", { value: () => {
    if (++asked !== 3) return;
    writeFileSync(`${archive(0)}.new`, gzipSync(lines(done(1, "r-1"), done(2, "r-2"))));
    renameSync(`${archive(0)}.new`, archive(0));
    rmSync(archive(1));
  } });
  // A folder in an archive's place is listed and can never be read.
  rmSync(archive(2));
  mkdirSync(archive(2));
  const [whole, late] = await answerLogRequests(dir, [count(), count("2026-12-20T05:00:00Z")], signal) as [LogRequestAnswer, LogRequestAnswer];
  assert.deepEqual([whole.read.rows, whole.read.unread, whole.read.unreadCuts], [3, 1, ["2026-12-20T04:00:00.000Z", "2026-12-20T04:00:00.000Z"]]);
  assert.deepEqual([late.read.unread, late.read.unreadCuts], [0, undefined], "a request that starts later misses nothing");
});

test("W1-T19762: an archive that keeps being merged away ends as missing, not as an endless read", async (t) => {
  const { dir, archive } = ledger(t);
  const looks = async (): Promise<[LogRequestAnswer, number]> => {
    const { signal } = new AbortController();
    let asked = 0;
    Object.defineProperty(signal, "throwIfAborted", { value: () => { asked++; } });
    const [answer] = await answerLogRequests(dir, [count()], signal) as [LogRequestAnswer];
    return [answer, asked];
  };
  rmSync(archive(1));
  const [, without] = await looks();
  // A link to nothing is listed and cannot be opened, like a file that is gone at every look.
  symlinkSync(join(dir, "nowhere"), archive(1));
  const [{ read }, asked] = await looks();
  assert.deepEqual([read.rows, read.unread, read.files], [3, 1, 3]);
  assert.equal(asked - without, 6, "the read asks its signal before each file, so it tried the missing one six times and then ended");
});

test("W1-T19762: an incomplete answer says so before anything else, with how many files are missing and from when", () => {
  const page = (read: object): string => renderLogAnswer("q-1", "{}", { facts: [], tables: [], read: { files: 35, unread: 0, coldArchives: 0, rows: 1, replayed: 0, undated: 0, ...read } }, "2026-12-20T00:00:00Z");
  assert.equal(page({ unread: 27, unreadCuts: ["2026-12-20T01:00:00Z", "2026-12-20T05:00:00Z"] }).split("\n")[2],
    "**This count is incomplete.** Of 62 log files in its window, 27 could not be read (cut from 2026-12-20T01:00:00Z to 2026-12-20T05:00:00Z). The true counts can be higher. Ask again under a new name.");
  assert.match(page({ unread: 1, coldArchives: 1 }), /Of 37 log files in its window, 1 could not be read and 1 is in cold storage\./);
  assert.match(page({ coldArchives: 2 }), /, 2 are in cold storage\./);
  assert.doesNotMatch(page({}), /incomplete/);
});
