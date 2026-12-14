// W1-T16895 — OBSERVED 2026-12-14 on the core daemon: each in-process review's proof phase sat 27-73 min before a
// 0-111 ms proof run, twice per review (the preliminary judge and the binding one), because proofDurationP90s streamed
// seven days of ledger archives (299 files, 710 MiB gzip) on every judgeReviewAsync call. These tests pin that an
// archived rotation's proof-execution lines are read once into a line digest and answered from it afterwards.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { execWhitelistedProofAsync, judgeReviewAsync, registerReviewerCheckout, type AsyncProofSpawner } from "#src/lib/review.js";

const target = { owner: "craigoley", repo: "remudero" };
const repository = `${target.owner}/${target.repo}`;
const criterion = { claim: "the fixture passes", proof: "unit test: test/fixture.test.ts" };
const fixedTimeoutMs = 60_000;
const ndjson = (rows: Array<Record<string, unknown>>): string => rows.map((row) => JSON.stringify(row)).join("\n") + "\n";

// One clock reading for every fixture row: identical lines are one row to the union's dedupe, so two rows stamped
// from separate Date.now() calls that land in the same millisecond would silently count once.
const FIXTURE_NOW = Date.now();

function execution(durationMs: number, agoMs: number): Record<string, unknown> {
  return { ts: new Date(FIXTURE_NOW - agoMs).toISOString(), step: "review.proof_execution", kind: "test", outcome: "pass",
    proof_text: criterion.proof, repository, duration_ms: durationMs };
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-proof-p90-digest-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tree = join(root, "checkout");
  mkdirSync(join(tree, "test"), { recursive: true });
  writeFileSync(join(tree, "test", "fixture.test.ts"), "");
  registerReviewerCheckout(tree);
  const ledger = join(root, "ledger.ndjson");
  writeFileSync(ledger, "");
  const rotatedAt = new Date(Date.now() - 3_600_000).toISOString().replace(/[:.]/g, "-");
  const archive = join(root, `ledger.${rotatedAt}.ndjson.gz`);
  const noise = { ts: new Date(Date.now() - 3_700_000).toISOString(), step: "heartbeat.tick", note: "review.proof_execution in prose" };
  writeFileSync(archive, gzipSync(ndjson([noise, ...Array.from({ length: 2 }, (_, i) => execution(20_000, 4_000_000 + i))])));
  const stampedAt = Math.floor(Date.now() / 1000) - 3_600; // whole seconds, so restoring it after a rewrite is exact
  utimesSync(archive, stampedAt, stampedAt);
  /** Runs one judge at 80% CPU pressure and returns the proof's time limit: 100 s from a 20 s p90, 60 s with none. */
  async function limit(): Promise<number | undefined> {
    let now = 0;
    const clock = t.mock.method(performance, "now", () => now);
    let seen: number | undefined;
    const spawn: AsyncProofSpawner = async (_command, _args, _cwd, fixed, runChild) => {
      const child = async (timeoutMs: number): Promise<string> => {
        seen = timeoutMs;
        now += 1_000;
        throw Object.assign(new Error("fixture failure"), { status: 1, stdout: "not ok 1 - the fixture\n# tests 1\n# fail 1\n" });
      };
      return runChild ? runChild(child) : child(fixed);
    };
    await judgeReviewAsync([criterion], {
      diff: "", report: "", headCheckoutDir: tree, target, proofLedgerPath: ledger, proofDeadlineMs: 120_000,
      sampleLoad: () => ({ cpuPsiSomeAvg10Pct: 80 }),
      asyncExecProof: (proof, cwd) => execWhitelistedProofAsync(proof, cwd, fixedTimeoutMs, spawn),
    }).finally(() => clock.mock.restore());
    return seen;
  }
  /** Overwrites the archive with bytes no gunzip can read, keeping the size and mtime its digest is keyed by. */
  function spoilArchive(): void {
    const { size } = statSync(archive);
    writeFileSync(archive, Buffer.alloc(size, 0x7a));
    utimesSync(archive, stampedAt, stampedAt);
  }
  const digestDir = join(root, "cache", "rotation-digests", "review-proof-durations");
  return { ledger, archive, digestDir, limit, spoilArchive };
}

test("W1-T16895 criterion 1: a second review judge answers an archived rotation's proof durations from its digest", async (t) => {
  const { limit, spoilArchive } = fixture(t);
  assert.equal(await limit(), 100_000);
  spoilArchive();
  assert.equal(await limit(), 100_000);
});

test("W1-T16895 criterion 2: the digest holds only the rotation's proof-execution lines", async (t) => {
  const { limit, archive, digestDir } = fixture(t);
  await limit();
  const files = readdirSync(digestDir);
  assert.deepEqual(files, [`${archive.split("/").at(-1)}.lines.json`]);
  const stored = readFileSync(join(digestDir, files[0]!), "utf8");
  assert.equal(stored.includes("heartbeat.tick"), false);
  assert.equal((stored.match(/duration_ms/g) ?? []).length, 2);
});

test("W1-T16895 criterion 3: live-ledger proof durations still count after the archive is digested", async (t) => {
  const { ledger, limit } = fixture(t);
  assert.equal(await limit(), 100_000);
  // Twenty 15 s runs hold the p90 at 15 s whichever order the archive's two 20 s runs are read in.
  writeFileSync(ledger, ndjson(Array.from({ length: 20 }, (_, i) => execution(15_000, 1_000 + i))));
  assert.equal(await limit(), 75_000);
});
