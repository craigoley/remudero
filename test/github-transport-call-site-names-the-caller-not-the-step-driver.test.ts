import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { ghCallSiteFromStack, ghJsonAsync, takeGhReadCadenceTally } from "#src/lib/github-transport.js";
import { runStepsAsync, step } from "#src/lib/git-push.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ROOT = REPO_ROOT;
const TRANSPORT = `${ROOT}/src/lib/github-transport.ts`;

test("W1-T15493 criterion 1: driver frames are skipped by file and function name", () => {
  const stack = [
    "Error",
    `    at ghJson (/app/src/lib/github-transport.ts:1200:5)`,
    "    at async runStepsAsync (/app/src/lib/git-push.ts:1005:16)",
    "    at driveIterator (/app/src/lib/git-push.ts:1100:8)",
    "    at buildReadSteps (/app/test/github-transport-call-site-names-the-caller-not-the-step-driver.test.ts:19:3)",
  ].join("\n");
  assert.equal(ghCallSiteFromStack(stack, "/app/src/lib/github-transport.ts", "/app"),
    "test/github-transport-call-site-names-the-caller-not-the-step-driver.test.ts:19");
});

test("W1-T15493 criterion 2: an async step read records the builder call site", async (t) => {
  const saved = { GH_TOKEN: process.env.GH_TOKEN, GH_HOST: process.env.GH_HOST, PATH: process.env.PATH };
  const shim = ghShim([{ when: "api", stdout: "[]" }]);
  process.env.GH_TOKEN = "w1-t15493-fixture-token";
  process.env.GH_HOST = "github.example.invalid";
  process.env.PATH = `${shim.dir}:${saved.PATH ?? ""}`;
  t.after(() => {
    if (saved.GH_TOKEN === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = saved.GH_TOKEN;
    if (saved.GH_HOST === undefined) delete process.env.GH_HOST; else process.env.GH_HOST = saved.GH_HOST;
    if (saved.PATH === undefined) delete process.env.PATH; else process.env.PATH = saved.PATH;
    rmSync(shim.dir, { recursive: true, force: true });
  });
  takeGhReadCadenceTally();
  function buildReadSteps() {
    return (function* () {
      return yield* step(() => ghJsonAsync(["api", "repos/o/r/pulls/15493"]));
    })();
  }
  assert.deepEqual(await runStepsAsync(buildReadSteps()), []);
  const sites = takeGhReadCadenceTally().reads_by_call_site;
  assert.ok(Object.keys(sites).some((site) => site.startsWith("test/github-transport-call-site-names-the-caller-not-the-step-driver.test.ts:")),
    JSON.stringify(sites));
  assert.equal(Object.keys(sites).some((site) => site.startsWith("src/lib/git-push.ts:")), false, JSON.stringify(sites));
});

test("W1-T15493 criterion 3: a stack without a driver keeps its original call site", () => {
  const stack = [
    "Error",
    `    at ghJson (${TRANSPORT}:1200:5)`,
    `    at pullRead (${ROOT}/src/lib/fold-debt-pull.ts:126:23)`,
  ].join("\n");
  assert.equal(ghCallSiteFromStack(stack, TRANSPORT, ROOT), "src/lib/fold-debt-pull.ts:126");
});
