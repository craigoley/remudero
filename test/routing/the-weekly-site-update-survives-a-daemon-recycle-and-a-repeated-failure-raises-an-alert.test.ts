/**
 * W1-T18273: the weekly site update survives a daemon recycle, and a repeated failure raises an alert. On 2026-12-23 a
 * recycle deleted the daemon's /tmp under the running daily pass, the weekly update failed there, and nobody was told.
 */
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { IssueGateway } from "#src/lib/escalate.js";
import { parseRefreshSteps, recordFieldTrialsRefresh } from "#src/lib/field-trials-refresh.js";
import type { SiteAggregateOutcome } from "#src/lib/field-trials-site-aggregates.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t18273-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("W1-T18273 criterion 1: each step that runs for hours gets a /tmp of its own, never the daemon's", (t) => {
  const root = scratch(t), bin = join(root, "bin"), calls = join(root, "calls");
  mkdirSync(bin);
  const names = ["core", "site", "console"];
  for (const name of names) {
    mkdirSync(join(root, name, "state"), { recursive: true });
    writeFileSync(join(root, name, "state", "ledger.ndjson"), "");
  }
  const registry = join(root, "instances.yaml");
  writeFileSync(registry, names.map((name) => `  ${name}:\n    state_dir: ${join(root, name)}\n`).join(""));
  writeFileSync(join(bin, "flock"), "#!/bin/sh\nexit 0\n");
  writeFileSync(join(bin, "docker"), `#!/bin/bash
case "$1" in inspect) echo test-image; exit 0 ;; exec) echo test-credential; exit 0 ;; esac
printf '%s\\n' "$*" >> "$TEST_CALLS"
`);
  for (const tool of ["flock", "docker"]) chmodSync(join(bin, tool), 0o700);
  const pass = spawnSync("bash", [join(REPO_ROOT, "deploy/field-trials-refresh.sh")], { encoding: "utf8", timeout: 60_000,
    env: { PATH: `${bin}:${process.env.PATH}`, RMD_INSTANCE_REGISTRY: registry, TEST_CALLS: calls } });
  assert.equal(pass.status, 0, pass.stderr);
  const long = readFileSync(calls, "utf8").split("\n").filter((call) => /private-field-trials-case-files|rmd field-trials/.test(call));
  assert.equal(long.length, 2, "the case files and the snapshot, whose process also runs the weekly update");
  for (const call of long) {
    // Options before the image are docker's; --rm is what removes the volume with the container.
    assert.match(call.slice(0, call.indexOf("test-image")), /^run --rm .*--volumes-from remudero-daemon --mount type=volume,dst=\/tmp /);
  }
});

test("W1-T18273 criterion 2: a weekly update that fails on two passes in a row raises one alert, and a good one resolves it", (t) => {
  const root = scratch(t);
  const created: { title: string; body: string }[] = [], closed: string[] = [];
  const issues: IssueGateway = { create: (title, body) => { created.push({ title, body }); return `https://example.org/${created.length}`; },
    listOpen: () => [], closeWithComment: (url) => { closed.push(url); } };
  const pass = (outcome: SiteAggregateOutcome) => recordFieldTrialsRefresh({ outDir: root, ledgerPath: join(root, "ledger.ndjson"),
    asOf: "2026-03-11T04:20:00.000Z", scriptBlob: "a".repeat(40), snapshotAsOf: "2026-03-11T04:20:00.000Z",
    steps: parseRefreshSteps(["routing-review=0", "case-files=0"], false), issues },
  { paths: { checkoutRoot: root, siteLedger: root, consoleLedger: root }, run: () => outcome });
  const week = "2026-03-09";

  assert.deepEqual(pass({ state: "write-failed", week, reason: "mkdir '/tmp/tsx-1000'" }).alerts, {});
  const second = pass({ state: "refused", week, reason: "the file names vendor/hush-1" });
  assert.deepEqual([second.alerts, second.alertErrors, second.state], [{ "site-aggregates": "https://example.org/1" }, [], "ok"]);
  assert.match(created[0]!.title, /field trials site-aggregates failed on consecutive passes/);
  assert.match(created[0]!.body, /week of 2026-03-09 ended refused/);
  assert.ok(!created[0]!.body.includes("hush"), "the issue is public, so the reason stays in the private row");
  pass({ state: "write-failed", week, reason: "again" });
  assert.equal(created.length, 1);

  assert.deepEqual(pass({ state: "unchanged", week, reason: "no-changes" }).alerts, {});
  assert.deepEqual(closed, ["https://example.org/1"]);
});
