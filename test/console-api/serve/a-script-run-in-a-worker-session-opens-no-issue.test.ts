import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { assertLiveWriteAllowed, LIVE_WRITE_OVERRIDE_ENV, LIVE_WRITE_SENTINEL_TOKEN, LiveWriteBlockedError } from "#src/lib/live-write-guard.js";
import { workerMarkerEnv } from "#src/lib/worker-containment.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const WORKER = workerMarkerEnv("review-PR1-1", "PR-1", "rmd-v1-fixture");

/** A session's own script: it judges an instance that has a ledger and no rows, with the real `gh` seam. */
const SCRIPT = `
import { checkInstanceLiveness } from "#src/lib/instance-gateway.js";
const [stateDir, ledgerPath] = process.argv.slice(2);
const [judged] = checkInstanceLiveness([{ name: "site", repo: "example/site", stateDir }],
  { ledgerPath, down: new Set(), log: (step, extra) => console.log(step, extra?.reason) });
console.log("judged", judged.state);
`;

function runScript(t: TestContext, extra: Record<string, string>): { out: string; opened: boolean } {
  const base = mkdtempSync(join(tmpdir(), "rmd-session-script-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, "site", "state");
  for (const dir of [stateDir, join(base, "home")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(stateDir, "ledger.ndjson"), "");
  const gh = ghShim([{ when: "--jq .private", stdout: "true" }, { when: "issue create", stdout: "https://github.com/example/ops/issues/1" }, { when: "api", stdout: "[]" }], { parent: base });
  const run = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-", stateDir, join(base, "ledger.ndjson")], {
    cwd: REPO_ROOT, input: SCRIPT, encoding: "utf8",
    env: { PATH: `${gh.dir}:${process.env.PATH}`, HOME: join(base, "home"), TMPDIR: base, GH_TOKEN: "a-token", RMD_ESCALATION_REPOSITORY: "example/ops", ...extra },
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /judged down/, "control: the instance is judged down, so the watch does try to page");
  return { out: run.stdout, opened: gh.calls().some((call) => call.startsWith("issue create")) };
}

test("a script run in a build or review session opens no issue", (t) => {
  const { out, opened } = runScript(t, WORKER);
  assert.equal(opened, false, out);
  assert.match(out, /fleet\.liveness_escalation_failed live-write-guard: REFUSED gh-issue-create in a worker's process/);
});

test("the same script outside a session opens its issue", (t) => {
  const { out, opened } = runScript(t, {});
  assert.equal(opened, true, out);
});

test("only issue creation is refused in a session, and a test's child or an explicit override is left alone", () => {
  assert.throws(() => assertLiveWriteAllowed("gh-issue-create", "x", WORKER), LiveWriteBlockedError);
  for (const boundary of ["git-push", "gh-pr-create", "gh-transport"] as const) assertLiveWriteAllowed(boundary, "x", WORKER);
  assertLiveWriteAllowed("gh-issue-create", "x", { ...WORKER, GH_TOKEN: LIVE_WRITE_SENTINEL_TOKEN });
  assertLiveWriteAllowed("gh-issue-create", "x", { ...WORKER, [LIVE_WRITE_OVERRIDE_ENV]: "1" });
});
