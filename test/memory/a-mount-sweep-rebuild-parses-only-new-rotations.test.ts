// W1-T15627. OBSERVED 2026-12-01 on the fleet host (host-cmd-17): one mount headroom sweep rebuild parsed all 331
// archived rotations (1.41 GB) for 272 CPU-seconds and 1.7 GB RSS, and with about 47 rotations a day the config garden
// rebuilt on almost every pass. Each rotation is now reduced once, on disk, to the sweep's own share of it.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { serveConfigMeasurement } from "#src/lib/config-gardener.js";
import { pathToFileURL } from "node:url";
import type { LedgerRotationHook } from "#src/lib/ledger-union.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type SweepFs = { readdirSync: (dir: string) => string[]; existsSync: (path: string) => boolean;
  readFileSync: (path: string) => Buffer; gunzipSync: (buf: Buffer) => Buffer };
type Sweep = { corpus: { archiveCount: number; distinctRunCount: number; newestTs?: string; unread: string[]; formsOpened: string[] }; cells: unknown[] };
const sweep = (await import(pathToFileURL(join(REPO_ROOT, "scripts", "mount-headroom-sweep.mjs")).href)) as {
  buildMountHeadroomSweep: (stateDir: string, fsDeps?: SweepFs, opts?: { rotationDigests?: LedgerRotationHook | ((entry: { path: string }) => unknown) }) => Sweep;
  mountSweepRotationDigests: (stateDir: string, fsDeps?: SweepFs) => LedgerRotationHook;
  realMountHeadroomFs: SweepFs;
  MOUNT_SWEEP_DIGEST_HOLDER: string;
};
const { buildMountHeadroomSweep, mountSweepRotationDigests, realMountHeadroomFs, MOUNT_SWEEP_DIGEST_HOLDER } = sweep;

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-mount-sweep-digest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function countingFs() {
  const counts = { gunzips: 0, archiveReads: 0 };
  const fs = {
    ...realMountHeadroomFs,
    readFileSync: (path: string) => {
      if (/ledger\.[^/]*\.ndjson(\.gz)?$/.test(path) && !path.includes("rotation-digests")) counts.archiveReads += 1;
      return realMountHeadroomFs.readFileSync(path);
    },
    gunzipSync: (buf: Buffer) => (counts.gunzips += 1, realMountHeadroomFs.gunzipSync(buf)),
  };
  return { counts, fs };
}

/** One run's evidence rows, as production writes them, plus rows the sweep does not keep. */
function run(id: string, ts: string, provider: string): string[] {
  const base = { ts, run_id: id, task_id: `T-${id}` };
  return [
    JSON.stringify({ ...base, step: "run.start", type: "implement", risk: "medium", task_class: "src", provider, served_model: `${provider}-m`, effort: "high" }),
    JSON.stringify({ ...base, step: "implement.done", num_turns: id.length * 7 }),
    JSON.stringify({ ...base, step: "pr.opened", pr_url: `https://example.invalid/pr/${id}` }),
    JSON.stringify({ ...base, step: "worker.activity", pr_url: `https://example.invalid/pr/${id}` }),
    JSON.stringify({ ...base, step: "verdict", verdict: id.endsWith("b") ? "blocked_ci" : "merged", cost_usd: id.length * 1.25 }),
    JSON.stringify({ ts, step: "daemon.tick", detail: "not evidence" }),
  ];
}
const write = (dir: string, name: string, lines: string[], gz: boolean) =>
  writeFileSync(join(dir, name), gz ? gzipSync(`${lines.join("\n")}\n`) : `${lines.join("\n")}\n`);

function corpus(dir: string): void {
  const a = [...run("ra", "2026-11-01T00:00:00.000Z", "claude"), ...run("rbb", "2026-11-01T01:00:00.000Z", "codex")];
  write(dir, "ledger.2026-11-01T02-00-00-000Z.ndjson.gz", [...a, "{torn", "42", "[1,2]"], true);
  // An overlapping window: the same lines again, in a plain archive, beside new runs.
  write(dir, "ledger.2026-11-02T00-00-00-000Z.ndjson", [...a.slice(0, 3), ...run("rcc", "2026-11-02T00:00:00.000Z", "claude")], false);
  // The newest ts of the corpus sits on a row the sweep does not keep.
  write(dir, "ledger.2026-11-03T00-00-00-000Z.ndjson.gz", [...run("rddb", "2026-11-03T00:00:00.000Z", "codex"),
    JSON.stringify({ ts: "2026-11-03T05:00:00.000Z", step: "daemon.tick" })], true);
  write(dir, "ledger.ndjson", [...run("re", "2026-11-03T03:00:00.000Z", "claude"), a[0]!], false);
}
const digestDir = (dir: string) => join(dir, "cache", "rotation-digests", encodeURIComponent(MOUNT_SWEEP_DIGEST_HOLDER).replaceAll(".", "%2E"));

test("W1-T15627 criterion 1: a digested rebuild reports exactly what the full parse reports, and a second rebuild decompresses no archive", (t) => {
  const dir = scratch(t);
  corpus(dir);
  const full = buildMountHeadroomSweep(dir);
  assert.equal(full.corpus.archiveCount, 3, "positive control: every archive is in the corpus");
  assert.ok(full.corpus.distinctRunCount >= 5, `positive control: the runs resolve (${full.corpus.distinctRunCount})`);
  assert.equal(full.corpus.newestTs, "2026-11-03T05:00:00.000Z", "positive control: the newest ts is on a row the sweep does not keep");
  assert.ok(full.cells.length > 0, "positive control: the sweep builds cells");

  const first = countingFs();
  assert.deepEqual(buildMountHeadroomSweep(dir, realMountHeadroomFs, { rotationDigests: mountSweepRotationDigests(dir, first.fs) }), full,
    "dedup, run-tag counts, newest ts and every cell match the full parse");
  assert.equal(first.counts.gunzips, 2, "a first digested rebuild decompresses each gzip archive once");
  assert.equal(readdirSync(digestDir(dir)).length, 3, "one digest per archive");

  const second = countingFs();
  assert.deepEqual(buildMountHeadroomSweep(dir, second.fs, { rotationDigests: mountSweepRotationDigests(dir, second.fs) }), full);
  assert.equal(second.counts.gunzips, 0, "no archive is decompressed again");
  assert.equal(second.counts.archiveReads, 0, "no archive is even read again");

  write(dir, "ledger.2026-11-04T00-00-00-000Z.ndjson.gz", run("rf", "2026-11-04T00:00:00.000Z", "codex"), true);
  const third = countingFs();
  assert.deepEqual(buildMountHeadroomSweep(dir, third.fs, { rotationDigests: mountSweepRotationDigests(dir, third.fs) }), buildMountHeadroomSweep(dir));
  assert.equal(third.counts.gunzips, 1, "a new rotation is the only one decompressed");
});

test("W1-T15627 criterion 2: the config garden's mount measurement rebuilds through the digests and returns the full parse's cells", async (t) => {
  const dir = scratch(t);
  corpus(dir);
  const full = buildMountHeadroomSweep(dir);
  const replies: Array<{ ok: boolean; value?: { cells: unknown[] }; reason?: string }> = [];
  await serveConfigMeasurement({ kind: "mount", stateDir: dir, sweepScript: join(REPO_ROOT, "scripts", "mount-headroom-sweep.mjs") },
    { postMessage: (reply) => void replies.push(reply as never) });
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.ok, true, replies[0]!.reason);
  assert.deepEqual(replies[0]!.value!.cells, full.cells);
  assert.equal(readdirSync(digestDir(dir)).length, 3, "the production rebuild wrote the digests the next one reads");
});

test("W1-T15627 criterion 3: the sweep on its own writes nothing, and an unreadable archive or a corrupt digest is never a silent gap", (t) => {
  const dir = scratch(t);
  corpus(dir);
  buildMountHeadroomSweep(dir);
  assert.equal(existsSync(join(dir, "cache")), false, "without the digest hook the sweep still writes nothing");

  // A corrupt digest is a miss: the rotation is parsed again and the report is unchanged.
  const full = buildMountHeadroomSweep(dir);
  buildMountHeadroomSweep(dir, realMountHeadroomFs, { rotationDigests: mountSweepRotationDigests(dir) });
  const [one] = readdirSync(digestDir(dir));
  writeFileSync(join(digestDir(dir), one!), "{not json");
  assert.deepEqual(buildMountHeadroomSweep(dir, realMountHeadroomFs, { rotationDigests: mountSweepRotationDigests(dir) }), full);

  // A kept line that no longer parses is skipped, as the full parse skips a torn line; the report is unchanged.
  const real = mountSweepRotationDigests(dir);
  const torn = buildMountHeadroomSweep(dir, realMountHeadroomFs, { rotationDigests: (entry: { path: string }) => {
    const read = real(entry as never, () => { throw new Error("unused"); });
    return { ...read, rows: [...read.rows, { line: "{not json" }] };
  } });
  assert.deepEqual(torn, full);

  // A digest whose summary row is missing is refused for that rotation, named in unread, not counted as empty.
  const malformed = buildMountHeadroomSweep(dir, realMountHeadroomFs, { rotationDigests: (entry: { path: string }) =>
    entry.path.endsWith(".gz") ? { rows: [], torn: 0, tornLines: [] } : mountSweepRotationDigests(dir)(entry as never, () => { throw new Error("unused"); }) });
  assert.equal(malformed.corpus.unread.length, 2);
  assert.ok(!malformed.corpus.formsOpened.includes("gzip"));

  // An archive that cannot be read is named in unread, as the full parse names it.
  write(dir, "ledger.2026-11-05T00-00-00-000Z.ndjson.gz", ["not gzip"], false);
  const broken = buildMountHeadroomSweep(dir, realMountHeadroomFs, { rotationDigests: mountSweepRotationDigests(dir) });
  assert.deepEqual(broken.corpus.unread, buildMountHeadroomSweep(dir).corpus.unread);
  assert.equal(broken.corpus.unread.length, 1);
});
