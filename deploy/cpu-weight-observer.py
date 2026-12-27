"""Keep CPU-weight write attribution across host watchdog invocations."""

from contextlib import closing, contextmanager, ExitStack
import ctypes
from datetime import datetime
import fcntl
import gzip
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import time
import uuid


CGROUP_WEIGHT = re.compile(
    r"/sys/fs/cgroup/(?:system[.]slice/docker-[a-f0-9]{64}[.]scope|docker/[a-f0-9]{64})/cpu[.]weight"
)
EVENT = struct.Struct("=IBBHQii")
CREDENTIALS = struct.Struct("=iII")
FAN_CLOEXEC = 0x00000001
FAN_NONBLOCK = 0x00000002
FAN_CLASS_CONTENT = 0x00000004
FAN_UNLIMITED_QUEUE = 0x00000010
FAN_MODIFY = 0x00000002
FAN_OPEN_PERM = 0x00010000
FAN_Q_OVERFLOW = 0x00004000
FANOTIFY_METADATA_VERSION = 3
REQUEST_TIMEOUT = 1
CLIENT_TIMEOUT = 10
MESSAGE_LIMIT = 65536
WATCH_LIMIT = 128


def checked_path(path):
    if not CGROUP_WEIGHT.fullmatch(path) or os.path.realpath(path) != path:
        raise ValueError("unsupported CPU-weight path")
    return Path(path)


def inode(stat):
    return stat.st_dev, stat.st_ino


def queue_name(key):
    return f"cpu-weight-{key[0]}-{key[1]}"


def write_json(path, data):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        try:
            json.dump(data, tmp)
            tmp.flush()
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def valid_weight(weight):
    return type(weight) is int and 1 <= weight <= 10000


def newest_lines(source):
    cursor = source.seek(0, 2)
    carry = b""
    while cursor:
        size = min(cursor, 64 * 1024)
        cursor -= size
        source.seek(cursor)
        carry, *lines = (source.read(size) + carry).split(b"\n")
        yield from reversed(lines)
    yield carry

EVENTS = (b'"flow.allocation"', b'"daemon.tick"', b'"daemon.cycle_phases"')
ROTATION = re.compile(r"ledger[.]\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z[.]ndjson(?:[.]gz)?")

def relevant(line):
    return any(event in line for event in EVENTS)

def recent_lines(ledger):
    if not ledger:
        return
    try:
        with open(ledger, "rb") as source:
            yield from filter(relevant, newest_lines(source))
    except FileNotFoundError:
        pass  # The archive scan below still finds a decision moved by rotation.
    # Rotation publishes the archive before replacing the live file. Discover archives after
    # reading live so a concurrent rotation cannot move a decision past both reads.
    directory = os.path.dirname(ledger)
    names = sorted((name for name in os.listdir(directory) if ROTATION.fullmatch(name)), reverse=True)
    for name in names:
        path = os.path.join(directory, name)
        if name.endswith(".gz"):
            # Gzip rotations cannot seek backwards. Keep only the records the tuner reads.
            with gzip.open(path, "rb") as source:
                yield from reversed(list(filter(relevant, source)))
        else:
            with open(path, "rb") as source:
                yield from filter(relevant, newest_lines(source))

def enforced_lanes(ledger):
    allocation = None
    cycle_ms = 0
    with closing(recent_lines(ledger)) as lines:
        for line in lines:
            row = json.loads(line)
            if not isinstance(row, dict):
                continue
            if allocation is None and row.get("step") == "flow.allocation":
                if row.get("mode") != "enforce" or not row.get("run_id"):
                    return {}
                allocation = row
            elif allocation is None and row.get("step") == "daemon.cycle_phases":
                observed = row.get("total_ms")
                if type(observed) is int and observed > 0:
                    cycle_ms = observed
            elif allocation and row.get("step") == "daemon.tick" and row.get("run_id") == allocation["run_id"]:
                at = datetime.fromisoformat(allocation["ts"].replace("Z", "+00:00"))
                interval = row.get("poll_interval_ms")
                age_ms = (time.time() - at.timestamp()) * 1000
                freshness_ms = max(2 * interval, 2 * cycle_ms) if type(interval) is int and interval > 0 else 0
                if freshness_ms <= 0 or not 0 <= age_ms <= freshness_ms:
                    return {}
                lanes = {}
                for entry in allocation["instances"]:
                    name = entry["instance"]
                    counts = [entry["shares"][kind] for kind in ("build", "review", "fix")]
                    if not isinstance(name, str) or not name or name in lanes or any(type(n) is not int or n < 0 for n in counts):
                        return {}
                    lanes[name] = sum(counts)
                return lanes
    return {}


def read_lanes(ledger):
    try:
        return enforced_lanes(ledger)
    except (OSError, EOFError, ValueError, TypeError, KeyError, AttributeError, OverflowError):
        return {}  # Missing or malformed decisions release tuner-owned weights.


def apportion(baselines, instances, lanes):
    if not lanes:
        return baselines
    remaining = sum(baselines)
    units = [max(1, lanes.get(name, 0)) for name in instances]
    weights = [0] * len(units)
    pending = list(range(len(units)))
    while pending:
        total_units = sum(units[i] for i in pending)
        # Respect kernel bounds while redistributing whatever a capped or floored scope leaves.
        caps = [i for i in pending if remaining * units[i] > 10000 * total_units]
        floors = [i for i in pending if remaining * units[i] < total_units]
        if caps or floors:
            pinned, weight = (caps, 10000) if caps else (floors, 1)
            for i in pinned:
                weights[i] = weight
                remaining -= weight
                pending.remove(i)
            continue
        remainders = {}
        for i in pending:
            weights[i], remainders[i] = divmod(remaining * units[i], total_units)
        extra = remaining - sum(weights[i] for i in pending)
        for i in sorted(pending, key=lambda i: (-remainders[i], instances[i]))[:extra]:
            weights[i] += 1
        break
    return weights


def process_start(pid):
    try:
        # The process name can contain spaces and parentheses. Start time is field 22.
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]
    except (FileNotFoundError, ProcessLookupError):
        # A process that exited before the lookup has no identity to use.
        return None


def notify(message, fd=None):
    systemd = ctypes.CDLL("libsystemd.so.0")
    if fd is None:
        result = systemd.sd_notify(0, message)
    else:
        result = systemd.sd_pid_notify_with_fds(0, 0, message, (ctypes.c_int * 1)(fd), 1)
    if result <= 0 or systemd.sd_notify_barrier(0, ctypes.c_uint64(1000000)) <= 0:
        raise OSError("systemd did not acknowledge CPU observer readiness or descriptor storage")


class Observer:
    def __init__(self, state_path):
        self.state_path = state_path
        self.libc = ctypes.CDLL(None, use_errno=True)
        self.libc.fanotify_mark.argtypes = [
            ctypes.c_int, ctypes.c_uint, ctypes.c_uint64, ctypes.c_int, ctypes.c_char_p,
        ]
        self.watches = {}
        self.revisions = {}
        self.queues = {}
        self.pid = os.getpid()
        self.pending_write = None
        inherited = {}
        if os.environ.get("LISTEN_PID") == str(self.pid):
            count = int(os.environ.get("LISTEN_FDS", "0"))
            names = os.environ.get("LISTEN_FDNAMES", "").split(":") if count else []
            if count != len(names) or count > WATCH_LIMIT:
                raise ValueError("unexpected CPU observer descriptor store")
            for fd, name in enumerate(names, 3):
                os.set_inheritable(fd, False)
                inherited[name] = fd
        self.restore(inherited)
        for name, fd in inherited.items():
            self.release_queue(name, fd)
        self.persist()

    def restore(self, inherited):
        try:
            saved = json.loads(self.state_path.read_text())
        except FileNotFoundError:
            # A first run has no saved watches to restore.
            return
        interrupted = tuple(saved["interrupted"]) if saved.get("interrupted") else None
        for path, device, number, revision in saved["watches"]:
            key = (device, number)
            fd = inherited.pop(queue_name(key), None)
            if fd is not None:
                self.watches[checked_path(path)] = key
                self.queues[key] = fd
                self.revisions[key] = uuid.uuid4().hex if key == interrupted else revision
        self.pending_write = None
        pending = saved.get("pending_write")
        if pending is not None and tuple(pending[2]) in self.queues and tuple(pending[2]) != interrupted:
            self.pending_write = pending

    def persist(self, interrupted=None):
        if self.state_path is None:
            return
        write_json(self.state_path, {
            "interrupted": interrupted,
            "pending_write": self.pending_write,
            "watches": [[str(path), *key, self.revisions[key]] for path, key in self.watches.items()],
        })

    def invalidate(self, key):
        if self.pending_write is not None and tuple(self.pending_write[2]) == key:
            self.pending_write = None
        self.revisions[key] = uuid.uuid4().hex

    @staticmethod
    def release_queue(name, fd):
        try:
            notify(f"FDSTOREREMOVE=1\nFDNAME={name}".encode("ascii"))
        finally:
            os.close(fd)

    def watch(self, path, key):
        fd = self.libc.fanotify_init(FAN_CLOEXEC | FAN_NONBLOCK, os.O_RDONLY | os.O_CLOEXEC)
        if fd < 0:
            raise OSError(ctypes.get_errno(), "fanotify_init")
        try:
            if self.libc.fanotify_mark(fd, 1, FAN_MODIFY, -100, os.fsencode(path)) < 0:
                raise OSError(ctypes.get_errno(), "fanotify_mark")
            if inode(path.stat()) != key:
                raise ValueError("CPU weight replaced while establishing its watch")
            notify(f"FDSTORE=1\nFDNAME={queue_name(key)}".encode("ascii"), fd)
        except (OSError, ValueError):
            os.close(fd)
            raise
        self.watches[path] = key
        self.queues[key] = fd
        self.revisions[key] = uuid.uuid4().hex
        self.persist()

    def tuner_event(self, writer, key):
        pending = self.pending_write
        if pending is not None and writer == pending[0] and key == tuple(pending[2]):
            # At most one event remains from the guarded write. A currently reused
            # PID must not match the stopped writer's recorded process start time.
            started = process_start(writer)
            self.pending_write = None
            if started is None or started == pending[1]:
                return True
        return writer == self.pid

    def drain(self, key, guarded=False):
        fd = self.queues[key]
        if not select.select([fd], [], [], 0)[0]:
            return
        # A consumed event may be lost if this process is killed before it can
        # record its result. Only this inode has events on this queue. When
        # fenced, no operator can write this inode until the process exits.
        if not guarded:
            self.persist(interrupted=key)
        while True:
            try:
                events = os.read(fd, 65536)
            except BlockingIOError:
                # The nonblocking queue is drained, so persist the consumed events.
                self.persist()
                return
            offset = 0
            while offset < len(events):
                length, version, _, _, mask, event_fd, writer = EVENT.unpack_from(events, offset)
                offset += length
                try:
                    if (version != FANOTIFY_METADATA_VERSION or mask & FAN_Q_OVERFLOW or event_fd < 0
                            or inode(os.fstat(event_fd)) != key or not self.tuner_event(writer, key)):
                        self.invalidate(key)
                finally:
                    if event_fd >= 0:
                        os.close(event_fd)

    def observe(self, path):
        for watched, key in list(self.watches.items()):
            try:
                still_present = inode(watched.stat()) == key
            except FileNotFoundError:
                # A removed weight file no longer needs a watch.
                still_present = False
            if not still_present:
                self.release_queue(queue_name(key), self.queues.pop(key))
                del self.watches[watched]
                del self.revisions[key]
                if self.pending_write is not None and tuple(self.pending_write[2]) == key:
                    self.pending_write = None
                self.persist()

        key = inode(path.stat())
        if path not in self.watches:
            self.watch(path, key)
        self.drain(key)
        return self.revisions[key]

    @contextmanager
    def guard_opens(self, paths):
        # Keep permission requests queued only for these files and this transaction.
        # Closing the separate group allows the queued opens, including on failure.
        flags = FAN_CLOEXEC | FAN_NONBLOCK | FAN_CLASS_CONTENT | FAN_UNLIMITED_QUEUE
        guard = self.libc.fanotify_init(flags, os.O_RDONLY | os.O_CLOEXEC)
        if guard < 0:
            raise OSError(ctypes.get_errno(), "fanotify_init for CPU-weight writes")
        try:
            for path in paths:
                if self.libc.fanotify_mark(guard, 1, FAN_OPEN_PERM, -100, os.fsencode(path)) < 0:
                    raise OSError(ctypes.get_errno(), "fanotify_mark for CPU-weight writes")
            yield
        finally:
            os.close(guard)

    def external_writer_open(self, keys, deadline):
        # A file already open for writing predates the permission gate. Compare inode
        # identities so a descriptor opened through a bind mount also counts.
        with os.scandir("/proc") as processes:
            for process in processes:
                if not process.name.isdecimal() or int(process.name) == self.pid:
                    continue
                try:
                    with os.scandir(f"{process.path}/fd") as descriptors:
                        for descriptor in descriptors:
                            if time.monotonic() >= deadline:
                                raise TimeoutError("CPU-weight writer census timed out")
                            try:
                                if inode(descriptor.stat()) not in keys:
                                    continue
                                with open(f"{process.path}/fdinfo/{descriptor.name}", encoding="ascii") as info:
                                    flags = next((line.split()[1] for line in info if line.startswith("flags:")), None)
                                if flags is None:
                                    raise OSError("open CPU-weight descriptor has no readable access mode")
                                if (int(flags, 8) & os.O_ACCMODE) != os.O_RDONLY:
                                    return True
                            except (FileNotFoundError, ProcessLookupError):
                                # The descriptor or its process vanished during the scan.
                                continue
                except (FileNotFoundError, ProcessLookupError):
                    # The process exited before its descriptor directory could be read.
                    continue
        return False

    @contextmanager
    def guarded_weights(self, paths):
        # Take our handles before the fence. Once marked, verify neither an
        # replaced inode nor an already-open operator handle can race this batch.
        with ExitStack() as stack:
            opened = {path: stack.enter_context(path.open("r+b", buffering=0)) for path in paths}
            keys = {path: inode(os.fstat(weight.fileno())) for path, weight in opened.items()}
            stack.enter_context(self.guard_opens(paths))
            deadline = time.monotonic() + REQUEST_TIMEOUT
            if any(inode(path.stat()) != key for path, key in keys.items()) or self.external_writer_open(
                set(keys.values()), deadline
            ):
                raise ValueError("CPU weight has another writer or was replaced")
            yield opened, keys

    def require_weight(self, path, weight, key, revision, expected):
        weight.seek(0)
        if inode(path.stat()) != key or self.revisions.get(key) != revision or int(weight.read()) != expected:
            raise ValueError("CPU weight or writer revision changed")

    def write_guarded(self, path, weight, key, revision, expected, target):
        self.require_weight(path, weight, key, revision, expected)
        # Retain the writer and inode before it can put an event on the stored queue.
        self.pending_write = [self.pid, process_start(self.pid), key]
        self.persist()
        try:
            weight.seek(0)
            weight.write(f"{target}\n".encode("ascii"))
            self.drain(key, guarded=True)
            self.require_weight(path, weight, key, revision, target)
        finally:
            if self.pending_write is not None:
                self.pending_write = None
                self.persist()

    def write(self, path, revision, expected, target):
        if not all(map(valid_weight, (expected, target))):
            raise ValueError("invalid CPU weight")
        with self.guarded_weights([path]) as (opened, keys):
            if self.observe(path) != revision:
                raise ValueError("CPU weight changed before write")
            self.write_guarded(path, opened[path], keys[path], revision, expected, target)

    def apply_weights(self, paths, revisions, live, targets):
        changed = [i for i in range(len(paths)) if targets[i] != live[i]]
        if not changed:
            return
        with self.guarded_weights(paths) as (opened, keys):
            # Any event queued before the fence can be external. Consume it
            # before deciding which revisions are safe to use for this batch.
            for path, revision, expected in zip(paths, revisions, live):
                self.drain(keys[path])
                self.require_weight(path, opened[path], keys[path], revision, expected)

            def write_at(i, expected, target):
                path = paths[i]
                self.write_guarded(path, opened[path], keys[path], revisions[i], expected, target)

            attempted = []
            try:
                # Return weight to the budget before increasing any scope.
                for i in sorted(changed, key=lambda i: targets[i] > live[i]):
                    attempted.append(i)
                    write_at(i, live[i], targets[i])
            except (OSError, ValueError):
                for i in reversed(attempted):
                    try:
                        write_at(i, targets[i], live[i])
                    except (OSError, ValueError):
                        pass  # Roll back the other weights and report the original write failure.
                raise

    def reconcile(self, ownership, fleet, ledger):
        # All watchdogs use this process and the same ownership file. A fleet update
        # runs to completion before another watchdog can take a new ownership sample.
        paths = [path for path, _ in fleet]
        if len(set(paths)) != len(paths) or not paths:
            raise ValueError("invalid CPU fleet")
        if not isinstance(ledger, str) or any(not isinstance(name, str) for _, name in fleet):
            raise ValueError("invalid CPU fleet allocation source")
        lanes = read_lanes(ledger)
        try:
            saved = json.loads(ownership.read_text())
        except FileNotFoundError:
            # Without an ownership record there are no earlier tuner writes to restore.
            saved = {}
        if not isinstance(saved, dict) or not all(
            isinstance(record, list) and 3 <= len(record) <= 4 and isinstance(record[0], str)
            and all(map(valid_weight, record[1:])) for record in saved.values()
        ):
            raise ValueError("invalid saved CPU ownership")

        revisions = [self.observe(path) for path in paths]
        live = [int(path.read_text()) for path in paths]
        if not all(map(valid_weight, live)):
            raise ValueError("invalid live CPU weights")
        baselines = list(live)
        for i, path in enumerate(paths):
            record = saved.get(str(path))
            if record and revisions[i] == record[0] and live[i] in record[2:]:
                baselines[i] = record[1]
        targets = apportion(baselines, [name for _, name in fleet], lanes)

        # Another watchdog can omit a live scope. Keep its baseline until a
        # later tick sees the scope again, or the cgroup has actually gone away.
        participating = {str(path) for path in paths}
        committed = {name: record for name, record in saved.items()
                     if name not in participating and Path(name).is_file()}
        pending = committed.copy()
        for path, revision, baseline, weight, target in zip(paths, revisions, baselines, live, targets):
            if target != baseline:
                committed[str(path)] = [revision, baseline, target]
            if target != baseline or weight != baseline:
                pending[str(path)] = [revision, baseline, *dict.fromkeys((target, weight))]
        if pending != saved:
            write_json(ownership, pending)

        self.apply_weights(paths, revisions, live, targets)
        if committed != pending:
            write_json(ownership, committed)
        return targets


def endpoint(uid):
    return f"/run/remudero-cpu-weight-observer-{uid}/watch.sock"


def serve(uid):
    stopping = False

    def finish_current_request(_signum, _frame):
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, finish_current_request)
    path = Path(endpoint(uid))
    observer = Observer(path.with_name("watches.json"))
    path.unlink(missing_ok=True)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(str(path))
        os.chmod(path, 0o600)
        os.chown(path, uid, -1)
        server.listen()
        server.settimeout(REQUEST_TIMEOUT)
        notify(b"READY=1")
        while not stopping:
            try:
                connection, _ = server.accept()
            except TimeoutError:
                # An idle listener can wake periodically to check for shutdown.
                continue
            with connection:
                connection.settimeout(REQUEST_TIMEOUT)
                _, peer_uid, _ = CREDENTIALS.unpack(
                    connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, CREDENTIALS.size)
                )
                if peer_uid != uid:
                    continue
                try:
                    with connection.makefile("rb") as request:
                        op, weight_path, *arguments = json.loads(request.readline(MESSAGE_LIMIT))
                    if op == "observe" and not arguments:
                        response = observer.observe(checked_path(weight_path))
                    elif op == "write" and len(arguments) == 3:
                        observer.write(checked_path(weight_path), *arguments)
                        response = True
                    elif op == "reconcile" and len(arguments) == 1:
                        fleet = [(checked_path(weight_file), name) for weight_file, name in weight_path]
                        response = observer.reconcile(path.with_name("ownership.json"), fleet, arguments[0])
                    else:
                        raise ValueError("unsupported CPU-weight observer request")
                except (OSError, TypeError, ValueError) as error:
                    response = {"error": str(error)}
                try:
                    connection.sendall(json.dumps(response).encode() + b"\n")
                except OSError:
                    pass  # A watchdog can be cancelled while its request is being handled.


def request(path, message):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(CLIENT_TIMEOUT)
        connection.connect(path)
        connection.sendall(json.dumps(message).encode() + b"\n")
        with connection.makefile("rb") as response:
            return json.loads(response.readline(MESSAGE_LIMIT))


def start(uid):
    unit = f"remudero-cpu-weight-observer-{uid}"
    result = subprocess.run(
        ["systemctl", "show", "-p", "LoadState", "--value", f"{unit}.service"],
        capture_output=True, text=True, check=True, timeout=5,
    )
    if result.stdout.strip() == "loaded":
        command = ["systemctl", "start", f"{unit}.service"]
    else:
        command = [
            "systemd-run", "--quiet", f"--unit={unit}", "--service-type=notify",
            f"--property=RuntimeDirectory={unit}", "--property=RuntimeDirectoryPreserve=yes",
            f"--property=FileDescriptorStoreMax={WATCH_LIMIT}", "--property=FileDescriptorStorePreserve=yes",
            "--property=NotifyAccess=main", "--property=NoNewPrivileges=yes",
            "--property=RestrictAddressFamilies=AF_UNIX",
            "--property=CapabilityBoundingSet=CAP_SYS_ADMIN CAP_SYS_PTRACE CAP_CHOWN CAP_DAC_OVERRIDE",
            sys.executable, "-I", str(Path(__file__).resolve()), "serve", str(uid),
        ]
    subprocess.run(command if uid == 0 else ["sudo", "-n", *command], check=True, timeout=5)


def retain_descriptor_store(uid):
    observer_unit = f"remudero-cpu-weight-observer-{uid}.service"
    reference_unit = f"remudero-cpu-weight-observer-{uid}-store.service"
    result = subprocess.run(
        ["systemctl", "is-active", "--quiet", reference_unit], check=False, timeout=5,
    )
    if result.returncode != 0:
        # Keep a dependency reference even when the observer is explicitly stopped.
        # A transient service with no references would be unloaded along with its queue.
        privilege = [] if uid == 0 else ["sudo", "-n"]
        subprocess.run(
            [*privilege, "systemd-run", "--quiet", "--collect", f"--unit={reference_unit}",
             "--remain-after-exit", "--service-type=oneshot", f"--property=Wants={observer_unit}",
             "/usr/bin/true"],
            check=True, timeout=5,
        )


def client(op, path, *arguments):
    if op != "reconcile":
        checked_path(path)
    uid = os.getuid()
    address = endpoint(uid)
    message = [op, path, *arguments]
    if op == "reconcile":
        if uid != 0:
            raise ValueError("CPU weight reconciliation requires root")
        # Serialize creation of both transient systemd units across watchdog users.
        with open("/run/remudero-cpu-weight-observer-start.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            start(uid)
            retain_descriptor_store(uid)
        return request(address, message)
    try:
        result = request(address, message)
    except (FileNotFoundError, ConnectionRefusedError):
        # Observation may start the observer on demand before retrying the request.
        if op != "observe":
            raise
        start(uid)
        result = request(address, message)
    if op == "observe" and isinstance(result, str):
        retain_descriptor_store(uid)
    return result


def main(args):
    command, *arguments = args
    if command == "serve" and len(arguments) == 1:
        serve(int(arguments[0]))
    elif command == "observe" and len(arguments) == 1:
        result = client(command, *arguments)
        if not isinstance(result, str) or not re.fullmatch(r"[a-f0-9]{32}", result):
            raise ValueError(result)
        print(result)
    elif command == "write" and len(arguments) == 4:
        path, revision, expected, target = arguments
        result = client(command, path, revision, int(expected), int(target))
        if result is not True:
            raise ValueError(result)
    elif command == "reconcile" and len(arguments) >= 3 and len(arguments) % 2 == 1:
        ledger, *items = arguments
        fleet = list(zip(items[::2], items[1::2]))
        result = client(command, fleet, ledger)
        if not isinstance(result, list) or len(result) != len(fleet) or not all(map(valid_weight, result)):
            raise ValueError(result)
        print(*result)
    else:
        raise ValueError("expected serve, observe, write or reconcile")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"cpu-weight-observer: {error}")
