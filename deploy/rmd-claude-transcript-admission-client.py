#!/usr/bin/env python3
"""W1-T15457: the unprivileged relay the Claude SDK launches in place of the transcript writer wrapper.

The SDK starts this program exactly as it starts the wrapper (same arguments, same environment). It hands
the broker its own standard input, output and error descriptors with the launch request, so the SDK's
bytes never pass through this process or the broker: the broker starts the writer on those descriptors
and the shim inside it enters the protected cgroup before the payload can open the store. This relay only
forwards the SDK's cancellation signals, and ends exactly as the writer ended: the same exit code, or
the same signal. A refusal or an unreachable broker ends with 75 and starts nothing.

The broker socket is named by TRANSCRIPT_ADMISSION_SOCKET. The relay holds no credential and no group.
"""
import array
from contextlib import ExitStack
import json
import os
import signal
import socket
import struct
import sys

DEFAULT_SOCKET = "/run/rmd-transcript-admission/client.sock"
REFUSED = 75
FORWARDED = (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT)


def refuse(reason):
    sys.stderr.write("Claude transcript writer refused: %s\n" % reason)
    sys.stderr.flush()
    return REFUSED


def standard_descriptors(handles):
    """The SDK's own 0, 1 and 2; a closed one becomes /dev/null so the writer never inherits a hole."""
    fds = []
    for number in (0, 1, 2):
        try:
            os.fstat(number)
            fds.append(number)
        except OSError:
            # Give a missing standard stream a descriptor the broker can pass to the writer.
            fallback = handles.enter_context(open(os.devnull, "r+b", buffering=0))
            fds.append(fallback.fileno())
    return fds


def send_launch(conn, request, fds):
    body = json.dumps(request).encode("utf-8")
    frame = struct.pack(">I", len(body)) + body
    rights = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", fds))]
    sent = conn.sendmsg([frame], rights)
    if sent < len(frame):
        conn.sendall(frame[sent:])


def finish(event):
    if "code" in event:
        return int(event["code"])
    number = int(event.get("signal", 0))
    if number > 0:
        # Die of the same signal so the SDK sees a signaled child, as it would from the writer itself.
        signal.signal(number, signal.SIG_DFL)
        signal.pthread_sigmask(signal.SIG_UNBLOCK, [number])
        os.kill(os.getpid(), number)
        return 128 + number
    return REFUSED


def main(argv):
    path = os.environ.get("TRANSCRIPT_ADMISSION_SOCKET") or DEFAULT_SOCKET
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn, ExitStack() as handles:
        try:
            conn.connect(path)
        except OSError as error:
            return refuse("the admission broker is unreachable (%s)" % (error.strerror or error))
        request = {"op": "launch", "argv": argv[1:], "env": dict(os.environ), "cwd": os.getcwd()}
        try:
            send_launch(conn, request, standard_descriptors(handles))
        except OSError:
            pass  # a broker that refused us may have closed first: its answer is still readable below

        def forward(number, _frame):
            try:
                conn.sendall(json.dumps({"signal": int(number)}).encode("utf-8") + b"\n")
            except OSError:
                pass  # The relay can still read the broker's final response.

        for number in FORWARDED:
            signal.signal(number, forward)
        buffer = b""
        while True:
            try:
                chunk = conn.recv(4096)
            except OSError:
                chunk = b""  # A failed read gets the same refusal as EOF.
            if not chunk:
                return refuse("the admission broker closed without an answer")
            buffer += chunk
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                try:
                    event = json.loads(line.decode("utf-8"))
                except ValueError:
                    return refuse("the admission broker gave an unreadable answer")
                kind = event.get("event")
                if kind == "refused":
                    return refuse(str(event.get("reason", "refused")))
                if kind == "exit":
                    return finish(event)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
