import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";

import { checkBlockedDependabotAlerts, recordDependabotBlockFailure } from "#src/lib/dependabot-upstream-block.js";
import type { CaptureFeedbackOptions } from "#src/lib/feedback.js";
import { readQueuedFeedbackRecords } from "#src/lib/feedback-landing.js";
import { acquireInflightLock } from "#src/lib/inflight-lock.js";
import { readDependabotAlertsAsync } from "#src/lib/ops.js";
import { readLedgerLines } from "#src/lib/status.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { buildIntakeRungsDaemonHooks } from "#test/helpers/run-task-test.js";

const npmRegistry = "https://registry.npmjs.org/%40stryker-mutator%2Fcore";
const ghEndpoint = "repos/example/remudero/dependabot/alerts?state=open";
const now = new Date("2026-10-30T05:00:00Z");

function alert(number = 37, ecosystem = "npm") {
  const pip = ecosystem === "pip";
  return {
    number, state: "open", updated_at: "2026-10-29T05:00:00Z",
    dependency: { package: { ecosystem, name: pip ? "opentelemetry-api" : "minimatch" },
      manifest_path: pip ? ".github/semgrep/requirements.txt" : "package-lock.json" },
    security_advisory: { ghsa_id: `GHSA-test-case-${number}` },
    security_vulnerability: { vulnerable_version_range: pip ? ">=1.37.0, <1.45.2" : ">=7.0.0 <11.0.1",
      first_patched_version: { identifier: pip ? "1.45.2" : "11.0.1" } },
  };
}

function fixture() {
  const scratch = mkdtempSync(join(tmpdir(), "rmd-dependabot-upstream-"));
  const root = join(scratch, "repo");
  const config = join(scratch, "config");
  const options = { owner: "example", repo: "remudero", root, runId: "INTAKE-codeqlQuality-test", now,
    statePath: join(config, "state", "dependabot-upstream-blocks.json"), ledgerPath: join(config, "state", "ledger.ndjson") };
  const protectedFiles = new Map<string, Buffer>();
  const proposals: CaptureFeedbackOptions[] = [];
  const json = new Map<string, unknown>();
  const calls: string[] = [];
  const alertsFile = join(scratch, "alerts.json");
  return {
    config, root, json, calls, proposals, options,
    input(path: string, text: string): void {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      protectedFiles.set(file, Buffer.from(text));
    },
    assertUnmodified(): void {
      for (const [file, bytes] of protectedFiles) assert.deepEqual(readFileSync(file), bytes, file);
    },
    rows: () => readLedgerLines(options.ledgerPath).filter((row) => String(row.step).startsWith("dependabot_blocked.")),
    async pass(...alerts: ReturnType<typeof alert>[]) {
      // Each alert occupies a separate page to exercise the transport's concatenated page parsing.
      writeFileSync(alertsFile, alerts.length ? alerts.map((item) => JSON.stringify([item])).join("\n") : "[]");
      return withGhShim([{ when: ghEndpoint, stdoutFile: alertsFile }], async (gh) => {
        const results = await checkBlockedDependabotAlerts({
          ...options, alerts: await readDependabotAlertsAsync("example", "remudero"),
          registry: async (url) => {
            calls.push(url);
            if (!json.has(url)) throw new Error(`unknown fixture registry URL ${url}`);
            const data = json.get(url);
            if (data instanceof Error) throw data;
            return data;
          },
          capture: (proposal) => { proposals.push(proposal); },
        });
        assert.deepEqual(gh.calls(), [`api ${ghEndpoint} --paginate`]);
        this.assertUnmodified();
        return results;
      });
    },
    cleanup: () => rmSync(scratch, { recursive: true, force: true }),
  };
}

function npmLock(f: ReturnType<typeof fixture>, range = "~10.2.4", manifestRange?: string) {
  f.input("package.json", '{\n  "devDependencies": {\n    "@stryker-mutator/core": "^9.6.1"\n  }\n}\n');
  f.input("package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: {
    "": { ...(manifestRange ? { dependencies: { minimatch: manifestRange } } : { devDependencies: { "@stryker-mutator/core": "^9.6.1" } }) },
    "node_modules/@stryker-mutator/core": { version: "9.6.1", dependencies: manifestRange ? {} : { minimatch: range } },
    "node_modules/@stryker-mutator/core/node_modules/minimatch": { version: manifestRange ? "3.1.5" : "10.2.6" },
    "node_modules/minimatch": { version: manifestRange ? "10.2.6" : "3.1.5" },
    "node_modules/other-tool": { version: "1.0.0", peerDependencies: manifestRange ? {} : { minimatch: "^3.0.0" } },
  } }));
}

function npmReleases(f: ReturnType<typeof fixture>, ranges: Record<string, string>): void {
  f.json.set(npmRegistry, {
    versions: Object.fromEntries(Object.entries(ranges).map(([version, minimatch]) => [version, { dependencies: { minimatch } }])),
    time: { "10.1.1": "2026-10-25T14:30:00Z" },
  });
}

test("W1-T13745 criterion 1: the lowest admitting npm release stages one proposal and one row", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  npmLock(f);
  npmReleases(f, { "9.6.1": "~10.2.4", "10.0.0-alpha.2": "~10.2.4", "10.0.0-alpha.1": "~10.2.4",
    "10.0.0-1": "~10.2.4", "10.0.0": "^11.0.1", "10.1.1": ">=11.0.1 <12" });
  const run = await f.pass(alert());
  assert.equal(run.feedbackCreated, 1);
  assert.equal(f.proposals.length, 1);
  const [proposal] = f.proposals;
  assert.equal(proposal.origin, "alert#dependabot-37");
  for (const text of ["Dependabot #37", "GHSA-test-case-37", "minimatch", "11.0.1", "@stryker-mutator/core", "9.6.1",
    "~10.2.4", "10.0.0", "^11.0.1", "package.json:3", "package-lock.json", "major upgrade"]) {
    assert.ok(proposal.raw.includes(text), text);
  }
  assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].step, "dependabot_blocked.unblocked");
  assert.equal(f.rows()[0].release, "10.0.0");
  assert.equal(f.rows()[0].newest_release, "10.1.1");
  assert.equal(f.rows()[0].feedback_id, proposal.id);
  assert.deepEqual(await f.pass(alert()), { rows: [], feedbackCreated: 0 });
  assert.equal(f.rows().length, 1);
  assert.deepEqual(f.calls, [npmRegistry, npmRegistry]);
});

test("W1-T13745 criterion 2: identical observations are silent and each new release or alert revision is ledgered", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  npmLock(f);
  npmReleases(f, { "9.6.1": "~10.2.4", "10.0.0": "~10.2.4", "10.1.1": "~10.2.4" });
  const original = alert();
  await f.pass(original);
  assert.equal(f.rows().length, 1);
  const [row] = f.rows();
  assert.equal(row.step, "dependabot_blocked.still_blocked");
  assert.equal(row.alert, 37);
  assert.equal(row.blocker, "@stryker-mutator/core");
  assert.equal(row.newest_release, "10.1.1");
  assert.equal(row.newest_release_published_at, "2026-10-25T14:30:00Z");
  assert.match(String(row.reason), /~10\.2\.4.*11\.0\.1/);
  assert.deepEqual(await f.pass(original), { rows: [], feedbackCreated: 0 });

  npmReleases(f, { "9.6.1": "~10.2.4", "10.1.1": "~10.2.4", "10.2.0": "10.x || ^9.5.0" });
  await f.pass(original);
  assert.equal(f.rows().length, 2);
  const updated = { ...original, updated_at: now.toISOString() };
  await f.pass(updated);
  assert.equal(f.rows().length, 3);
  const revised = structuredClone(updated);
  revised.security_vulnerability.vulnerable_version_range = ">=8.0.0 <11.0.1";
  await f.pass(revised);
  assert.equal(f.rows().length, 4);
  revised.security_vulnerability.first_patched_version.identifier = "11.0.2";
  await f.pass(revised);
  assert.equal(f.rows().length, 5);
  const closed = { ...revised, state: "fixed" };
  await f.pass(closed);
  assert.equal(f.rows().length, 6);
  await f.pass(closed);
  assert.equal(f.rows().length, 6);
  assert.equal(f.proposals.length, 0);
  writeFileSync(f.options.statePath, "unreadable checkpoint");
  assert.equal((await f.pass(revised)).rows.length, 1);
  assert.deepEqual(await f.pass(revised), { rows: [], feedbackCreated: 0 });
});

const pypi = "https://pypi.org/pypi";
const requirements = ".github/semgrep/requirements.txt";
const hash = (content: string) => createHash("sha256").update(content).digest("hex");

function pipMetadata(f: ReturnType<typeof fixture>, name: string, version: string, requires: string[]): void {
  f.json.set(`${pypi}/${name}/${version}/json`, { info: { requires_dist: requires.length ? requires : null } });
}

function pipReleases(f: ReturnType<typeof fixture>, name: string, versions: string[]): void {
  f.json.set(`${pypi}/${name}/json`, { releases: Object.fromEntries(versions.map((version) =>
    [version, [{ upload_time_iso_8601: "2026-10-28T22:41:00Z", yanked: false }]])) });
}

function pipLock(f: ReturnType<typeof fixture>) {
  const pins = [
    ["opentelemetry-api", "1.37.0", []],
    ["opentelemetry-sdk", "1.37.0", ["opentelemetry-api==1.37.0"]],
    ["opentelemetry-instrumentation", "0.58b0", ["opentelemetry-api~=1.4",
      "opentelemetry-api==1.*; extra == 'tracing' and python_version >= '3.12'"]],
    ["opentelemetry-semantic-conventions", "0.58b0", []],
    ["semgrep", "1.181.0+remudero.1", ["opentelemetry-api~=1.37.0", "opentelemetry-sdk~=1.37.0",
      "opentelemetry-instrumentation[tracing]==0.58b0; sys_platform == 'linux'"]],
  ] as const;
  const digest = (name: string) => hash(name);
  f.input(requirements, "# Complete runtime closure: CPython 3.12.15, Ubuntu 24.04, Linux x86_64.\n" +
    pins.map(([name, version]) => `${name}==${version} --hash=sha256:${digest(name)}`).join("\n") + "\n");
  const auditor = ["OPENTELEMETRY = [", ...pins.slice(0, 4).map(([name, version]) => `("${name}", "${version}", "${digest(name)}"),`), "]", ""].join("\n");
  const policy = '{"source": {"name": "semgrep-1.181.0.tar.gz"}}\n';
  f.input(".github/semgrep/runtime-compatibility-audit.py", auditor);
  f.input(".github/semgrep/source-runtime-qualification.py", `APPROVED = {\n  "runtime-compatibility-audit.py": "${hash(auditor)}",\n}\n`);
  f.input(".github/semgrep/source-build-policy.json", policy);
  f.input(".github/workflows/semgrep-runtime-compatibility.yml", `env:\n  AUDITOR_SHA256: ${hash(auditor)}\n  SOURCE_POLICY_SHA256: ${hash(policy)}\n`);
  f.input("test/review/semgrep-dependency-bumps-14094.test.ts", `assert.match(runtime, /^opentelemetry-api==1\\.37\\.0 --hash=sha256:${digest("opentelemetry-api")}$/m);\n`);
  for (const [name, version, requires] of pins) pipMetadata(f, name, version.split("+")[0], [...requires]);
  const releases = Array.from({ length: 6 }, (_, n) => `1.${181 + n}.0`);
  pipReleases(f, "semgrep", releases);
  for (const release of releases.slice(1)) {
    pipMetadata(f, "semgrep", release, ["opentelemetry-api ~=1.37.0", "opentelemetry-sdk ~=1.37.0",
      "opentelemetry-instrumentation[tracing]==0.58b0"]);
  }
  pipReleases(f, "opentelemetry-sdk", ["1.37.0"]);
  return releases;
}

test("W1-T13745 criterion 3: a loose pip dependent cannot hide the SDK blocker, and a Semgrep upgrade groups both alerts", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const releases = pipLock(f);
  const alerts = [alert(26, "pip"), alert(46, "pip")];
  await f.pass(...alerts);
  assert.deepEqual(f.rows().map((row) => [row.alert, row.step, row.blocker, row.newest_release, row.locked_version]), [
    [26, "dependabot_blocked.still_blocked", "semgrep", "1.186.0", "1.181.0+remudero.1"],
    [46, "dependabot_blocked.still_blocked", "semgrep", "1.186.0", "1.181.0+remudero.1"],
  ]);
  for (const row of f.rows()) assert.match(String(row.newest_range), /opentelemetry-api ~=1\.37\.0/);
  assert.equal(f.proposals.length, 0);
  f.calls.length = 0;
  assert.deepEqual(await f.pass(...alerts), { rows: [], feedbackCreated: 0 });
  assert.ok(!f.calls.some((url) => url.endsWith("/1.37.0/json") || url.endsWith("/0.58b0/json")));

  pipReleases(f, "semgrep", [...releases, "1.187.0", "1.188.0"]);
  for (const version of ["1.187.0", "1.188.0"]) {
    pipMetadata(f, "semgrep", version, ["opentelemetry-api~=1.45.2", "opentelemetry-sdk~=1.37",
      "opentelemetry-instrumentation==0.67b0"]);
  }
  // The new Semgrep range still admits the locked SDK. Its own exact API pin means Semgrep alone is insufficient.
  assert.equal((await f.pass(...alerts)).feedbackCreated, 0);
  assert.equal(f.rows().at(-1)?.step, "dependabot_blocked.still_blocked");
  pipReleases(f, "opentelemetry-sdk", ["1.37.0", "1.45.2"]);
  pipMetadata(f, "opentelemetry-sdk", "1.45.2", ["opentelemetry-api==1.45.2", "opentelemetry-semantic-conventions==0.67b0"]);
  assert.equal((await f.pass(...alerts)).feedbackCreated, 1);
  assert.equal(f.proposals.length, 1);
  const [proposal] = f.proposals;
  assert.equal(proposal.origin, "alert#dependabot-26");
  for (const expected of ["Dependabot #26", "Dependabot #46", "1.187.0", "sha256 from its reviewed artifact",
    `${requirements}:2 opentelemetry-api`, `${requirements}:3 opentelemetry-sdk`,
    `${requirements}:4 opentelemetry-instrumentation`, `${requirements}:5 opentelemetry-semantic-conventions`, `${requirements}:6 semgrep`,
    ".github/semgrep/runtime-compatibility-audit.py:2", ".github/semgrep/runtime-compatibility-audit.py:5",
    ".github/semgrep/source-runtime-qualification.py:2", ".github/semgrep/source-build-policy.json:1",
    ".github/workflows/semgrep-runtime-compatibility.yml:2", ".github/workflows/semgrep-runtime-compatibility.yml:3",
    "test/review/semgrep-dependency-bumps-14094.test.ts:1", "Operator build because this task edits .github/workflows",
    "W1-T12492's refusal for the moved members only"]) {
    assert.ok(proposal.raw.includes(expected), expected);
  }
  assert.deepEqual(f.rows().slice(-2).map((row) => [row.alert, row.step, row.feedback_id]), [
    [26, "dependabot_blocked.unblocked", proposal.id], [46, "dependabot_blocked.unblocked", proposal.id],
  ]);
  assert.deepEqual(await f.pass(...alerts), { rows: [], feedbackCreated: 0 });
});

test("W1-T13745 criterion 4: unresolved inputs report only a changed reason and ordinary lock refreshes stay silent", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  npmLock(f);
  for (const [i, error] of [new Error("registry timeout"), new Error("registry refused")].entries()) {
    f.json.set(npmRegistry, error);
    await f.pass(alert());
    await f.pass(alert());
    assert.equal(f.rows().length, i + 1);
    assert.equal(f.rows().at(-1)?.alert, 37);
    assert.equal(f.rows().at(-1)?.step, "dependabot_blocked.unresolved");
    assert.ok(String(f.rows().at(-1)?.reason).includes(error.message));
  }
  npmLock(f, "github:example/minimatch");
  await f.pass(alert());
  assert.match(String(f.rows().at(-1)?.reason), /unparseable npm version.*github:example/);
  const recorded = f.rows().length;
  npmLock(f, "* || >=11.0.1");
  assert.deepEqual(await f.pass(alert()), { rows: [], feedbackCreated: 0 });
  npmLock(f, "~10.2.4", "~10.2.4");
  assert.deepEqual(await f.pass(alert()), { rows: [], feedbackCreated: 0 });
  f.input(requirements, "opentelemetry-api==1.45.2\n");
  assert.deepEqual(await f.pass(alert(26, "pip")), { rows: [], feedbackCreated: 0 });
  assert.equal(f.rows().length, recorded);

  f.input("package-lock.json", JSON.stringify({ packages: { "": {}, "node_modules/minimatch": { version: "10.2.6" } } }));
  await f.pass(alert());
  assert.match(String(f.rows().at(-1)?.reason), /no locked dependent/);
  const failList = () => withGhShim([{ when: ghEndpoint, stderr: "HTTP 403", exit: 1 }], async (gh) => {
    const alerts = await readDependabotAlertsAsync("example", "remudero");
    assert.equal(alerts.ok, false);
    const result = await checkBlockedDependabotAlerts({ ...f.options, alerts });
    assert.deepEqual(gh.calls(), [`api ${ghEndpoint} --paginate`]);
    return result;
  });
  const readFailure = await failList();
  assert.equal(readFailure.rows.length, 1);
  assert.equal(readFailure.rows[0].alert, null);
  assert.match(readFailure.rows[0].reason, /alerts unreadable/);
  assert.deepEqual(await failList(), { rows: [], feedbackCreated: 0 });
  assert.match((await f.pass({ ...alert(), number: NaN })).rows[0].reason, /without a number or state/);
  const outside = alert();
  outside.dependency.manifest_path = "../package-lock.json";
  assert.match((await f.pass(outside)).rows[0].reason, /unresolvable manifest/);
  assert.equal(f.proposals.length, 0);
  f.assertUnmodified();
});

test("W1-T13745 criterion 6: the real registry and feedback paths only read alerts and leave all dependency bytes intact", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  pipLock(f);
  npmLock(f);
  npmReleases(f, { "10.0.0": "11.x" });
  f.input(".github/dependabot.yml", "version: 2\nupdates: []\n");
  f.input("osv-scanner.toml", "# no exclusions\n");
  const fetches = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, npmRegistry);
    return new Response(JSON.stringify(f.json.get(url)), { status: 200 });
  });

  await withGhShim([{ when: ghEndpoint, stdout: JSON.stringify([alert()]) }], async (gh) => {
    const run = async () => checkBlockedDependabotAlerts({
      ...f.options, alerts: await readDependabotAlertsAsync("example", "remudero"),
    });
    const first = await run();
    assert.equal(first.feedbackCreated, 1);
    const staged = [...readQueuedFeedbackRecords(f.config).values()];
    assert.equal(staged.length, 1);
    assert.equal(staged[0].id, first.rows[0].feedback_id);
    assert.equal(staged[0].origin, "alert#dependabot-37");
    f.assertUnmodified();
    assert.deepEqual(await run(), { rows: [], feedbackCreated: 0 });
    f.assertUnmodified();
    assert.deepEqual(gh.calls(), Array(2).fill(`api ${ghEndpoint} --paginate`));
    assert.equal(fetches.mock.callCount(), 2);
  });
});

test("the daily codeqlQuality intake reports the Dependabot read failure after reconciling CodeQL", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  await withGhShim([
    { when: "/code-scanning/alerts", stdout: "[]" },
    { when: "/dependabot/alerts?state=open", stderr: "HTTP 403", exit: 1 },
  ], async (gh) => {
    const hooks = buildIntakeRungsDaemonHooks({ config: { root: f.config, claudeBin: "/bin/true" } });
    const result = await hooks.runIntakeRung({ rung: "codeqlQuality", fire: true, reason: "due" });
    assert.equal(result.status, "ok");
    assert.equal(result.dependabot_unresolved, 1);
    assert.equal(result.dependabot_feedback_created, 0);
    assert.deepEqual(readLedgerLines(f.options.ledgerPath).map(({ step }) => step),
      ["codeql_quality.partitioned", "dependabot_blocked.unresolved"]);
    assert.deepEqual(gh.calls().filter((call) => call.includes("/alerts")).map((call) => call.split("/").slice(-2).join("/")),
      ["code-scanning/alerts --paginate", "dependabot/alerts?state=open --paginate"]);

    gh.addRoute({ when: "/code-scanning/alerts", stderr: "HTTP 403", exit: 1 });
    gh.addRoute({ when: "/dependabot/alerts?state=open", stdout: "[]" });
    const refused = await hooks.runIntakeRung({ rung: "codeqlQuality", fire: true, reason: "due" });
    assert.equal(refused.status, "refused");
    assert.equal(refused.dependabot_unresolved, 0);
    assert.equal(readLedgerLines(f.options.ledgerPath).at(-1)?.step, "codeql_quality.refused");
    assert.equal(gh.calls().at(-1)?.split("/").slice(-2).join("/"), "dependabot/alerts?state=open --paginate");

    const lockDir = join(f.config, "state", "intake-locks");
    rmSync(lockDir, { recursive: true });
    writeFileSync(lockDir, "a file prevents lock acquisition");
    const failed = await hooks.runIntakeRung({ rung: "codeqlQuality", fire: true, reason: "due" });
    assert.equal(failed.status, "refused");
    assert.equal(failed.dependabot_unresolved, 1);
    assert.match(String(readLedgerLines(f.options.ledgerPath).at(-1)?.reason), /blocker check failed/);
  });
});

test("a concurrent recheck leaves the active pass in charge and an unavailable ledger surfaces its error", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const lock = acquireInflightLock(join(dirname(f.options.statePath), "intake-locks"), basename(f.options.statePath), { run_id: "in-flight" });
  try {
    assert.deepEqual(await f.pass(alert()), { rows: [], feedbackCreated: 0 });
    assert.equal(f.rows().length, 0);
  } finally {
    lock.release();
  }
  mkdirSync(f.options.ledgerPath);
  const log = t.mock.method(console, "error", () => {});
  assert.equal(recordDependabotBlockFailure(f.options, new Error("state unavailable")).step, "dependabot_blocked.unresolved");
  assert.match(String(log.mock.calls[0].arguments[0]), /state unavailable.*ledger append failed/);
});

test("pip proposals tolerate absent reference directories and report an unreadable reference tree", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  f.input("requirements.txt", "opentelemetry-api==1.37.0\nsemgrep==1.181.0\n");
  pipMetadata(f, "opentelemetry-api", "1.37.0", []);
  pipMetadata(f, "semgrep", "1.181.0", ["opentelemetry-api~=1.37.0"]);
  pipMetadata(f, "semgrep", "1.190.0", ["opentelemetry-api~=1.45.2"]);
  pipReleases(f, "semgrep", ["1.181.0", "1.190.0"]);
  const pip = alert(26, "pip");
  pip.dependency.manifest_path = "requirements.txt";
  assert.equal((await f.pass(pip)).feedbackCreated, 1);
  f.input(".github/semgrep", "a file prevents scanning this path");
  const unreadable = await f.pass({ ...pip, number: 46 });
  assert.equal(unreadable.feedbackCreated, 0);
  assert.match(unreadable.rows[0].reason, /feedback staging failed.*ENOTDIR/);
});
