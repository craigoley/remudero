import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse as parseYaml } from "yaml";
import { buildProjectInit, parseProjectInitArgs } from "#src/lib/project-init.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";

function generated(isPrivate?: boolean) {
  const parsed = parseProjectInitArgs([
    "acme/widget", "--live-url", "https://widget.example",
    "--coverage-pct", "80", "--branches-pct", "80", "--mutation-pct", "80", "--dup-pct", "2",
    ...(isPrivate === true ? ["--private"] : []),
  ]);
  assert.ok(parsed.ok);
  return buildProjectInit({ ...parsed.args, owner: "acme", ...(isPrivate === false ? { isPrivate: false } : {}) });
}

interface Workflow {
  on: { schedule: { cron: string }[]; workflow_dispatch: unknown };
  permissions: Record<string, string>;
  jobs: Record<string, {
    permissions: Record<string, string>;
    steps: { uses?: string; run?: string; env?: Record<string, string> }[];
  }>;
}

function workflow(payload: ReturnType<typeof generated>): Workflow {
  return parseYaml(payload.workflows["live-check.yml"]!) as Workflow;
}

function probeStep(payload: ReturnType<typeof generated>) {
  const steps = workflow(payload).jobs.probe!.steps;
  assert.ok(steps.some(step => step.uses?.startsWith("actions/checkout@")));
  const runs = steps.filter(step => step.run !== undefined);
  assert.equal(runs.length, 1);
  return runs[0]!;
}

function runner(t: TestContext, payload: ReturnType<typeof generated>) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}public-live-check-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "scripts"));
  const script = join(dir, "scripts/live-check.sh");
  writeFileSync(script, payload.configs["scripts/live-check.sh"]!);
  writeFileSync(join(dir, "curl"), `#!/bin/sh
while [ "$#" -gt 1 ]; do
  [ "$1" = -o ] && out="$2"
  shift
done
printf '%s\\n' "$1" >> "$ADDRESSES"
printf '<title>Widget</title>' > "$out"
printf '%s' "$CODE"
`, { mode: 0o755 });
  for (const name of ["issue", "summary", "addresses"]) writeFileSync(join(dir, name), "");
  const issue = join(dir, "issue");
  const github = ghShim([
    { when: "api repos/acme/widget/issues?", stdoutFile: issue },
    { when: "issue create ", writes: { path: issue, content: "42" } },
    { when: "issue close ", writes: { path: issue, content: "" } },
    { when: "", exit: 99 },
  ], { parent: dir });
  const env = (CODE: string) => ({
    ...process.env, ...probeStep(payload).env,
    PATH: `${github.dir}:${dir}:${process.env.PATH}`, TMPDIR: dir,
    REPO: "acme/widget", RUN_URL: "https://github.com/acme/widget/actions/runs/1",
    GITHUB_STEP_SUMMARY: join(dir, "summary"),
    ADDRESSES: join(dir, "addresses"), LIVE_CHECK_TRIES: "1", CODE,
  });
  return {
    run: (code: string) => spawnSync("bash", ["-e", "-o", "pipefail", "-c", probeStep(payload).run!], {
      cwd: dir, env: env(code), encoding: "utf8",
    }),
    probe: (code: string) => spawnSync("bash", [script], { cwd: dir, env: env(code), encoding: "utf8" }),
    calls: () => github.calls(),
    read: (name: string) => readFileSync(join(dir, name), "utf8"),
  };
}

test("W1-T18912 criterion 1: a public live check requests no issues permission", () => {
  for (const isPrivate of [undefined, false]) {
    const doc = workflow(generated(isPrivate));
    assert.deepEqual(doc.permissions, { contents: "read" });
    for (const job of Object.values(doc.jobs)) assert.deepEqual(job.permissions, { contents: "read" });
  }
});

test("W1-T18912 criterion 2: a public live check names no issue write and no issues read", t => {
  const payload = generated();
  assert.match(payload.workflows["live-check.yml"]!, /failing run is the outage signal/);
  assert.doesNotMatch(payload.workflows["live-check.yml"]!, /gh\s+(?:issue|api)|\/issues|issues:/);
  const r = runner(t, payload);
  assert.equal(r.run("503").status, 1);
  assert.equal(r.run("200").status, 0);
  assert.deepEqual(r.calls(), []);
  assert.match(r.read("summary"), /FAILED: home page/);
  assert.match(r.read("summary"), /ok: home page/);
});

test("W1-T18912 criterion 3: a private live check keeps its outage issue lifecycle", t => {
  const payload = generated(true);
  const doc = workflow(payload);
  assert.deepEqual(doc.jobs.probe!.permissions, { contents: "read", issues: "write" });
  assert.deepEqual(doc.on.schedule, [{ cron: "47 5 * * *" }]);
  // Captured from origin/main at d56e5121f89df78d334822c4255ad9859fcb5269.
  assert.equal(createHash("sha256").update(payload.workflows["live-check.yml"]!).digest("hex"),
    "6c96858d018ae8d6d69ae496974d75d290a15769e8c444399708122a1e0b27e1");
  const r = runner(t, payload);
  for (const code of ["503", "503", "200", "200"]) assert.equal(r.run(code).status, 0);
  const calls = r.calls();
  assert.equal(calls.filter(call => call.startsWith("api repos/acme/widget/issues?")).length, 4);
  assert.equal(calls.filter(call => call.startsWith("issue create ")).length, 1);
  assert.equal(calls.filter(call => call.startsWith("issue close 42 --repo acme/widget")).length, 1);
  assert.match(r.read("summary"), /FAILED: home page/);
  assert.equal(r.read("issue"), "");
});

test("W1-T18912 criterion 4: a public live check still probes hourly and its script still exits 1 on a failed probe", t => {
  const payload = generated();
  const doc = workflow(payload);
  assert.deepEqual(doc.on.schedule, [{ cron: "47 * * * *" }]);
  assert.ok(Object.hasOwn(doc.on, "workflow_dispatch"));
  const r = runner(t, payload);
  assert.equal(r.probe("503").status, 1);
  const failed = r.run("503");
  assert.equal(failed.status, 1, failed.stdout + failed.stderr);
  assert.match(r.read("summary"), /FAILED: home page \(\/\): HTTP 503, 1 tries/);
  const healthy = r.run("200");
  assert.equal(healthy.status, 0, healthy.stdout + healthy.stderr);
  assert.equal(r.read("addresses"), "https://widget.example/\n".repeat(3));
});

test("W1-T18912 criterion 5: the generated live-check script is identical for public and private repositories", () => {
  const publicScript = generated().configs["scripts/live-check.sh"]!;
  assert.equal(publicScript, generated(false).configs["scripts/live-check.sh"]);
  assert.equal(publicScript, generated(true).configs["scripts/live-check.sh"]);
  // Captured from origin/main at d56e5121f89df78d334822c4255ad9859fcb5269.
  assert.equal(createHash("sha256").update(publicScript).digest("hex"),
    "ce9a409250ab0b1608354678a2eeeb8f21c4501c6fcc2e3478f5aae57ac2743f");
});
