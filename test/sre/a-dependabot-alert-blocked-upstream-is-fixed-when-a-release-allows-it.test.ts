import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { checkBlockedDependabotAlerts } from "#src/lib/dependabot-upstream-block.js";
import { readQueuedFeedbackRecords } from "#src/lib/feedback-landing.js";
import { normalizeDependabotAlert, readDependabotAlertsAsync } from "#src/lib/ops.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TEST_REPO = { owner: "fixtures", repo: "dependencies" };
const EXPECTED_GET = ["api", "repos/fixtures/dependencies/dependabot/alerts?state=open", "--paginate"];
const REQUIREMENTS = ".github/semgrep/requirements.txt";
const AUDITOR = ".github/semgrep/runtime-compatibility-audit.py";
const QUALIFIER = ".github/semgrep/source-runtime-qualification.py";
const POLICY = ".github/semgrep/source-build-policy.json";
const WORKFLOW = ".github/workflows/semgrep-runtime-compatibility.yml";
const REVIEW = "test/review/semgrep-dependency-bumps-14094.test.ts";
const BLOCKER = "@stryker-mutator/core";
const NPM_REGISTRY = `https://registry.npmjs.org/${encodeURIComponent(BLOCKER)}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function dependabotPayload(number = 37, ecosystem = "npm") {
  const npm = ecosystem === "npm";
  return {
    number,
    state: "open",
    updated_at: "2026-07-19T00:00:00Z",
    security_advisory: { severity: "high", ghsa_id: npm ? "GHSA-c859-jr93-m5j4" : `GHSA-otel-fixture-${number}` },
    dependency: {
      package: { ecosystem, name: npm ? "minimatch" : "opentelemetry-api" },
      manifest_path: npm ? "package-lock.json" : REQUIREMENTS,
    },
    security_vulnerability: {
      vulnerable_version_range: npm ? ">=7.0.0 <11.0.1" : ">= 1.37.0, < 1.45.2",
      first_patched_version: { identifier: npm ? "11.0.1" : "1.45.2" },
    },
  };
}

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "dependabot-block");
  const statePath = join(root, "state", "dependabot-upstream-blocks.json");
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const protectedFiles = new Set<string>();
  const ghCalls: string[][] = [];
  const requests: string[] = [];
  const registry = new Map<string, unknown>();
  const proposals: Array<{ id?: string; origin?: string; raw: string }> = [];
  function file(path: string, text: string) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
    protectedFiles.add(path);
  }
  file(".github/dependabot.yml", "version: 2\nupdates: []\n");
  file("osv-scanner.toml", "# fixture scanner policy\n");

  async function pass(payload: unknown = [dependabotPayload()], opts: { realCapture?: boolean; defaultRegistry?: boolean; unreadable?: string } = {}) {
    const before = new Map([...protectedFiles].map((path) => [path, readFileSync(join(root, path))]));
    const calls = ghCalls.length;
    const alerts = await readDependabotAlertsAsync(TEST_REPO.owner, TEST_REPO.repo, async (args) => {
      ghCalls.push(args);
      if (opts.unreadable) throw new Error(opts.unreadable);
      return typeof payload === "string" ? payload : JSON.stringify(payload);
    });
    const result = await checkBlockedDependabotAlerts({
      ...TEST_REPO, root, statePath, ledgerPath, alerts, runId: "INTAKE-fixture",
      registry: opts.defaultRegistry ? undefined : async (url) => {
        requests.push(url);
        if (!registry.has(url)) throw new Error(`fixture has no registry response for ${url}`);
        const value = registry.get(url);
        if (value instanceof Error) throw value;
        return value;
      },
      capture: opts.realCapture ? undefined : (proposal) => { proposals.push(proposal); },
    });
    assert.deepEqual(ghCalls.slice(calls), [EXPECTED_GET]);
    for (const [path, bytes] of before) assert.deepEqual(readFileSync(join(root, path)), bytes, path);
    return result;
  }
  return { root, statePath, ledgerPath, file, pass, proposals, requests, registry, rows: () => readLedgerLines(ledgerPath) };
}

type Fixture = ReturnType<typeof fixture>;

function npmLock(f: Fixture, dependencies = "~10.2.4", direct?: string) {
  const root = {
    name: "fixture",
    version: "1.0.0",
    devDependencies: { [BLOCKER]: "^9.6.1", ...(direct ? { minimatch: direct } : {}) },
  };
  f.file("package.json", JSON.stringify({ ...root, overrides: { [BLOCKER]: { minimatch: "^11.0.8" } } }, null, 2));
  f.file("package-lock.json", JSON.stringify({
    lockfileVersion: 3,
    packages: {
      "": root,
      [`node_modules/${BLOCKER}`]: { version: "9.6.1", dependencies: dependencies ? { minimatch: dependencies } : {} },
      "node_modules/minimatch": { version: "10.2.6" },
      "node_modules/dotgitignore": { version: "2.1.0", dependencies: { minimatch: "^3.0.0" } },
      "node_modules/dotgitignore/node_modules/minimatch": { version: "3.1.6" },
    },
  }));
}

function npmReleases(f: Fixture, ...versions: string[][]) {
  const all = [["9.6.1", "~10.2.4"], ...versions];
  f.registry.set(NPM_REGISTRY, {
    versions: Object.fromEntries(all.map(([version, minimatch]) => [version, { dependencies: { minimatch } }])),
    time: Object.fromEntries(all.map(([version], index) => [version, `2026-07-2${index}T00:00:00Z`])),
  });
}

test("W1-T13745 criterion 1: stages one proposal for the lowest admitting npm release", async (t) => {
  const f = fixture(t);
  npmLock(f);
  npmReleases(f, ["10.0.0", "~10.2.4"], ["10.1.1", "^11.0.1"], ["10.2.0", ">=11.0.1 <12"]);
  const legacy = normalizeDependabotAlert(dependabotPayload());
  assert.equal(legacy.id, "37");
  assert.equal("firstPatchedVersion" in legacy, false);
  assert.equal("vulnerableRange" in legacy, false);
  assert.equal("manifestPath" in legacy, false);

  assert.equal((await f.pass()).proposals, 1);
  assert.deepEqual(f.requests, [NPM_REGISTRY]);
  const [proposal] = f.proposals;
  assert.equal(proposal.origin, "alert#dependabot-37");
  for (const value of ["#37", "GHSA-c859-jr93-m5j4", "minimatch 10.2.6", "11.0.1", BLOCKER, "9.6.1", "~10.2.4",
    "10.1.1 declares minimatch ^11.0.1", "major upgrade to 10", "package.json:5", "package-lock.json"]) {
    assert.ok(proposal.raw.includes(value), value);
  }
  assert.deepEqual(proposal.raw.match(/package\.json:\d+/g), ["package.json:5"]);
  const [row] = f.rows();
  assert.deepEqual([row.step, row.alert, row.release, row.newest_release, row.feedback_id],
    ["dependabot_blocked.unblocked", 37, "10.1.1", "10.2.0", proposal.id]);
  assert.equal((await f.pass()).proposals, 0);
  assert.equal(f.proposals.length, 1);
  assert.equal(f.rows().length, 1);
});

test("W1-T13745 criterion 2: reports each new upstream release and alert revision once", async (t) => {
  const f = fixture(t);
  npmLock(f);
  npmReleases(f, ["10.0.0", "~10.2.4"], ["10.1.1", "~10.2.4"]);
  await f.pass();
  const [row] = f.rows();
  assert.deepEqual([row.step, row.alert, row.blocker, row.locked_version, row.newest_release, row.published_at, row.newest_range],
    ["dependabot_blocked.still_blocked", 37, BLOCKER, "9.6.1", "10.1.1", "2026-07-22T00:00:00Z", "minimatch ~10.2.4"]);
  assert.match(String(row.reason), /11\.0\.1.*declares minimatch ~10\.2\.4/);
  await f.pass();
  assert.equal(f.rows().length, 1);
  npmReleases(f, ["10.0.0", "~10.2.4"], ["10.1.1", "~10.2.4"], ["10.2.0", "~10.2.4"]);
  await f.pass();
  assert.deepEqual(f.rows().map((row) => row.newest_release), ["10.1.1", "10.2.0"]);

  const alert = dependabotPayload();
  alert.updated_at = "2026-07-25T00:00:00Z";
  await f.pass([alert]);
  assert.equal(f.rows().length, 3);
  alert.security_vulnerability.first_patched_version.identifier = "11.0.2";
  await f.pass([alert]);
  assert.equal(f.rows().length, 4);
  alert.security_vulnerability.vulnerable_version_range += ", >10.0.0";
  await f.pass([alert]);
  assert.equal(f.rows().length, 5);
  await f.pass([{ ...alert, state: "fixed" }]);
  assert.equal(f.rows().length, 5);
  await f.pass([alert]);
  assert.equal(f.rows().length, 6);
  writeFileSync(f.statePath, "{ interrupted snapshot");
  await f.pass([alert]);
  assert.equal(f.rows().length, 7);
  writeFileSync(f.statePath, JSON.stringify({ alerts: { "fixtures/dependencies#37": {} }, requirements: {} }));
  await f.pass([alert]);
  assert.equal(f.rows().length, 8);
  assert.equal(f.rows().at(-1)?.state_read_error, "invalid Dependabot fingerprint");
  assert.equal(f.proposals.length, 0);
});

const OTEL = [
  "opentelemetry-api", "opentelemetry-exporter-http-transport", "opentelemetry-exporter-otlp-common",
  "opentelemetry-exporter-otlp-proto-common", "opentelemetry-exporter-otlp-proto-http", "opentelemetry-instrumentation",
  "opentelemetry-instrumentation-logging", "opentelemetry-instrumentation-requests", "opentelemetry-instrumentation-threading",
  "opentelemetry-proto", "opentelemetry-sdk", "opentelemetry-semantic-conventions", "opentelemetry-util-http",
].map((name) => ({
  name,
  version: /instrumentation|semantic-conventions|util-http|http-transport|otlp-common/.test(name) ? "0.58b0" : "1.37.0",
  hash: sha256(name),
}));

const pypi = (name: string, version?: string) => `https://pypi.org/pypi/${name}/${version ? `${version}/` : ""}json`;
function pypiVersions(f: Fixture, name: string, versions: string[]) {
  f.registry.set(pypi(name), { releases: Object.fromEntries(versions.map((version) =>
    [version, [{ yanked: false, upload_time_iso_8601: "2026-07-23T00:00:00Z" }]])) });
}

function pypiRequirements(f: Fixture, name: string, version: string, requires_dist: string[] | null) {
  f.registry.set(pypi(name, version), { info: { requires_dist } });
}

function pipLock(f: Fixture) {
  f.file(REQUIREMENTS, [
    "# Complete runtime closure: CPython 3.12.15, Ubuntu 24.04, Linux x86_64.",
    ...OTEL.map(({ name, version, hash }) => `${name}==${version} --hash=sha256:${hash}`),
    `semgrep==1.180.0+remudero.1 --hash=sha256:${sha256("semgrep")}`,
  ].join("\n"));
  const auditor = ["namespace = (", ...OTEL.map(({ name, version, hash }) => `    ("${name}", "${version}", "${hash}"),`), ")"].join("\n");
  f.file(AUDITOR, auditor);
  f.file(QUALIFIER, `BINDINGS = {\n    "runtime-compatibility-audit.py": "${sha256(auditor)}",\n}\n`);
  f.file(POLICY, '{\n  "name": "semgrep-1.180.0.tar.gz"\n}\n');
  f.file(WORKFLOW, `env:\n  AUDITOR_SHA256: ${sha256(auditor)}\n  SOURCE_POLICY_SHA256: ${sha256("policy")}\n`);
  f.file(REVIEW, `assert.match(lock, /opentelemetry-api==1\\.37\\.0 --hash=sha256:${OTEL[0].hash}/);\n`);
  for (const { name, version } of OTEL) pypiRequirements(f, name, version, null);
  pypiRequirements(f, "opentelemetry-sdk", "1.37.0", ["opentelemetry-api==1.37.0"]);
  pypiRequirements(f, "semgrep", "1.180.0", [
    "opentelemetry-sdk==1.37.0; python_version >= '3.12' and sys_platform == 'linux'",
    "opentelemetry-api==0.0.1; extra == 'dev'",
  ]);
}

test("W1-T13745 criterion 3: resolves Semgrep through the SDK and groups both Python alerts with all hash bindings", async (t) => {
  const f = fixture(t);
  pipLock(f);
  const releases = ["1.179.0.post1", "1.181.0", "1.182.0", "1.183.0", "1.184.0", "1.185.0", "1.186.0"];
  pypiVersions(f, "semgrep", releases);
  for (const release of releases) pypiRequirements(f, "semgrep", release, ["opentelemetry-api~=1.37.0", "opentelemetry-sdk~=1.37.0"]);
  pypiVersions(f, "opentelemetry-sdk", ["1.37.0", "1.45.2", "1.45.3"]);
  pypiRequirements(f, "opentelemetry-sdk", "1.45.2", ["opentelemetry-api==1.45.1"]);
  pypiRequirements(f, "opentelemetry-sdk", "1.45.3", ["opentelemetry-api==1.45.2"]);
  const pageOne = JSON.stringify([dependabotPayload(26, "pip")]);
  const pageTwo = JSON.stringify([dependabotPayload(46, "pip")]);
  const pages = `${pageOne}\n${pageTwo}`;

  await f.pass(pages);
  assert.deepEqual(f.rows().map((row) => [row.step, row.alert, row.blocker, row.newest_release]), [
    ["dependabot_blocked.still_blocked", 26, "semgrep", "1.186.0"],
    ["dependabot_blocked.still_blocked", 46, "semgrep", "1.186.0"],
  ]);
  assert.ok(f.rows().every((row) => String(row.reason).includes("1.45.2")));
  assert.ok(f.rows().every((row) => String(row.newest_range).includes("opentelemetry-api ~=1.37.0")));
  assert.ok(f.requests.includes(pypi("semgrep", "1.180.0")));
  assert.ok(f.requests.includes(pypi("opentelemetry-sdk", "1.37.0")));
  assert.equal(f.proposals.length, 0);
  f.requests.length = 0;
  await f.pass(pages);
  assert.equal(f.rows().length, 2);
  assert.deepEqual(f.requests, [pypi("semgrep")]);

  pypiVersions(f, "semgrep", [...releases, "1.187.0"]);
  pypiRequirements(f, "semgrep", "1.187.0", [
    ...OTEL.filter(({ name }) => name !== "opentelemetry-sdk").map(({ name, version }) => `${name}==${version === "1.37.0" ? "1.45.2" : "0.66b0"}`),
    "opentelemetry-sdk~=1.45.2",
  ]);
  await f.pass(pages);
  assert.equal(f.proposals.length, 1, JSON.stringify(f.rows().slice(2)));
  const [proposal] = f.proposals;
  assert.match(proposal.raw, /alert #26/);
  assert.match(proposal.raw, /alert #46/);
  assert.ok(proposal.raw.includes("1.187.0"));
  for (const [i, { name }] of OTEL.entries()) {
    assert.ok(proposal.raw.includes(`${REQUIREMENTS}:${i + 2}: ${name} `), name);
    assert.ok(proposal.raw.includes(`${AUDITOR}:${i + 2}`), name);
  }
  assert.equal(proposal.raw.match(/Recompute its sha256 from the reviewed artifact/g)?.length, OTEL.length + 1);
  for (const ref of [`${QUALIFIER}:2`, `${POLICY}:2`, `${WORKFLOW}:2`, `${WORKFLOW}:3`, `${REVIEW}:1`,
    "AUDITOR_SHA256 and SOURCE_POLICY_SHA256", "asks the operator to edit", "only stages this proposal; it does not edit",
    "W1-T12492's refusal for the moved members only"]) {
    assert.ok(proposal.raw.includes(ref), ref);
  }
  assert.deepEqual(f.rows().slice(2).map((row) => [row.step, row.alert, row.feedback_id]), [
    ["dependabot_blocked.unblocked", 26, proposal.id],
    ["dependabot_blocked.unblocked", 46, proposal.id],
  ]);
  await f.pass(pages);
  assert.equal(f.proposals.length, 1);
  assert.equal(f.rows().length, 4);
});

test("W1-T13745 criterion 4: reports unreadable and unresolvable inputs by reason, and skips ordinary refreshes", async (t) => {
  const f = fixture(t);
  npmLock(f);
  await f.pass("broken JSON");
  await f.pass("broken JSON");
  assert.equal(f.rows().length, 1);
  assert.equal(f.rows()[0].alert, null);
  await f.pass([], { unreadable: "HTTP 403" });
  assert.equal(f.rows().length, 2);
  for (const [payload, reason] of [
    ["", /no Dependabot response/],
    ["{}", /non-array Dependabot response/],
    [[{}], /without a number or state/],
  ] as const) {
    await f.pass(payload);
    assert.match(String(f.rows().at(-1)?.reason), reason);
  }
  const failuresBeforeRegistry = f.rows().length;

  f.registry.set(NPM_REGISTRY, new Error("HTTP 503"));
  await f.pass();
  await f.pass([{ ...dependabotPayload(), updated_at: "2026-07-23T00:00:00Z" }]);
  assert.equal(f.rows().length, failuresBeforeRegistry + 1);
  assert.equal(f.rows().at(-1)?.alert, 37);
  assert.match(String(f.rows().at(-1)?.reason), /registry unreadable.*HTTP 503/);

  npmLock(f, "npm:some-alias@^10.0.0");
  await f.pass();
  assert.match(String(f.rows().at(-1)?.reason), /unparseable npm range/);
  npmLock(f, "");
  await f.pass();
  assert.match(String(f.rows().at(-1)?.reason), /cannot resolve a dependent/);

  npmLock(f, "10.x || >=11.0.1 <12");
  await f.pass();
  npmLock(f, "", "^10.2.6");
  await f.pass();
  assert.equal(f.rows().length, failuresBeforeRegistry + 3);
  assert.ok(f.rows().every((row) => row.step === "dependabot_blocked.unresolved"));
  assert.equal(f.proposals.length, 0);
});

test("records an unresolved check when its observation snapshot cannot be replaced", async (t) => {
  const f = fixture(t);
  npmLock(f);
  npmReleases(f, ["10.0.0", "~10.2.4"]);
  mkdirSync(f.statePath, { recursive: true });
  const counts = await f.pass();
  assert.equal(counts["dependabot_blocked.unresolved"], 1);
  const failure = f.rows().at(-1);
  assert.equal(failure?.step, "dependabot_blocked.unresolved");
  assert.match(String(failure?.reason), /Dependabot check failed: .*rename/);
  assert.equal(f.proposals.length, 0);
});

test("reports missing release metadata and refuses a newer version it cannot order", async (t) => {
  const f = fixture(t);
  pipLock(f);
  const alert = dependabotPayload(26, "pip");
  f.registry.set(pypi("semgrep", "1.180.0"), { info: { requires_dist: ["opentelemetry-sdk==1.37.0", 0] } });
  await f.pass([alert]);
  assert.match(String(f.rows().at(-1)?.reason), /unreadable Requires-Dist for semgrep/);
  pypiRequirements(f, "semgrep", "1.180.0", ["opentelemetry-sdk==1.37.0"]);
  pypiVersions(f, "semgrep", ["1.200.0.post1"]);
  await f.pass([alert]);
  assert.match(String(f.rows().at(-1)?.reason), /unparseable pip version.*1\.200\.0\.post1/);
  assert.equal(f.proposals.length, 0);
});

test("reports ambiguous blockers, missing declarations and an unavailable feedback stage", async (t) => {
  const f = fixture(t);
  npmLock(f);
  const lock = JSON.parse(readFileSync(join(f.root, "package-lock.json"), "utf8"));
  lock.packages["node_modules/alternate"] = { version: "1.0.0", optionalDependencies: { minimatch: "~10.2.4" } };
  f.file("package-lock.json", JSON.stringify(lock));
  await f.pass();
  assert.match(String(f.rows().at(-1)?.reason), /cannot resolve a single upstream blocker/);

  delete lock.packages["node_modules/alternate"];
  delete lock.packages[""].devDependencies;
  f.file("package-lock.json", JSON.stringify(lock));
  await f.pass();
  assert.match(String(f.rows().at(-1)?.reason), /cannot resolve .* to this repository's manifest/);

  npmLock(f);
  npmReleases(f, ["10.0.0", "^11.0.1"]);
  await f.pass([{ ...dependabotPayload(), security_vulnerability: {} }]);
  assert.match(String(f.rows().at(-1)?.reason), /no usable package, manifest, vulnerable range or first patched version/);
  f.file("package.json", "{}");
  await f.pass();
  assert.match(String(f.rows().at(-1)?.reason), /cannot find .* in package.json/);
  assert.equal(f.proposals.length, 0);
});

test("keeps the unresolved outcome when the ledger itself is unavailable", async (t) => {
  const f = fixture(t);
  const report = t.mock.method(console, "error", () => {});
  mkdirSync(f.ledgerPath, { recursive: true });
  const counts = await f.pass([], { unreadable: "offline" });
  assert.equal(counts["dependabot_blocked.unresolved"], 1);
  assert.match(String(report.mock.calls[0]?.arguments[0]), /Could not record the failure/);
});

test("W1-T13745 criterion 6: the only GitHub request reads open alerts and real staging preserves all protected bytes", async (t) => {
  const f = fixture(t);
  npmLock(f);
  pipLock(f);
  npmReleases(f, ["10.0.0", "^11.0.1"]);
  const request = t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.equal(url, NPM_REGISTRY);
    return Response.json(f.registry.get(url));
  });
  await f.pass([dependabotPayload()], { realCapture: true, defaultRegistry: true });
  const queued = [...readQueuedFeedbackRecords(f.root).values()];
  assert.equal(queued.length, 1);
  assert.equal(queued[0].origin, "alert#dependabot-37");
  assert.equal(queued[0].id, f.rows()[0].feedback_id);
  await f.pass([dependabotPayload()], { realCapture: true, defaultRegistry: true });
  assert.equal(request.mock.callCount(), 2);
  assert.equal(f.rows().length, 1);
  assert.deepEqual([...readQueuedFeedbackRecords(f.root).values()], queued);
});
