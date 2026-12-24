// Every daemon read the fleet pause with `git ls-remote`, three processes a read, about every two seconds. The read now
// goes over a connection that stays open. It decides whether a daemon may start work, so any doubt still goes to git.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  checkSharedPause, disposeSharedPauseRefresh, postSharedPause, prepareSharedPause, realSharedPauseGitDeps, sharedPauseRef,
  SHARED_PAUSE_POST_RETRY_MS, type SharedPausePost,
} from "#src/lib/fleet-control.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SHA = "a453dd98f07d210c1e41cefc3f2b7103dbb7b520";
const TYPE = "application/x-git-upload-pack-result";
const READ = ["ls-remote", "origin", sharedPauseRef()];
const pkt = (text: string): string => (text.length + 4).toString(16).padStart(4, "0") + text;
const HELD = `${pkt(`${SHA} ${sharedPauseRef()}\n`)}0000`;
const answers = (body: string, status = 200, type: string | null = TYPE): SharedPausePost => async () => ({ status, type, body });

/** A checkout whose origin is `url`, and a git on PATH that logs each call, prints `out` and exits `status`. */
function checkout(t: TestContext, { url = "https://github.com/acme/fleet.git", status = 0, out = "" } = {}): { root: string; gitCalls: () => string[] } {
  const root = ownedFixtureDir(t, "pause-read-").dir;
  const log = join(root, "calls.log");
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, ".git", "config"), `[remote "origin"]\n\turl = ${url}\n`);
  writeFileSync(join(root, "out"), out);
  writeFileSync(join(root, "bin", "git"), `#!/bin/sh\nshift 2\necho "$*" >> "${log}"\ncat "${root}/out"\nexit ${status}\n`);
  chmodSync(join(root, "bin", "git"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${join(root, "bin")}:${path}`;
  t.after(() => { process.env.PATH = path; });
  return { root, gitCalls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
}

test("W1-T18466 criterion 1: a pause read starts no process and answers as git ls-remote prints it", async (t) => {
  const { root, gitCalls } = checkout(t);
  const asked: string[] = [];
  let body = "0000";
  const deps = realSharedPauseGitDeps(root, undefined, async (url, question) => { asked.push(url, question); return { status: 200, type: TYPE, body }; });
  assert.deepEqual(await deps.runAsync!(READ), { status: 0, stdout: "" }, "no hold");
  body = HELD;
  assert.deepEqual(await deps.runAsyncFresh!(READ), { status: 0, stdout: `${SHA}\t${sharedPauseRef()}\n` }, "a hold");
  body = `${pkt(`${SHA} ${sharedPauseRef()}-other\n`)}0000`;
  assert.deepEqual(await deps.runAsync!(READ), { status: 0, stdout: "" }, "a longer name is not the hold");
  assert.deepEqual(gitCalls(), []);
  assert.equal(asked[0], "https://github.com/acme/fleet.git/git-upload-pack");
  assert.match(asked[1]!, /command=ls-refs\n.*0001.*ref-prefix refs\/rmd-pause\/hold\n0000$/s);
});

test("W1-T18466 criterion 2: when GitHub does not answer the new read or git, the daemon holds", async (t) => {
  for (const post of [
    async () => { throw new TypeError("fetch failed"); },
    answers("", 503, "text/html"),
    answers("", 200),
  ] satisfies SharedPausePost[]) {
    const { root, gitCalls } = checkout(t, { status: 128 });
    const deps = realSharedPauseGitDeps(root, undefined, post);
    t.after(() => disposeSharedPauseRefresh(deps));
    await prepareSharedPause(root, deps);
    assert.match(checkSharedPause(root, deps) ?? "", /cannot reach origin .* holding/);
    assert.equal(gitCalls().length, 1, "git was asked before the daemon was held");
  }
});

test("W1-T18466 criterion 3: an answer that is not whole and well formed never counts, and git's does", async (t) => {
  const unusable: Record<string, SharedPausePost> = {
    "cut before its end": answers(HELD.slice(0, -4)),
    "cut inside a line": answers(HELD.slice(0, 20)),
    "text after its end": answers(`0000${HELD}`),
    "an error line": answers(`${pkt("ERR upload-pack: not our ref\n")}0000`),
    "a delimiter": answers("00010000"),
    "a page": answers("<html>", 200, "text/html"),
    "a page called an answer": answers("<html>0000"),
    "a refusal": answers("0000", 401),
    "no type": answers("0000", 200, null),
  };
  for (const [name, post] of Object.entries(unusable)) {
    const { root, gitCalls } = checkout(t, { out: `${SHA}\t${sharedPauseRef()}\n` });
    const read = await realSharedPauseGitDeps(root, undefined, post).runAsync!(READ);
    assert.deepEqual(read, { status: 0, stdout: `${SHA}\t${sharedPauseRef()}\n` }, `${name}: git's hold is the answer`);
    assert.equal(gitCalls().length, 1, name);
  }
});

test("W1-T18466 criterion 4: after a failed read git answers for a minute, then the connection is tried again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { root, gitCalls } = checkout(t);
  let posts = 0;
  const deps = realSharedPauseGitDeps(root, undefined, async () => { posts += 1; if (posts === 1) throw new Error("reset"); return { status: 200, type: TYPE, body: "0000" }; });
  await deps.runAsync!(READ);
  t.mock.timers.tick(SHARED_PAUSE_POST_RETRY_MS - 1);
  await deps.runAsync!(READ);
  assert.deepEqual([posts, gitCalls().length], [1, 2]);
  t.mock.timers.tick(1);
  await deps.runAsync!(READ);
  assert.deepEqual([posts, gitCalls().length], [2, 2]);
});

test("W1-T18466 criterion 5: only the pause read of a plain GitHub address uses the connection", async (t) => {
  const never: SharedPausePost = async () => assert.fail("the connection was used");
  for (const url of ["git@github.com:acme/fleet.git", "https://user:word@github.com/acme/fleet.git", "https://example.invalid/acme/fleet.git", "/srv/fleet.git"]) {
    const { root, gitCalls } = checkout(t, { url });
    await realSharedPauseGitDeps(root, undefined, never).runAsync!(READ);
    assert.equal(gitCalls().length, 1, url);
  }
  const { root, gitCalls } = checkout(t);
  await realSharedPauseGitDeps(root, undefined, never).runAsync!(["cat-file", "-p", SHA]);
  assert.equal(gitCalls().length, 1, "another git call");
});

test("W1-T18466 criterion 6: the real request speaks git's protocol and refuses a redirect", async (t) => {
  const seen: Array<Record<string, unknown>> = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      seen.push({ method: request.method, protocol: request.headers["git-protocol"], type: request.headers["content-type"], body });
      if (request.url === "/moved") response.writeHead(302, { location: "/git-upload-pack" }).end();
      else response.writeHead(200, { "content-type": TYPE }).end(HELD);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.deepEqual(await postSharedPause(`${base}/git-upload-pack`, "0000"), { status: 200, type: TYPE, body: HELD });
  assert.deepEqual(seen, [{ method: "POST", protocol: "version=2", type: "application/x-git-upload-pack-request", body: "0000" }]);
  await assert.rejects(postSharedPause(`${base}/moved`, "0000"));
  assert.equal(seen.length, 2, "the redirect was not followed");
});
