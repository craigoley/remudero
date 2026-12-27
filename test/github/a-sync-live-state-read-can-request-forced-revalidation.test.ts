import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { GH_BROKER_FRESH_FLAG, ghBrokerClientSpawn, ghBrokerDir } from "#src/lib/gh-read-broker-client.js";
import { GhReadBroker, serveGhReadBroker, type GhUpstreamExec } from "#src/lib/gh-read-broker.js";
import { MAX_UNIX_SOCKET_PATH_BYTES, shortPathWhenTooLong } from "#src/lib/short-path-root.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T15876 — a SYNCHRONOUS read blocks its own event loop, so the broker serves from this process while the
// sync reader runs in a real child: the child's `ghJson` / `ghLiveStateFresh` spawn the REAL broker client entry,
// and the upstream counter says whether the broker revalidated (a second upstream read) or served its cache.

const PR_URL = "https://github.com/o/r/pull/7";
const PR_BODY = JSON.stringify({ state: "open", merged: false, head: { sha: "abc123" } });

function tmp(t: TestContext): string {
  const path = shortPathWhenTooLong(join(tmpdir(), "rmd-fr-"), (root) => join(root, "rmd-fr-"),
    (candidate) => Buffer.byteLength(join(`${candidate}XXXXXX`, "cache", "remudero", "gh-broker", "broker.sock")) <= MAX_UNIX_SOCKET_PATH_BYTES,
    existsSync);
  const dir = mkdtempSync(path);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function liveBroker(t: TestContext): Promise<{ cache: string; upstream: string[][] }> {
  const cache = tmp(t);
  const dir = ghBrokerDir({ RMD_GH_CACHE_HOME: cache })!;
  const upstream: string[][] = [];
  const exec: GhUpstreamExec = async (args) => {
    upstream.push(args);
    return args[1] === "user"
      ? { stdout: "octo\n", stderr: "", exitCode: 0 }
      : { stdout: `HTTP/2.0 200 OK\r\nCache-Control: private, max-age=60\r\n\r\n${PR_BODY}`, stderr: "", exitCode: 0 };
  };
  const broker = new GhReadBroker(dir, exec, clockFromMillisFn(() => Date.now()), async () => {}, () => 1e12);
  const server = await serveGhReadBroker({ dir, broker });
  t.after(() => server.close());
  return { cache, upstream };
}

/** Runs `body` (module source) in a child that routes sync reads through the broker under `cache`. */
function inChild(cache: string, body: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, RMD_GH_CACHE_HOME: cache };
  env.NODE_OPTIONS = "";
  env.NODE_V8_COVERAGE = "";
  env.NODE_TEST_CONTEXT = "";
  env.GH_TOKEN = "";
  env.GITHUB_TOKEN = "";
  const transport = pathToFileURL(join(REPO_ROOT, "src", "lib", "github-transport.ts")).href;
  const runTask = pathToFileURL(join(REPO_ROOT, "src", "run-task.ts")).href;
  const source = `const T = await import(${JSON.stringify(transport)}); const R = await import(${JSON.stringify(runTask)}); ${body}`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source],
      { env, cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => { stdout += c; });
    child.stderr.setEncoding("utf8").on("data", (c: string) => { stderr += c; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const pullReads = (upstream: string[][]): number => upstream.filter((a) => a[1] !== "user").length;

test("W1-T15876 criterion 1: a sync live-state read with fresh sends a revalidating broker request", { timeout: 120_000 }, async (t) => {
  const { cache, upstream } = await liveBroker(t);
  const args = JSON.stringify(["api", "repos/o/r/pulls/7"]);
  const out = await inChild(cache, `
    T.ghJson(${args});
    T.ghJson(${args});
    T.ghJson(${args}, undefined, undefined, undefined, { fresh: true });
    console.log("done");`);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /done/);
  // The first read reaches upstream, the second is a cache hit, and only the `fresh` one revalidates.
  assert.equal(pullReads(upstream), 2, "one upstream read for the two plain reads, one more for the fresh read");
});

test("W1-T15876 criterion 1: a read without fresh sends the request it always did", { timeout: 120_000 }, async (t) => {
  const { cache, upstream } = await liveBroker(t);
  const args = JSON.stringify(["api", "repos/o/r/pulls/7"]);
  const out = await inChild(cache, `T.ghJson(${args}); T.ghJson(${args}); console.log("done");`);
  assert.equal(out.code, 0, out.stderr);
  assert.equal(pullReads(upstream), 1, "the second plain read is served from the broker's cache");
});

test("W1-T15876 criterion 2: the verb's fix-rung live-state read requests forced revalidation", { timeout: 120_000 }, async (t) => {
  const { cache, upstream } = await liveBroker(t);
  const out = await inChild(cache, `
    const a = R.ghLiveStateFresh(${JSON.stringify(PR_URL)});
    const b = R.ghLiveStateFresh(${JSON.stringify(PR_URL)});
    console.log(JSON.stringify([a, b]));`);
  assert.equal(out.code, 0, out.stderr);
  const [a, b] = JSON.parse(out.stdout.trim().split("\n").pop()!) as Array<{ ok: boolean; state?: string; headSha?: string }>;
  assert.deepEqual(a, { ok: true, state: "OPEN", headSha: "abc123" });
  assert.deepEqual(b, a);
  assert.equal(pullReads(upstream), 2, "each fix-rung read revalidates rather than reading the cached terminal-state row");
});

test("W1-T15876 criterion 1: the sync client spawn carries fresh only when asked", () => {
  const read = ["api", "repos/o/r/pulls/7"];
  const plain = ghBrokerClientSpawn("/s.sock", read, "agent", []);
  const fresh = ghBrokerClientSpawn("/s.sock", read, "agent", [], { fresh: true });
  assert.ok(!plain.args.includes(GH_BROKER_FRESH_FLAG), "an omitted fresh sends today's argv");
  assert.deepEqual(plain.args, ghBrokerClientSpawn("/s.sock", read, "agent", [], {}).args);
  const at = fresh.args.indexOf("/s.sock");
  assert.deepEqual(fresh.args.slice(at), ["/s.sock", "agent", GH_BROKER_FRESH_FLAG, ...read]);
});
