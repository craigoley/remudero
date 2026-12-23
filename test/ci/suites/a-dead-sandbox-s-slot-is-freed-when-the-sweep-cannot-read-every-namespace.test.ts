// @not-a-rule-suite: a unit test of the host slot sweep over fixture /proc tables; it walks no repository population
/**
 * W1-T17038 — the host sweep frees a dead sandbox's test slot although its user cannot read every namespace link.
 *
 * OBSERVED 2026-12-16 01:22Z: all three fleet test slots were held by ended preflights, one for 58 hours, and every
 * build and fix round waited out its 45-minute bound. The per-minute sweep kept all three. Its namespace proof refused
 * the host's whole procfs over one mountinfo line ("net:[4026532483] /run/docker/netns/... - nsfs", a root with no
 * leading slash), and behind that, 214 of 297 processes belonged to other users and read as incomplete.
 *
 * INVARIANT unproven-process-keeps-the-slot: an unread process not shown to be outside the owner's container keeps the hold.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  INITIAL_PID_NAMESPACE, probeRecordedPidNamespace, sweepEndedNamespaceTestSlots, verifyProcfsView,
  type ContainerCensus, type ProcfsView, type ReservedTreeProbeHost, type TestSlotHolder,
} from "#src/lib/test-slot.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const NOW = Date.parse("2026-12-16T01:22:54.000Z");
const clock = { now: () => NOW, date: () => new Date(NOW), iso: () => new Date(NOW).toISOString() };
const OWNER_CONTAINER = "5ac251ccfe74f1a6437c077bca7d2958f916ea1f60894339fd533de185577f26";
const CLOUDFLARED = "6c0ab417b94a96877edda88b0f832680899906145b657941dfb4af96cdca514d";
const scope = (container: string) => `0::/system.slice/docker-${container}.scope\n`;
const failure = (code: string) => Object.assign(new Error(`${code}: permission denied`), { code });
const denied = failure("EACCES");
const stat = (pid: string, start: string) => `${pid} (p) S ${Array(18).fill("0").join(" ")} ${start}\n`;

/** slot-2.json as it stood: a sandboxed preflight of the wreckterra daemon's container, which is still running. */
const holder = (extra: Partial<TestSlotHolder> = {}): TestSlotHolder => ({
  pid: 2, host: "5ac251ccfe74", bootId: "a30a056d", startedAt: "2026-12-15T20:54:13.644Z", heartbeatAt: "2026-12-15T20:54:13.654Z",
  label: "project-preflight", ownerNonce: "e16a4937", processStart: "proc:261437147", concurrency: 2,
  pidNs: "pid:[4026532683]", ownerUid: 1000, ...extra,
});

const MOUNTS = [
  "21 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw",
  "22 21 0:22 / /proc rw,nosuid,nodev,noexec,relatime - proc proc rw",
  "477 35 0:5 net:[4026532483] /run/docker/netns/e579c864d797 rw shared:391 - nsfs nsfs rw",
];
const view = (mounts: string[] = MOUNTS): ProcfsView => ({ mountinfo: `${mounts.join("\n")}\n`, procDev: "0:22", procMagic: 0x9fa0,
  selfLink: "77", selfPid: 77, selfStatus: "NSpid:\t77\n" });

/** The host as the sweep's non-root user sees it: root's processes and cloudflared's init hide their namespace links. */
function hostProc(files: Record<string, string | Error> = {}, mounts?: string[]): ReservedTreeProbeHost {
  const proc: Record<string, string | Error> = {
    "/proc/self/ns/pid": INITIAL_PID_NAMESPACE, "/proc/self/status": "NSpid:\t77\n",
    "/proc/1/ns/pid": denied, "/proc/1/status": "NSpid:\t1\n",
    "/proc/2271/ns/pid": denied, "/proc/2271/status": "Name:\tcloudflared\nNSpid:\t2271\t1\n", "/proc/2271/stat": stat("2271", "3144"),
    "/proc/2271/cgroup": scope(CLOUDFLARED),
    "/proc/2290/ns/pid": denied, "/proc/2290/status": "NSpid:\t2290\t14\n", "/proc/2290/cgroup": scope(CLOUDFLARED),
    "/proc/873272/ns/pid": "pid:[4026532611]", "/proc/873272/status": "NSpid:\t873272\t1\n", ...files,
  };
  return {
    platform: "linux", bootId: "a30a056d", procfsView: () => view(mounts),
    list: () => [...new Set(Object.keys(proc).map(path => path.split("/")[2]!))],
    read: path => {
      const value = proc[path] ?? failure("ENOENT");
      if (value instanceof Error) throw value;
      return value;
    },
  };
}

function sweep(t: TestContext, host: ReservedTreeProbeHost, held = holder()) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17038-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "slot-2.json"), text = JSON.stringify(held);
  const prior = process.umask(0o022);
  try { writeFileSync(path, text, { mode: 0o644 }); } finally { process.umask(prior); }
  // The owner's container is running, so the docker census can never prove this owner gone.
  const containerCensus = (): ContainerCensus => ({ complete: true, ids: [OWNER_CONTAINER, CLOUDFLARED], hostnames: ["5ac251ccfe74", "6c0ab417b94a"] });
  const [row] = sweepEndedNamespaceTestSlots(dir, { host, hostname: () => "azure-vm", bootId: () => "a30a056d",
    pidNamespace: () => INITIAL_PID_NAMESPACE, clock, containerCensus, log: () => {} });
  return { row: row!, kept: existsSync(path) && readFileSync(path, "utf8") === text };
}

test("W1-T17038 criterion 1: a docker network namespace mount does not make the host's procfs unproven", () => {
  assert.equal(verifyProcfsView(view()), undefined);
  for (const [name, line] of [
    ["a namespace root on another filesystem", "477 35 0:5 net:[4026532483] /run/x rw - ext4 /dev/sda1 rw"],
    ["a namespace root with no number", "477 35 0:5 net:[] /run/x rw - nsfs nsfs rw"],
    ["a relative root", "477 35 0:5 relative /run/x rw - nsfs nsfs rw"],
  ]) assert.match(verifyProcfsView(view([...MOUNTS.slice(0, 2), line!])) ?? "", /malformed mountinfo line 3/, name);
});

test("W1-T17038 criterion 2: the sweep frees an ended sandbox's slot while its container runs and other users' links are unreadable", t => {
  const { row, kept } = sweep(t, hostProc());
  assert.equal(row.outcome, "released", row.reason);
  assert.equal(kept, false);
});

test("W1-T17038 criterion 3: an unread process not shown to be outside the owner's container keeps the slot", t => {
  const init = { "/proc/900/ns/pid": denied, "/proc/900/status": "NSpid:\t900\t5\t1\n", "/proc/900/stat": stat("900", "261437140"),
    "/proc/900/cgroup": scope(OWNER_CONTAINER) };
  const cases: Array<[string, ReservedTreeProbeHost, TestSlotHolder?]> = [
    ["an init in the owner's container", hostProc(init)],
    ["the owner itself, not an init", hostProc({ ...init, "/proc/900/status": "NSpid:\t900\t6\t2\n" })],
    ["an init whose cgroup is unreadable", hostProc({ ...init, "/proc/900/cgroup": denied })],
    ["an init whose cgroup names no container", hostProc({ ...init, "/proc/900/cgroup": "0::/user.slice\n" })],
    ["an init whose cgroup names two containers", hostProc({ ...init, "/proc/900/cgroup": `${scope(CLOUDFLARED)}${scope(OWNER_CONTAINER)}` })],
    ["an unreadable status", hostProc({ ...init, "/proc/900/status": denied })],
    ["a status with no NSpid", hostProc({ ...init, "/proc/900/status": "Name:\tp\n" })],
    // W1-T18016: a process gone on every read no longer keeps the slot; one whose pid still answers does.
    ["a process whose link vanished while its status names an init", hostProc({ ...init, "/proc/900/ns/pid": failure("ENOENT") })],
    ["an owner host that is not a container id", hostProc(), holder({ host: "azure-vm-2" })],
  ];
  for (const [name, host, held] of cases) {
    const { row, kept } = sweep(t, host, held);
    assert.equal(row.outcome, "kept", name);
    assert.match(row.reason, /pid namespace probe: incomplete: unreadable process entries/, name);
    assert.equal(kept, true, `${name}: the record is byte-identical`);
  }
  // A readable init that is the recorded namespace's own, and older than the owner, is a live owner.
  const live = hostProc({ ...init, "/proc/900/ns/pid": "pid:[4026532683]" });
  assert.equal(probeRecordedPidNamespace(holder(), live).state, "live");
  assert.equal(sweep(t, live).kept, true);
});
