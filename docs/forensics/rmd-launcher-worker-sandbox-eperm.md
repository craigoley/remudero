# rmd launcher in the worker sandbox: tsx IPC and loader parity

The tsx CLI fails while listening on its own Unix IPC socket; the loader launch and a current review bundle reach help in the same worker sandbox.

## Measurement boundary

Measured on 2026-12-13 at source commit
`02edc5ffbfd0c04b4e87662b92a5f814f45e9bc4`, in
`/home/node/Remudero/worktrees/run-W1-T15575-1797181623981`.
The checkout's HEAD and local `origin/main` ref both named that SHA when inspected
through their ref files; this is not a fresh remote-state claim. The requested
record did not exist before these measurements, so none of its four grep proofs
could pass on that local main tree. No launcher source was changed.

All commands below ran through the worker's ordinary sandbox execution tool,
without escalation. Commands are relative to the checkout unless stated otherwise.
This record pairs commands with their returned output; quoted excerpts explicitly
omit unneeded stack frames or long help text. Exit codes refer to the measured
child, including when a Node `spawnSync` driver itself exited successfully.

Environment probe:

```sh
node --version
node -p 'require("tsx/package.json").version'
node -e 'console.log("TMPDIR="+process.env.TMPDIR); console.log(require.resolve("tsx/cli")); console.log(require.resolve("tsx"))'
```

Returned output, all exit 0:

```text
v24.23.0
4.23.15
TMPDIR=/tmp/rmd-codex-worker-OTKX25
/home/node/Remudero/repos/remudero/node_modules/tsx/dist/cli.mjs
/home/node/Remudero/repos/remudero/node_modules/tsx/dist/loader.mjs
```

The hypotheses were re-read before running the probes:

```sh
nl -ba test/worker/run-task/rmd-planning-without-tsx-keeps-filing-gates.test.ts | sed -n '19,20p'
nl -ba DECISIONS.md | sed -n '1081,1083p'
```

Returned output includes the test's line 20, “the tsx CLI listens on a unix socket
the worker sandbox refuses”, and DECISIONS.md lines 1082–1083, “`tsx --test`'s own
IPC pipe hits `EPERM` inside it”. These historical assertions motivated the probes;
the fresh results below establish this run's finding.

## Refused operation

```sh
node_modules/.bin/tsx src/run-task.ts inspect --help
```

Returned output on stderr (excerpt), exit **1**, stdout empty:

```text
Error: listen EPERM: operation not permitted /tmp/rmd-codex-worker-OTKX25/tsx-1000/23.pipe
    at Server.setupListenHandle [as _listen2] (node:net:2368:21)
    at listenInCluster (node:net:2499:12)
    at Server.listen (node:net:2641:5)
    at file:///home/node/Remudero/repos/remudero/node_modules/tsx/dist/cli.mjs:53:32174
    at new Promise (<anonymous>)
    at createIpcServer (file:///home/node/Remudero/repos/remudero/node_modules/tsx/dist/cli.mjs:53:32152)
    at async file:///home/node/Remudero/repos/remudero/node_modules/tsx/dist/cli.mjs:55:542 {
  code: 'EPERM',
  errno: -1,
  syscall: 'listen',
  address: '/tmp/rmd-codex-worker-OTKX25/tsx-1000/23.pipe',
  port: -1
}
Node.js v24.23.0
```

Two additional probes isolate this from the requested command's business logic:

| Command | Exit | Returned output |
| --- | --- | --- |
| `node_modules/.bin/tsx --version` | 1 | stdout starts `tsx v4.23.15`; stderr names `createIpcServer`, `listen EPERM`, and `/tmp/rmd-codex-worker-OTKX25/tsx-1000/11.pipe` |
| `bin/rmd inspect --help` | 1 | stdout empty; stderr names `createIpcServer`, `listen EPERM`, and `/tmp/rmd-codex-worker-OTKX25/tsx-1000/11.pipe` |

The PID-derived basename can repeat across isolated tool executions; `11.pipe` is
the actual returned path in both rows, not a claim that the same process ran twice.
These are Unix-domain socket addresses despite the `.pipe` suffix, not TCP ports.

Installed-code inspection used a Node `readFileSync(require.resolve("tsx/cli"))`
probe to print the context around `createIpcServer` and `listen(`. Returned excerpt:

```js
await Oe.promises.mkdir(Cr,{recursive:!0}),await Oe.promises.rm(t,{force:!0}),await new Promise((u,n)=>{e.listen(t,u),e.on("error",n)})
```

The same probe printed `temporary-directory-Du7LpLp9.mjs` and
`client-XItNFmsq.cjs` from the installed tsx distribution. Their returned source
uses `os.tmpdir()`, `tsx-${geteuid()}`, and `${pid}.pipe` for the server address.
Together with the stack, this identifies the refused operation as the **tsx CLI's
own IPC Unix-socket listen**, before the requested rmd help can execute.

A plain Node control distinguished ordinary file access from socket listening.
Executed as a `node -e` program (shown expanded for readability):

```js
const fs = require("node:fs"), net = require("node:net"), path = require("node:path");
const d = fs.mkdtempSync(path.join(process.env.TMPDIR, "w1-t15575-socket-"));
const p = path.join(d, "probe.sock");
fs.writeFileSync(path.join(d, "regular"), "ok");
console.log("regular file read=" + fs.readFileSync(path.join(d, "regular"), "utf8"));
const s = net.createServer();
s.on("error", e => {
  console.log(JSON.stringify({code:e.code, errno:e.errno, syscall:e.syscall, address:e.address}));
  fs.rmSync(d, {recursive:true, force:true});
});
s.listen(p, () => {
  console.log("listen succeeded");
  s.close(() => fs.rmSync(d, {recursive:true, force:true}));
});
```

Returned output, exit 0 because the probe handles the socket error:

```text
regular file read=ok
{"code":"EPERM","errno":-1,"syscall":"listen","address":"/tmp/rmd-codex-worker-OTKX25/w1-t15575-socket-6QkAfZ/probe.sock"}
```

This measures a socket-listen refusal in a directory that permits regular file
creation. It does not identify a particular kernel security policy, prove every
socket family is refused, or attribute a failure to GitHub credentials or rmd's
command handler.

## Direct loader outcome

```sh
node --import tsx src/run-task.ts inspect --help
```

Returned stdout, exit **0**, stderr empty:

```text
usage:
  rmd inspect --state-dir <absolute-dir> ledger-grep <pattern> | skill effectiveness <name>

Explicit read-only entry point for ledger-grep and skill effectiveness only. Requires an existing absolute --state-dir; never provisions HOME config or state. Runs before CLI invocation logging, temp cleanup, credential refresh and source freshness. Unknown verbs, lifecycle writes and unsupported flags are refused before dispatch. Reads the complete archive-plus-live union and refuses incomplete history. Ordinary command behavior is unchanged.

See `rmd --help` for the full command list.
```

This is the real `src/run-task.ts` entry, not a stub or an imported test handler.
It crosses the direct-entry guard and reaches command help under the worker's
existing TMPDIR. Source read with `sed -n '47555,47685p' src/run-task.ts` confirms
that `inspect --help` returns before housekeeping and invocation logging; it was
chosen to avoid touching live config, state, credentials or command effects.

## Current bundle versus review fallback

`ls -l dist/child-entries` initially returned “No such file or directory”. A review
bundle was therefore built locally using the repository's unmodified builder:

```sh
node scripts/build-child-entries.mjs --root .
```

Returned output (excerpt), exit 0:

```text
built dist/child-entries/run-task.mjs (21292542 bytes) from src/run-task.ts
built dist/child-entries/check-proof-main.mjs (969667 bytes) from src/check-proof-main.ts
built dist/child-entries/run-child.mjs (21562306 bytes) from src/run-child-main.ts
source hash d7a2432cd1345d261820eaf8e0af1d55a779dc01d7a0d00a5cb24f5ddda77a19
```

The omitted output lists all 15 worker bundles. For review-help probes only, the
`spawnSync` driver supplied a disposable child HOME containing
`.config/remudero/config.json` with `root` pointing to its private `instance`
directory and `claudeBin: "/bin/false"`. This confines ordinary help's invocation
telemetry to the fixture. It also supplied `RMD_SELF_SYNC_DONE=1`; TMPDIR and sandbox
permissions stayed unchanged. No real review, PR lookup or publication ran.

| Command | Exit | Returned output |
| --- | --- | --- |
| `node scripts/build-child-entries.mjs --root . --main-entry review` | 0 | `bundle<TAB>source-hash-match<TAB>/home/node/Remudero/worktrees/run-W1-T15575-1797181623981/dist/child-entries/run-task.mjs` |
| `bin/rmd review --help` | 0 | review help on stdout, empty stderr |
| `node --import tsx src/run-task.ts review --help` | 0 | byte-identical review help on stdout, empty stderr |

The last comparison was computed from the captured stdout strings. A second
`bin/rmd review --help` run captured descriptor 3 with
`stdio: ["ignore", "pipe", "pipe", "pipe"]`; it returned exit 0, empty stderr,
`bundle\tsource-hash-match\n` on descriptor 3 and `sameStdoutAsLoader: true`.
Its disposable HOME was
`/tmp/rmd-codex-worker-OTKX25/w1-t15575-review-home-MOTkpO`.

Thus a **current bundled review launch does not require the tsx CLI's listening
socket** to reach help in this sandbox. This measures startup/help, not a complete
review or its later child processes. With no current bundle, the launcher falls
through to the same tsx CLI whose socket refusal was measured above; that fallback
is a source-path observation, not a second completed review measurement.

## Launcher routing and parity requirements

`nl -ba bin/rmd` returned the following control points at this source SHA:

| Lines | Returned source / routing consequence |
| --- | --- |
| 44–45 | top-level `--help`, `-h`, `help` exec `node scripts/rmd-help.mjs` |
| 81–95 | `daemon` and `review` ask for a bundle; `host-alert`, `live-edits`, `progress-watchdog`, `deploy-run` do so only with `RMD_SELF_SYNC_DONE=1`, or with no `--repo-root` argument and both package/cwd trees detached |
| 98–107 | a resolver answer of `bundle` with an existing file exports `RMD_MAIN_ENTRY="bundle:$RMD_MAIN_REASON"` and execs `node --enable-source-maps` |
| 112–117 | review emits its fallback receipt; daemon/review export `RMD_MAIN_ENTRY="tsx:..."` |
| 123 | final fallback: `exec "$DIR/node_modules/.bin/tsx" "$DIR/src/run-task.ts" "$@"` |

Every other verb reaches line 123, including per-command help such as
`inspect --help`; no-argument and unknown-command invocations do too. Eligible
bundle verbs also reach it when bundle selection fails. Source inspection of
`mainEntry` in `scripts/build-child-entries.mjs` shows review/watchdog selection uses
only existing current bundles, while daemon selection can build and tracks boot
attempts. These routing statements come from the returned source, not executions
of daemon, deployment or watchdog effects. As a separate positive control,
`bin/rmd --help` returned exit 0, empty stderr, and the command list starting with
`usage:` and `rmd run-task <task-id>` without needing the new local bundle.

A replacement must preserve all of the following; the measurements establish
these bounded checks, not universal command equivalence:

1. **`argv[1]` entry guard.** Reading `src/run-task.ts:47830` returned
   `if (!readWorkerOptions && process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1])`.
   The direct loader help result proves that launch form satisfies it. A wrapper
   that only imports the module must not silently skip `main()`. The bundle
   builder's `bundleBanner` rewrites `argv[1]` to the source entry for this guard;
   retain that behavior and the read-worker exclusion.
2. **`#`-import aliases and `.js` to `.ts` resolution.** `package.json` names
   `#src/*`, `#scripts/*`, `#test/*`. The following actual loader probe exited 0
   with empty stderr:

   ```sh
   RMD_MAIN_ENTRY=tsx:parity-probe node --import tsx --input-type=module -e 'import { readMainEntry } from "#src/lib/main-entry.js"; console.log("alias="+import.meta.resolve("#src/lib/main-entry.js")); console.log(JSON.stringify(readMainEntry(process.env.RMD_MAIN_ENTRY, false)));'
   ```

   Returned output:

   ```text
   alias=file:///home/node/Remudero/worktrees/run-W1-T15575-1797181623981/src/lib/main-entry.ts
   {"kind":"tsx","reason":"parity-probe"}
   ```

   This exercises `#src/*`; the other two namespaces remain explicit requirements,
   not separately measured alias probes.
3. **tsconfig resolution.** `cat tsconfig.json` returned `module` and
   `moduleResolution` both `nodenext`, `target: ES2022`, `strict: true` and
   `resolveJsonModule: true`. Preserve loader config discovery from the applicable
   cwd and explicit `TSX_TSCONFIG_PATH` behavior. Installed
   `register-nyXW-TH3.mjs`, printed by a `readFileSync` probe, contains
   `ht(t?.tsconfig??process.env.TSX_TSCONFIG_PATH)`.
   An explicit-config probe created
   `/tmp/rmd-codex-worker-OTKX25/w1-t15575-tsconfig-zNbjll/tsconfig.json`, extending
   the checkout's tsconfig with `baseUrl` equal to the checkout and
   `paths: {"w1-t15575-entry":["src/lib/main-entry.ts"]}`. With
   `TSX_TSCONFIG_PATH` set to that file, this command exited 0, stderr empty:

   ```sh
   node --import tsx --input-type=module -e 'import { readMainEntry } from "w1-t15575-entry"; console.log(JSON.stringify(readMainEntry("bundle:parity-probe", true)));'
   ```

   Returned output: `{"kind":"bundle","reason":"parity-probe"}`. This checks a
   configured path mapping, not typechecking or every tsconfig option.
4. **`RMD_MAIN_ENTRY` selection and reporting.** Keep the launcher's
   `<kind>:<reason>` producer, review's descriptor-3 receipt, bundle source maps,
   and existing bundle/fallback selection. `cat src/lib/main-entry.ts` returned
   `readMainEntry` and `startMainEntryWatch`: the daemon consumes and deletes this
   environment value, logs the entry and loader flags, and supplies loader flags
   for source children of a bundled parent. The alias probe above confirms the
   loader can receive the value and decode its reason. It does not simulate a
   daemon boot, first-tick settlement or child spawning. An ordinary source launch
   currently receives no new value from `bin/rmd`; a replacement must retain that
   distinction rather than invent a bundle selection.

## Cleanup and scope

The socket control directory, custom-tsconfig fixture, review HOME fixtures and
locally generated `dist/child-entries` are disposable measurement artifacts.
Their outputs are retained here; the artifacts are removed after their consumers
finish. Shared dependencies and pre-existing worker/cache paths are preserved.
This record and the regenerated docs index are the deliverables. Any launcher
change requires its own implementation and broader parity verification.
