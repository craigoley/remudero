// @not-a-rule-suite: a unit test of the host slot sweep and one review proof wait; it walks no repository population
/**
 * W1-T18016 — a dead sandbox's test slot is freed within minutes, and a review waiting for a slot says who holds it.
 *
 * OBSERVED 2026-12-22: a wreckterra project-preflight took the fleet's only slot at 21:37:41Z and its sandbox was killed
 * four seconds later. Its record states no heartbeat cadence, so the per-minute host sweep kept it for 90 minutes without
 * running its proof. The proof itself was refused in 9 of 15 tries, each time because some unrelated process had exited
 * between the /proc listing and the read. Reviews in three repositories waited and wrote no row.
 *
 * INVARIANT live-namespace-keeps-the-slot: a holder whose namespace init is alive, or whose namespace has a member the
 * scan could not follow to its init, keeps its slot however long it is silent, until W1-T18329's scan proves the holder ended.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { asyncProofSpawnerWith, pinnedVitestCli, reviewLanePr } from "#src/lib/review.js";
import { acquireTestSlot, INITIAL_PID_NAMESPACE, type ContainerCensus, type ReservedTreeProbeHost, type TestSlotHolder } from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { runNamespaceSweep } from "#scripts/test-slot-namespace-sweep.mjs";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TAKEN = Date.parse("2026-12-22T21:37:41.364Z");
const OWNER = "20adbffb0ec9", OWNER_NS = "pid:[4026533274]", OWNER_START = 322176847;
const failure = (code: string) => Object.assign(new Error(code), { code });
const stat = (pid: string, start: number) => `${pid} (p) S ${Array(18).fill("0").join(" ")} ${start}\n`;

/** The observed record: a sandboxed project-preflight with no heartbeatIntervalMs, in a container that kept running. */
const holder: TestSlotHolder = {
  pid: 2, host: OWNER, bootId: "a30a056d", startedAt: "2026-12-22T21:37:41.356Z", heartbeatAt: "2026-12-22T21:37:41.364Z",
  label: "project-preflight", ownerNonce: "752620c0", processStart: `proc:${OWNER_START}`, concurrency: 1,
  pidNs: OWNER_NS, ownerUid: 1000,
};

/** The host's /proc: pid 500 is listed and gone by the first read, as short-lived processes on a busy host are. */
function hostProc(files: Record<string, string | Error> = {}): ReservedTreeProbeHost {
  const proc: Record<string, string | Error> = {
    "/proc/self/ns/pid": INITIAL_PID_NAMESPACE, "/proc/self/status": "NSpid:\t77\n",
    "/proc/1/ns/pid": INITIAL_PID_NAMESPACE, "/proc/500/ns/pid": failure("ENOENT"), ...files,
  };
  return {
    platform: "linux", bootId: "a30a056d", list: () => [...new Set(Object.keys(proc).map(path => path.split("/")[2]!))],
    read: path => {
      const value = proc[path] ?? failure("ENOENT");
      if (value instanceof Error) throw value;
      return value;
    },
  };
}

/** One sweep through the CLI's own entry, `silentMs` after the last beat; the owner's container still exists. */
function sweep(t: TestContext, silentMs: number, host = hostProc()) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t18016-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "slot-1.json"), text = JSON.stringify(holder), now = TAKEN + silentMs;
  const prior = process.umask(0o022);
  try { writeFileSync(path, text, { mode: 0o644 }); } finally { process.umask(prior); }
  const { rows } = runNamespaceSweep(["--slot-dir", dir], {
    host, hostname: () => "azure-vm", bootId: () => "a30a056d", pidNamespace: () => INITIAL_PID_NAMESPACE, log: () => {},
    clock: { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() },
    containerCensus: (): ContainerCensus => ({ complete: true, ids: [OWNER.padEnd(64, "0")], hostnames: [OWNER] }),
  });
  return { row: rows[0]!, kept: existsSync(path) && readFileSync(path, "utf8") === text };
}

test("W1-T18016 criterion 1: a dead holder that states no cadence is freed once silent for a minute", t => {
  const freed = sweep(t, 60_001);
  assert.equal(freed.row.outcome, "released", freed.row.reason);
  assert.equal(freed.kept, false);
  const early = sweep(t, 60_000);
  assert.match(early.row.reason, /within its bound \(60000 ms silent of 60000\)/);
  assert.equal(early.kept, true);
});

test("W1-T18016 criterion 2: a process that exits during the scan does not stop the proof", t => {
  for (const code of ["ENOENT", "ESRCH"]) {
    const { row } = sweep(t, 91 * 60_000, hostProc({ "/proc/500/ns/pid": failure(code), "/proc/500/status": failure(code) }));
    assert.equal(row.outcome, "released", `${code}: ${row.reason}`);
  }
});

test("W1-T18016 criterion 3: a slot the sweep cannot judge is reported as refused", t => {
  const unreadable = hostProc({ "/proc/900/ns/pid": failure("EACCES"), "/proc/900/status": failure("EACCES") });
  const stuck = sweep(t, 5 * 60_000, unreadable);
  assert.equal(stuck.row.outcome, "refused");
  assert.match(stuck.row.reason, /owner not proven gone: pid namespace probe: incomplete: unreadable process entries: 900/);
  assert.equal(stuck.kept, true);
  assert.equal(sweep(t, 5 * 60_000 - 1, unreadable).row.outcome, "kept");
});

test("W1-T18016 criterion 4: a namespace with a live init or an unresolved member keeps its slot", t => {
  const init = { "/proc/900/ns/pid": OWNER_NS, "/proc/900/status": "NSpid:\t900\t5\t1\n", "/proc/900/stat": stat("900", OWNER_START - 1) };
  const cases: Array<[string, ReservedTreeProbeHost, RegExp]> = [
    ["a live init", hostProc(init), /namespace init 900 start/],
    ["a member that exits before its status is read", hostProc({ "/proc/900/ns/pid": OWNER_NS }), /member found but init unreadable or absent|unreadable process entries: .*900/],
    ["an init that exits before its start is read", hostProc({ ...init, "/proc/900/stat": failure("ENOENT"), "/proc/900/status": "NSpid:\t900\t5\t1\n" }), /unreadable process entries: .*900/],
    ["a pid that answers again after its link vanished", hostProc({ "/proc/900/ns/pid": failure("ENOENT"), "/proc/900/status": "NSpid:\t900\t1\n",
      "/proc/900/cgroup": `0::/system.slice/docker-${OWNER.padEnd(64, "0")}.scope\n` }), /unreadable process entries: .*900/],
  ];
  for (const [name, host, reason] of cases) {
    const { row, kept } = sweep(t, 24 * 3_600_000, host);
    assert.notEqual(row.outcome, "released", name);
    assert.match(row.reason, reason, name);
    assert.equal(kept, true, `${name}: the record is byte-identical`);
  }
  // A holder seen alive is evidence, not doubt: a long silent run is never reported as stuck.
  const running = { ...init, "/proc/1/stat": stat("1", 10), "/proc/1/status": "NSpid:\t1\n", "/proc/901/stat": stat("901", OWNER_START),
    "/proc/901/status": "NSpid:\t901\t2\n", "/proc/901/cgroup": `0::/system.slice/docker-${OWNER.padEnd(64, "0")}.scope\n` };
  assert.equal(sweep(t, 24 * 3_600_000, hostProc(running)).row.outcome, "kept");
});

test("W1-T18016 criterion 5: a review proof that waits for a slot records the holder when the wait starts", async t => {
  const { dir } = ownedFixtureDir(t, "proof-slot-wait");
  const slots = join(dir, "slots"), state = join(dir, "instance", "state"), ledger = join(state, "ledger.ndjson");
  const cli = pinnedVitestCli(dir);
  for (const path of [slots, state, join(dir, ".config", "remudero"), dirname(cli)]) mkdirSync(path, { recursive: true });
  writeFileSync(join(dir, ".config", "remudero", "config.json"), JSON.stringify({ root: join(dir, "instance") }));
  writeFileSync(cli, 'console.log("proof finished");\n');
  for (const [key, value] of Object.entries({ HOME: dir, RMD_TEST_SLOT_DIR: slots, RMD_TEST_SLOTS: "1", RMD_TEST_SLOT_PARENT: undefined })) {
    const previous = process.env[key];
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  const waits = (): Array<Record<string, unknown>> => existsSync(ledger) ? readFileSync(ledger, "utf8").trim().split("\n")
    .map(line => JSON.parse(line) as Record<string, unknown>).filter(row => row.step === "test_slot.waiting") : [];
  const printed: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string) => { printed.push(String(chunk)); return true; });
  const prUrl = "https://github.com/acme/app/pull/180";
  const prove = () => reviewLanePr.run({ prUrl }, () =>
    asyncProofSpawnerWith(async () => ({ release() {} }))(process.execPath, [cli, "run"], dir, 5_000));

  assert.equal(await prove(), "proof finished\n");
  assert.deepEqual(waits(), [], "a proof that takes a free slot at once writes no wait");

  const blocker = acquireTestSlot("project-preflight");
  assert.equal(blocker.outcome, "acquired", blocker.note);
  const proof = prove();
  try {
    for (let turn = 0; turn < 200 && waits().length === 0; turn++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(waits().length, 1, "the row is written as the wait starts, while the slot is still held");
  } finally {
    blocker.release();
    await Promise.allSettled([proof]); // A failed assertion must not leave the proof waiting on a removed directory.
  }
  assert.equal(await proof, "proof finished\n");
  const [row] = waits();
  assert.match(String((row!.holders as string[])[0]), /^slot 1: pid \d+ on .* \(project-preflight\)/);
  assert.deepEqual([row!.label, row!.checkout, row!.pr_url, row!.task_id], ["review-vitest-proof", dir, prUrl, "SWEEP"]);
  assert.match(printed.join(""), /"step":"test_slot\.waiting"/, "the wait still reaches stderr");
});
