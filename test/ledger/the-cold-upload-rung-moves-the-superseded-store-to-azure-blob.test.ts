/**
 * W1-T16507. deploy/ledger-cold-superseded.sh moves ledger compaction's superseded copies to Azure Blob in the write
 * order of the cold-storage design §3b: upload, verify, index, and only then remove the local file. The script runs
 * here against a fake `az` on RMD_LEDGER_COLD_AZ that keeps blobs in a directory and fails on request. Core must
 * then treat an indexed superseded copy as present for analytics resume and never as a cold archive a union read
 * missed, or every audited gate would refuse.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";

import * as analytics from "#src/lib/analytics-route.js";
import { fixedClock } from "#src/lib/clock.js";
import { ledgerColdIndexPath, readLedgerColdIndex, readLedgerColdSupersededNames } from "#src/lib/ledger-cold-index.js";
import { ledgerCompactCommand } from "#src/lib/ledger-compact.js";
import { resolveLedgerUnion } from "#src/lib/ledger-union.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "deploy", "ledger-cold-superseded.sh");
const NAMES = ["ledger.2026-09-20T10-00-00-000Z.ndjson.gz", "ledger.2026-09-20T11-00-00-000Z.ndjson.gz"];

/** A fake `az` that stores blobs under $FAKE_AZ_STORE and fails the step named in $FAKE_AZ_FAIL. */
const FAKE_AZ = `#!/usr/bin/env bash
set -euo pipefail
verb="$2 $3"; shift 3
name="" file="" query="" sha="" overwrite=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --name) name="$2"; shift 2 ;;
    --file) file="$2"; shift 2 ;;
    --query) query="$2"; shift 2 ;;
    --metadata) sha="\${2#sha256=}"; shift 2 ;;
    --overwrite) overwrite="$2"; shift 2 ;;
    --auth-mode|--account-name|--container-name|--tier|-o) shift 2 ;;
    *) shift ;;
  esac
done
echo "$verb $name $query" >> "$FAKE_AZ_STORE/calls"
blob="$FAKE_AZ_STORE/blobs/$name"
case "$verb" in
  "blob upload") [ "\${FAKE_AZ_FAIL:-}" = upload ] && { echo "upload refused" >&2; exit 1; }
    [ -f "$blob" ] && [ "$overwrite" != true ] && { echo "BlobAlreadyExists" >&2; exit 1; }
    mkdir -p "$(dirname "$blob")"; cp "$file" "$blob"; echo "$sha" > "$blob.sha256" ;;
  "blob show") [ -f "$blob" ] || { echo "BlobNotFound" >&2; exit 3; }
    if [ "$query" = properties.contentLength ]; then
      if [ "\${FAKE_AZ_FAIL:-}" = length ]; then echo 1; else wc -c <"$blob" | tr -d ' '; fi
    else
      if [ "\${FAKE_AZ_FAIL:-}" = sha ]; then echo deadbeef; else cat "$blob.sha256"; fi
    fi ;;
  "blob download") [ "\${FAKE_AZ_FAIL:-}" = download ] && { echo "download refused" >&2; exit 1; }
    cp "$blob" "$file" ;;
  *) echo "fake az: unexpected $verb" >&2; exit 9 ;;
esac
`;

function host(): { state: string; store: string; az: string } {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1t16507-"));
  const state = join(root, "state");
  const store = join(root, "store");
  mkdirSync(join(state, "ledger-superseded"), { recursive: true });
  mkdirSync(join(store, "blobs"), { recursive: true });
  NAMES.forEach((name, i) => writeFileSync(join(state, "ledger-superseded", name), gzipSync(`{"step":"s","n":${i}}\n`)));
  const az = join(root, "az");
  writeFileSync(az, FAKE_AZ);
  chmodSync(az, 0o755);
  return { state, store, az };
}

function run(h: { state: string; store: string; az: string }, fail?: string): { status: number | null; out: string } {
  const r = spawnSync("bash", [SCRIPT, "--state-dir", h.state, "--account", "acct", "--container", "ledger-cold", "--prefix", "core"], {
    encoding: "utf8",
    env: { ...process.env, RMD_LEDGER_COLD_AZ: h.az, FAKE_AZ_STORE: h.store, ...(fail ? { FAKE_AZ_FAIL: fail } : {}) },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/**
 * W1-T16915. The script refuses to run without flock (line 42, fail-closed), and macOS ships none, so off Linux both
 * W1-T16507 tests could only fail. This returns a skip reason only when the platform is not linux AND flock is absent;
 * on linux it never skips, so a Linux host that lost flock still fails loudly. The probe asks what the script asks.
 */
function coldUploadNeedsFlock(
  platform: string = process.platform,
  hasFlock: () => boolean = () => spawnSync("/bin/sh", ["-c", "command -v flock"]).status === 0,
): string | false {
  if (platform === "linux" || hasFlock()) return false;
  return `flock is not on PATH on ${platform}: deploy/ledger-cold-superseded.sh refuses to run unlocked; the Linux run (hosted CI) judges this script`;
}

test("W1-T16507 a superseded file leaves the host only after the index holds it verified", { skip: coldUploadNeedsFlock() }, () => {
  const h = host();
  const r = run(h);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(readdirSync(join(h.state, "ledger-superseded")), [], "both copies left the host");
  const blobs = (store: string) => readdirSync(join(store, "blobs", "core", "superseded")).filter((b) => !b.endsWith(".sha256")).sort();
  assert.deepEqual(blobs(h.store).map((b) => b.replace(/\.[0-9a-f]{64}$/, "")), NAMES, "each copy is in the blob store under its name and sha256");
  const index = readLedgerColdIndex(h.state);
  assert.equal(index.state, "read");
  assert.deepEqual(index.state === "read" ? index.entries.map((e) => [e.archive, e.kind, e.tier, e.last_ts]) : [], [
    [NAMES[0], "superseded", "Cold", "2026-09-20T10:00:00.000Z"],
    [NAMES[1], "superseded", "Cold", "2026-09-20T11:00:00.000Z"],
  ]);
  assert.match(readFileSync(join(h.store, "calls"), "utf8"), /blob download/, "the first moves are downloaded and re-hashed");

  for (const fail of ["upload", "length", "sha", "download"]) {
    const f = host();
    const failed = run(f, fail);
    assert.notEqual(failed.status, 0, `a failed ${fail} fails the pass`);
    assert.deepEqual(readdirSync(join(f.state, "ledger-superseded")).sort(), NAMES, `a failed ${fail} leaves every local file`);
    assert.equal(readFileSync(ledgerColdIndexPath(f.state), "utf8"), "", `a failed ${fail} indexes nothing`);
  }

  // A crash after indexing and before removal: the next pass only removes the file it already holds.
  const c = host();
  assert.equal(run(c).status, 0);
  writeFileSync(join(c.state, "ledger-superseded", NAMES[0]!), gzipSync(`{"step":"s","n":0}\n`));
  const before = readFileSync(join(c.store, "calls"), "utf8");
  assert.equal(run(c, "upload").status, 0, "an indexed copy needs no upload");
  assert.equal(readFileSync(join(c.store, "calls"), "utf8"), before, "and calls az not at all");
  assert.deepEqual(readdirSync(join(c.state, "ledger-superseded")), []);

  // A second compaction reuses a moved source's name with other bytes: it gets a blob of its own, and the first stays.
  const firstBlobs = blobs(c.store);
  const firstBytes = readFileSync(join(c.store, "blobs", "core", "superseded", firstBlobs[0]!));
  writeFileSync(join(c.state, "ledger-superseded", NAMES[0]!), gzipSync(`{"step":"s","n":"second compaction"}\n`));
  assert.equal(run(c).status, 0);
  assert.equal(blobs(c.store).length, 3, "the reused name got a new blob");
  assert.deepEqual(readFileSync(join(c.store, "blobs", "core", "superseded", firstBlobs[0]!)), firstBytes, "the earlier off-host copy is untouched");
  const rows = readLedgerColdIndex(c.state);
  assert.equal(rows.state === "read" ? rows.entries.filter((e) => e.archive === NAMES[0]).length : 0, 2, "both copies are indexed");

  // A crash after upload and before indexing: the next pass verifies the blob already there and does not replace it.
  const u = host();
  assert.equal(run(u, "download").status, 1, "the pass stopped after the first upload");
  assert.equal(blobs(u.store).length, 1);
  assert.equal(run(u).status, 0);
  assert.equal(blobs(u.store).length, 2);
  assert.deepEqual(readdirSync(join(u.state, "ledger-superseded")), []);
});

test("W1-T16507 an indexed superseded file stays visible to analytics resume and invisible to union reach", { skip: coldUploadNeedsFlock() }, async () => {
  const clock = fixedClock(Date.parse("2026-10-06T21:00:00.000Z"));
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1t16507-analytics-"));
  const old = ["ledger.2026-09-20T10-00-00-000Z.ndjson.gz", "ledger.2026-09-20T11-00-00-000Z.ndjson.gz", "ledger.2026-09-20T12-00-00-000Z.ndjson.gz"];
  const invoked = (verb: string, ts: string) => JSON.stringify({ ts, task_id: "CLI", run_id: `CLI-${verb}`, step: "cli.invoked", verb });
  old.forEach((name, i) => writeFileSync(join(dir, name), gzipSync(`${invoked(`v${i}`, `2026-09-20T${10 + i - 1}:30:00.000Z`)}\n`)));
  writeFileSync(join(dir, "ledger.ndjson"), `${invoked("live", "2026-10-06T20:00:00.000Z")}\n`);
  const first = await analytics.deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock);
  const prior = JSON.parse(JSON.stringify(first.checkpoint)) as analytics.AnalyticsCheckpoint;
  assert.equal(ledgerCompactCommand(["--older-than", "7"], { stateDir: dir, clock, out: () => {}, error: () => {} }), 0);
  assert.deepEqual(readdirSync(join(dir, "ledger-superseded")).sort(), old, "positive control: compaction moved the sources");

  const fake = join(mkdtempSync(join(tmpdir(), "rmd-w1t16507-az-")), "az");
  writeFileSync(fake, FAKE_AZ);
  chmodSync(fake, 0o755);
  const store = mkdtempSync(join(tmpdir(), "rmd-w1t16507-store-"));
  mkdirSync(join(store, "blobs"));
  const moved = run({ state: dir, store, az: fake });
  assert.equal(moved.status, 0, moved.out);
  assert.deepEqual(readdirSync(join(dir, "ledger-superseded")), [], "every superseded copy left the host");
  assert.deepEqual([...readLedgerColdSupersededNames(dir)].sort(), old);

  const resumed = await analytics.deriveAnalyticsSnapshotFromCheckpointedLedger(dir, clock, undefined, prior);
  assert.equal(resumed.scan?.mode, "resume", `an indexed superseded copy explains the vanished rotation (refused: ${resumed.scan?.reason})`);

  const union = resolveLedgerUnion(dir, "cli.invoked");
  assert.equal(union.coldExcluded, undefined, "a superseded index row is not a cold archive the read missed");
  assert.equal(union.ok, true);

  // Control: a main-archive row in the same index does count as cold reach.
  writeFileSync(ledgerColdIndexPath(dir), `${readFileSync(ledgerColdIndexPath(dir), "utf8")}{"archive":"ledger.2026-09-01T00-00-00-000Z.ndjson.gz","last_ts":"2026-09-01T00:00:00.000Z"}\n`);
  assert.deepEqual(resolveLedgerUnion(dir, "cli.invoked").coldExcluded, { count: 1, throughTs: "2026-09-01T00:00:00.000Z" });
});

test("W1-T16915 criterion 1: off linux with no flock on PATH the cold-upload tests skip, naming flock and the script", () => {
  const reason = coldUploadNeedsFlock("darwin", () => false);
  assert.equal(typeof reason, "string");
  assert.match(String(reason), /flock/);
  assert.match(String(reason), /deploy\/ledger-cold-superseded\.sh/);
  assert.match(String(reason), /Linux run \(hosted CI\) judges this script/);
});

test("W1-T16915 criterion 2: with flock on PATH, or on linux with or without it, nothing is skipped", () => {
  let probed = 0;
  const absent = () => { probed++; return false; };
  assert.equal(coldUploadNeedsFlock("darwin", () => true), false);
  assert.equal(coldUploadNeedsFlock("linux", absent), false);
  assert.equal(probed, 0, "linux never consults the probe, so it can never skip there");
  assert.equal(coldUploadNeedsFlock("linux", () => true), false);
});
