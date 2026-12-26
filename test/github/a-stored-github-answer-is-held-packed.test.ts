/**
 * W1-T19038: the in-process GitHub client keeps each answer so a 304 can return it. Core's full store took 72 MiB of heap for
 * its bound of 32, because one character outside Latin-1 makes V8 hold a whole text at two bytes each. A stored body is now
 * held packed. What is kept, what is evicted and what a 304 returns stay the same.
 * Each test points the client at a local server of its own and starts from an empty store.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test, { type TestContext } from "node:test";
import { daemonHolderSource } from "#src/lib/daemon-memory-census.js";
import { configureGithubHttpRead, githubHttpRead, githubHttpReadStoredBytes, githubHttpReadStoreSize, parseGhApiRead, resetGithubHttpReadStore,
  type GithubHttpReadResponse } from "#src/lib/github-http-read.js";

/** A stand-in for api.github.com that serves `bodies` by path, and answers 304 to a request that names its ETag. */
async function server(t: TestContext, bodies: Record<string, string>): Promise<{
  read(path: string): Promise<GithubHttpReadResponse>; bound(opts: { storeMaxBytes?: number; entryMaxBytes?: number }): void;
}> {
  const http = createServer((req, res) => {
    const etag = `"${req.url}"`, headers = { etag, date: "Fri, 25 Dec 2026 00:00:00 GMT", "content-type": "application/json; charset=utf-8" };
    if (req.headers["if-none-match"] === etag) res.writeHead(304, headers).end();
    else res.writeHead(200, headers).end(bodies[req.url!.slice(1)]);
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  resetGithubHttpReadStore();
  const origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  configureGithubHttpRead({ origin });
  t.after(async () => {
    configureGithubHttpRead(undefined);
    resetGithubHttpReadStore();
    http.closeAllConnections();
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  return {
    read: (path) => githubHttpRead(parseGhApiRead(["api", path])!, "w1-t19038-fixture-token", { identity: "fixture" }),
    bound: (opts) => configureGithubHttpRead({ origin, ...opts }),
  };
}

const runs = (n: number, title: string): string =>
  JSON.stringify(Array.from({ length: n }, (_, id) => ({ id, name: `coverage-shard (${id})`, status: "completed", conclusion: "success", title })));

test("W1-T19038 criterion 1: a stored answer comes back identical, whatever characters it holds", async (t) => {
  const bodies: Record<string, string> = {
    ascii: runs(40, "plain"), latin1: runs(40, "café ÿ \u0080"), wide: runs(40, "計画 — “quoted” \u2028"), emoji: runs(40, "🤖 done \u{10ffff}"),
    replaced: `["\ufffd"]`, short: "[]", empty: "", escaped: `{"nul":"\\u0000","lone":"\\ud800"}`, controls: "{\"a\":\t1}\r\n\u0000",
  };
  const { read } = await server(t, bodies);
  for (const [path, body] of Object.entries(bodies)) {
    const sent = await read(path);
    assert.equal(sent.body, body, `${path} as sent`);
    for (const repeat of [await read(path), await read(path)]) {
      assert.equal(repeat.notModified, true, `${path} is answered from the store`);
      assert.deepEqual(repeat, { ...sent, notModified: true });
    }
  }
});

test("W1-T19038 criterion 2: the bounds count an answer as GitHub sent it, so packing changes nothing about what is kept", async (t) => {
  // Each body packs to a small part of its size; a store that counted packed bytes would keep all of them.
  const bodies = Object.fromEntries(["a", "b", "c", "d"].map((path) => [path, runs(200, `計画 ${path}`)]));
  const { read, bound } = await server(t, bodies);
  const kept = async (path: string) => (await read(path)).notModified === true;
  assert.equal(await kept("a"), false);
  const one = githubHttpReadStoredBytes();
  assert.ok(one > Buffer.byteLength(bodies.a!), "the body's UTF-8 bytes and its headers");
  bound({ storeMaxBytes: one * 2 + 10 });
  assert.deepEqual([await kept("b"), await kept("a")], [false, true], "two fit");
  assert.deepEqual([await kept("c"), await kept("a"), await kept("b")], [false, true, false], "the least recently used one made room");
  bound({ entryMaxBytes: one - 1 });
  assert.deepEqual([await kept("d"), await kept("d")], [false, false], "an answer over the entry bound is not kept");
});

test("W1-T19038 criterion 3: a stored answer takes a small part of its size, and the memory census names the store", async (t) => {
  const { read } = await server(t, { big: runs(3000, "計画"), small: runs(1, "計画") });
  assert.deepEqual(githubHttpReadStoreSize(), { entries: 0, approx_bytes: 0 });
  await read("small");
  assert.ok(githubHttpReadStoreSize().approx_bytes < 2 * githubHttpReadStoredBytes(), "a short body keeps no larger buffer alive");
  await read("big");
  const size = githubHttpReadStoreSize();
  assert.equal(size.entries, 2);
  assert.ok(size.approx_bytes * 10 < githubHttpReadStoredBytes(), `${size.approx_bytes} of ${githubHttpReadStoredBytes()} bytes`);
  const held = daemonHolderSource({ sizedMemos: { githubReads: githubHttpReadStoreSize } })().find((h) => h.name === "memo:githubReads");
  assert.deepEqual(held?.size?.(), { entries: 2, bytes: size.approx_bytes, basis: "accounted" });
});
