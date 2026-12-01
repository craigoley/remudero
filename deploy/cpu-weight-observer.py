"""Keep CPU-weight write attribution across host watchdog invocations."""

from contextlib import contextmanager, ExitStack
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


def checked_path(path):
    if not CGROUP_WEIGHT.fullmatch(path) or os.path.realpath(path) != path:
        raise ValueError("unsupported CPU-weight path")
    return Path(path)


def inode(stat):
    return stat.st_dev, stat.st_ino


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
        pass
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
    for line in recent_lines(ledger):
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
        self.pid = os.getpid()
        self.pending_write = None
        inherited = (os.environ.get("LISTEN_PID") == str(self.pid)
                     and os.environ.get("LISTEN_FDS") == "1"
                     and os.environ.get("LISTEN_FDNAMES") == "cpu-weights")
        if inherited:
            self.fd = 3
            os.set_inheritable(self.fd, False)
            self.restore()
        else:
            self.fd = self.libc.fanotify_init(FAN_CLOEXEC | FAN_NONBLOCK, os.O_RDONLY | os.O_CLOEXEC)
            if self.fd < 0:
                raise OSError(ctypes.get_errno(), "fanotify_init")
            # The manager holds the live queue even while this process is stopped.
            notify(b"FDSTORE=1\nFDNAME=cpu-weights", self.fd)
        self.persist()

    def restore(self):
        try:
            saved = json.loads(self.state_path.read_text())
        except FileNotFoundError:
            return
        protected = {tuple(key) for key in saved.get("protected", [])}
        pending = saved.get("pending_write")
        keep_pending = pending is not None and (saved["complete"] or tuple(pending[2]) in protected)
        self.pending_write = pending if keep_pending else None
        for path, device, number, revision in saved["watches"]:
            key = (device, number)
            self.watches[checked_path(path)] = key
            self.revisions[key] = revision if saved["complete"] or key in protected else uuid.uuid4().hex

    def persist(self, complete=True, protected=()):
        if self.state_path is None:
            return
        data = {
            "complete": complete,
            "pending_write": self.pending_write,
            "protected": list(protected),
            "watches": [[str(path), *key, self.revisions[key]] for path, key in self.watches.items()],
        }
        write_json(self.state_path, data)

    def invalidate(self):
        self.pending_write = None
        for key in self.revisions:
            self.revisions[key] = uuid.uuid4().hex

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

    def drain(self, protected=()):
        if not select.select([self.fd], [], [], 0)[0]:
            return
        # An interrupted read can lose events it dequeued. Keep a revision only
        # for inodes fenced against operators since the last completed drain.
        # Writes after a crash releases the fence queue for the next observer.
        self.persist(complete=False, protected=protected)
        while True:
            try:
                events = os.read(self.fd, 65536)
            except BlockingIOError:
                self.persist()
                return
            offset = 0
            while offset < len(events):
                length, version, _, _, mask, fd, writer = EVENT.unpack_from(events, offset)
                offset += length
                try:
                    if version != FANOTIFY_METADATA_VERSION or mask & FAN_Q_OVERFLOW or fd < 0:
                        self.invalidate()
                    else:
                        key = inode(os.fstat(fd))
                        if not self.tuner_event(writer, key) and key in self.revisions:
                            self.revisions[key] = uuid.uuid4().hex
                finally:
                    if fd >= 0:
                        os.close(fd)

    def observe(self, path):
        for watched, key in list(self.watches.items()):
            try:
                still_present = inode(watched.stat()) == key
            except FileNotFoundError:
                still_present = False
            if not still_present:
                del self.watches[watched]
                self.revisions.pop(key, None)

        key = inode(path.stat())
        if path not in self.watches:
            if self.libc.fanotify_mark(self.fd, 1, FAN_MODIFY, -100, os.fsencode(path)) < 0:
                raise OSError(ctypes.get_errno(), "fanotify_mark")
            self.watches[path] = key
            self.revisions[key] = uuid.uuid4().hex
            self.persist()
        self.drain()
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
                                continue
                except (FileNotFoundError, ProcessLookupError):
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

    def write_guarded(self, path, weight, key, revision, expected, target, protected):
        self.require_weight(path, weight, key, revision, expected)
        # Retain the writer and inode before it can put an event on the stored queue.
        self.pending_write = [self.pid, process_start(self.pid), key]
        self.persist()
        try:
            weight.seek(0)
            weight.write(f"{target}\n".encode("ascii"))
            self.drain(protected)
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
            self.write_guarded(path, opened[path], keys[path], revision, expected, target, (keys[path],))

    def apply_weights(self, paths, revisions, live, targets):
        changed = [i for i in range(len(paths)) if targets[i] != live[i]]
        if not changed:
            return
        with self.guarded_weights(paths) as (opened, keys):
            # Any event queued before the fence can be external. Consume it
            # before deciding which revisions are safe to retain on interruption.
            self.drain()
            for path, revision, expected in zip(paths, revisions, live):
                self.require_weight(path, opened[path], keys[path], revision, expected)
            protected = tuple(keys.values())

            def write_at(i, expected, target):
                path = paths[i]
                self.write_guarded(path, opened[path], keys[path], revisions[i], expected, target, protected)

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
                        pass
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

        pending = {}
        committed = {}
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
            "--property=FileDescriptorStoreMax=1", "--property=FileDescriptorStorePreserve=yes",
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
