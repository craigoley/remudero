import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import {
  configureGithubHttpRead, githubHttpPagedRead, githubHttpRead, parseGhApiRead,
} from "#src/lib/github-http-read.js";

const TOKEN = "w1-t17164-fixture-token";
const PATH = "repos/o/r/issues?per_page=1";

function apiServer(t: TestContext, next: (origin: string) => string, origin = "https://api.github.com") {
  const requests: Array<{ url: string; authorization: string | undefined }> = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, origin, "the token must stay on the configured origin");
    requests.push({ url: `${url.pathname}${url.search}`, authorization: new Headers(init.headers).get("authorization") ?? undefined });
    const first = `${url.pathname}${url.search}` === `/${PATH}`;
    return new Response(first ? "[1]" : "[2]", {
      headers: first ? { link: `<${next(origin)}>; rel="next"` } : {},
    });
  });
  configureGithubHttpRead({ origin });
  t.after(() => configureGithubHttpRead(undefined));
  return { origin, requests };
}

test("W1-T17164 a request path that resolves off the API origin is refused before fetch", async (t) => {
  configureGithubHttpRead(undefined);
  t.after(() => configureGithubHttpRead(undefined));
  const send = t.mock.method(globalThis, "fetch", async () => new Response("[]"));
  const paths = [
    "https://attacker.example/collect", "//attacker.example/collect", "http://api.github.com/repos/o/r",
    "http:attacker.example/collect", "ftp:attacker.example/collect", "data:text/plain,unexpected",
    "https://api.github.com.attacker.example/collect", "https://api.github.com@attacker.example/collect",
    "https://api.github.com:444/repos/o/r", "\\\\attacker.example/collect", "repos\\o/r",
    "attacker@example/collect", "attacker@example", "../repos/o/r", "repos/../o/r", "repos/o/..",
    "repos/o/..?page=2", "repos/o/..#next", "repos/%2e/o/r", "repos/%2E%2e/o/r",
    "repos/o%2fr/issues", "repos/o%2Fr/issues", "http://[invalid",
    // The URL parser drops these characters, so each of these would otherwise resolve as a `..` traversal.
    "repos/.\t./o/r", "repos/.\n./o/r", "\u0001../repos/o/r", " ../repos/o/r",
  ];
  for (const path of paths) {
    await t.test(JSON.stringify(path), async () => {
      const args = ["api", path];
      await assert.rejects(githubHttpRead({ args, path, include: false }, TOKEN), { name: "GithubHttpReadPathError" });
      const parsed = parseGhApiRead(args);
      if (parsed?.path === path) {
        await assert.rejects(githubHttpRead(parsed, TOKEN), { name: "GithubHttpReadPathError" });
      }
      assert.equal(send.mock.callCount(), 0, "a refused path must never reach fetch");
    });
  }
});

test("W1-T17164 a next link on another origin is refused", async (t) => {
  for (const next of [
    "https://attacker.example/collect", "http://api.github.com/repos/o/r", "https://api.github.com:444/repos/o/r",
    "https://api.github.com@attacker.example/collect", "//attacker.example/collect",
    "https://api.github.com/repos/../collect", "https://api.github.com/repos/%2e/collect",
    "https://api.github.com/repos/o%2Fr", "https://api.github.com/repos\\collect",
    "https://api.github.com/repos/.\t./collect", "https://[invalid",
  ]) {
    await t.test(JSON.stringify(next), async (t) => {
      const server = apiServer(t, () => next);
      let before = 0;
      let after = 0;
      await assert.rejects(githubHttpPagedRead(parseGhApiRead(["api", PATH, "--paginate"])!, TOKEN, {
        beforePage: async () => { before += 1; }, afterPage: () => { after += 1; },
      }), { name: "GithubHttpReadPathError", code: 1, stdout: "[1]" });
      assert.deepEqual(server.requests, [{ url: `/${PATH}`, authorization: `token ${TOKEN}` }]);
      assert.equal(before, 0, "the refused next page claims no read");
      assert.equal(after, 1);
    });
  }
});

test("W1-T17164 a path with an unencoded non-ASCII character still fetches, percent-encoded", async (t) => {
  const server = apiServer(t, () => "unused");
  await githubHttpRead(parseGhApiRead(["api", "repos/o/r/contents/é.md"])!, TOKEN);
  assert.deepEqual(server.requests, [{ url: "/repos/o/r/contents/%C3%A9.md", authorization: `token ${TOKEN}` }]);
});

test("W1-T17164 an ordinary API path and same-origin next link still fetch", async (t) => {
  const paths = [
    "repos/o/r", PATH,
    `repos/o/r/pulls?head=${encodeURIComponent("o:remudero/x")}`,
    `repos/o/r/commits?path=${encodeURIComponent("src/a.ts")}`,
    `search/issues?q=${encodeURIComponent("repo:o/r")}`,
    "repos/o/r/compare/main...topic~1", "repos/o/r/labels?name=[a]|b^c",
  ];
  for (const origin of ["https://api.github.com", "https://github-api.example:8443"]) {
    for (const path of paths) {
      await t.test(`${origin}/${path}`, async (t) => {
        assert.equal(parseGhApiRead(["api", path])?.path, path, "the in-process client sends this path");
        const nextPath = `${path}${path.includes("?") ? "&" : "?"}page=2`;
        const server = apiServer(t, (origin) => `${origin}/${nextPath}`, origin);
        const single = await githubHttpRead(parseGhApiRead(["api", path])!, TOKEN);
        assert.equal(single.status, 200);
        assert.equal(single.body, path === PATH ? "[1]" : "[2]");
        let before = 0;
        const bodies: string[] = [];
        const stdout = await githubHttpPagedRead(parseGhApiRead(["api", PATH, "--paginate"])!, TOKEN, {
          beforePage: async () => { before += 1; }, afterPage: (page) => { bodies.push(page.body); },
        });
        assert.equal(stdout, "[1][2]");
        assert.equal(before, 1);
        assert.deepEqual(bodies, ["[1]", "[2]"]);
        assert.deepEqual(server.requests, [`/${path}`, `/${PATH}`, `/${nextPath}`]
          .map((url) => ({ url, authorization: `token ${TOKEN}` })));
      });
    }
  }
});
