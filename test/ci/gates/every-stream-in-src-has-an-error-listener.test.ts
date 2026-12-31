/**
 * W1-T20369: on 2026-12-31 one dropped connection ended core's daemon, because a socket had no `error` listener. This
 * reads all of src/ and refuses a new socket, child process, worker or stream that has none.
 */
// @source-text-subject: every place in src/ that makes a socket, child process, worker or stream.
// @census-reads: src/
import assert from "node:assert/strict";
import { test } from "node:test";
import { streamErrorListenerCensus, unheardStreams } from "#scripts/stream-error-listener-census.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** Places whose listener the census can't see. The reason names where it is. Never list a place that has none. */
const LISTENER_ELSEWHERE: Readonly<Record<string, string>> = {
  "src/cli/commands/daemon.ts | daemonCommand > spawn": "startReadPlane (read-plane.ts) listens to the thread it gets",
  "src/lib/benchmark-cohort.ts | scanSource > createReadStream": "openLedgerUnion (ledger-union.ts) listens to each stream it opens",
  "src/lib/ledger-key-manifest.ts | streamLedgerKeyManifest": "`for await` reads the stream under its other name, input",
  "src/lib/ledger-union.ts | createReadStream": "openLedgerUnion listens to each stream it opens",
  "src/lib/pr-owner-ledger.ts | readPrOwnerLedgerProjection > createReadStream": "openLedgerUnion listens to each stream it opens",
  "src/lib/provider-auth-sessions.ts | constructor": "startCodex and startClaude listen to the child that this.spawn gives them",
  "src/lib/provider-auth-sessions.ts | writeRpc": "startCodex listens to the child's stdin before its first write",
  "src/lib/provider-auth-sessions.ts | submitCode": "startClaude listens to the child's stdin when it starts",
  "src/lib/read-model-worker.ts | createReadModelWorker > spawn": "the same function listens under the thread's other name, spawned",
  "src/lib/reviewer-health.ts | readReviewerHealthRows > createReadStream": "openLedgerUnion listens to each stream it opens",
  "src/lib/run-child.ts | defaultProbeSpawn": "runProbe listens in the same turn",
  "src/lib/serve-drain.ts | spawnWatchdog": "process.exit follows in the same turn, so the event never comes",
  "src/lib/spawn-helper.ts | startSpawnHelper > fork > fallback": "a loop over event names hands `error` to the child's proxy",
  "src/lib/tick-read-worker.ts | startTickReadWorker > construct": "startReadPlane (read-plane.ts) listens to the thread it gets",
  "src/lib/worker-provider.ts | readCodexRuntime": "its default spawn listens to stdin",
};

const placesIn = (source: string): string[] => unheardStreams(source, "x.ts").map(({ place, makes }) => `${place}: ${makes}`);

test("W1-T20369 criterion 1: every socket, child, worker and stream in src has an error listener", () => {
  const { read, parsed, findings } = streamErrorListenerCensus(REPO_ROOT);
  assert.ok(read > 900 && parsed > 100, `the census read ${read} files and parsed ${parsed}, so it did not see src/`);
  const found = new Set(findings.map(({ file, place }) => `${file} | ${place}`));
  const unheard = findings.filter(({ file, place }) => !Object.hasOwn(LISTENER_ELSEWHERE, `${file} | ${place}`))
    .map(({ file, place, makes }) => `${file} | ${place} makes ${makes}`);
  assert.deepEqual(unheard, [], "these have no `error` listener, and an `error` that nothing hears ends the daemon. " +
    "Add the listener where the object is made. Only if another place holds it, name that place in LISTENER_ELSEWHERE.");
  assert.deepEqual(Object.keys(LISTENER_ELSEWHERE).filter((key) => !found.has(key)), [], "these entries match nothing now: remove them");
});

test("W1-T20369 criterion 2: the census finds each way a listener goes missing", () => {
  const spawned = 'import { spawn as start } from "node:child_process";\n';
  const net = 'import { createServer, connect } from "node:net";\n';
  // A variable, so this file's text carries no relative import of its own (W1-T9864).
  const starter = "./child-entry-argv.js";
  const unheard: Array<[string, string, string[]]> = [
    ["a child nothing listens to", `${spawned}function run() { const child = start("x"); child.unref(); }`, ["run: child_process.spawn"]],
    ["a listener on another child of the same name", `${spawned}function run() { const child = start("x"); child.unref(); const other = () => { const child = start("y"); child.on("error", f); }; }`,
      ["run: child_process.spawn"]],
    ["a default behind a seam", `${spawned}const real = (c) => start(c);\nfunction run(io) { const child = (io.spawn ?? real)("x"); }`, ["run: child_process.spawn"]],
    ["a child handed to a property", `${spawned}const io = { launch: () => start("x") };`, ["launch: child_process.spawn"]],
    ["a file piped on", 'import { createReadStream } from "node:fs";\nimport { createGunzip } from "node:zlib";\nasync function read(p) { const file = createReadStream(p); const text = file.pipe(createGunzip()); for await (const c of text) use(c); }',
      ["read: fs.createReadStream"]],
    ["an input written to", "function send(child) { child.stdin?.end('x'); }", ["send: stdin"]],
    ["a client of a socket server", `${net}function serve() { createServer((client) => { client.on("data", f); }); }`, ["serve: connection socket"]],
    ["last night's refused client", `function proxy(http) { http.on("connection", (socket) => { socket.setTimeout(1); });
      http.on("connect", (req, client) => { if (!ok(req)) { client.end("403"); return; } client.once("error", f); });
      http.on("upgrade", (_req, client) => client.end("403")); }`,
      ["proxy: connection socket", "proxy: connect socket", "proxy: upgrade socket"]],
    ["a worker from the shared starter", `import { startWorker } from ${JSON.stringify(starter)};\nfunction run() { const thread = startWorker(u); }`, [`run: ${starter}.startWorker`]],
  ];
  for (const [what, source, places] of unheard) assert.deepEqual(placesIn(source), places, what);

  const heard: Array<[string, string]> = [
    ["a listener", `${spawned}function run() { const child = start("x"); child.once("error", f); }`],
    ["a chained listener", `${spawned}function run() { start("x").on("error", f); }`],
    ["a wrapper around the start", `${spawned}function run() { const child = atPriority(() => start("x")); child.on("error", f); }`],
    ["a local function that listens", `${net}const track = (socket) => { socket.on("error", f); return socket; };\nfunction dial() { return use(track(connect(1))); }`],
    ["a pipeline", 'import { createReadStream } from "node:fs";\nasync function read(p) { const file = createReadStream(p); await pipeline(file, use); }'],
    ["a whole read", 'import { createReadStream } from "node:fs";\nasync function read(p) { return await createReadStream(p).toArray(); }'],
    ["a server that listens when a client connects", `const track = (s) => { s.on("error", f); };
      function proxy(http) { http.on("connection", track); http.on("upgrade", (_req, client) => client.end("403")); }`],
    ["a parameter that shares the name", `${spawned}function run(start) { const result = start("x"); }`],
  ];
  for (const [what, source] of heard) assert.deepEqual(placesIn(source), [], what);
});
