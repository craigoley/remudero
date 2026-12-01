"""Keep CPU-weight write attribution across host watchdog invocations."""

from contextlib import contextmanager
import ctypes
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


def checked_path(path):
    if not CGROUP_WEIGHT.fullmatch(path) or os.path.realpath(path) != path:
        raise ValueError("unsupported CPU-weight path")
    return Path(path)


def inode(stat):
    return stat.st_dev, stat.st_ino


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
        self.pending_write = saved.get("pending_write") if saved["complete"] else None
        for path, device, number, revision in saved["watches"]:
            key = (device, number)
            self.watches[checked_path(path)] = key
            self.revisions[key] = revision if saved["complete"] else uuid.uuid4().hex

    def persist(self, complete=True):
        if self.state_path is None:
            return
        data = {
            "complete": complete,
            "pending_write": self.pending_write,
            "watches": [[str(path), *key, self.revisions[key]] for path, key in self.watches.items()],
        }
        with tempfile.NamedTemporaryFile(mode="w", dir=self.state_path.parent, delete=False) as tmp:
            try:
                json.dump(data, tmp)
                tmp.flush()
                os.replace(tmp.name, self.state_path)
            finally:
                Path(tmp.name).unlink(missing_ok=True)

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

    def drain(self):
        if not select.select([self.fd], [], [], 0)[0]:
            return
        # A crash after consuming an event must never make older attribution look current.
        self.persist(complete=False)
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
    def guard_opens(self, path):
        # Keep permission requests queued only for this file and this transaction.
        # Closing the separate group allows the queued opens, including on failure.
        flags = FAN_CLOEXEC | FAN_NONBLOCK | FAN_CLASS_CONTENT | FAN_UNLIMITED_QUEUE
        guard = self.libc.fanotify_init(flags, os.O_RDONLY | os.O_CLOEXEC)
        if guard < 0:
            raise OSError(ctypes.get_errno(), "fanotify_init for CPU-weight writes")
        try:
            if self.libc.fanotify_mark(guard, 1, FAN_OPEN_PERM, -100, os.fsencode(path)) < 0:
                raise OSError(ctypes.get_errno(), "fanotify_mark for CPU-weight writes")
            yield
        finally:
            os.close(guard)

    def external_writer_open(self, key, deadline):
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
                                if inode(descriptor.stat()) != key:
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

    def write(self, path, revision, expected, target):
        if not all(type(value) is int and 1 <= value <= 10000 for value in (expected, target)):
            raise ValueError("invalid CPU weight")
        deadline = time.monotonic() + REQUEST_TIMEOUT
        # Open our own handle first. Read, validate and write through that same handle
        # while new external opens are queued. A pre-existing writer makes us defer.
        with path.open("r+b", buffering=0) as weight, self.guard_opens(path):
            key = inode(os.fstat(weight.fileno()))
            if inode(path.stat()) != key or self.external_writer_open(key, deadline):
                raise ValueError("CPU weight has another writer or was replaced")
            if self.observe(path) != revision or int(weight.read()) != expected:
                raise ValueError("CPU weight changed before write")
            # Retain the writer and inode before it can put an event on the stored
            # queue. The next observer can recognize that one event after a stop.
            self.pending_write = [self.pid, process_start(self.pid), key]
            self.persist()
            try:
                weight.seek(0)
                weight.write(f"{target}\n".encode("ascii"))
                weight.seek(0)
                if self.observe(path) != revision or int(weight.read()) != target:
                    raise ValueError("CPU weight changed during write")
            finally:
                if self.pending_write is not None:
                    self.pending_write = None
                    self.persist()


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
                        op, weight_path, *arguments = json.loads(request.readline(1024))
                    weight_path = checked_path(weight_path)
                    if op == "observe" and not arguments:
                        response = observer.observe(weight_path)
                    elif op == "write" and len(arguments) == 3:
                        observer.write(weight_path, *arguments)
                        response = True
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
        connection.settimeout(REQUEST_TIMEOUT)
        connection.connect(path)
        connection.sendall(json.dumps(message).encode() + b"\n")
        with connection.makefile("rb") as response:
            return json.loads(response.readline(1024))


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
    subprocess.run(["sudo", "-n", *command], check=True, timeout=5)


def retain_descriptor_store(uid):
    observer_unit = f"remudero-cpu-weight-observer-{uid}.service"
    reference_unit = f"remudero-cpu-weight-observer-{uid}-store.service"
    result = subprocess.run(
        ["systemctl", "is-active", "--quiet", reference_unit], check=False, timeout=5,
    )
    if result.returncode != 0:
        # Keep a dependency reference even when the observer is explicitly stopped.
        # A transient service with no references would be unloaded along with its queue.
        subprocess.run(
            ["sudo", "-n", "systemd-run", "--quiet", "--collect", f"--unit={reference_unit}",
             "--remain-after-exit", "--service-type=oneshot", f"--property=Wants={observer_unit}",
             "/usr/bin/true"],
            check=True, timeout=5,
        )


def client(op, path, *arguments):
    checked_path(path)
    uid = os.getuid()
    address = endpoint(uid)
    message = [op, path, *arguments]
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
    else:
        raise ValueError("expected serve, observe or write")


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        sys.exit(f"cpu-weight-observer: {error}")
