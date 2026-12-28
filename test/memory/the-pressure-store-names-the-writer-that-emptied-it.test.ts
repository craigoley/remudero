import assert from "node:assert/strict";
import { hostname } from "node:os";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { AdmissionPorts } from "#src/lib/host-memory-admission.js";
import {
  CONTAINER_PRESSURE_FILE, SWAP_STALL_HISTORY_MS, defaultShadowMemoryPorts, gatherShadowInputs,
  markPsiStartAdmitted, markStrictPsiStartAdmitted, type HostMemoryBudgetPolicy,
} from "#src/lib/host-memory-shadow.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const STORE = `${REPO_ROOT}/state/${CONTAINER_PRESSURE_FILE}`;
const NOW = 1_800_000_000_000;
const POLICY: HostMemoryBudgetPolicy = {
  mode: "enforce", hostReserveMib: 2048, containerReserveMib: 1024, swapInPagesPerSecMax: 256,
  psiSomeAvg10Max: 10, psiFullAvg10Max: 2, serveColdStartReserveMib: 7680, uncertaintyMarginMib: 256,
  daemonGrowthUnmeasuredMib: 1024, daemonGrowthMinSamples: 6, staleReadingMs: 600_000,
};
type Counts = { swap: number; container: number; psi: number };
interface Writer {
  pid: number; nspid: number[] | { unread: string }; hostname: string; bootId: string | { unread: string };
  processStart: string | { unread: string }; caller: string; now: number;
  read: Counts | null; written: Counts; appended: Counts; dropped: Counts | null; reason: string;
}
interface Store {
  swap: unknown[]; container: unknown[]; psi: Array<[number, number | null, 0 | 1, number | null, number | null]>;
  writer: Writer; previousWriter?: Writer;
}
const counts = (n: number): Counts => ({ swap: n, container: n, psi: n });

function world() {
  const files = new Map<string, string>();
  const rows: LedgerLine[] = [];
  const real = defaultShadowMemoryPorts();
  const ports: Pick<AdmissionPorts, keyof typeof real> = {
    ...real, clock: fixedClock(NOW), write: (_path, row) => rows.push(row), readTail: () => "",
    readLedger: () => undefined, daemonPid: () => undefined, instance: () => "pressure-test",
    estimate: () => 1024, typical: () => 1024, readStaticWork: () => ({ records: [] }), listProc: () => [],
    readFile: path => {
      if (files.has(path)) return files.get(path)!;
      if (["/proc/self/status", "/proc/self/stat", "/proc/1/stat", "/proc/self/cgroup", "/proc/sys/kernel/random/boot_id"].includes(path)) return real.readFile(path);
      if (path === "/proc/meminfo") return "MemAvailable: 12000000 kB\n";
      if (path === "/proc/vmstat") return "pswpin 100\noom_kill 0\n";
      if (path.endsWith("memory.stat")) return "pswpin 100\n";
      if (path.endsWith("memory.events")) return "high 0\n";
      if (path.endsWith("memory.current")) return "1000000";
      if (path.endsWith("memory.max")) return "12000000000";
      if (path.endsWith("memory.pressure") || path === "/proc/pressure/memory") return "some avg10=0\nfull avg10=0 avg60=0\n";
      throw Object.assign(new Error(`missing ${path}`), { code: "ENOENT" });
    },
    writeFile: (path, text, options) => {
      if (options?.exclusive && files.has(path)) throw Object.assign(new Error("exists"), { code: "EEXIST" });
      files.set(path, text);
    },
  };
  const observe = (strict = false) => gatherShadowInputs({ workerClass: "review", root: REPO_ROOT }, ports, POLICY, { strictEvidence: strict });
  const store = () => JSON.parse(files.get(STORE)!) as Store;
  return { files, rows, ports, observe, store };
}

test("W1-T10254: every pressure store write records its writer", () => {
  const w = world();
  w.observe();
  const first = w.store().writer;
  assert.ok(first, "a newly created store records its actual process");
  assert.equal(first.pid, process.pid);
  assert.equal(first.hostname, hostname());
  assert.match(first.bootId as string, /^[0-9a-f-]{36}$/i);
  assert.match(first.processStart as string, /^proc:\d+$/);
  assert.ok(Array.isArray(first.nspid) && first.nspid.includes(process.pid));
  assert.equal(first.caller, "readContainerPressure");
  assert.equal(first.now, NOW);
  assert.equal(first.read, null, "an errno reader cannot claim it saw an empty history");
  assert.deepEqual(first.written, counts(1));
  assert.equal(first.reason, "ENOENT");
  assert.equal(w.store().previousWriter, undefined);
  w.ports.clock = fixedClock(NOW + 1000);
  assert.equal(markPsiStartAdmitted(w.ports, REPO_ROOT, NOW), true);
  const marked = w.store();
  assert.deepEqual(marked.previousWriter, first);
  assert.equal(marked.writer.caller, "markPsiStart");
  assert.equal(marked.writer.now, NOW + 1000, "the writer clock is distinct from the marked sample's stamp");
  assert.deepEqual(marked.writer.read, counts(1));
  assert.deepEqual(marked.writer.written, counts(1));
  assert.deepEqual(marked.writer.appended, counts(0));
  assert.deepEqual(marked.writer.dropped, counts(0));
  assert.equal(marked.psi[0]![2], 1);
  w.observe();
  assert.deepEqual(w.store().previousWriter, marked.writer);
  assert.deepEqual(w.store().writer.appended, counts(1));
  assert.deepEqual(w.store().writer.read, counts(1));
  assert.deepEqual(w.store().writer.written, counts(2));
  w.ports.clock = fixedClock(NOW + 2000);
  const strict = w.observe(true).strictEvidence;
  assert.ok(strict?.marker);
  assert.equal(markStrictPsiStartAdmitted(w.ports, REPO_ROOT, strict.marker).kind, "recorded");
  assert.equal(w.store().writer.caller, "markPsiStart");
  assert.deepEqual(w.store().writer.read, counts(3));
  assert.deepEqual(w.store().writer.written, counts(3));
  assert.deepEqual(w.rows, []);

  // Unreadable identity files cannot change the observation or marker's result.
  for (const path of ["/proc/self/status", "/proc/self/stat", "/proc/sys/kernel/random/boot_id"]) w.files.set(path, "malformed");
  w.observe();
  assert.deepEqual(w.store().writer.nspid, { unread: "malformed" });
  assert.deepEqual(w.store().writer.processStart, { unread: "malformed" });
  assert.deepEqual(w.store().writer.bootId, { unread: "malformed" });
  const read = w.ports.readFile;
  w.ports.readFile = path => {
    if (["/proc/self/status", "/proc/self/stat", "/proc/sys/kernel/random/boot_id"].includes(path)) {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    return read(path);
  };
  w.observe();
  assert.deepEqual(w.store().writer.nspid, { unread: "EACCES" });
  assert.deepEqual(w.store().writer.processStart, { unread: "EACCES" });
  assert.deepEqual(w.store().writer.bootId, { unread: "EACCES" });
});

test("W1-T10254: a write that empties the history names its writer in one row", () => {
  const w = world();
  w.observe();
  const previous = w.store().writer;
  // A legacy marker can rewrite histories filtered out by the maintained reader.
  const damaged = w.store();
  damaged.swap = [[NOW, "invalid", 0]];
  damaged.container = [[NOW, "invalid", 0]];
  w.files.set(STORE, JSON.stringify(damaged));
  assert.equal(markPsiStartAdmitted(w.ports, REPO_ROOT, NOW), true);
  assert.equal(w.store().swap.length, 0);
  assert.equal(w.store().container.length, 0);
  const shrunk = w.rows.filter(row => row.step === "memory_budget.pressure_store_shrunk");
  assert.equal(shrunk.length, 1);
  assert.deepEqual(shrunk[0]!.previousWriter, previous);
  assert.deepEqual(shrunk[0]!.writer, w.store().writer);
  assert.deepEqual(shrunk[0]!.before, counts(1));
  assert.deepEqual(shrunk[0]!.after, { swap: 0, container: 0, psi: 1 });
  assert.equal(shrunk[0]!.oldest, NOW);
  assert.equal(shrunk[0]!.newest, NOW);
  assert.equal(shrunk[0]!.reason, "malformed");
  w.observe();
  assert.equal(w.rows.length, 1, "a subsequent append emits no shrink row");

  const original = w.files.get(STORE)!;
  const read = w.ports.readFile;
  w.ports.readFile = path => {
    if (path === STORE) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return read(path);
  };
  w.observe();
  assert.equal(w.files.get(STORE), original, "errno readers retain the create-only rule");
  assert.equal(w.rows.length, 1, "an unsuccessful write emits no shrink row");
  w.ports.readFile = read;

  const capped = w.store();
  capped.swap = Array.from({ length: 4098 }, () => [NOW, 0, 0]);
  w.files.set(STORE, JSON.stringify(capped));
  w.observe();
  assert.equal(w.store().swap.length, 4096);
  assert.equal(w.store().writer.reason, "cap");
  assert.equal(w.rows.length, 2, "dropping more than one appended entry emits just one row");
  assert.deepEqual(w.store().writer.dropped, { swap: 3, container: 0, psi: 0 });

  const diagnostics: string[] = [];
  w.ports.write = () => { throw new Error("ledger unavailable"); };
  w.ports.stderr = line => diagnostics.push(line);
  const malformed = w.store();
  malformed.swap = [[NOW, "human-edited-invalid-rate", 0]];
  w.files.set(STORE, JSON.stringify(malformed));
  assert.equal(markPsiStartAdmitted(w.ports, REPO_ROOT, NOW), true, "a failed diagnostic sink does not change marking");
  assert.equal(w.store().swap.length, 0);
  assert.deepEqual(diagnostics, ["pressure store shrink ledger: ledger unavailable"]);
});

test("W1-T10254: a writer whose clock runs ahead names the window as the cause", () => {
  const w = world();
  w.observe();
  w.ports.clock = fixedClock(NOW + 1000);
  w.observe();
  const previous = w.store().writer;
  const ahead = NOW + SWAP_STALL_HISTORY_MS + 2000;
  w.ports.clock = fixedClock(ahead);
  w.observe();
  assert.equal(w.rows.length, 1);
  const row = w.rows[0]!;
  assert.equal(row.step, "memory_budget.pressure_store_shrunk");
  assert.equal(row.reason, "window");
  assert.equal(row.now, ahead);
  assert.deepEqual(row.previousWriter, previous);
  assert.deepEqual(row.writer, w.store().writer);
  assert.equal(w.store().writer.caller, "readContainerPressure");
  assert.equal(w.store().writer.now, ahead);
  assert.deepEqual(row.before, counts(2));
  assert.deepEqual(row.after, counts(1));
  assert.deepEqual(w.store().writer.dropped, counts(2));
  assert.deepEqual(w.store().writer.appended, counts(1));
  assert.equal(row.oldest, NOW);
  assert.equal(row.newest, NOW + 1000);
  w.observe();
  assert.equal(w.rows.length, 1);
});
