import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { configureGithubHttpRead, resetGithubHttpReadStore } from "#src/lib/github-http-read.js";
import { ghCallSiteFromStack, ghJsonAsync, takeGhReadCadenceTally } from "#src/lib/github-transport.js";
import { runStepsAsync, step } from "#src/lib/git-push.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ROOT = "/app";
const TRANSPORT = `${ROOT}/src/lib/github-transport.ts`;

test("W1-T15493 criterion 1: skip step drivers by file and function name", () => {
  for (const driver of ["runStepsAsync", "async runStepsAsync", "runStepsSync", "Object.next"]) {
    for (const line of [12, 1009]) {
      const stack = `Error\n    at ghJson (${TRANSPORT}:40:2)\n` +
        `    at ${driver} (file:///app/src/lib/git-push.ts:${line}:26)\n` +
        "    at caller (/app/src/lib/arm-auto-merge.ts:819:10)";
      assert.equal(ghCallSiteFromStack(stack, TRANSPORT, ROOT), "src/lib/arm-auto-merge.ts:819");
    }
  }
  const drivers = ["runStepsAsync", "Object.next", "runStepsSync"]
    .map((name) => `    at ${name} (/app/src/lib/git-push.ts:10:2)`).join("\n");
  assert.equal(ghCallSiteFromStack(`Error\n${drivers}`, TRANSPORT, ROOT), "unknown");
  assert.equal(ghCallSiteFromStack(`${drivers}\n    at caller (/app/src/lib/fleet-lane.ts:288:3)`, TRANSPORT, ROOT),
    "src/lib/fleet-lane.ts:288");
});

test("W1-T15493 criterion 2: a REST read through runStepsAsync records its caller as file:line", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-driver-call-site-"));
  const keys = ["GH_TOKEN", "GITHUB_TOKEN", "GH_HOST", "RMD_GH_CACHE_HOME", "RMD_GH_TRANSPORT_FLOOR", "RMD_GH_BROKER_SOCKET"] as const;
  const saved = keys.map((key) => process.env[key]);
  t.after(() => {
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
    configureGithubHttpRead(undefined);
    resetGithubHttpReadStore();
    takeGhReadCadenceTally({});
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.GH_TOKEN = "call-site-fixture-token";
  delete process.env.GITHUB_TOKEN;
  delete process.env.GH_HOST;
  delete process.env.RMD_GH_BROKER_SOCKET;
  process.env.RMD_GH_CACHE_HOME = dir;
  process.env.RMD_GH_TRANSPORT_FLOOR = "advisory";
  resetGithubHttpReadStore();
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, "https://call-site.invalid/repos/o/r/pulls/7");
    requests++;
    return new Response('{"number":7}', { headers: { "content-type": "application/json" } });
  });
  configureGithubHttpRead({ origin: "https://call-site.invalid" });
  takeGhReadCadenceTally({});
  function* reads() { return yield* step(ghJsonAsync.bind(undefined, ["api", "repos/o/r/pulls/7"])); }
  async function caller() {
    const site = new Error(); const result = await runStepsAsync(reads());
    return { site, result };
  }
  const { site, result } = await caller();
  const frame = /\((file:\/\/[^()]+|\/[^()]+):(\d+):\d+\)/.exec(site.stack!.split("\n")[1]);
  assert.ok(frame);
  const file = frame[1].startsWith("file://") ? fileURLToPath(frame[1]) : frame[1];
  const expected = `${relative(REPO_ROOT, file)}:${frame[2]}`;
  assert.deepEqual(result, { number: 7 });
  assert.equal(requests, 1);
  const tally = takeGhReadCadenceTally({});
  assert.deepEqual(tally.reads_stamped, { advisory: 1, enforce: 0, wait: 0 });
  assert.deepEqual(tally.reads_by_call_site, { [expected]: 1 });
});

test("W1-T15493 criterion 3: preserve attribution without a driver frame", () => {
  for (const [frame, expected] of [
    ["caller (/app/src/lib/fold-debt-pull.ts:126:23)", "src/lib/fold-debt-pull.ts:126"],
    ["pushRunBranchAsync (/app/src/lib/git-push.ts:218:3)", "src/lib/git-push.ts:218"],
    ["runStepsAsync (/app/src/lib/other.ts:10:2)", "src/lib/other.ts:10"],
    ["Object.next (/app/src/lib/other.ts:11:2)", "src/lib/other.ts:11"],
    ["process.processTicksAndRejections (node:internal/process/task_queues:105:5)", "unknown"],
  ]) {
    const stack = `Error\n    at ghJson (${TRANSPORT}:40:2)\n` +
      "    at external (/app/node_modules/pkg/index.js:1:2)\n" +
      "    at elsewhere (/outside/tool.js:1:2)\n" + `    at ${frame}`;
    assert.equal(ghCallSiteFromStack(stack, TRANSPORT, ROOT), expected);
  }
});
