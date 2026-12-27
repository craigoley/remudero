#!/usr/bin/env python3
"""W1-T15457: the root-managed admission broker of the Claude transcript writers.

  rmd-claude-transcript-admission.py serve    --config FILE   run the broker
  rmd-claude-transcript-admission.py evidence --config FILE   read-only: verify and print the facts a
                                                              W1-T15451 receipt binds (nothing is written)

A transcript writer gains write access to the shared store only after it sits in the cgroup that owns
the writers, so the host's CPU and memory accounting always sees it. The broker keeps the Docker exec
lifecycle: it starts each invocation itself and relays nothing but control messages.

  client (unprivileged relay)  --launch, stdio descriptors-->  broker  --starts-->  shim  --"hello"-->  broker
  broker: authenticates the shim by peer credentials and physical executable identity, verifies the store,
          the current container and the original cgroup under the store's SHARED lock, moves that one
          pid into the expected writer child cgroup, verifies the membership, and only then answers "go".
  shim:   executes the approved launcher, which takes its own shared lock and runs the SDK's command.

The shim runs no tool and opens no transcript before "go". Every refusal leaves the payload unstarted.
The invocation keeps the container's resource limits because the writer cgroup must be a direct child
of the original one; it keeps only the writer group because the peer's primary gid must be the writer
gid with no other group, an empty capability set and no-new-privileges. Cancellation addresses only the
processes of the invocation the broker started (its session), never the shared writer cgroup.

Provisioning the units, the groups, the cgroup, the config and any live evidence is a separate
operator-approved change. Nothing here changes a group, a mode, an ACL or a unit.
"""
import fcntl
import hashlib
import json
import os
import select
import signal
import socket
import stat as statmod
import struct
import subprocess
import sys
import threading
import time
import secrets

EXIT_REFUSED = 75
LOCK_NAME = ".rmd-transcript-writers.lock"
PIN_NAME = LOCK_NAME + "-id"
ALLOWED_SIGNALS = {signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT, signal.SIGKILL}
MAX_REQUEST = 1 << 20
SEEN = "(unverified)"


class Refused(Exception):
    """A fact the admission needs is missing or wrong: the payload must not start."""


def log(message):
    sys.stderr.write("rmd-transcript-admission: %s\n" % message)
    sys.stderr.flush()


# --- configuration -------------------------------------------------------------------------------
REQUIRED = ("client_socket", "shim_socket", "client_uid", "writer_uid", "writer_gid", "store", "store_id",
            "launcher", "shim", "shim_sha256", "original_cgroup", "writer_cgroup")


def normalize_cgroup(value, name):
    if not isinstance(value, str) or not value.startswith("/"):
        raise Refused("%s must be an absolute cgroup path" % name)
    parts = [p for p in value.split("/") if p]
    if any(p in (".", "..") for p in parts):
        raise Refused("%s must not contain . or .." % name)
    return "/" + "/".join(parts)


def load_config(path):
    meta = os.stat(path)
    if meta.st_uid != os.geteuid() or meta.st_mode & 0o022:
        raise Refused("the config must belong to the broker's user and be writable by no one else")
    with open(path, "r", encoding="utf-8") as handle:
        raw = json.load(handle)
    if not isinstance(raw, dict):
        raise Refused("the config is not an object")
    for key in REQUIRED:
        if key not in raw:
            raise Refused("the config lacks %s" % key)
    cfg = {
        "mode": "host", "container": "", "container_id": "", "docker": "docker", "docker_config": "/nonexistent-docker-config",
        "shim_args": [], "shim_socket_in_container": "", "broker_uid_in_container": os.geteuid(),
        "supplementary_gids": [], "lock_wait": 10.0, "admit_timeout": 30.0, "cancel_grace": 10.0,
        "cgroup_root": "/sys/fs/cgroup", "proc": "/proc",
    }
    cfg.update(raw)
    if cfg["mode"] not in ("host", "docker"):
        raise Refused("mode must be host or docker")
    for key in ("client_uid", "writer_uid", "writer_gid", "broker_uid_in_container"):
        if not isinstance(cfg[key], int) or isinstance(cfg[key], bool) or cfg[key] < 0:
            raise Refused("%s must be a non-negative integer" % key)
    # The writer holds its primary group and nothing else: no configuration can grant another group.
    if cfg["supplementary_gids"] != []:
        raise Refused("supplementary_gids must be empty: the writer receives only its own group")
    for key in ("client_socket", "shim_socket", "store", "launcher", "shim", "cgroup_root", "proc"):
        if not isinstance(cfg[key], str) or not cfg[key].startswith("/"):
            raise Refused("%s must be an absolute path" % key)
    if cfg["mode"] == "docker":
        if not cfg["container"] or not cfg["container_id"] or not cfg["shim_socket_in_container"].startswith("/"):
            raise Refused("docker mode names the container, its id and the shim socket inside it")
    if not isinstance(cfg["shim_args"], list) or not all(isinstance(a, str) for a in cfg["shim_args"]):
        raise Refused("shim_args must be a list of strings")
    if len(cfg["shim_sha256"]) != 64 or any(c not in "0123456789abcdef" for c in cfg["shim_sha256"]):
        raise Refused("shim_sha256 must be a lowercase sha256")
    if not ids_ok(cfg["store_id"]):
        raise Refused("store_id must be dev:inode")
    for key in ("lock_wait", "admit_timeout", "cancel_grace"):
        if not isinstance(cfg[key], (int, float)) or cfg[key] < 0:
            raise Refused("%s must be a non-negative number" % key)
    cfg["original_cgroup"] = normalize_cgroup(cfg["original_cgroup"], "original_cgroup")
    cfg["writer_cgroup"] = normalize_cgroup(cfg["writer_cgroup"], "writer_cgroup")
    # The writer cgroup is a direct child of the original one, so the container's own limits still bind it.
    if cfg["writer_cgroup"] == cfg["original_cgroup"] or os.path.dirname(cfg["writer_cgroup"]) != cfg["original_cgroup"]:
        raise Refused("the writer cgroup must be a direct child of the original cgroup")
    return cfg


def ids_ok(text):
    parts = str(text).split(":")
    return len(parts) == 2 and all(p.isdigit() for p in parts)


# --- kernel facts, each read from the live process table or cgroup tree ---------------------------
def peer_credentials(conn):
    pid, uid, gid = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
    return pid, uid, gid


def proc_text(cfg, pid, name):
    with open("%s/%d/%s" % (cfg["proc"], pid, name), "r", encoding="utf-8", errors="replace") as handle:
        return handle.read()


def proc_cgroup(cfg, pid):
    try:
        text = proc_text(cfg, pid, "cgroup")
    except OSError:
        # Admission requires a known cgroup, so an unreadable one cannot pass.
        return None
    for line in text.splitlines():
        if line.startswith("0::"):
            return normalize_cgroup(line[3:].split(" ")[0] or "/", "cgroup")
    return None


def proc_status(cfg, pid):
    fields = {}
    for line in proc_text(cfg, pid, "status").splitlines():
        key, _, value = line.partition(":")
        fields[key] = value.strip()
    return fields


def proc_stat(cfg, pid):
    """(start time, session id) of a live process; both pin the exact process against pid reuse."""
    data = proc_text(cfg, pid, "stat")
    rest = data[data.rindex(")") + 2:].split()
    return rest[19], int(rest[3])


def sha256_of(handle):
    digest = hashlib.sha256()
    for chunk in iter(lambda: handle.read(1 << 16), b""):
        digest.update(chunk)
    return digest.hexdigest()


def read_members(path):
    with open(path, "r", encoding="utf-8") as handle:
        return {int(w) for w in handle.read().split() if w.isdigit()}


def cgroup_dir(cfg, cgroup):
    return os.path.join(cfg["cgroup_root"], cgroup.lstrip("/"))


def session_members(cfg, sid):
    found = []
    try:
        names = os.listdir(cfg["proc"])
    except OSError:
        # An unavailable proc directory yields no visible session members.
        return found
    for name in names:
        if not name.isdigit():
            continue
        try:
            if proc_stat(cfg, int(name))[1] == sid:
                found.append(int(name))
        except (OSError, ValueError, IndexError):
            # A vanished or unreadable process supplies no verified session ID.
            continue
    return found


# --- the store: the physical identity, the immutable pin and the shared lock ----------------------
def command_output(argv, env=None):
    try:
        done = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15, check=False, env=env)
    except (OSError, subprocess.TimeoutExpired):
        # Callers refuse when a required host command produces no evidence.
        return None
    return done.stdout.decode("utf-8", "replace").strip() if done.returncode == 0 else None


def trusted_file(path):
    """A root-owned 0444 immutable regular file, read through the real stat and lsattr commands."""
    try:
        meta = os.lstat(path)
    except OSError:
        # An unreadable file cannot satisfy the trust checks below.
        return False
    if not statmod.S_ISREG(meta.st_mode):
        return False
    if command_output(["stat", "-c", "%u:%a", "--", path]) != "0:444":
        return False
    attrs = command_output(["lsattr", "-d", "--", path])
    return bool(attrs) and "i" in attrs.split()[0]


def identity(path):
    meta = os.stat(path)
    return "%d:%d" % (meta.st_dev, meta.st_ino)


def verify_store(cfg):
    """The store the config names is the physical store the enrollment pin names. Returns the lock id."""
    store = cfg["store"]
    if os.path.islink(store) or not os.path.isdir(store):
        raise Refused("the store is not a real directory")
    if identity(store) != cfg["store_id"]:
        raise Refused("the store is not the physical store the config names")
    lock, pin = os.path.join(store, LOCK_NAME), os.path.join(store, PIN_NAME)
    if not trusted_file(pin) or not trusted_file(lock):
        raise Refused("the store's lock or pin is not a fixed root-owned file")
    try:
        with open(pin, "r", encoding="utf-8") as handle:
            words = handle.read().split()
    except OSError:
        raise Refused("the store's pin is unreadable")
    if len(words) != 2 or not all(ids_ok(w) for w in words):
        raise Refused("the store's pin is malformed")
    if words[0] != cfg["store_id"] or identity(lock) != words[1]:
        raise Refused("the store's pin does not name this store and lock")
    return words[1]


def take_store_lock(cfg):
    """The store's SHARED lock, held until the invocation and its descendants are gone."""
    lock_id = verify_store(cfg)
    # Descriptor ownership: admit transfers the lock to Invocation, and evidence closes it directly.
    fd = os.open(os.path.join(cfg["store"], LOCK_NAME), os.O_RDONLY | os.O_CLOEXEC | os.O_NOFOLLOW)
    try:
        meta = os.fstat(fd)
        if "%d:%d" % (meta.st_dev, meta.st_ino) != lock_id:
            raise Refused("the opened lock is not the provisioned one")
        deadline = time.monotonic() + cfg["lock_wait"]
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                break
            except OSError:
                # Retry the nonblocking lock until the bounded wait expires.
                if time.monotonic() >= deadline:
                    raise Refused("the archive holds the store's lock")
                time.sleep(0.1)
        if verify_store(cfg) != lock_id:
            raise Refused("the store changed while its lock was taken")
        return fd
    except BaseException:
        os.close(fd)
        raise


# --- the topology: the current container and its cgroups -------------------------------------------
def docker_facts(cfg):
    out = command_output([cfg["docker"], "inspect", "-f", "{{.Id}} {{.State.Running}} {{.State.Pid}}", cfg["container"]],
                         env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "DOCKER_CONFIG": cfg["docker_config"],
                              **{k: v for k, v in os.environ.items() if k.startswith("DOCKER_") and k != "DOCKER_CONFIG"}})
    words = (out or "").split()
    if len(words) != 3 or not words[2].isdigit():
        raise Refused("the container cannot be inspected")
    return words[0], words[1], int(words[2])


def verify_topology(cfg):
    """Returns the host-visible root of the file system the shim runs from: the container's init, or None."""
    init = None
    if cfg["mode"] == "docker":
        ident, running, init = docker_facts(cfg)
        if ident != cfg["container_id"] or running != "true" or init <= 0:
            raise Refused("the container is not the current one the config names")
        if proc_cgroup(cfg, init) != cfg["original_cgroup"]:
            raise Refused("the container is not in the original cgroup")
    for cgroup in (cfg["original_cgroup"], cfg["writer_cgroup"]):
        path = cgroup_dir(cfg, cgroup)
        if os.path.islink(path) or not os.path.isdir(path):
            raise Refused("cgroup %s is missing" % cgroup)
        if not os.path.exists(os.path.join(path, "cgroup.procs")):
            raise Refused("cgroup %s lists no members" % cgroup)
    return init


def expected_shim(cfg, init):
    return cfg["shim"] if init is None else "%s/%d/root%s" % (cfg["proc"], init, cfg["shim"])


# --- the peer: exactly the shim, exactly the writer's credentials ----------------------------------
def authenticate_peer(cfg, pid, uid, gid, init):
    if uid != cfg["writer_uid"] or gid != cfg["writer_gid"]:
        raise Refused("the peer is not the writer user")
    try:
        status = proc_status(cfg, pid)
        exe = "%s/%d/exe" % (cfg["proc"], pid)
        meta, want = os.stat(exe), os.stat(expected_shim(cfg, init))
        if (meta.st_dev, meta.st_ino) != (want.st_dev, want.st_ino):
            raise Refused("the peer is not the admission shim")
        with open(exe, "rb") as handle:
            if sha256_of(handle) != cfg["shim_sha256"]:
                raise Refused("the peer's executable is not the approved shim")
    except OSError:
        raise Refused("the peer's identity cannot be read")
    ids = {k: status.get(k, "").split() for k in ("Uid", "Gid")}
    if ids["Uid"] != [str(cfg["writer_uid"])] * 4 or ids["Gid"] != [str(cfg["writer_gid"])] * 4:
        raise Refused("the peer's real, effective, saved and file ids are not the writer's")
    # The primary group may also be listed as supplementary; no other group is ever allowed. A root broker
    # starts the writer with an empty group list. An unprivileged broker (only the writer's own user,
    # as in disposable fixtures) cannot drop groups and grants none beyond those it already holds.
    allowed = {cfg["writer_gid"]}
    if os.geteuid() != 0:
        allowed |= set(os.getgroups())
    if {int(g) for g in status.get("Groups", "").split()} - allowed:
        raise Refused("the peer holds a group other than the writer's")
    if status.get("NoNewPrivs") != "1":
        raise Refused("the peer does not forbid new privileges")
    for key in ("CapInh", "CapPrm", "CapEff", "CapAmb"):
        if int(status.get(key, "1") or "1", 16) != 0:
            raise Refused("the peer holds capabilities")
    start, sid = proc_stat(cfg, pid)
    if sid != pid:
        raise Refused("the peer is not its own session leader")
    return start, sid


def admit(cfg, pid, uid, gid):
    """Authorize one hello. Returns (lock descriptor, start time, session id); the pid has been moved."""
    init = verify_topology(cfg)
    start, sid = authenticate_peer(cfg, pid, uid, gid, init)
    if proc_cgroup(cfg, pid) != cfg["original_cgroup"]:
        raise Refused("the peer is not in the original cgroup")
    writer = os.path.join(cgroup_dir(cfg, cfg["writer_cgroup"]), "cgroup.procs")
    original = os.path.join(cgroup_dir(cfg, cfg["original_cgroup"]), "cgroup.procs")
    lock_fd = take_store_lock(cfg)
    try:
        try:
            fd = os.open(writer, os.O_WRONLY)
            try:
                os.write(fd, b"%d\n" % pid)
            finally:
                os.close(fd)
        except OSError as error:
            raise Refused("the peer cannot enter the writer cgroup (errno %d)" % (error.errno or 0))
        try:
            members, left = read_members(writer), read_members(original)
        except OSError:
            raise Refused("the writer cgroup's members cannot be read")
        if pid not in members or pid in left:
            raise Refused("the peer is not a member of the writer cgroup")
        # The same process, still the shim: it did not exec while it was moved.
        if authenticate_peer(cfg, pid, uid, gid, init) != (start, sid):
            raise Refused("the peer changed while it was moved")
        return lock_fd, start, sid
    except BaseException:
        os.close(lock_fd)
        raise


# --- one invocation ----------------------------------------------------------------------------------
class Invocation:
    def __init__(self, cfg, token):
        self.cfg, self.token = cfg, token
        self.changed = threading.Condition()
        self.state = "pending"      # pending -> admitted | refused | cancelled
        self.reason = ""
        self.pid = self.start = self.sid = None
        self.lock_fd = None
        self.process = None
        self.cancelled = False

    def settle(self, state, reason=""):
        with self.changed:
            if self.state == "pending":
                self.state, self.reason = state, reason
                self.changed.notify_all()

    def release_lock(self):
        fd, self.lock_fd = self.lock_fd, None
        if fd is not None:
            os.close(fd)

    def still_ours(self, pid):
        try:
            return proc_stat(self.cfg, pid) == (self.start, self.sid) if pid == self.pid else proc_stat(self.cfg, pid)[1] == self.sid
        except (OSError, ValueError, IndexError):
            # Without identity evidence, this invocation cannot signal the PID.
            return False

    def deliver(self, number):
        """Cancellation reaches only this invocation: before admission its spawned process, after it
        the admitted pid, and later its own session. The shared writer cgroup is never signalled."""
        self.cancelled = True
        if number not in ALLOWED_SIGNALS:
            return
        if self.state == "admitted" and self.still_ours(self.pid):
            try:
                os.kill(self.pid, number)
            except OSError:
                pass  # Cancellation tracking can retry if the session is still present.
        elif self.state == "pending":
            self.settle("cancelled", "cancelled before admission")
            if self.process is not None and self.process.poll() is None:
                try:
                    self.process.send_signal(signal.SIGTERM)
                except OSError:
                    pass  # The unadmitted process is still handled by termination and wait.

    def kill_session(self):
        for pid in session_members(self.cfg, self.sid):
            if self.still_ours(pid):
                try:
                    os.kill(pid, signal.SIGKILL)
                except OSError:
                    pass  # Keep scanning and retry any surviving session members on the next pass.

    def track(self):
        """Hold the shared lock until the invocation's whole session has exited."""
        escalate = None
        while session_members(self.cfg, self.sid):
            if self.cancelled and escalate is None:
                escalate = time.monotonic() + self.cfg["cancel_grace"]
            if escalate is not None and time.monotonic() >= escalate:
                self.kill_session()
            time.sleep(0.2)
        self.release_lock()


PENDING = {}
PENDING_LOCK = threading.Lock()


def clean_env(raw):
    if not isinstance(raw, dict):
        raise Refused("the environment is not a map")
    env = {}
    for key, value in raw.items():
        if not isinstance(key, str) or not isinstance(value, str) or not key or "=" in key or "\0" in key or "\0" in value:
            raise Refused("the environment holds an invalid entry")
        env[key] = value
    return env


def spawn(cfg, inv, request, fds):
    """Start the shim: on the host as the writer, or through docker exec. Stdio is the client's own."""
    argv = request["argv"]
    shim_cmd = [cfg["shim"]] + cfg["shim_args"]
    token_args = [None, inv.token, str(cfg["broker_uid_in_container"] if cfg["mode"] == "docker" else os.geteuid()),
                  "--", cfg["launcher"]] + argv
    env, cwd = request["env"], request["cwd"]
    common = dict(stdin=fds[0], stdout=fds[1], stderr=fds[2], start_new_session=True, close_fds=True)
    if cfg["mode"] == "host":
        token_args[0] = cfg["shim_socket"]
        ids = {}
        if os.geteuid() == 0:
            ids = dict(user=cfg["writer_uid"], group=cfg["writer_gid"], extra_groups=[])
        elif (os.geteuid(), os.getegid()) != (cfg["writer_uid"], cfg["writer_gid"]):
            raise Refused("only root may start a writer as another user")
        return subprocess.Popen(shim_cmd + token_args, env=env, cwd=cwd, **ids, **common)
    token_args[0] = cfg["shim_socket_in_container"]
    keys = [a for k in env for a in ("-e", k) if not k.startswith("DOCKER_")]
    cli_env = {k: v for k, v in env.items() if not k.startswith("DOCKER_")}
    cli_env.update({k: v for k, v in os.environ.items() if k.startswith("DOCKER_") and k != "DOCKER_CONFIG"})
    cli_env["DOCKER_CONFIG"] = cfg["docker_config"]
    # Values travel in the docker client's environment (-e KEY), never on a command line anyone can list.
    command = [cfg["docker"], "exec", "-i", "-u", "%d:%d" % (cfg["writer_uid"], cfg["writer_gid"]), "-w", cwd] + keys
    return subprocess.Popen(command + [cfg["container"]] + shim_cmd + token_args, env=cli_env, **common)


def exit_message(returncode):
    if returncode < 0:
        return {"event": "exit", "signal": -returncode}
    return {"event": "exit", "code": returncode}


def send_line(conn, message):
    try:
        conn.sendall(json.dumps(message).encode("utf-8") + b"\n")
        return True
    except OSError:
        # A failed write means the caller cannot deliver this event to the peer.
        return False


def read_request(conn):
    first, fds, _, _ = socket.recv_fds(conn, 65536, 3)
    try:
        if len(first) < 4 or len(fds) != 3:
            raise Refused("a launch request names stdin, stdout and stderr")
        size = struct.unpack(">I", first[:4])[0]
        if size > MAX_REQUEST:
            raise Refused("the launch request is too large")
        data = first[4:]
        while len(data) < size:
            chunk = conn.recv(min(65536, size - len(data)))
            if not chunk:
                raise Refused("the launch request ended early")
            data += chunk
        request = json.loads(data[:size].decode("utf-8"))
        if request.get("op") != "launch" or not isinstance(request.get("argv"), list) \
                or not all(isinstance(a, str) and "\0" not in a for a in request["argv"]) \
                or not isinstance(request.get("cwd"), str) or not request["cwd"].startswith("/"):
            raise Refused("the launch request is malformed")
        request["env"] = clean_env(request.get("env"))
        return request, fds
    except BaseException:
        for fd in fds:
            os.close(fd)
        raise


def refuse_client(conn, reason):
    """Answer a refusal the peer can still read: close our side, then drain what it sent so no reset eats it."""
    send_line(conn, {"event": "refused", "reason": reason})
    try:
        conn.shutdown(socket.SHUT_WR)
        conn.settimeout(1)
        while conn.recv(65536):
            pass
    except OSError:
        pass  # The refusal was already attempted. Draining is best-effort.


def handle_client(cfg, conn):
    inv = None
    try:
        pid, uid, _ = peer_credentials(conn)
        if uid != cfg["client_uid"]:
            refuse_client(conn, "an unexpected peer asked to launch a writer")
            return
        try:
            conn.settimeout(10)
            request, fds = read_request(conn)
            conn.settimeout(None)
        except (Refused, ValueError, OSError) as error:
            refuse_client(conn, str(error) or "bad request")
            return
        inv = Invocation(cfg, secrets.token_hex(24))
        with PENDING_LOCK:
            PENDING[inv.token] = inv
        try:
            inv.process = spawn(cfg, inv, request, fds)
        except (Refused, OSError) as error:
            send_line(conn, {"event": "refused", "reason": "the writer could not be started: %s" % error})
            return
        finally:
            for fd in fds:
                os.close(fd)
        deadline = time.monotonic() + cfg["admit_timeout"]
        with inv.changed:
            while inv.state == "pending" and inv.process.poll() is None and time.monotonic() < deadline:
                inv.changed.wait(0.1)
        if inv.state == "pending":
            inv.settle("refused", "the writer was not admitted in time")
        with PENDING_LOCK:
            PENDING.pop(inv.token, None)
        if inv.state != "admitted":
            terminate_unadmitted(inv)
            send_line(conn, {"event": "refused", "reason": inv.reason or "refused"})
            return
        send_line(conn, {"event": "admitted"})
        conn.setblocking(False)
        buffer, gone = b"", None
        while inv.process.poll() is None:
            if gone is not None:
                # The relay vanished: cancel only this invocation, then insist after the grace.
                if time.monotonic() - gone >= cfg["cancel_grace"]:
                    inv.deliver(signal.SIGKILL)
                time.sleep(0.1)
                continue
            if not _wait_readable(conn, 0.1):
                continue
            try:
                chunk = conn.recv(4096)
            except BlockingIOError:
                # The nonblocking socket has no data to consume now.
                continue
            except OSError:
                # A failed read triggers the same cancellation as a disconnected relay.
                chunk = b""
            if not chunk:
                inv.deliver(signal.SIGTERM)
                gone = time.monotonic()
                continue
            buffer += chunk
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                try:
                    inv.deliver(signal.Signals(int(json.loads(line)["signal"])))
                except (ValueError, KeyError, TypeError):
                    # A malformed control message cannot request a signal.
                    continue
        send_line(conn, exit_message(inv.process.wait()))
    except OSError as error:
        log("client connection failed: %s" % error)
    finally:
        try:
            conn.close()
        except OSError:
            pass  # Continue with pending-invocation removal and lock tracking.
        if inv is not None:
            with PENDING_LOCK:
                PENDING.pop(inv.token, None)
            if inv.lock_fd is not None:
                threading.Thread(target=inv.track, daemon=True).start()


def terminate_unadmitted(inv):
    if inv.process is not None and inv.process.poll() is None:
        try:
            inv.process.send_signal(signal.SIGTERM)
        except OSError:
            pass  # The wait below reaps the child or escalates if it is still alive.
        try:
            inv.process.wait(5)
        except subprocess.TimeoutExpired:
            # The child did not exit after SIGTERM, so escalate and then reap it.
            inv.process.kill()
            inv.process.wait()
    inv.release_lock()


def _wait_readable(conn, timeout):
    return bool(select.select([conn], [], [], timeout)[0])


def read_line(conn, limit=512):
    data = b""
    while b"\n" not in data and len(data) < limit:
        chunk = conn.recv(limit - len(data))
        if not chunk:
            break
        data += chunk
    return data.split(b"\n", 1)[0]


def handle_shim(cfg, conn):
    inv = None
    try:
        conn.settimeout(10)
        pid, uid, gid = peer_credentials(conn)
        try:
            hello = json.loads(read_line(conn).decode("utf-8"))
            # The sender's pid is the kernel's SO_PEERCRED pid, translated into THIS pid namespace. A hello
            # never names a pid: inside a container the shim's own getpid() is a different number.
            token = hello["token"]
            if not isinstance(token, str):
                raise Refused("the hello is malformed")
        except (ValueError, KeyError, TypeError, UnicodeDecodeError):
            raise Refused("the hello is malformed")
        with PENDING_LOCK:
            inv = PENDING.pop(token, None)   # one shot: a token admits one peer once
        if inv is None or inv.state != "pending":
            inv = None
            raise Refused("no invocation is waiting for this peer")
        lock_fd, start, sid = admit(cfg, pid, uid, gid)
        inv.pid, inv.start, inv.sid, inv.lock_fd = pid, start, sid, lock_fd
        inv.settle("admitted")
        if inv.state != "admitted":     # cancelled while admitting: nothing was released
            os.kill(pid, signal.SIGKILL)
            inv.release_lock()
            raise Refused("cancelled")
        conn.sendall(b"go\n")
    except (Refused, OSError, struct.error) as error:
        reason = str(error) or "refused"
        if inv is not None:
            inv.settle("refused", reason)
            if inv.pid is not None or inv.state == "refused":
                inv.release_lock()
        try:
            conn.sendall(("no %s\n" % reason.replace("\n", " ")).encode("utf-8"))
        except OSError:
            pass  # The invocation's refusal has already been recorded for the client.
    finally:
        try:
            conn.close()
        except OSError:
            pass  # The shim exchange is finished and no further reply uses this socket.


# --- sockets -----------------------------------------------------------------------------------------
def listen(path, owner_uid, owner_gid):
    if os.path.lexists(path):
        if not statmod.S_ISSOCK(os.lstat(path).st_mode):
            raise Refused("%s exists and is not a socket" % path)
        os.unlink(path)
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(path)
    os.chmod(path, 0o600)
    if os.geteuid() == 0:
        os.chown(path, owner_uid, owner_gid)
    server.listen(64)
    return server


def accept_loop(cfg, server, handler):
    while True:
        try:
            conn, _ = server.accept()
        except OSError:
            # A listener that has closed can no longer accept requests.
            return
        threading.Thread(target=handler, args=(cfg, conn), daemon=True).start()


def serve(cfg):
    clients = listen(cfg["client_socket"], cfg["client_uid"], cfg["writer_gid"])
    shims = listen(cfg["shim_socket"], cfg["writer_uid"], cfg["writer_gid"])
    stop = threading.Event()
    for number in (signal.SIGINT, signal.SIGTERM):
        signal.signal(number, lambda *_: stop.set())
    for server, handler in ((clients, handle_client), (shims, handle_shim)):
        threading.Thread(target=accept_loop, args=(cfg, server, handler), daemon=True).start()
    sys.stdout.write("ready\n")
    sys.stdout.flush()
    stop.wait()
    for server, path in ((clients, cfg["client_socket"]), (shims, cfg["shim_socket"])):
        server.close()
        try:
            os.unlink(path)
        except OSError:
            pass  # The listener is closed. The next start handles a leftover socket pathname.


def evidence(cfg):
    """Read-only: verify the store and topology and print what a trusted launch receipt binds."""
    init = verify_topology(cfg)
    lock_id = verify_store(cfg)
    fd = take_store_lock(cfg)
    os.close(fd)
    with open(expected_shim(cfg, init), "rb") as handle:
        shim = sha256_of(handle)
    if shim != cfg["shim_sha256"]:
        raise Refused("the installed shim is not the approved one")
    with open(cfg["launcher"], "rb") as handle:
        launcher = sha256_of(handle)
    lines = ["store=%s" % cfg["store_id"], "lock=%s" % lock_id, "mode=%s" % cfg["mode"],
             "container=%s" % (cfg["container_id"] or "none"), "original_cgroup=%s" % cfg["original_cgroup"],
             "writer_cgroup=%s" % cfg["writer_cgroup"], "writer=%d:%d" % (cfg["writer_uid"], cfg["writer_gid"]),
             "shim=%s" % shim, "launcher=%s" % launcher]
    for line in lines:
        print("EVIDENCE %s" % line)
    print("EVIDENCE digest=%s" % hashlib.sha256(("\n".join(lines) + "\n").encode("utf-8")).hexdigest())


def main(argv):
    if len(argv) != 4 or argv[1] not in ("serve", "evidence") or argv[2] != "--config":
        sys.stderr.write("Usage: rmd-claude-transcript-admission.py serve|evidence --config FILE\n")
        return 64
    try:
        cfg = load_config(argv[3])
        if argv[1] == "serve":
            serve(cfg)
        else:
            evidence(cfg)
    except (Refused, OSError, ValueError) as error:
        log("refused: %s" % error)
        return EXIT_REFUSED
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
