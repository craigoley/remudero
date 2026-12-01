"""Keep CPU-weight write attribution across host watchdog invocations."""

import ctypes
import json
import os
from pathlib import Path
import re
import socket
import struct
import subprocess
import sys
import time
import uuid


CGROUP_WEIGHT = re.compile(
    r"/sys/fs/cgroup/(?:system[.]slice/docker-[a-f0-9]{64}[.]scope|docker/[a-f0-9]{64})/cpu[.]weight"
)
EVENT = struct.Struct("=IBBHQii")
CREDENTIALS = struct.Struct("=iii")
FAN_MODIFY = 0x00000002
FAN_Q_OVERFLOW = 0x00004000
FANOTIFY_METADATA_VERSION = 3


def checked_path(path):
    if not CGROUP_WEIGHT.fullmatch(path) or os.path.realpath(path) != path:
        raise ValueError("unsupported CPU-weight path")
    return Path(path)


def inode(stat):
    return stat.st_dev, stat.st_ino


class Observer:
    def __init__(self):
        self.libc = ctypes.CDLL(None, use_errno=True)
        self.libc.fanotify_mark.argtypes = [
            ctypes.c_int, ctypes.c_uint, ctypes.c_uint64, ctypes.c_int, ctypes.c_char_p,
        ]
        self.fd = self.libc.fanotify_init(3, os.O_RDONLY | os.O_CLOEXEC)  # FAN_CLOEXEC | FAN_NONBLOCK
        if self.fd < 0:
            raise OSError(ctypes.get_errno(), "fanotify_init")
        self.watches = {}
        self.revisions = {}
        self.pid = os.getpid()

    def invalidate(self):
        for key in self.revisions:
            self.revisions[key] = uuid.uuid4().hex

    def drain(self):
        while True:
            try:
                events = os.read(self.fd, 65536)
            except BlockingIOError:
                return
            offset = 0
            while offset < len(events):
                length, version, _, _, mask, fd, writer = EVENT.unpack_from(events, offset)
                offset += length
                try:
                    if version != FANOTIFY_METADATA_VERSION or mask & FAN_Q_OVERFLOW or fd < 0:
                        self.invalidate()
                    elif writer != self.pid:
                        key = inode(os.fstat(fd))
                        if key in self.revisions:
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
        self.drain()
        return self.revisions[key]

    def write(self, path, revision, expected, target):
        if not all(type(value) is int and 1 <= value <= 10000 for value in (expected, target)):
            raise ValueError("invalid CPU weight")
        if self.observe(path) != revision or int(path.read_text()) != expected:
            raise ValueError("CPU weight changed before write")
        with path.open("w", encoding="ascii") as output:
            # The observer is the sole tuner writer, so its PID is known to fanotify.
            output.write(f"{target}\n")
        if self.observe(path) != revision or int(path.read_text()) != target:
            raise ValueError("CPU weight changed during write")


def endpoint(uid):
    return f"/run/remudero-cpu-weight-observer-{uid}/watch.sock"


def serve(uid):
    observer = Observer()
    path = endpoint(uid)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(path)
        os.chmod(path, 0o600)
        os.chown(path, uid, -1)
        server.listen()
        while True:
            connection, _ = server.accept()
            with connection:
                connection.settimeout(1)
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
        connection.settimeout(1)
        connection.connect(path)
        connection.sendall(json.dumps(message).encode() + b"\n")
        with connection.makefile("rb") as response:
            return json.loads(response.readline(1024))


def start(uid):
    unit = f"remudero-cpu-weight-observer-{uid}"
    subprocess.run(
        ["sudo", "-n", "systemd-run", "--quiet", "--collect", f"--unit={unit}",
         "--service-type=exec", f"--property=RuntimeDirectory={unit}",
         "--property=NoNewPrivileges=yes", "--property=RestrictAddressFamilies=AF_UNIX",
         "--property=CapabilityBoundingSet=CAP_SYS_ADMIN CAP_CHOWN CAP_DAC_OVERRIDE",
         sys.executable, "-I", str(Path(__file__).resolve()), "serve", str(uid)],
        check=True, timeout=5,
    )


def client(op, path, *arguments):
    checked_path(path)
    uid = os.getuid()
    address = endpoint(uid)
    message = [op, path, *arguments]
    try:
        return request(address, message)
    except (FileNotFoundError, ConnectionRefusedError):
        if op != "observe":
            raise
    start(uid)
    for _ in range(20):
        try:
            return request(address, message)
        except (FileNotFoundError, ConnectionRefusedError):
            time.sleep(0.05)
    raise OSError("CPU-weight observer socket did not become ready")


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
