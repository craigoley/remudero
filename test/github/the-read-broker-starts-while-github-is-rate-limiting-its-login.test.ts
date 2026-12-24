import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import { brokerGhRead, ghBrokerDir } from "#src/lib/gh-read-broker-client.js";
import { GH_BROKER_LOGIN, GhReadBroker, serveGhReadBroker, type GhUpstreamExec, type GhUpstreamResult } from "#src/lib/gh-read-broker.js";
import { MAX_UNIX_SOCKET_PATH_BYTES, shortPathWhenTooLong } from "#src/lib/short-path-root.js";

const START = 1_800_000_000_000;
/** Serves, and closes at once if it serves: a broken refusal fails its assertion instead of holding the process open. */
const servesAndCloses = async (f: { dir: string; broker: GhReadBroker }) => (await serveGhReadBroker({ dir: f.dir, broker: f.broker })).close();
const ok = (stdout: string): GhUpstreamResult => ({ stdout, stderr: "", exitCode: 0 });
/** What `gh api user --jq .login` printed on the Mac while the account was over its limit. */
const LIMITED: GhUpstreamResult = {
  stdout: '{"message":"API rate limit exceeded for user ID 1.","status":"403"}',
  stderr: "gh: API rate limit exceeded for user ID 1. (HTTP 403)\n",
  exitCode: 1,
};

/** A broker on a virtual clock whose login lookups answer `answers` in order, the last one from then on. */
function fixture(t: TestContext, answers: Array<GhUpstreamResult | Error>, recorded?: string) {
  const prefix = "rmd-l-";
  const cache = mkdtempSync(shortPathWhenTooLong(join(tmpdir(), prefix), (root) => join(root, prefix),
    (candidate) => Buffer.byteLength(join(`${candidate}XXXXXX`, "cache", "remudero", "gh-broker", "broker.sock")) <= MAX_UNIX_SOCKET_PATH_BYTES,
    existsSync));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const dir = ghBrokerDir({ RMD_GH_CACHE_HOME: cache })!;
  const paceRoot = join(cache, "pace");
  for (const login of ["octo", "hubot"]) mkdirSync(join(paceRoot, login), { recursive: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (recorded !== undefined) writeFileSync(join(dir, GH_BROKER_LOGIN), `${recorded}\n`);
  let now = START;
  const lookups: Array<{ at: number; socket: boolean; heartbeat: boolean }> = [];
  const reads: number[] = [];
  const exec: GhUpstreamExec = async (args) => {
    if (args[1] !== "user") {
      reads.push(now);
      return ok('HTTP/2.0 200 OK\r\nCache-Control: private, max-age=1\r\n\r\n{"n":1}');
    }
    lookups.push({ at: now, socket: existsSync(join(dir, "broker.sock")), heartbeat: existsSync(join(dir, "heartbeat")) });
    const answer = answers[Math.min(lookups.length, answers.length) - 1];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const broker = new GhReadBroker(dir, exec, clockFromMillisFn(() => now), async (ms) => {
    now += ms;
    await new Promise((resolve) => setImmediate(resolve));
  }, () => 1e12, { sharedPaceRoot: paceRoot, account: "t" });
  const file = () => readFileSync(join(dir, GH_BROKER_LOGIN), "utf8").trim();
  return { dir, paceRoot, broker, lookups, reads, file, status: () => broker.status() as { login: string | null } };
}

test("W1-T18391 criterion 1: a rate limited login lookup starts the broker with the recorded login", { timeout: 60_000 }, async (t) => {
  const f = fixture(t, [ok("octo\n")]);
  await servesAndCloses(f);
  assert.equal(f.file(), "octo", "a successful lookup records the login");
  assert.equal(statSync(join(f.dir, GH_BROKER_LOGIN)).mode & 0o777, 0o600, "only its owner can read it");

  const limited = fixture(t, [LIMITED, ok("octo\n")], "octo");
  // The other account's broker paced this login before the limit, so the shared state names no hold.
  writeFileSync(join(limited.paceRoot, "octo", "state-core.json"),
    JSON.stringify({ gapMs: 0, holdUntilMs: 0, lastStartMs: null, secondaryRefusals: 0, primary: null, seen: {} }));
  const server = await serveGhReadBroker({ dir: limited.dir, broker: limited.broker });
  t.after(() => server.close());
  assert.equal(limited.status().login, "octo");
  assert.equal(limited.lookups.length, 1, "it starts on one lookup");
  const read = await brokerGhRead(server.socketPath, ["api", "repos/o/r/pulls/7"], { class: "agent", caller: "a" });
  assert.equal(read.exitCode, 0, read.stderr);
  assert.ok(limited.reads[0] >= START + 60_000, `the first read waits out the hold, not ${limited.reads[0] - START} ms`);
});

test("W1-T18391 criterion 2: with no recorded login one process waits out the limit and looks up once more", { timeout: 60_000 }, async (t) => {
  const f = fixture(t, [LIMITED, ok("octo\n")]);
  const server = await serveGhReadBroker({ dir: f.dir, broker: f.broker });
  t.after(() => server.close());
  assert.equal(f.lookups.length, 2, "one lookup before the hold and one after it");
  assert.ok(f.lookups[1].at >= START + 60_000, "no request is made during the hold");
  assert.deepEqual(f.lookups.map((l) => [l.socket, l.heartbeat]), [[false, false], [false, false]], "nothing says it serves while it waits");
  assert.equal(f.status().login, "octo");
  assert.equal(f.file(), "octo");
});

test("W1-T18391 criterion 3: a different login after the limit replaces the recorded one", { timeout: 60_000 }, async (t) => {
  const f = fixture(t, [LIMITED, ok("hubot\n")], "octo");
  const server = await serveGhReadBroker({ dir: f.dir, broker: f.broker });
  t.after(() => server.close());
  const read = (n: number) => brokerGhRead(server.socketPath, ["api", `repos/o/r/pulls/${n}`], { class: "agent", caller: "a" });
  assert.equal((await read(1)).exitCode, 0);
  assert.equal((await read(2)).exitCode, 0);
  assert.equal(f.lookups.length, 2, "one more lookup, and none for each read");
  assert.equal(f.status().login, "hubot");
  assert.equal(f.file(), "hubot");
  assert.ok(existsSync(join(f.paceRoot, "hubot", "state-core.json")), "it paces with the new login's shared directory");
});

test("W1-T18391 criterion 4: invariant:no-identity-still-refuses — a recorded login never stands in for a failed authentication", { timeout: 60_000 }, async (t) => {
  for (const [tag, answers, lookups] of [
    ["empty", [ok("")], 1],
    ["unauthenticated", [{ stdout: "", stderr: "HTTP 401: Requires authentication\n", exitCode: 4 }], 1],
    ["thrown", [new Error("gh vanished")], 1],
  ] as const) {
    const f = fixture(t, [...answers], "octo");
    await assert.rejects(servesAndCloses(f), /no GitHub identity \(login reads unknown/, tag);
    assert.equal(f.lookups.length, lookups, `${tag}: one lookup`);
    assert.equal(existsSync(join(f.dir, "broker.sock")), false, `${tag}: no socket`);
    assert.equal(existsSync(join(f.dir, "heartbeat")), false, `${tag}: no heartbeat`);
  }
  // The same holds for the lookup made after a wait.
  const late = fixture(t, [LIMITED, new Error("gh vanished")]);
  await assert.rejects(servesAndCloses(late), /no GitHub identity/);
  assert.equal(late.lookups.length, 2);
});
