import { opendirSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { systemClock, type Clock } from "./clock.js";

/** W1-T2952: the bounded `/proc` census that decides whether any live process still works inside a dead
 *  fix round's worktree. W1-T10389 moved it out of src/run-task.ts so its own suite can import it without
 *  joining run-task's importers, and taught it to judge a pid whose cwd it may not read instead of
 *  answering `unknown` for the whole census on the first one. */
export interface ProcessCwdCensusDeps {
  readNextPid?: () => string | null;
  readCwd?: (pid: string) => string;
  /** W1-T15026: skip an unreadable pid 1 with no parent, the namespace's own init (a sandbox's launcher), whose
   *  children are scanned themselves. Opt-in: the dead-fix-owner callers keep their fail-closed answer. */
  skipNamespaceInit?: boolean;
  /** W1-T10389: a pid's `/proc/<pid>/status` text, for its real uid and PPid. It defaults to `/proc` only
   *  when the pids come from `/proc` too; a caller that supplies its own pids and no status reader gets an
   *  unreadable status, so a synthetic process table never reads the real one. */
  readStatus?: (pid: string) => string;
  /** W1-T11659: a pid's `/proc/<pid>/cmdline` text (NUL-separated argv). Same default rule as `readStatus`. */
  readCmdline?: (pid: string) => string;
  /** W1-T11659: a pid's `/proc/<pid>/cgroup` text. Same default rule as `readStatus`. */
  readCgroup?: (pid: string) => string;
  /** A pid's `/proc/<pid>/comm` text. Defaults to a proc read only for a pid table from /proc. */
  readComm?: (pid: string) => string;
  /** The namespace from the owner's sibling run lock. A supplied process table reads locks only through this port. */
  readOwnerPidNs?: (ownerPath: string) => OwnerPidNsRead;
  /** Defaults to the kernel's `/proc/self/ns/pid` link. */
  readOwnPidNs?: () => string | undefined;
  /** This process's container, when it sees the whole of it. Defaults to {@link readWholeContainerId}. */
  readOwnContainerId?: () => string | undefined;
  /** W1-T10389: the daemon's own real uid; defaults to `process.getuid()`. */
  ownUid?: number;
  /** W1-T10389: told why an unreadable cwd still answered `unknown`, so the decline row can name it. */
  onUnreadable?: (detail: UnreadableCwdDetail) => void;
  clock?: Pick<Clock, "now">;
  maxEntries?: number;
  wallMs?: number;
}

type OwnerPidNsRead = { kind: "absent" } | { kind: "namespaceless" } | { kind: "namespace"; pidNs: string; containerId?: string };

/** W1-T10389: how a pid's real uid relates to the daemon's. */
export type CwdOwnerUid = "same" | "foreign" | "unreadable";

/** W1-T10389 design 1: which pid, which errno, and (on the daemon's own uid) where the ancestor walk stopped. */
export interface UnreadableCwdDetail {
  pid: number;
  errno: string;
  uid: CwdOwnerUid;
  comm?: string;
  walk?: "ppid_unreadable" | "cycle" | "reached_init" | "ancestor_exited" | "ancestor_error";
  ancestorPid?: number;
  ancestorErrno?: string;
}

export type ProcessCwdCensus = (
  | { state: "clear"; scanned: number }
  | { state: "occupied"; scanned: number; pid: number; via?: number }
  | { state: "unknown"; scanned: number; reason: "proc_absent" | "proc_unavailable" | "cwd_unreadable" | "entry_bound" | "wall_bound" }
  | { state: "unknown"; scanned: 0; reason: "foreign_pid_namespace"; ownerPidNs: string | null }
) & { skippedForeign?: number; skippedUserManagers?: number; attributed?: number; attributedVia?: number[] };

const FIX_OWNER_PROC_ENTRY_BOUND = 4_096;
const FIX_OWNER_PROC_WALL_MS = 100;

export function pathIsAtOrBelow(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

/** The real uid (first field of `Uid:`) and the PPid of a `/proc/<pid>/status` text; null when absent. */
function statusField(status: string, field: "Uid" | "PPid"): number | null {
  const match = new RegExp(`^${field}:\\s+(\\d+)`, "m").exec(status);
  return match ? Number(match[1]) : null;
}

const USER_MANAGER_CMDLINE = "/usr/lib/systemd/systemd\0--user";

/** W1-T11659: true only when every identity fact is readable and exact: argv is the per-user systemd manager
 *  and cgroup v2 places it in that uid's `user@<uid>.service/init.scope`. A failed read is not verified. */
function isVerifiedUserManager(
  pid: string, uid: number, readCmdline: (pid: string) => string, readCgroup: (pid: string) => string,
): boolean {
  let cmdline: string;
  let cgroup: string;
  try {
    cmdline = readCmdline(pid);
    cgroup = readCgroup(pid);
  } catch (identityError) {
    // Unreadable identity is not identity: the caller keeps the fail-closed `unknown` path.
    void identityError;
    return false;
  }
  if (cmdline !== USER_MANAGER_CMDLINE && cmdline !== `${USER_MANAGER_CMDLINE}\0`) return false;
  const unified = cgroup.split("\n").filter((line) => line.startsWith("0::"));
  return unified.length === 1
    && unified[0] === `0::/user.slice/user-${uid}.slice/user@${uid}.service/init.scope`;
}

function errnoOf(e: unknown): string {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && code ? code : "unknown";
}

function readOwnerLockPidNs(ownerPath: string): OwnerPidNsRead {
  try {
    // RunLockInfo is written atomically to this sibling path by the worktree owner.
    const record = JSON.parse(readFileSync(`${ownerPath}.lock`, "utf8")) as { pidNs?: unknown; containerId?: unknown } | null;
    const pidNs = record?.pidNs;
    if (typeof pidNs !== "string" || pidNs.length === 0) return { kind: "namespaceless" };
    const containerId = record?.containerId;
    return { kind: "namespace", pidNs, ...(typeof containerId === "string" && containerId ? { containerId } : {}) };
  } catch (error) {
    // An unreadable or malformed lock cannot establish the owner's namespace.
    return errnoOf(error) === "ENOENT" ? { kind: "absent" } : { kind: "namespaceless" };
  }
}

/** The id of the Docker container this process runs in, from the hostname file Docker mounts into it. A restart keeps the
 *  id and a new container gets another. Undefined outside Docker, where no id is invented. */
export function readContainerId(read: (path: string) => string = (path) => readFileSync(path, "utf8")): string | undefined {
  try {
    return /\/containers\/([0-9a-f]{64})\/hostname /.exec(read("/proc/self/mountinfo"))?.[1];
  } catch (error) {
    // No mount table, no container to name.
    void error;
    return undefined;
  }
}

/** {@link readContainerId}, only for a process whose `/proc` shows the whole container. An unprivileged sandbox needs its own
 *  user namespace to get its own pid namespace, so the identity uid map proves this process is in neither. */
export function readWholeContainerId(read: (path: string) => string = (path) => readFileSync(path, "utf8")): string | undefined {
  try {
    if (!/^\s*0\s+0\s+4294967295\s*$/.test(read("/proc/self/uid_map"))) return undefined;
  } catch (error) {
    // An unproven view is not the whole container.
    void error;
    return undefined;
  }
  return readContainerId(read);
}

function readOwnPidNamespace(read = (): string | undefined => readlinkSync("/proc/self/ns/pid")): string | undefined {
  try {
    return read();
  } catch (error) {
    // Without a local namespace to compare, keep the existing process probe.
    void error;
    return undefined;
  }
}

export function readBoundedProcessCwdCensus(
  ownerPath: string,
  deps: ProcessCwdCensusDeps = {},
): ProcessCwdCensus {
  const readOwnerPidNs = deps.readOwnerPidNs ?? (deps.readNextPid ? undefined : readOwnerLockPidNs);
  const owner = readOwnerPidNs?.(ownerPath);
  // A lock with no namespace (pre-W1-T14319, off Linux, or unreadable) keeps the census answer,
  // so the reaper still reaps aged dead-owner debris (W1-T156, W1-T175, W1-T381).
  if (owner?.kind === "namespace") {
    const ownPidNs = readOwnPidNamespace(deps.readOwnPidNs);
    // A process in a sibling PID namespace can be invisible to this /proc. One container is no sibling of itself: a restart
    // ends every process of its old namespace, and a sandbox still in it is visible here, so the scan below decides.
    const sameContainer = () => owner.containerId !== undefined &&
      owner.containerId === (deps.readOwnContainerId ?? (deps.readNextPid ? () => undefined : readWholeContainerId))();
    if (ownPidNs !== undefined && owner.pidNs !== ownPidNs && !sameContainer()) {
      return { state: "unknown", scanned: 0, reason: "foreign_pid_namespace", ownerPidNs: owner.pidNs };
    }
  }

  const clock = deps.clock ?? systemClock;
  const now = () => clock.now();
  const maxEntries = deps.maxEntries ?? FIX_OWNER_PROC_ENTRY_BOUND;
  const wallMs = deps.wallMs ?? FIX_OWNER_PROC_WALL_MS;
  const started = now();
  let procDir: ReturnType<typeof opendirSync> | undefined;
  let readNextPid = deps.readNextPid;
  const pidsFromProc = !readNextPid;
  try {
    if (!readNextPid) {
      try {
        procDir = opendirSync("/proc");
      } catch (procError) {
        const errno = errnoOf(procError);
        // A host without /proc has no census; denied or failed access cannot prove absence.
        const reason = errno === "ENOENT" || errno === "ENOTDIR" ? "proc_absent" : "proc_unavailable";
        return { state: "unknown", scanned: 0, reason };
      }
      readNextPid = () => procDir!.readSync()?.name ?? null;
    }
    const readCwd = deps.readCwd ?? ((pid: string) => readlinkSync(join("/proc", pid, "cwd")));
    const readStatus = deps.readStatus ?? (pidsFromProc
      ? (pid: string) => readFileSync(join("/proc", pid, "status"), "utf8")
      : () => {
        throw Object.assign(new Error("no status reader for a supplied process table"), { code: "ENOSYS" });
      });
    const noReader = (what: string) => () => {
      throw Object.assign(new Error(`no ${what} reader for a supplied process table`), { code: "ENOSYS" });
    };
    const readCmdline = deps.readCmdline ?? (pidsFromProc
      ? (pid: string) => readFileSync(join("/proc", pid, "cmdline"), "utf8")
      : noReader("cmdline"));
    const readCgroup = deps.readCgroup ?? (pidsFromProc
      ? (pid: string) => readFileSync(join("/proc", pid, "cgroup"), "utf8")
      : noReader("cgroup"));
    const readComm = deps.readComm ?? (pidsFromProc
      ? (pid: string) => readFileSync(join("/proc", pid, "comm"), "utf8")
      : undefined);
    const ownUid = deps.ownUid ?? (typeof process.getuid === "function" ? process.getuid() : undefined);
    let scanned = 0;
    // W1-T10389 design 6: ancestor reads count against the same entry bound as the pids they explain.
    let walked = 0;
    let skippedForeign = 0;
    let skippedUserManagers = 0;
    const attributedVia: number[] = [];
    const finish = (result: ProcessCwdCensus): ProcessCwdCensus => ({
      ...result,
      ...(skippedForeign > 0 ? { skippedForeign } : {}),
      ...(skippedUserManagers > 0 ? { skippedUserManagers } : {}),
      ...(attributedVia.length > 0 ? { attributed: attributedVia.length, attributedVia } : {}),
    });
    const unreadable = (detail: UnreadableCwdDetail): ProcessCwdCensus => {
      if (readComm && deps.onUnreadable) {
        try {
          const comm = readComm(String(detail.pid));
          detail.comm = comm.endsWith("\n") ? comm.slice(0, -1) : comm;
        } catch (commError) {
          // A failed name lookup leaves the original cwd error as the diagnostic.
          void commError;
        }
      }
      deps.onUnreadable?.(detail);
      return finish({ state: "unknown", scanned, reason: "cwd_unreadable" });
    };
    for (;;) {
      if (now() - started > wallMs) return finish({ state: "unknown", scanned, reason: "wall_bound" });
      let entry: string | null;
      try {
        entry = readNextPid();
      } catch {
        return finish({ state: "unknown", scanned, reason: "proc_unavailable" });
      }
      if (entry === null) return finish({ state: "clear", scanned });
      if (!/^\d+$/.test(entry)) continue;
      if (scanned + walked >= maxEntries) return finish({ state: "unknown", scanned, reason: "entry_bound" });
      scanned += 1;
      let cwd: string;
      try {
        cwd = readCwd(entry);
      } catch (e) {
        const errno = errnoOf(e);
        if (errno === "ENOENT") continue;
        // W1-T10389 design 2: only a pid whose uid is readable can be told apart from a fleet worker.
        let status: string;
        try {
          status = readStatus(entry);
        } catch (statusError) {
          // The uid was not established, even if status vanished after the denied cwd read.
          void statusError;
          return unreadable({ pid: Number(entry), errno, uid: "unreadable" });
        }
        const uid = statusField(status, "Uid");
        if (uid === null || ownUid === undefined) return unreadable({ pid: Number(entry), errno, uid: "unreadable" });
        if (errno !== "EACCES" && errno !== "EPERM") {
          return unreadable({ pid: Number(entry), errno, uid: uid === ownUid ? "same" : "foreign" });
        }
        if (uid !== ownUid) {
          // A fleet worker runs as the daemon's own uid, so a foreign pid cannot be the owner.
          skippedForeign += 1;
          continue;
        }
        if (deps.skipNamespaceInit && entry === "1" && statusField(status, "PPid") === 0) continue;
        // W1-T11659: the per-user systemd manager is infrastructure, not a worker; skip it only on exact identity.
        if (statusField(status, "PPid") === 1 && isVerifiedUserManager(entry, uid, readCmdline, readCgroup)) {
          skippedUserManagers += 1;
          continue;
        }
        // W1-T10389 design 6: a same-uid pid the census may not read is a sandbox in a child user namespace;
        // its nearest readable ancestor (the launcher outside the sandbox) runs in the workspace it serves.
        const seen = new Set<number>([Number(entry)]);
        let parent = statusField(status, "PPid");
        let decided: { kind: "readable"; pid: number; cwd: string } | undefined;
        for (;;) {
          if (parent === null) return unreadable({ pid: Number(entry), errno, uid: "same", walk: "ppid_unreadable" });
          if (parent < 1) return unreadable({ pid: Number(entry), errno, uid: "same", walk: "reached_init" });
          if (seen.has(parent)) return unreadable({ pid: Number(entry), errno, uid: "same", walk: "cycle" });
          if (now() - started > wallMs) return finish({ state: "unknown", scanned, reason: "wall_bound" });
          if (scanned + walked >= maxEntries) return finish({ state: "unknown", scanned, reason: "entry_bound" });
          walked += 1;
          seen.add(parent);
          try {
            decided = { kind: "readable", pid: parent, cwd: readCwd(String(parent)) };
            break;
          } catch (ancestorError) {
            // Not erased: EACCES/EPERM walk on to the next ancestor; every other errno fails closed with its cause.
            const ancestorErrno = errnoOf(ancestorError);
            if (ancestorErrno === "ENOENT") return unreadable({ pid: Number(entry), errno, uid: "same", walk: "ancestor_exited" });
            if (ancestorErrno !== "EACCES" && ancestorErrno !== "EPERM") {
              return unreadable({ pid: Number(entry), errno, uid: "same", walk: "ancestor_error" });
            }
          }
          if (parent === 1) return unreadable({ pid: Number(entry), errno, uid: "same", walk: "reached_init" });
          let parentStatus: string;
          try {
            parentStatus = readStatus(String(parent));
          } catch (parentStatusError) {
            // Preserve the child's cwd errno; name the ancestor's status failure separately.
            return unreadable({
              pid: Number(entry), errno, uid: "same", walk: "ppid_unreadable",
              ancestorPid: parent, ancestorErrno: errnoOf(parentStatusError),
            });
          }
          parent = statusField(parentStatus, "PPid");
        }
        attributedVia.push(decided.pid);
        if (pathIsAtOrBelow(decided.cwd, ownerPath)) {
          return finish({ state: "occupied", scanned, pid: Number(entry), via: decided.pid });
        }
        continue;
      }
      if (pathIsAtOrBelow(cwd, ownerPath)) {
        return finish({ state: "occupied", scanned, pid: Number(entry) });
      }
    }
  } finally {
    try {
      procDir?.closeSync();
    } catch (e) {
      const error = String(e);
      void error;
    }
  }
}

/** W1-T10389 design 1/3/6: the `process_probe_reason` a decline row carries. Undefined when the census
 *  has nothing to say beyond its state, so a plain clear or direct occupancy keeps today's row. */
export function describeProcessCwdProbe(census: ProcessCwdCensus, detail?: UnreadableCwdDetail): string | undefined {
  const counts = [
    ...(census.skippedForeign ? [`skipped_foreign=${census.skippedForeign}`] : []),
    ...(census.skippedUserManagers ? [`skipped_user_manager=${census.skippedUserManagers}`] : []),
    ...(census.attributed ? [`attributed=${census.attributed}`] : []),
    ...(census.attributedVia?.length ? [`attributed_via=${census.attributedVia.join(",")}`] : []),
  ];
  if (census.state === "unknown") {
    if (census.reason === "foreign_pid_namespace") {
      return [census.reason, `owner_pid_ns=${census.ownerPidNs ?? "none"}`, ...counts].join(" ");
    }
    if (census.reason !== "cwd_unreadable" || !detail) return [census.reason, ...counts].join(" ");
    const walk = detail.walk ? ` walk=${detail.walk}` : "";
    const ancestor = detail.ancestorPid !== undefined
      ? ` ancestor_pid=${detail.ancestorPid} ancestor_errno=${detail.ancestorErrno}` : "";
    if (detail.comm !== undefined) counts.push(`comm=${detail.comm}`);
    return [`cwd_unreadable pid=${detail.pid} errno=${detail.errno} uid=${detail.uid}${walk}${ancestor}`, ...counts].join(" ");
  }
  if (census.state === "occupied" && census.via !== undefined) {
    return [`attributed pid=${census.pid} via=${census.via}`, ...counts].join(" ");
  }
  return counts.length > 0 ? [census.state, ...counts].join(" ") : undefined;
}
