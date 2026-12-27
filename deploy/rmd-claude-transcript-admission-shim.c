/*
 * W1-T15457: the static admission shim of a Claude transcript writer.
 *
 *   rmd-claude-transcript-admission-shim SOCKET TOKEN BROKER_UID -- /absolute/launcher [arg ...]
 *
 * The root-managed broker (rmd-claude-transcript-admission.py) starts this program, on the host or
 * through `docker exec`, as the dedicated writer uid and primary writer gid with no other group. The
 * shim runs no tool and opens no transcript, no store path and no file of any kind before the broker
 * authorizes it. It sets no-new-privileges, enters its own session, and connects to the broker. Its hello names only the token: the broker takes the pid from the kernel. The
 * broker authenticates it by peer credentials and by the physical identity of this very executable,
 * verifies the store, the current container and the original cgroup under the store's shared lock,
 * moves THIS process into the writer cgroup, verifies that membership, and only then answers "go".
 * Anything else, including end of file, ends the shim with 75 and the payload never starts.
 *
 * After "go" the shim replaces itself with the launcher. The connection is close-on-exec, so the
 * broker sees the exec happen. Build: cc -static -O2 -o rmd-claude-transcript-admission-shim <this file>
 */
#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>

#define REFUSED 75
#define EXEC_FAILED 126
#define USAGE 64

static int refuse(const char *why)
{
    /* One write, no stdio buffering: stderr is the SDK's own channel. */
    char line[160];
    int n = snprintf(line, sizeof line, "rmd transcript admission shim refused: %s\n", why);
    if (n > 0 && write(2, line, (size_t)n) < 0) {
        /* Nothing more can be said. */
    }
    return REFUSED;
}

static int token_ok(const char *token)
{
    size_t n = strlen(token);
    if (n == 0 || n > 128) return 0;
    for (size_t i = 0; i < n; i++) {
        char c = token[i];
        if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return 0;
    }
    return 1;
}

int main(int argc, char **argv)
{
    if (argc < 6 || strcmp(argv[4], "--") != 0 || argv[5][0] != '/' || !token_ok(argv[2])) return USAGE;
    const char *path = argv[1];
    char *end = NULL;
    unsigned long broker_uid = strtoul(argv[3], &end, 10);
    if (argv[3][0] == '\0' || *end != '\0') return USAGE;

    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return refuse("no-new-privileges unavailable");
    /* Own session: the broker tracks the invocation and its descendants by it. */
    (void)setsid();

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof addr);
    addr.sun_family = AF_UNIX;
    const size_t path_bytes = strlen(path) + 1;
    if (path_bytes > sizeof addr.sun_path) return USAGE;
    memcpy(addr.sun_path, path, path_bytes);

    int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) return refuse("no socket");
    if (connect(fd, (struct sockaddr *)&addr, (socklen_t)sizeof addr) != 0) return refuse("broker unreachable");

    struct ucred peer;
    socklen_t len = (socklen_t)sizeof peer;
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &len) != 0 || peer.uid != (uid_t)broker_uid)
        return refuse("not the broker");

    char request[256];
    int n = snprintf(request, sizeof request, "{\"token\":\"%s\"}\n", argv[2]);
    if (n <= 0 || (size_t)n >= sizeof request) return USAGE;
    for (int sent = 0; sent < n;) {
        ssize_t w = write(fd, request + sent, (size_t)(n - sent));
        if (w < 0 && errno == EINTR) continue;
        if (w <= 0) return refuse("broker closed");
        sent += (int)w;
    }

    char reply[16];
    size_t have = 0;
    for (;;) {
        ssize_t r = read(fd, reply + have, sizeof reply - have);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) return refuse("no authorization");
        have += (size_t)r;
        if (memchr(reply, '\n', have) != NULL || have == sizeof reply) break;
    }
    if (have != 3 || memcmp(reply, "go\n", 3) != 0) return refuse("not authorized");

    execv(argv[5], argv + 5);
    return EXEC_FAILED;
}
