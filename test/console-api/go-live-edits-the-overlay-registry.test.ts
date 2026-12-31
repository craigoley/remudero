import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildOnboardingGoLiveRoutes, type ServeDeps } from "#src/lib/serve.js";
import { GoLiveError, overlayGoLiveTarget, type GoLiveApi } from "#src/lib/onboarding-golive.js";

const registry = `instances:
  core:
    github_repo: owner/core
    primary: true
  app:
    github_repo: owner/app
    mode: shadow
`;
const filePath = ".remudero/daemon-instances.yaml";
const sha = (text: string) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");

async function exercise(t: TestContext, pointer: boolean) {
  const root = mkdtempSync(join(tmpdir(), "rmd-golive-overlay-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".remudero"));
  writeFileSync(join(root, filePath), registry);
  if (pointer) writeFileSync(join(root, ".remudero/overlay-home.json"), JSON.stringify({ repo: "owner/home", paths: [filePath] }));
  const calls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const base = "a".repeat(40), tree = "b".repeat(40), directory = "c".repeat(40);
  const api: GoLiveApi = async (method, path, body) => {
    calls.push({ method, path, body });
    const repo = `repos/${pointer ? "owner/home" : "owner/core"}`;
    assert.ok(path.startsWith(repo + "/") || path === repo, path);
    if (method === "GET") {
      if (path === repo) return { id: 12, full_name: "owner/home", default_branch: "main" };
      if (path === `${repo}/git/ref/heads/main`) return { object: { type: "commit", sha: base } };
      if (path === `${repo}/git/commits/${base}`) return { sha: base, tree: { sha: tree } };
      if (path === `${repo}/git/trees/${tree}`) return { sha: tree, truncated: false, tree: [{ path: ".remudero", type: "tree", mode: "040000", sha: directory }] };
      if (path === `${repo}/git/trees/${directory}`) return { sha: directory, truncated: false, tree: [{ path: "daemon-instances.yaml", type: "blob", mode: "100644", sha: sha(registry) }] };
      assert.equal(path, `${repo}/contents/${filePath}?ref=${base}`);
      return { type: "file", path: filePath, encoding: "base64", size: Buffer.byteLength(registry), sha: sha(registry), content: Buffer.from(registry).toString("base64") };
    }
    if (path === `${repo}/git/refs`) return { ref: body?.ref, object: { type: "commit", sha: base } };
    if (method === "PUT") {
      assert.equal(path, `${repo}/contents/${filePath}`);
      assert.equal(body?.sha, sha(registry));
      const content = Buffer.from(String(body?.content), "base64").toString();
      assert.equal(content, registry.replace("mode: shadow", "mode: live"));
      return { content: { sha: sha(content) }, commit: { sha: "d".repeat(40), parents: [{ sha: base }] } };
    }
    assert.equal(path, `${repo}/pulls`);
    return { number: 5, html_url: `https://github.com/${pointer ? "owner/home" : "owner/core"}/pull/5` };
  };
  const routes = buildOnboardingGoLiveRoutes({
    questionsRoot: root, ledgerPath: join(root, "ledger.ndjson"),
    instances: { registryPath: join(root, filePath), stateBase: root },
    onboardingGoLive: { api, writeLedger: () => {}, readRows: async () => [1, 2, 3].map(n => ({
      step: "shadow.verdict", run_id: `run-${n}`, pr_url: `https://github.com/owner/app/pull/${n}`, review_verdict: "PASS", would: "would_merge",
    })) },
  } as unknown as ServeDeps);
  const route = routes.find(route => route.method === "POST" && route.path === "/v1/i/app/go-live");
  assert.ok(route);
  assert.equal(route.scope, "write");
  assert.equal(route.tier, "high");
  let status = 0, response = "";
  await route.handler({ url: route.path,
    [Symbol.for("remudero.service.verifiedActor")]: "owner",
    [Symbol.for("remudero.service.rawBody")]: "",
  } as never, {
    writeHead(code: number) { status = code; },
    end(chunk: string) { response += chunk; },
  } as never, { params: {} });
  assert.equal(status, 202, response);
  assert.equal(JSON.parse(response).pr_url, `https://github.com/${pointer ? "owner/home" : "owner/core"}/pull/5`);
  assert.equal(readFileSync(join(root, filePath), "utf8"), registry);
  return calls;
}

test("W1-T13765 criterion 1: console go-live opens the shadow promotion on the overlay repository", async t => {
  const calls = await exercise(t, true);
  assert.equal(calls.find(call => call.path.endsWith("/pulls"))?.path, "repos/owner/home/pulls");
});

test("W1-T13765 criterion 2: overlay promotion leaves core untouched and no pointer preserves the core target", async t => {
  const overlay = await exercise(t, true);
  assert.deepEqual(overlay.filter(call => call.method === "PUT").map(call => call.path), [`repos/owner/home/contents/${filePath}`]);
  const legacy = await exercise(t, false);
  assert.deepEqual(legacy.filter(call => call.method === "PUT").map(call => call.path), [`repos/owner/core/contents/${filePath}`]);
});


test("an unreadable overlay pointer refuses while an unrelated pointer preserves the legacy target", t => {
  const root = mkdtempSync(join(tmpdir(), "rmd-golive-pointer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(overlayGoLiveTarget(root), undefined);
  mkdirSync(join(root, ".remudero"));
  const pointer = join(root, ".remudero/overlay-home.json");
  writeFileSync(pointer, JSON.stringify({ repo: "owner/home", paths: [".remudero/managed-repos.json"] }));
  assert.equal(overlayGoLiveTarget(root), undefined);
  writeFileSync(pointer, "malformed");
  assert.throws(() => overlayGoLiveTarget(root), error => error instanceof GoLiveError && error.code === "overlay_pointer_unreadable");
  rmSync(pointer);
  mkdirSync(pointer);
  assert.throws(() => overlayGoLiveTarget(root), error => error instanceof GoLiveError && error.code === "overlay_pointer_unreadable");
  rmSync(join(root, ".remudero"), { recursive: true });
  writeFileSync(join(root, ".remudero"), "not a directory");
  assert.equal(overlayGoLiveTarget(root), undefined);
});
